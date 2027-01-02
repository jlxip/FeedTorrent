import test from 'node:test';
import assert from 'node:assert/strict';
import bencode from 'bencode';
import { TorrentPort, WindowTorrentPort } from '../../lib/client/port.js';
import { metadataInfoHash } from '../../lib/client/protocol.js';
const metadata = (name) =>
  new Uint8Array(
    bencode.encode({ info: { name, length: 1, 'piece length': 16384, pieces: Buffer.alloc(20) } }),
  );
function setup() {
  const events = [],
    transports = [];
  const host = new WindowTorrentPort({ start() {}, close() {}, postMessage() {} }, () => {
    const id = transports.length,
      t = {
        async seedPrepared({ metadata: m }) {
          events.push(['seed', id]);
          return { infoHash: await metadataInfoHash(m) };
        },
        async referencePublication() {
          events.push(['reference', id]);
        },
        async releaseSeed(hash) {
          events.push(['release', id, hash]);
        },
        async close() {
          events.push(['close', id]);
        },
      };
    transports.push(t);
    return t;
  });
  const call = (session, op, args = {}) =>
    host.execute(op, { session, ...args }, new AbortController().signal);
  return { host, events, call };
}
test('handover preserves shared seed handles and releases each component at its last owner', async () => {
  const { host, events, call } = setup(),
    a = 'publication:1',
    b = 'publication:2';
  const disk = metadata('arbitrary.bin'),
    old = metadata('old-catalog'),
    next = metadata('new-catalog'),
    hash = await metadataInfoHash(disk);
  await call(a, 'create', { root: 'ab'.repeat(20) });
  await call(a, 'seed', { metadata: disk });
  await call(a, 'seed', { metadata: old });
  await call(b, 'create', { root: 'cd'.repeat(20) });
  await call(b, 'reference', { infoHash: hash, metadata: disk });
  await call(b, 'seed', { metadata: next });
  await call(a, 'close');
  assert(!events.some((e) => e[0] === 'release' && e[2] === hash));
  assert(!events.some((e) => e[0] === 'close' && e[1] === 0));
  assert.equal(host.retired.size, 1);
  await call(b, 'close');
  assert.equal(events.filter((e) => e[0] === 'release' && e[2] === hash).length, 1);
  assert.equal(events.filter((e) => e[0] === 'close').length, 2);
  assert.equal(host.retired.size, 0);
  assert.equal(host.publicationSeeds.size, 0);
  await host.close();
});
test('identical prepared seeds share a handle and candidate cancellation cannot close the reader', async () => {
  const { host, events, call } = setup(),
    m = metadata('arbitrary.bin');
  await call('torrent:1', 'create');
  await call('publication:1', 'create', { root: 'ab'.repeat(20) });
  await call('publication:1', 'seed', { metadata: m });
  await call('publication:2', 'create', { root: 'cd'.repeat(20) });
  await call('publication:2', 'seed', { metadata: m });
  assert.equal(events.filter((e) => e[0] === 'seed').length, 1);
  await call('publication:2', 'close');
  assert(!events.some((e) => e[0] === 'release'));
  assert(host.sessions.has('torrent:1'));
  await call('publication:1', 'close');
  assert.equal(events.filter((e) => e[0] === 'release').length, 1);
  assert(host.sessions.has('torrent:1'));
  await host.close();
  assert.equal(events.filter((e) => e[0] === 'close').length, 3);
});

test('a shared seed remains live while its previous owner closes during handover', async () => {
  const { host, events, call } = setup(),
    a = 'publication:1',
    b = 'publication:2',
    m = metadata('shared.bin'),
    hash = await metadataInfoHash(m),
    entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  await call(a, 'create', { root: 'ab'.repeat(20) });
  await call(b, 'create', { root: 'cd'.repeat(20) });
  await call(a, 'seed', { metadata: m });
  host.sessions.get(b).referencePublication = async () => {
    entered.resolve();
    await resume.promise;
  };
  const tracker = host.sessions.get(a).replicas;
  const pending = call(b, 'seed', { metadata: m });
  await entered.promise;
  await call(a, 'close');
  resume.resolve();
  await pending;
  assert.deepEqual(events, [['seed', 0]]);
  assert(tracker.closed);
  assert(!host.sessions.get(b).replicas.closed);
  await call(b, 'close');
  assert.deepEqual(
    events.filter(([op]) => op === 'release'),
    [['release', 0, hash]],
  );
  await host.close();
});

