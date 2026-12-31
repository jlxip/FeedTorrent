import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import bencode from 'bencode';
import { PublicationReplicas } from '../../lib/client/replicas.js';
import { createPublisher } from '../../lib/client/publisher.js';
import { WindowTorrentPort } from '../../lib/client/port.js';
import { WindowTorrents } from '../../lib/client/transport.js';
import { metadataInfoHash } from '../../lib/client/protocol.js';

const root = 'ab'.repeat(20);
const fullReceipt = (id) =>
  bencode.encode({
    v: 1,
    root: Buffer.from(root, 'hex'),
    node: Buffer.alloc(32, id),
    parts: [
      { id: Buffer.from(root, 'hex'), size: 100, have: 100 },
      { id: Buffer.from('cd'.repeat(20), 'hex'), size: 100, have: 100 },
    ],
  });
class Wire extends EventEmitter {
  constructor() {
    super();
    this.bits = new Set();
    this.peerPieces = { get: (i) => this.bits.has(i) };
    this.lt_donthave = new EventEmitter();
  }
  use(Extension) {
    this[Extension.prototype.name] = new Extension(this);
  }
  extended(name, value) {
    this.request = { name, value };
  }
  count(n) {
    this.bits = new Set(Array.from({ length: n }, (_, i) => i));
    this.emit('bitfield');
  }
  identify(id, { client = 'FeedTorrent/0.0.7-alpha', scope = root, version = 1 } = {}) {
    this.ft_replica.onExtendedHandshake({ v: client, m: { ft_replica: 42 } });
    this.ft_replica.onMessage(
      bencode.encode({ v: version, root: Buffer.from(scope, 'hex'), node: Buffer.alloc(32, id) }),
    );
  }
}
async function publicationPort(t, { component } = {}) {
  const metadata = bencode.encode({
    info: { name: 'data', length: 1, 'piece length': 16384, pieces: Buffer.alloc(20) },
  });
  const payload = bencode.encode({
    info: { name: 'child', length: 1, 'piece length': 16384, pieces: Buffer.alloc(20) },
  });
  const revision = bencode.encode({
    info: { name: 'revision', length: 1, 'piece length': 16384, pieces: Buffer.alloc(20) },
  });
  const hash = await metadataInfoHash(metadata),
    revised = await metadataInfoHash(revision),
    child = await metadataInfoHash(payload),
    created = [],
    messages = [],
    a = 'publication:1',
    b = 'publication:2';
  const host = new WindowTorrentPort(
    { start() {}, close() {}, postMessage: (event) => messages.push(event) },
    (_, onProgress) => {
      const transport = new WindowTorrents({ storage: {}, onProgress });
      transport.initialize = async () => ({
        add(bytes) {
          const torrent = Object.assign(new EventEmitter(), {
            ready: true,
            done: true,
            infoHash: Buffer.from(bytes).equals(payload)
              ? child
              : Buffer.from(bytes).equals(revision)
                ? revised
                : hash,
            length: 1,
            pieceLength: 16384,
            pieces: [null],
            wires: [],
          });
          created.push(torrent);
          return torrent;
        },
      });
      return transport;
    },
  );
  t.after(() => host.close());
  const call = (session, op, args) => host.execute(op, { session, ...args });
  const seed = async (session) => {
    await call(session, 'create', { root: hash, kinds: component ? [child, hash] : [hash] });
    if (component) {
      const part = { kind: child, metadata: payload, infoHash: child };
      if (component === 'reference' && session === a) await call(session, 'reference', part);
      else await call(session, 'seed', { ...part, blob: new Blob(['b']) });
    }
    await call(session, 'seed', { kind: hash, metadata, blob: new Blob(['a']) });
  };
  await seed(a);
  const last = (id) =>
    messages.findLast((event) => event.session === id && event.value.replicas).value.replicas
      .complete;
  return {
    host,
    messages,
    created,
    seed,
    call,
    a,
    b,
    hash,
    child,
    metadata,
    last,
    payload,
    revision,
    revised,
  };
}

