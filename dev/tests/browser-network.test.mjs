import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Exercise the application contracts without WebRTC, a network, or vendor
// code. The bridge codec fixture only carries the byte fields to onMessage.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './webtorrent.js' && context.parentURL.endsWith('/app/browser/dht-bridge.js'))
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('/app/browser/dht-discovery.js'))
      return { format: 'module', shortCircuit: true, source: 'export class DhtDiscovery {}' };
    if (url.endsWith('/app/browser/webtorrent.js'))
      return {
        format: 'module',
        shortCircuit: true,
        source: `export const bencode = {
          decode: bytes => JSON.parse(new TextDecoder().decode(bytes),
            (_key, value) => Array.isArray(value) ? Uint8Array.from(value) : value)
        };`,
      };
    return next(url, context);
  },
});
let Network, publicRecord, readGatewayJSON, attachDhtBridge, MAX_PROVISIONAL_RECORDS;
try {
  ({ Network, publicRecord, readGatewayJSON } = await import('../../app/browser/network.js'));
  ({ attachDhtBridge, MAX_PROVISIONAL_RECORDS } = await import('../../app/browser/dht-bridge.js'));
} finally {
  hooks.deregister();
}
const encoder = new TextEncoder();
const wireRecord = (sequence = '1') => ({
  key: '01'.repeat(32),
  salt: '',
  signature: '02'.repeat(64),
  sequence,
  value: '03',
});
function chunks(parts, headers) {
  let pulls = 0,
    canceled = false;
  const response = new Response(
    new ReadableStream(
      {
        pull(controller) {
          const part = parts[pulls++];
          if (part === undefined) controller.close();
          else controller.enqueue(typeof part === 'string' ? encoder.encode(part) : part);
        },
        cancel() {
          canceled = true;
        },
      },
      { highWaterMark: 0 },
    ),
    { headers },
  );
  return { response, pulls: () => pulls, canceled: () => canceled };
}

test('gateway JSON counts streamed bytes and handles UTF-8 across chunks', async () => {
  const bytes = encoder.encode('{"a":"é"}');
  const fixture = chunks([bytes.slice(0, 7), bytes.slice(7, 8), bytes.slice(8)]);
  assert.deepEqual(await readGatewayJSON(fixture.response, undefined, bytes.length), { a: 'é' });
  assert.equal(fixture.response.body.locked, false);
});

test('gateway JSON cancels at a small byte budget with absent or inaccurate length', async () => {
  for (const headers of [undefined, { 'Content-Length': '1' }]) {
    const fixture = chunks(['{"a":', '123}', ' '], headers);
    await assert.rejects(readGatewayJSON(fixture.response, undefined, 8), /exceeds limit/);
    assert.equal(fixture.canceled(), true);
    assert.equal(fixture.pulls(), 2);
    assert.equal(fixture.response.body.locked, false);
  }
  const declared = chunks(['{}'], { 'Content-Length': '9' });
  await assert.rejects(readGatewayJSON(declared.response, undefined, 8), /exceeds limit/);
  assert.equal(declared.pulls(), 0);
  assert.equal(declared.canceled(), true);
});

test('gateway JSON cancellation releases a pending reader', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  let canceled = false;
  const response = new Response(
    new ReadableStream(
      {
        pull() {
          started.resolve();
        },
        cancel() {
          canceled = true;
        },
      },
      { highWaterMark: 0 },
    ),
  );
  const reading = readGatewayJSON(response, controller.signal, 8);
  await started.promise;
  controller.abort(Error('Read canceled'));
  await assert.rejects(reading, /Read canceled/);
  assert.equal(canceled, true);
  assert.equal(response.body.locked, false);
});

test('gateway records validate byte fields and sequence before conversion', () => {
  const maximum = {
    ...wireRecord('9223372036854775807'),
    salt: 'ff'.repeat(64),
    value: 'ab'.repeat(1000),
  };
  assert.equal(publicRecord(maximum).value.length, 1000);
  assert.equal(publicRecord({ ...wireRecord(), sequence: 0 }).sequence, '0');
  for (const change of [
    { key: '01' },
    { signature: '02' },
    { salt: '00'.repeat(65) },
    { value: '' },
    { value: '00'.repeat(1001) },
    { value: 'zz' },
    { sequence: '01' },
    { sequence: -1 },
    { sequence: '9223372036854775808' },
    { sequence: Number.MAX_SAFE_INTEGER + 1 },
    { sequence: {} },
  ])
    assert.throws(() => publicRecord({ ...wireRecord(), ...change }), /Invalid/);
  for (const value of [null, [], 'record']) assert.throws(() => publicRecord(value), /Invalid/);
});

test('HTTP request errors release controllers and a subsequent response succeeds', async (context) => {
  const replies = [chunks(['{']).response, chunks([JSON.stringify(wireRecord())]).response];
  context.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
    return replies.shift();
  });
  const network = new Network({}, () => ({}));
  await assert.rejects(network.request('https://fixture.invalid'), /JSON/);
  assert.equal(network.controllers.size, 0);
  const reply = await network.request('https://fixture.invalid');
  assert.equal(publicRecord(reply.body).sequence, '1');
  assert.equal(network.controllers.size, 0);
});