test('simultaneous publications acquire a single seed and keep both owners', async (t) => {
  const { host, events, call } = setup(),
    a = 'publication:1',
    b = 'publication:2',
    m = metadata('shared.bin'),
    hash = await metadataInfoHash(m);
  await call(a, 'create', { root: 'ab'.repeat(20) });
  await call(b, 'create', { root: 'cd'.repeat(20) });
  // Complete both infohash lookups in the same turn, before either seed can finish.
  t.mock.method(crypto.subtle, 'digest', async () => Buffer.from(hash, 'hex'));
  await Promise.all([a, b].map((id) => call(id, 'seed', { metadata: m })));
  assert.equal(events.filter(([op]) => op === 'seed').length, 1);
  assert.deepEqual(host.publicationSeeds.get(hash).owners, new Set([a, b]));
  await call(b, 'close');
  assert(!events.some(([op]) => op === 'release'));
  await call(a, 'close');
  assert.equal(events.filter(([op]) => op === 'release').length, 1);
  await host.close();
});

test('a failed last handover releases the retired transport without closing the candidate', async () => {
  const { host, events, call } = setup(),
    a = 'publication:1',
    b = 'publication:2',
    m = metadata('shared.bin'),
    hash = await metadataInfoHash(m),
    entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  await call(a, 'create', { root: 'ab'.repeat(20) });
  await call(b, 'create', { root: 'cd'.repeat(20) });
  await call(a, 'seed', { metadata: m });
  host.sessions.get(b).referencePublication = async () => {
    entered.resolve();
    await resume.promise;
    throw Error('reference rejected');
  };
  const failed = call(b, 'seed', { metadata: m });
  await entered.promise;
  await call(a, 'close');
  resume.resolve();
  await assert.rejects(failed, /reference rejected/);
  assert(!host.publicationSeeds.has(hash));
  assert.deepEqual(
    events.filter(([op]) => op === 'release'),
    [['release', 0, hash]],
  );
  assert.deepEqual(
    events.filter(([op]) => op === 'close'),
    [['close', 0]],
  );
  await call(b, 'seed', { metadata: m });
  assert.deepEqual(host.publicationSeeds.get(hash).owners, new Set([b]));
  await host.close();
});

test('a failed seed starter does not poison another publication of the same blob', async (t) => {
  const { host, call } = setup(),
    a = 'publication:1',
    b = 'publication:2',
    m = metadata('shared.bin'),
    hash = await metadataInfoHash(m);
  await call(a, 'create', { root: 'ab'.repeat(20) });
  await call(b, 'create', { root: 'cd'.repeat(20) });
  t.mock.method(crypto.subtle, 'digest', async () => Buffer.from(hash, 'hex'));
  host.sessions.get(a).seedPrepared = async () => {
    throw Error('seed failed');
  };
  await Promise.all([
    assert.rejects(call(a, 'seed', { metadata: m }), /seed failed/),
    call(b, 'seed', { metadata: m }),
  ]);
  assert.deepEqual(host.publicationSeeds.get(hash).owners, new Set([b]));
  await host.close();
});

test('cancelling a waiting publisher leaves the seed starter running', async (t) => {
  const { host, events, call } = setup(),
    a = 'publication:1',
    b = 'publication:2',
    m = metadata('shared.bin'),
    hash = await metadataInfoHash(m),
    started = Promise.withResolvers(),
    resume = Promise.withResolvers(),
    controller = new AbortController();
  await call(a, 'create', { root: 'ab'.repeat(20) });
  await call(b, 'create', { root: 'cd'.repeat(20) });
  host.sessions.get(a).seedPrepared = async () => {
    started.resolve();
    await resume.promise;
    return { infoHash: hash };
  };
  const first = call(a, 'seed', { metadata: m });
  await started.promise;
  t.mock.method(crypto.subtle, 'digest', async () => Buffer.from(hash, 'hex'));
  const waiting = host.execute('seed', { session: b, metadata: m }, controller.signal);
  await new Promise(setImmediate);
  controller.abort(Error('candidate stopped'));
  await assert.rejects(waiting, /candidate stopped/);
  await call(b, 'close');
  resume.resolve();
  await first;
  assert.deepEqual(host.publicationSeeds.get(hash).owners, new Set([a]));
  assert(!events.some(([op]) => op === 'release'));
  await call(a, 'close');
  assert.equal(events.filter(([op]) => op === 'release').length, 1);
  await host.close();
});