test('sharing an immutable root keeps its observed replicas until a receiver reports a loss', async (t) => {
  const { last, created, seed, call, a, b, hash } = await publicationPort(t);
  const wire = new Wire();
  created[0].emit('wire', wire);
  wire.identify(1, { scope: hash });
  wire.count(1);
  assert.equal(last(a), 1);
  await seed(b);
  assert.equal(last(a), 1);
  assert.equal(last(b), 1);
  await call(a, 'close');
  wire.count(0);
  assert.equal(last(b), 0);
});

for (const component of ['reference', 'reseed']) {
  test(`shared root observes loss on a second payload transport (${component})`, async (t) => {
    const { created, last, seed, call, a, b, hash, child } = await publicationPort(t, {
      component,
    });
    const wire = new Wire();
    created.at(-1).emit('wire', wire);
    wire.identify(1, { scope: hash });
    wire.ft_replica.onMessage(
      bencode.encode({
        v: 1,
        root: Buffer.from(hash, 'hex'),
        node: Buffer.alloc(32, 1),
        parts: [hash, child].map((id) => ({ id: Buffer.from(id, 'hex'), size: 1, have: 1 })),
      }),
    );
    wire.emit('close');
    assert.equal(last(a), 1);
    if (component === 'reseed') {
      created[0].emit('error', Error('child stopped'));
      created[0].emit('close');
      assert.equal(created[0].listenerCount('wire'), 0);
    }
    await seed(b);
    assert.equal(last(a), 1);
    assert.equal(last(b), 1);
    await call(a, 'close');
    const next = new Wire();
    assert.equal(created.at(-1).infoHash, child);
    created.at(-1).emit('wire', next);
    next.identify(1, { scope: hash });
    next.count(0);
    assert.equal(last(b), 0);
    next.count(1);
    assert.equal(last(b), 1);
  });
}

test('failure of the last retained seed releases its transport without another RPC', async (t) => {
  const { host, created, call, a, b, seed } = await publicationPort(t);
  const old = host.sessions.get(a);
  await seed(b);
  await call(a, 'close');
  assert(host.retired.has(old));
  created[0].emit('error', Error('discovery failed'));
  await new Promise((resolve) => setImmediate(resolve));
  assert(old.closed);
  assert(!host.retired.has(old));
});

test('a shared registry only accepts a repeated component with matching geometry', (t) => {
  const registry = new PublicationReplicas(root);
  t.after(() => registry.close());
  const part = { hash: root, length: 100, pieceLength: 10, count: 10 };
  registry.expect(part);
  registry.expect({ ...part });
  for (const delta of [{ length: 99 }, { pieceLength: 8 }, { count: 9 }])
    assert.throws(() => registry.expect({ ...part, ...delta }), /Inconsistent/);
  assert.throws(() => registry.expect({ ...part, hash: 'cd'.repeat(20) }), /Unexpected/);
});

test('a prepared part keeps its identity when the next job names it differently', async (t) => {
  const { created, call, b, hash, metadata, last } = await publicationPort(t);
  const wire = new Wire();
  created[0].emit('wire', wire);
  wire.identify(1, { scope: hash });
  wire.count(1);
  await call(b, 'create', { root: hash, kinds: ['custom'] });
  await call(b, 'seed', { kind: 'custom', metadata, blob: new Blob(['a']) });
  assert.equal(created.length, 1);
  assert.equal(last(b), 1);
});