function bridgeFixture() {
  let extension, provider;
  const sent = [];
  const wire = {
    type: 'webrtc',
    peerId: 'fixture',
    extendedHandshake: {},
    use(Extension) {
      extension = new Extension();
    },
    once() {},
    extended(_name, message) {
      sent.push(message);
    },
  };
  attachDhtBridge(wire, (value) => {
    provider = value;
  });
  extension.onExtendedHandshake({ m: { dht_bridge: 1 }, dht_bridge: { v: 1, read: 1, write: 1 } });
  const message = (status, record = publicRecord(wireRecord())) => {
    const request = sent.findLast((item) => item.op === 'get' || item.op === 'put');
    const bytes = (value) => Array.from(value);
    const frame = {
      id: request.id,
      status: bytes(encoder.encode(status)),
      key: record.key,
      salt: record.salt,
      sig: record.signature,
      value: record.value,
      seq: bytes(encoder.encode(record.sequence)),
      target: Array(20).fill(1),
      acks: 1,
    };
    extension.onMessage(encoder.encode(JSON.stringify(frame)));
  };
  return {
    provider,
    sent,
    message,
    identity: { key: new Uint8Array(32).fill(1), salt: new Uint8Array() },
  };
}

test('bridge leaves the terminal response available after its observation allowance', async () => {
  const f = bridgeFixture();
  let observed = 0;
  const read = f.provider.read(f.identity, { onRecord: () => observed++ });
  for (let i = 0; i < MAX_PROVISIONAL_RECORDS; i++) f.message('record');
  f.message('ok', publicRecord(wireRecord('2')));
  assert.equal((await read).sequence, '2');
  assert.equal(observed, MAX_PROVISIONAL_RECORDS);
  f.message('record');
  assert.equal(observed, MAX_PROVISIONAL_RECORDS);
});

test('bridge ends an over-budget request, sends cancel and releases its slot', async () => {
  const f = bridgeFixture();
  let observed = 0;
  const read = f.provider.read(f.identity, { onRecord: () => observed++ });
  for (let i = 0; i <= MAX_PROVISIONAL_RECORDS; i++) f.message('record');
  await assert.rejects(read, { code: 'limit', transient: true });
  assert.equal(observed, MAX_PROVISIONAL_RECORDS);
  assert.equal(f.sent.at(-1).op, 'cancel');
  f.message('ok');
  const next = f.provider.read(f.identity);
  f.message('missing');
  assert.equal(await next, null);
});

test('bridge cancellation rejects once and ignores subsequent observations', async () => {
  const f = bridgeFixture();
  const controller = new AbortController();
  let observed = 0;
  const read = f.provider.read(f.identity, {
    signal: controller.signal,
    onRecord: () => observed++,
  });
  f.message('record');
  controller.abort(Error('Read canceled'));
  f.message('record');
  f.message('ok');
  await assert.rejects(read, /Read canceled/);
  assert.equal(observed, 1);
  assert.equal(f.sent.at(-1).op, 'cancel');
});

test('network cancellation skips queued observations but retains in-flight author evidence', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers(),
    verified = Promise.withResolvers();
  const terminal = Promise.withResolvers();
  let receive,
    checks = 0;
  const storage = {
    async wasm() {
      checks++;
      started.resolve();
      return verified.promise;
    },
  };
  const network = new Network(storage, () => ({ browser_dht_mode: 'manual' }));
  network.httpProviders = () => [
    {
      id: 'fixture',
      read(_identity, { onRecord }) {
        receive = onRecord;
        onRecord(publicRecord(wireRecord()));
        return terminal.promise;
      },
    },
  ];
  const observed = [];
  const lookup = network.lookup(
    { key: '01'.repeat(32), salt: '', publication: true },
    controller.signal,
    {
      onRecord: (record) => observed.push(record.sequence),
    },
  );
  await started.promise;
  receive(publicRecord(wireRecord('2')));
  controller.abort(Error('Lookup canceled'));
  receive(publicRecord(wireRecord('3')));
  terminal.reject(controller.signal.reason);
  verified.resolve(null);
  await assert.rejects(lookup, (error) => error.external?.sequence === '1');
  assert.equal(checks, 1);
  assert.deepEqual(observed, ['1']);
});

test('HTTP error bodies are canceled while absence and conflict retain their meaning', async (context) => {
  const network = new Network({}, () => ({ browser_gateways: ['https://fixture.invalid'] }));
  const identity = { key: new Uint8Array(32).fill(1), salt: new Uint8Array() };
  for (const status of [404, 409, 400, 503]) {
    let canceled = 0;
    context.mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(
          new ReadableStream(
            {
              cancel() {
                canceled++;
              },
            },
            { highWaterMark: 0 },
          ),
          { status },
        ),
    );
    const provider = network.httpProviders({ publishing: true })[0];
    if (status === 404) assert.equal(await provider.read(identity, {}), null);
    else
      await assert.rejects(provider.read(identity, {}), (error) =>
        status === 409
          ? error.conflict === true
          : error.message === 'DHT gateway returned ' + status,
      );
    assert.equal(canceled, 1);
    assert.equal(network.controllers.size, 0);
  }
});