test('a late reference after candidate closure cannot retain an orphaned seed owner', async () => {
  const { host, call } = setup(),
    m = metadata('arbitrary.bin'),
    hash = await metadataInfoHash(m);
  await call('publication:1', 'create', { root: 'ab'.repeat(20) });
  await call('publication:1', 'seed', { metadata: m });
  await call('publication:2', 'create', { root: 'cd'.repeat(20) });
  let release;
  host.sessions.get('publication:2').referencePublication = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const pending = call('publication:2', 'reference', { metadata: m, infoHash: hash });
  await call('publication:2', 'close');
  release();
  await assert.rejects(pending, { code: 'CANCELLED' });
  assert.deepEqual([...host.publicationSeeds.get(hash).owners], ['publication:1']);
  await host.close();
});

test('same immutable root retains live replica reports for the new owner', async () => {
  const root = 'ab'.repeat(20),
    messages = [],
    transports = [];
  const host = new WindowTorrentPort(
    {
      start() {},
      close() {},
      postMessage(v) {
        messages.push(v);
      },
    },
    () => {
      const t = {
        async seedPrepared({ metadata }) {
          return { infoHash: await metadataInfoHash(metadata) };
        },
        async referencePublication() {},
        async releaseSeed() {},
        async close() {},
      };
      transports.push(t);
      return t;
    },
  );
  const call = (session, op, args = {}) =>
      host.execute(op, { session, ...args }, new AbortController().signal),
    m = metadata('immutable.bin');
  await call('publication:1', 'create', { root });
  await call('publication:1', 'seed', { metadata: m });
  await call('publication:2', 'create', { root });
  await call('publication:2', 'seed', { metadata: m });
  await call('publication:1', 'close');
  const tracker = transports[0].replicas;
  assert(!tracker.closed);
  assert.equal(transports[1].replicas, tracker);
  tracker.onChange({ complete: 1 });
  assert.deepEqual(messages.at(-1), {
    type: 'progress',
    session: 'publication:2',
    value: { replicas: { complete: 1 } },
  });
  await call('publication:2', 'close');
  assert(tracker.closed);
  await host.close();
});

test('a retained payload reports seeding failure to its new catalog owner', async () => {
  const messages = [],
    transports = [];
  const host = new WindowTorrentPort(
    {
      start() {},
      close() {},
      postMessage(v) {
        messages.push(v);
      },
    },
    (_sources, progress) => {
      const t = {
        progress,
        async seedPrepared({ metadata }) {
          return { infoHash: await metadataInfoHash(metadata) };
        },
        async referencePublication() {},
        async releaseSeed() {},
        async close() {},
      };
      transports.push(t);
      return t;
    },
  );
  const call = (session, op, args = {}) =>
      host.execute(op, { session, ...args }, new AbortController().signal),
    m = metadata('immutable.bin'),
    hash = await metadataInfoHash(m);
  await call('publication:1', 'create', { root: 'ab'.repeat(20) });
  await call('publication:1', 'seed', { metadata: m });
  await call('publication:2', 'create', { root: 'cd'.repeat(20) });
  await call('publication:2', 'reference', { metadata: m, infoHash: hash });
  await call('publication:1', 'close');
  const value = { infoHash: hash, error: { code: 'TRANSPORT_ERROR', message: 'fixture failure' } };
  transports[0].progress(value);
  assert.deepEqual(messages.at(-1), { type: 'progress', session: 'publication:2', value });
  await host.close();
});

for (const first of ['window', 'worker']) {
  test(
    'closing the ' + first + ' settles requests and only closes its session once',
    { timeout: 3000 },
    async () => {
      const channel = new MessageChannel(),
        worker = new TorrentPort(channel.port1);
      let stopped = 0;
      const opening = Promise.withResolvers(),
        pending = Promise.withResolvers();
      const host = new WindowTorrentPort(channel.port2, () => ({
        open() {
          opening.resolve();
          return pending.promise;
        },
        close() {
          stopped++;
          pending.resolve();
        },
      }));
      const args = { session: 'torrent:1' };
      try {
        await worker.call('create', args);
        const stalled = assert.rejects(worker.call('open', args), { code: 'CANCELLED' });
        await opening.promise;
        if (first === 'window') await Promise.all([host.close(), host.close()]);
        else worker.close();
        await stalled;
        while (!host.closed) await new Promise((r) => setImmediate(r));
        await host.close();
        assert.equal(stopped, 1);
        assert.equal(worker.pending.size, 0);
        assert.equal(host.requests.size, 0);
        await assert.rejects(worker.call('open', args), { code: 'TRANSPORT_ERROR' });
      } finally {
        worker.close();
        await host.close();
      }
    },
  );
}