test('a retained payload observes new wires in its next catalog without reusing identities', async (t) => {
  const { created, call, a, b, hash, child, payload, revision, revised, last } =
    await publicationPort(t, { component: 'seed' });
  const torrent = created[0];
  const old = new Wire();
  torrent.wires.push(old);
  torrent.emit('wire', old);
  old.identify(1, { scope: hash });
  old.count(1);
  const oldExtension = old.ft_replica;
  await call(b, 'create', { root: revised, kinds: [child, revised] });
  await call(b, 'seed', { kind: child, metadata: payload, blob: new Blob(['b']) });
  await call(b, 'seed', { kind: revised, metadata: revision, blob: new Blob(['c']) });
  assert.equal(created.length, 3);
  assert.equal(old.ft_replica, oldExtension);
  const catalog = new Wire();
  created[2].emit('wire', catalog);
  catalog.identify(1, { scope: revised });
  catalog.count(1);
  assert.equal(last(b), 0);
  await call(a, 'close');
  assert.equal(old.listenerCount('bitfield'), 0);
  const next = new Wire();
  torrent.emit('wire', next);
  assert(next.ft_replica);
  assert.equal(Buffer.from(next.extendedHandshake.ft_replica.root).toString('hex'), revised);
  next.identify(1, { scope: revised });
  next.count(1);
  assert.equal(last(b), 1);
  next.count(0);
  assert.equal(last(b), 0);
  await call(b, 'close');
  assert.equal(torrent.listenerCount('wire'), 0);
});

for (const timing of ['before', 'after']) {
  test(`closing a partial component unsubscribes with the peer handshake ${timing} close`, (t) => {
    const f = fixture(t),
      wire = f.wire('payload', null, 1);
    if (timing === 'before') wire.identify(1);
    f.registry.close();
    if (timing === 'after') wire.identify(1);
    assert.equal(wire.request.name, 'ft_replica');
    assert.deepEqual(wire.request.value, { v: 1, root: new Uint8Array(Buffer.from(root, 'hex')) });
    assert.equal(wire.extendedHandshake.ft_replica, undefined);
    assert.equal(f.registry.nodes.size, 0);
  });
}

test('a prepared catalog counts repeated payloads once while validating each part', async (t) => {
  const { host, created, revised, revision, child, payload, last, a, call } =
    await publicationPort(t);
  await call(a, 'close');
  const identity = { key: 'ab'.repeat(32), salt: '' };
  const { PublicationJob } = createPublisher({
    identity,
    storage: {},
    records: {
      async resolveRecord() {
        const wire = new Wire();
        created.at(-1).emit('wire', wire);
        wire.identify(1, { scope: revised });
        wire.ft_replica.onMessage(
          bencode.encode({
            v: 1,
            root: Buffer.from(revised, 'hex'),
            node: Buffer.alloc(32, 1),
            parts: [revised, child].map((id) => ({ id: Buffer.from(id, 'hex'), size: 1, have: 1 })),
          }),
        );
        assert.equal(last(job.session), 1);
        await job.stop();
      },
    },
  });
  const job = new PublicationJob({
    publicKey: identity.key,
    sources: { gateways: ['http://127.0.0.1'], trackers: ['ws://127.0.0.1'] },
    io: { call: host.execute.bind(host) },
  });
  const entry = { kind: 'data', infoHash: child, metadata: payload };
  await assert.rejects(
    job.start({
      infoHash: revised,
      parts: [
        entry,
        entry,
        { kind: 'again', metadata: payload, blob: new Blob(['b']) },
        { kind: 'root', metadata: revision, blob: new Blob(['c']) },
      ],
    }),
    { code: 'CANCELLED' },
  );
  assert.equal(created.length, 3);
});

test('a reference finishing after a replacement seed owns the torrent it observes', async (t) => {
  const { host, created, call, a, b, seed, hash, metadata } = await publicationPort(t);
  await call(b, 'create', { root: hash, kinds: [hash] });
  const transport = host.sessions.get(b);
  const verify = transport.referencePublication.bind(transport);
  const c = 'publication:3';
  transport.referencePublication = async (...args) => {
    await verify(...args);
    created[0].emit('error', Error('discovery failed'));
    created[0].emit('close');
    await seed(c);
  };
  await call(b, 'reference', { infoHash: hash, kind: hash, metadata });
  await call(a, 'close');
  await call(c, 'close');
  assert(host.publicationSeeds.get(hash)?.owners.has(b));
});

