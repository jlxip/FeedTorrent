import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecords } from '../../lib/client/records.js';

const identity = { key: '01'.repeat(32), salt: '' };
const sources = { trackers: ['wss://fixture.invalid'] };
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

test('bridge lookup distinguishes absence, unproven conflict and a missing provider', async () => {
  for (const [result, code] of [
    [{ record: null }, null],
    [{ error: { conflict: true } }, 'BRIDGE_CONFLICT'],
    [{ error: { message: 'unavailable' } }, 'PUBLICATION_UNAVAILABLE'],
  ]) {
    const states = [];
    const lookup = recordsFixture().resolveRecord(sources, {
      publishing: true,
      onStatus: (value) => states.push(value.state),
      io: {
        call: async (op, args) => {
          assert.equal(op, 'dhtRead');
          assert.deepEqual(args, {
            sources,
            ...identity,
            exclude: [],
            publishing: true,
            one: false,
          });
          return [{ provider: 'a', ...result }];
        },
      },
    });
    if (code) await assert.rejects(lookup, { code });
    else assert.equal(await lookup, null);
    assert.equal(states.at(-1), code ? 'unavailable' : 'complete');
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

test('cached, provisional and final observations of one record are delivered once', async () => {
  const delivered = [],
    states = [];
  const result = await recordsFixture(record).resolveRecord(sources, {
    publishing: true,
    onRecord: (r) => delivered.push(r.sequence),
    onStatus: (s) => states.push(s.state),
    io: {
      call: async (op, args, signal, progress) => {
        const r = { provider: 'a', record };
        progress(r);
        progress({ ...r, final: true });
        return [r];
      },
    },
  });
  assert.equal(result.sequence, '1');
  assert.deepEqual(delivered, ['1']);
  assert.equal(states.at(-1), 'complete');
});

test('provisional data is retained but cannot authorize publication or independent verification', async () => {
  for (const [provider, reply] of [
    ['reader', null],
    ['writer', record],
  ]) {
    const records = recordsFixture(record);
    await assert.rejects(
      records.resolveRecord(sources, {
        publishing: true,
        exclude: ['writer'],
        confirm: record,
        io: {
          call: async (op, args, signal, progress) => {
            progress({ provider, record });
            return [{ provider, record: reply }];
          },
        },
      }),
      { code: 'PUBLICATION_UNAVAILABLE' },
    );
    assert.equal((await records.cachedRecord()).sequence, '1');
  }
});

test('a progress update from the wrong identity is rejected before caching', async () => {
  const records = recordsFixture();
  const bad = { provider: 'a', record: { ...record, key: 'ff'.repeat(32) } };
  await assert.rejects(
    records.resolveRecord(sources, {
      io: {
        call: async (op, args, signal, progress) => {
          progress(bad);
          return [bad];
        },
      },
    }),
    { code: 'INVALID_PUBLICATION' },
  );
  assert.equal(await records.cachedRecord(), null);
});

test('a cached ACK does not suppress recovery if the independent reader disconnects', async () => {
  let attempts = 0;
  const result = await recordsFixture(record).resolveRecord(sources, {
    publishing: true,
    confirm: record,
    exclude: ['writer'],
    io: {
      async call(op, args, signal, progress) {
        assert.deepEqual(args.exclude, ['writer']);
        if (!attempts++) {
          progress({ provider: 'read', record });
          return [{ provider: 'read', error: { transient: true, message: 'disconnected' } }];
        }
        return [{ provider: 'read', record }];
      },
    },
  });
  assert.equal(result.sequence, '1');
  assert.equal(attempts, 2);
});

test('a cached version cannot suppress discovery retries before signing a replacement', async () => {
  const saved = recordsFixture(record);
  const next = { ...record, sequence: '2' };
  let attempts = 0;
  const result = await saved.resolveRecord(sources, {
    publishing: true,
    io: {
      async call(op, args) {
        assert.equal(op, 'dhtRead');
        assert.equal(args.one, false);
        if (!attempts++) throw Object.assign(Error('No DHT bridge available'), { transient: true });
        return [{ provider: 'new', record: next }];
      },
    },
  });
  assert.equal(attempts, 2);
  assert.equal(result.sequence, '2');
});
