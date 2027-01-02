import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecords } from '../../lib/client/records.js';

const identity = { key: '01'.repeat(32), salt: '' };
const sources = { gateways: ['https://fixture.invalid'] };
const record = {
  ...identity,
  sequence: '1',
  signature: '02'.repeat(64),
  value: Buffer.from('d2:ih20:aaaaaaaaaaaaaaaaaaaae').toString('hex'),
};
// Transport tests use an in-memory transaction and an injected verifier.
// They do not test signature verification or open a persistent database.
function recordsFixture(initial) {
  let row = initial;
  return createRecords({
    identity,
    verify: () => true,
    storage: {
      recordKey: (key) => key,
      async openDatabase() {
        return {
          close() {},
          transaction() {
            const tx = {
              abort() {
                tx.onabort?.();
              },
              objectStore() {
                return {
                  get() {
                    const request = { result: row };
                    queueMicrotask(() => {
                      request.onsuccess?.();
                      queueMicrotask(() => tx.oncomplete?.());
                    });
                    return request;
                  },
                  put(value) {
                    row = value;
                  },
                };
              },
            };
            return tx;
          },
        };
      },
    },
  });
}
function responseFixture(status, headers, body) {
  let canceled = 0,
    pulls = 0;
  const response = new Response(
    new ReadableStream(
      {
        pull(controller) {
          pulls++;
          if (body !== undefined) {
            controller.enqueue(new TextEncoder().encode(body));
            controller.close();
          }
        },
        cancel() {
          canceled++;
        },
      },
      { highWaterMark: 0 },
    ),
    { status, headers },
  );
  return { response, canceled: () => canceled, pulls: () => pulls };
}

test('record lookup discards HTTP error bodies and preserves status semantics', async (context) => {
  for (const status of [404, 409, 400]) {
    const fixture = responseFixture(status);
    context.mock.method(globalThis, 'fetch', async () => fixture.response);
    const states = [];
    const lookup = recordsFixture().resolveRecord(sources, {
      publishing: true,
      onStatus: (value) => states.push(value.state),
    });
    if (status === 404) {
      assert.equal(await lookup, null);
      assert.equal(states.at(-1), 'complete');
    } else {
      await assert.rejects(lookup, {
        code: status === 409 ? 'GATEWAY_CONFLICT' : 'PUBLICATION_UNAVAILABLE',
      });
      assert.equal(states.at(-1), 'unavailable');
    }
    assert.equal(fixture.canceled(), 1);
    assert.equal(fixture.pulls(), 0);
  }
});

test('record byte reader cancels a rejected length header before reading', async () => {
  for (const length of ['9', 'invalid']) {
    const fixture = responseFixture(200, { 'Content-Length': length });
    await assert.rejects(recordsFixture().boundedBytes(fixture.response, 8), {
      code: 'INVALID_PUBLICATION',
    });
    assert.equal(fixture.canceled(), 1);
    assert.equal(fixture.pulls(), 0);
  }
});

test('normal JSON lookup consumes its body and still delivers the cached record once', async (context) => {
  const fixture = responseFixture(
    200,
    { 'Content-Type': 'application/json' },
    JSON.stringify(record),
  );
  context.mock.method(globalThis, 'fetch', async () => fixture.response);
  const delivered = [],
    states = [];
  const result = await recordsFixture(record).resolveRecord(sources, {
    publishing: true,
    onRecord: (value) => delivered.push(value.sequence),
    onStatus: (value) => states.push(value.state),
  });
  assert.equal(result.sequence, '1');
  assert.deepEqual(delivered, ['1']);
  assert.equal(states.at(-1), 'complete');
  assert.equal(fixture.pulls(), 1);
  assert.equal(fixture.response.bodyUsed, true);
  assert.equal(fixture.response.body.locked, false);
});