test('a late torrent failure cannot masquerade as a live seed on the next publish', async (t) => {
  const { messages, created, seed, a, b } = await publicationPort(t);
  created[0].emit('error', Error('discovery failed'));
  assert.equal(messages.at(-1).session, a);
  assert.equal(messages.at(-1).value.error.message, 'discovery failed');
  await seed(b);
  assert.equal(created.length, 2);
});

test('a reader failure for the same hash is reported only to that reader', async (t) => {
  const { host, messages, call, hash } = await publicationPort(t);
  const reader = 'torrent:1';
  await call(reader, 'create');
  const transport = host.sessions.get(reader);
  messages.length = 0;
  transport.failed(
    { infoHash: hash, readers: new Set(), pieceLength: 16384, size: 1, payloadOffset: 0 },
    Error('read failed'),
  );
  assert.deepEqual(
    messages.map((event) => event.session),
    [reader],
  );
  assert.equal(messages[0].value.error.message, 'read failed');
  assert(host.publicationSeeds.has(hash));
});

test('a seed failure during verification rejects the handover instead of returning a stale handle', async (t) => {
  const { host, created, call, b, hash, metadata } = await publicationPort(t);
  await call(b, 'create', { root: hash, kinds: [hash] });
  const transport = host.sessions.get(b);
  const verify = transport.referencePublication.bind(transport);
  transport.referencePublication = async (...args) => {
    await verify(...args);
    created[0].emit('error', Error('discovery failed'));
  };
  await assert.rejects(call(b, 'seed', { kind: hash, metadata, blob: new Blob(['a']) }), {
    code: 'TRANSPORT_ERROR',
  });
  assert(!host.publicationSeeds.has(hash));
});

function fixture(t, length = 100, pieceLength = 1) {
  const registry = new PublicationReplicas(root, () => {}, 2);
  t.after(() => registry.close());
  for (const kind of ['catalog', 'payload'])
    registry.add(
      Object.assign(new EventEmitter(), {
        infoHash: kind === 'catalog' ? root : 'cd'.repeat(20),
        length,
        pieceLength,
        pieces: new Array(Math.ceil(length / pieceLength)),
        wires: [],
      }),
    );
  const wire = (kind, id, n) => {
    const w = new Wire();
    registry.attach(kind === 'catalog' ? root : 'cd'.repeat(20), w);
    if (id !== null) w.identify(id);
    w.count(n);
    return w;
  };
  const node = (id, n) => [wire('catalog', id, n), wire('payload', id, n)];
  return { registry, wire, node, value: () => registry.snapshot() };
}
test('uses the largest partial receiver, then adds complete replicas', (t) => {
  const f = fixture(t);
  assert.equal(f.value().label, '0');
  const a = f.node(1, 30),
    b = f.node(2, 51);
  assert.equal(f.value().label, '0.51');
  b.forEach((w) => w.count(100));
  assert.equal(f.value().label, '1.30');
  a.forEach((w) => w.count(100));
  assert.equal(f.value().label, '2');
});
test('retains full copies on disconnect, excludes disconnected partial progress', (t) => {
  const f = fixture(t),
    a = f.node(1, 100),
    b = f.node(2, 51);
  assert.equal(f.value().label, '1.51');
  b.forEach((w) => w.emit('close'));
  assert.equal(f.value().label, '1');
  a.forEach((w) => w.emit('close'));
  assert.equal(f.value().label, '1');
});
test('reconnections and duplicate wires do not add copies; explicit loss revokes completion', (t) => {
  const f = fixture(t),
    a = f.node(1, 100);
  a.forEach((w) => w.emit('close'));
  f.node(1, 100);
  assert.equal(f.value().complete, 1);
  const duplicate = f.node(1, 100);
  assert.equal(f.value().complete, 1);
  duplicate[1].count(30);
  assert.equal(f.value().complete, 0);
  assert.equal(f.value().label, '0.65');
});
test('never combines different seedboxes or treats the catalog alone as a complete copy', (t) => {
  const f = fixture(t);
  f.wire('catalog', 1, 100);
  f.wire('payload', 2, 100);
  assert.equal(f.value().complete, 0);
  assert.equal(f.value().label, '0.50');
});
test('requires every declared component and measures the short last piece by bytes', (t) => {
  const f = fixture(t, 5, 4);
  f.wire('catalog', 1, 2);
  const disk = f.wire('payload', 1, 1);
  assert.equal(f.value().label, '0.90');
  assert.equal(f.value().complete, 0);
  disk.count(2);
  assert.equal(f.value().label, '1');
});
test('partial rounding cannot promote an incomplete receiver to a full copy', (t) => {
  const f = fixture(t, 10000, 1);
  f.node(1, 9999);
  assert.equal(f.value().label, '0.99');
  assert.equal(f.value().complete, 0);
});
test('distinguishes unsupported FeedTorrent from no receivers and excludes browsers', (t) => {
  const f = fixture(t),
    old = f.wire('payload', null, 51);
  old.emit('extended', 'handshake', { v: Buffer.from('FeedTorrent/old'), m: {} });
  assert.equal(f.value().label, '—');
  assert.equal(f.value().unavailable, 1);
  old.emit('close');
  assert.equal(f.value().label, '0');
  const browser = f.wire('payload', null, 100);
  browser.identify(3, { client: 'WebTorrent/3' });
  assert.equal(f.value().label, '0');
  assert.equal(f.value().unavailable, 0);
});
test('ignores malformed, wrong-version and wrong-publication replies', (t) => {
  const f = fixture(t),
    w = f.wire('payload', null, 100);
  w.identify(1, { version: 2 });
  assert.equal(f.registry.nodes.size, 0);
  w.identify(1, { scope: 'cd'.repeat(20) });
  assert.equal(f.registry.nodes.size, 0);
  w.ft_replica.onMessage(new Uint8Array(129));
  assert.equal(f.registry.nodes.size, 0);
  w.identify(1);
  assert.equal(f.registry.nodes.size, 1);
  assert.equal(f.value().complete, 0);
});
test('a fresh publication starts at zero; closing removes listeners and timers', (t) => {
  const f = fixture(t),
    w = f.node(1, 100)[0];
  f.registry.close();
  assert.equal(w.listenerCount('bitfield'), 0);
  const next = new PublicationReplicas('cd'.repeat(20));
  assert.equal(next.snapshot().label, '0');
  next.close();
});
test('accepts verified manifest progress received elsewhere, without combining machines', (t) => {
  const f = fixture(t),
    disk = f.wire('payload', 1, 51);
  const report = (catalog, diskBytes = 51) =>
    bencode.encode({
      v: 1,
      root: Buffer.from(root, 'hex'),
      node: Buffer.alloc(32, 1),
      parts: [
        { id: Buffer.from(root, 'hex'), size: 100, have: catalog },
        { id: Buffer.from('cd'.repeat(20), 'hex'), size: 100, have: diskBytes },
      ],
    });
  disk.ft_replica.onMessage(report(100));
  assert.equal(f.value().label, '0.75');
  disk.count(100);
  assert.equal(f.value().label, '1');
  disk.ft_replica.onMessage(report(100, 0));
  assert.equal(f.value().label, '1');
  disk.ft_replica.onMessage(report(0));
  assert.equal(f.value().complete, 0);
  disk.emit('close');
  assert.equal(f.value().label, '0');
});
test('rejects unrelated or mismatched manifest reports atomically', (t) => {
  const f = fixture(t),
    disk = f.wire('payload', 1, 100);
  const parts = [
    { id: Buffer.from(root, 'hex'), size: 101, have: 101 },
    { id: Buffer.from('cd'.repeat(20), 'hex'), size: 100, have: 100 },
  ];
  const send = () =>
    disk.ft_replica.onMessage(
      bencode.encode({ v: 1, root: Buffer.from(root, 'hex'), node: Buffer.alloc(32, 1), parts }),
    );
  send();
  assert.equal(f.value().complete, 0);
  parts[0].size = 100;
  parts[0].have = 100;
  parts[0].id = Buffer.alloc(20, 255);
  send();
  assert.equal(f.value().complete, 0);
});
test('an identity-only update preserves confirmation while measurements are unknown', (t) => {
  const f = fixture(t),
    wires = f.node(1, 100);
  for (const wire of wires) wire.identify(1);
  assert.equal(f.value().label, '1');
  assert(
    wires.every((wire) => wire.request.value.watch === 1),
    'identity alone must not release a connection before fresh measurements arrive',
  );
  wires.forEach((wire) => wire.ft_replica.onMessage(fullReceipt(1)));
  assert(
    wires.every((wire) => wire.request.value.watch === undefined),
    'fresh complete receipts release the status subscriptions',
  );
  wires.forEach((wire) => wire.emit('close'));
  assert.equal(f.value().label, '1');
});
test('a peer disabling its extension during departure cannot abort transfer progress', (t) => {
  const f = fixture(t),
    wires = f.node(1, 50);
  for (const wire of wires)
    wire.extended = () => {
      throw Error('Peer disabled extension');
    };
  assert.doesNotThrow(() => wires.forEach((wire) => wire.count(100)));
  assert.doesNotThrow(() => wires.forEach((wire) => wire.ft_replica.onMessage(fullReceipt(1))));
  assert.equal(f.value().label, '1');
});
test('a historical receipt does not hide fresh loss on a restarted connection', (t) => {
  const f = fixture(t);
  f.node(1, 100).forEach((w) => w.emit('close'));
  const reconnect = new Wire();
  f.registry.attach('cd'.repeat(20), reconnect);
  reconnect.identify(1);
  assert.equal(f.value().label, '1');
  assert.equal(reconnect.request.value.watch, 1);
  reconnect.count(20);
  assert.equal(f.value().complete, 0);
});

test('a four-component publication requires state and profile on the same receiver', (t) => {
  let value;
  const registry = new PublicationReplicas(root, (v) => (value = v), 4);
  t.after(() => registry.close());
  const hashes = {
    payload: 'cd'.repeat(20),
    state: 'ef'.repeat(20),
    profile: '01'.repeat(20),
    catalog: root,
  };
  for (const kind of ['payload', 'state', 'profile'])
    registry.expect({ hash: hashes[kind], length: 100, pieceLength: 1, count: 100 });
  const torrent = new EventEmitter();
  Object.assign(torrent, {
    infoHash: root,
    length: 100,
    pieceLength: 1,
    pieces: Array(100),
    wires: [],
  });
  registry.add(torrent);
  const wire = new Wire();
  registry.attach(root, wire);
  wire.identify(1);
  wire.count(100);
  const send = (state) =>
    wire.ft_replica.onMessage(
      bencode.encode({
        v: 1,
        root: Buffer.from(root, 'hex'),
        node: Buffer.alloc(32, 1),
        parts: Object.entries(hashes).map(([kind, id]) => ({
          id: Buffer.from(id, 'hex'),
          size: 100,
          have: kind === 'state' ? state : 100,
        })),
      }),
    );
  send(0);
  assert.equal(registry.snapshot().complete, 0);
  assert.equal(registry.snapshot().label, '0.75');
  send(100);
  assert.equal(registry.snapshot().complete, 1);
  wire.emit('close');
  assert.equal(registry.snapshot().complete, 1);
});
