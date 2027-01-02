import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createPrivateKey, createPublicKey, sign, verify, createHash } from 'node:crypto';
import bencode from 'bencode';
import {
  publicationIdentity,
  verifyRecord,
  verifyMutable,
  bdecode,
  compareRecords,
  verifyMetadata,
  verifyCatalogItem,
  metadataInfoHash,
  verifyCatalogSource,
} from '../../lib/client/protocol.js';
import { createClient, createPublisher, createRecords } from '../../lib/client/worker.js';
import { WindowTorrents } from '../../lib/client/transport.js';
const privateKey = createPrivateKey({
  key: Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.alloc(32, 87),
  ]),
  format: 'der',
  type: 'pkcs8',
});
const publicKey = createPublicKey(privateKey),
  key = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const verifier = (key, payload, signature) =>
  verify(
    null,
    payload,
    createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key]),
      format: 'der',
      type: 'spki',
    }),
    signature,
  );
function record(sequence, salt = '', hash = 'ab'.repeat(20)) {
  return signedValue(sequence, salt, Buffer.from(bencode.encode({ ih: Buffer.from(hash, 'hex') })));
}
function signedValue(sequence, salt, value) {
  const s = Buffer.from(salt, 'hex');
  const payload = Buffer.concat([
    ...(s.length ? [Buffer.from('4:salt' + s.length + ':'), s] : []),
    Buffer.from('3:seqi' + sequence + 'e1:v'),
    value,
  ]);
  return {
    key,
    salt,
    sequence,
    signature: sign(null, payload, privateKey).toString('hex'),
    value: value.toString('hex'),
  };
}
function torrent(name, bytes, extra = {}) {
  const info = {
    name,
    length: bytes.length,
    'piece length': 16384,
    pieces: createHash('sha1').update(bytes).digest(),
    ...extra,
  };
  return Buffer.from(bencode.encode({ info }));
}
test('BEP44 signs exact i64 sequences with empty and binary salts', () => {
  for (const salt of ['', '00ff0319', 'ff'.repeat(64)]) {
    const identity = publicationIdentity({ key, salt }),
      v = record('9007199254740993', salt);
    assert.equal(verifyRecord(v, identity, verifier).sequence, '9007199254740993');
    assert.throws(() => verifyRecord({ ...v, sequence: '9007199254740992' }, identity, verifier), {
      code: 'INVALID_PUBLICATION',
    });
    assert.throws(() => verifyRecord(v, { key, salt: salt + '00' }, verifier), {
      code: 'INVALID_PUBLICATION',
    });
  }
  assert.throws(() => publicationIdentity({ key, salt: 'ff'.repeat(65) }), {
    code: 'INVALID_PUBLICATION',
  });
  assert.throws(() => verifyRecord(record('9223372036854775808'), { key, salt: '' }, verifier), {
    code: 'INVALID_PUBLICATION',
  });
});
test('BEP44 values have a separate depth limit and byte keys', () => {
  const identity = { key, salt: '00ff' },
    hash = Buffer.alloc(20, 0xab);
  const signed = (...parts) =>
    signedValue('9', identity.salt, Buffer.concat(parts.map((p) => Buffer.from(p))));
  const lists = (n) => 'l'.repeat(n) + 'i0e' + 'e'.repeat(n);
  const binary = signed('d2:ih20:', hash, '1:', [255], lists(63), 'e');
  assert.equal(verifyRecord(binary, identity, verifier).infoHash, hash.toString('hex'));
  assert.throws(() => bdecode(Buffer.from(lists(18))));
  const empty = signed(lists(64));
  assert.equal(verifyMutable(empty, identity, verifier).infoHash, null);
  assert.throws(() => verifyRecord(empty, identity, verifier), { code: 'INVALID_PUBLICATION' });
  const other = signed('d5:', [239, 187, 191], 'ih20:', hash, 'e');
  assert.equal(verifyMutable(other, identity, verifier).infoHash, null);
  for (const invalid of [
    signed(lists(65)),
    signed('i', [239, 187, 191], '1e'),
    signed('d1:', [255], '0:2:ih20:', hash, 'e'),
  ])
    assert.throws(() => verifyMutable(invalid, identity, verifier), {
      code: 'INVALID_PUBLICATION',
    });
});
test('client conflict proofs only expose signed torrent pointers', () => {
  const identity = publicationIdentity({ key, salt: '' });
  const records = createRecords({ storage: {}, identity, verify: verifier });
  const a = record('9'),
    b = record('9', '', 'ef'.repeat(20)),
    other = signedValue('9', '', Buffer.from('3:bad'));
  const disputed = (conflictProof) => records.rowState({ ...a, conflictProof });
  assert.deepEqual(
    disputed([a, b]).proof.map((r) => r.infoHash.toUpperCase()),
    ['AB'.repeat(20), 'EF'.repeat(20)],
  );
  for (const proof of [
    [a, other],
    [other, a],
  ]) {
    const state = disputed(proof);
    assert.equal(state.blocked, true);
    assert.equal(state.record.infoHash, 'ab'.repeat(20));
    assert.equal(state.proof, null);
  }
  assert.throws(() => disputed([a, { ...other, signature: '00'.repeat(64) }]));
  const later = record('10');
  const previousMixedProof = [a, other];
  const saved = records.rowState({ ...later, previousMixedProof });
  assert.equal(saved.blocked, false);
  assert.equal(saved.proof, null);
  assert.throws(() => records.rowState({ ...a, previousMixedProof }));
  assert.throws(() =>
    records.rowState({
      ...later,
      previousMixedProof: [a, { ...other, signature: '00'.repeat(64) }],
    }),
  );
  assert.throws(() => records.rowState({ ...later, conflictProof: [a, b], previousMixedProof }));
  assert.equal(
    records.rowState({ ...a, unreadable: signedValue('10', '', Buffer.from('3:bad')) }).blocked,
    false,
  );
});

test('authenticated records reject regressions and equal-sequence forks', () => {
  const identity = { key, salt: '00ff' },
    a = verifyRecord(record('9', identity.salt), identity, verifier),
    b = verifyRecord(record('10', identity.salt), identity, verifier);
  assert.equal(compareRecords(a, b), true);
  assert.equal(compareRecords(b, b), false);
  assert.throws(() => compareRecords(b, a), { code: 'PUBLICATION_CONFLICT' });
  assert.throws(
    () =>
      compareRecords(
        b,
        verifyRecord(record('10', identity.salt, 'cd'.repeat(20)), identity, verifier),
      ),
    { code: 'PUBLICATION_CONFLICT' },
  );
});
test('generic metadata accepts arbitrary payload names and rejects unsafe or private metainfo', async () => {
  const bytes = Buffer.from('independent arbitrary bytes'),
    meta = torrent('example.data', bytes),
    hash = await metadataInfoHash(meta);
  const value = await verifyMetadata(meta, hash);
  assert.equal(value.files[0].filename, 'example.data');
  assert.equal(value.size, bytes.length);
  for (const name of ['../escape', '.', 'bad\u0000name']) {
    const bad = torrent(name, bytes);
    await assert.rejects(verifyMetadata(bad, await metadataInfoHash(bad)), {
      code: 'INVALID_PUBLICATION',
    });
  }
  const bad = torrent('private.data', bytes, { private: 1 });
  await assert.rejects(verifyMetadata(bad, await metadataInfoHash(bad)), {
    code: 'INVALID_PUBLICATION',
  });
  await assert.rejects(verifyMetadata(meta, '00'.repeat(20)), { code: 'INVALID_PUBLICATION' });
  const item = { length: meta.length, sha1: createHash('sha1').update(meta).digest('hex') };
  assert.equal((await verifyCatalogItem(meta, item)).infoHash, hash);
  await assert.rejects(verifyCatalogItem(meta, { ...item, sha1: '00'.repeat(20) }), {
    code: 'INVALID_PUBLICATION',
  });
});
test('torrent names preserve an initial U+FEFF in every path component', async () => {
  const name = '\uFEFFsample.bin',
    single = torrent(name, Buffer.from('a')),
    meta = await verifyMetadata(single, await metadataInfoHash(single));
  assert.equal(meta.filename, name);
  assert.deepEqual(meta.files[0].path, [name]);
});

test('a leading U+FEFF distinguishes otherwise identical torrent paths', async () => {
  const paths = [
      ['dir', 'sample.bin'],
      ['dir', '\uFEFFsample.bin'],
    ],
    multi = bencode.encode({
      info: {
        name: 'folder',
        files: paths.map((path) => ({ length: 1, path })),
        'piece length': 16384,
        pieces: createHash('sha1').update('ab').digest(),
      },
    });
  const meta = await verifyMetadata(multi, await metadataInfoHash(multi));
  assert.deepEqual(
    meta.files.map((file) => file.path),
    paths,
  );
});

test('preparing the last piece or metainfo honors cancellation and client close', async () => {
  const bytes = Buffer.from('a');
  for (const source of [{ data: new Blob([bytes]) }, { metadata: torrent('a', bytes) }]) {
    const client = await createClient({
      identity: { key, salt: '' },
      io: { call: () => assert.fail('Unexpected transport') },
      storage: {},
      protocol: { verify: verifier, call: () => assert.fail('Building after cancellation') },
    });
    const entries = [{ path: ['a.torrent'], ...source }];
    const controller = new AbortController();
    const first = client.prepare({ entries, signal: controller.signal });
    controller.abort(Error('Caller stopped'));
    await assert.rejects(first, (error) => error === controller.signal.reason);

    const second = client.prepare({ entries });
    const closing = client.close();
    await assert.rejects(second, { code: 'CANCELLED' });
    await closing;
  }
});

test('independent range handles preserve cancellation, exact bounds and other readers', async () => {
  const bytes = Buffer.from('independent range content'),
    meta = torrent('sample.bin', bytes),
    hash = await metadataInfoHash(meta),
    prefetched = [],
    sessions = new Set();
  const io = {
    async call(op, args, signal) {
      if (signal?.aborted) throw signal.reason;
      if (op === 'create') {
        sessions.add(args.session);
        return;
      }
      if (op === 'close') {
        sessions.delete(args.session);
        return;
      }
      if (!sessions.has(args.session)) throw Error('Closed session');
      if (op === 'metadata') return meta;
      if (op === 'read')
        return new Promise((resolve, reject) => {
          const abort = () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            timer = setTimeout(() => {
              signal?.removeEventListener('abort', abort);
              resolve(new Uint8Array(bytes.subarray(args.offset, args.offset + args.length)));
            }, 5);
          signal?.addEventListener('abort', abort, { once: true });
        });
      if (op === 'prefetch') prefetched.push(args.ranges);
    },
    close() {
      throw Error('Shared transport must not be closed');
    },
  };
  const client = await createClient({
    io,
    sources: { trackers: [] },
    protocol: {
      verify: verifier,
      call() {
        throw Error('No application runtime needed');
      },
    },
  });
  const a = await client.openPublication({ infoHash: hash }),
    b = await client.openPublication({ infoHash: hash });
  const entry = (await a.entries())[0];
  assert.equal(entry.id, 'sample.bin');
  assert.equal(
    Buffer.from(await a.readRange(entry.id, { offset: 3, length: 7 })).toString(),
    bytes.subarray(3, 10).toString(),
  );
  await assert.rejects(a.readRange(entry.id, { offset: bytes.length, length: 1 }), {
    code: 'INVALID_RANGE',
  });
  const ranges = [
    { offset: 3, length: 7 },
    { offset: entry.size, length: 0 },
  ];
  await a.prefetch(entry.id, ranges);
  assert.deepEqual(prefetched, [ranges]);
  for (const invalid of [[null], Array(1), [{ offset: entry.size, length: 1 }]]) {
    await assert.rejects(a.prefetch(entry.id, invalid), { code: 'INVALID_RANGE' });
  }
  assert.equal(prefetched.length, 1);
  const controller = new AbortController(),
    reason = Object.assign(Error('caller cancelled'), { code: 'CANCELLED' });
  const pending = a.readRange(entry.id, { offset: 0, length: 1, signal: controller.signal });
  controller.abort(reason);
  await assert.rejects(pending, { code: 'CANCELLED' });
  await a.close();
  assert.equal(sessions.size, 1);
  assert.deepEqual(
    Buffer.from(await b.readRange(entry.id, { offset: 0, length: bytes.length })),
    bytes,
  );
  await client.close();
  assert.equal(sessions.size, 0);
  await assert.rejects(b.readRange(entry.id, { offset: 0, length: 1 }), { code: 'CANCELLED' });
});

test('Window prefetch accepts legacy pairs and skips empty ranges without selecting pieces', async () => {
  const transport = new WindowTorrents({ storage: {} });
  const selected = [];
  const pieceLength = 16384;
  const hash = 'ab'.repeat(20);
  transport.entries.set(hash, {
    pieceLength,
    pieces: 2,
    payloadOffset: 0,
    size: 2 * pieceLength,
    torrent: {
      bitfield: { get: () => true },
      resume() {},
      select(first, last) {
        selected.push([first, last]);
      },
      deselect() {},
    },
  });
  await transport.prefetch(hash, [
    [pieceLength - 1, 2],
    { offset: pieceLength, length: 1 },
    { offset: 2 * pieceLength, length: 0 },
  ]);
  assert.deepEqual(selected, [
    [0, 1],
    [1, 1],
  ]);
  await assert.rejects(transport.prefetch(hash, [[0, 0]]), { code: 'INVALID_RANGE' });
});

test('Window applies background changes deferred by startup prefetch', async () => {
  const transport = new WindowTorrents({ storage: {} });
  const calls = [];
  const infoHash = 'ab'.repeat(20);
  const pieceLength = 16384;
  const bits = new Uint8Array(1);
  let check;
  const torrent = Object.assign(new EventEmitter(), {
    bitfield: { buffer: bits, get: (i) => !!(bits[0] & (128 >> i)) },
    _verifyPiece(i, done) {
      check.resolve(() => {
        bits[0] |= 128 >> i;
        done(null, true);
      });
    },
    resume() {},
    pause() {},
    select: (first, last) => calls.push(['select', first, last]),
    deselect: (first, last) => calls.push(['deselect', first, last]),
  });
  transport.entries.set(infoHash, {
    infoHash,
    pieceLength,
    pieces: 2,
    payloadOffset: 0,
    size: 2 * pieceLength,
    readers: new Set(),
    rescanned: true,
    torrent,
  });
  const start = () => transport.prefetchStartup({ infoHash, ranges: [[0, 1]] });
  for (const enabled of [true, false]) {
    bits[0] = 0;
    check = Promise.withResolvers();
    const startup = start();
    const finish = await check.promise;
    transport.setBackground(infoHash, enabled);
    assert.deepEqual(calls, []);
    finish();
    assert.deepEqual(await startup, { completed: pieceLength, total: pieceLength });
    assert.deepEqual(calls.splice(0), [[enabled ? 'select' : 'deselect', 0, 1]]);
  }
  // Starting again after a pause must not reselect the whole torrent.
  bits[0] = 0;
  check = Promise.withResolvers();
  const startup = start();
  const finish = await check.promise;
  transport.setBackground(infoHash, true);
  transport.cancel();
  finish();
  await assert.rejects(startup, { code: 'CANCELLED' });
  calls.length = 0;
  await start();
  assert.deepEqual(calls, []);
});

test('catalog child checksums use authenticated item descriptors and preserve nested metadata', async () => {
  const bytes = Buffer.from('generic payload'),
    child = torrent('arbitrary.bin', bytes),
    childHash = await metadataInfoHash(child),
    note = Buffer.from('metadata content');
  const payload = Buffer.concat([child, note, Buffer.alloc(16384 - child.length - note.length)]);
  const root = Buffer.from(
    bencode.encode({
      info: {
        name: 'publication',
        'piece length': 16384,
        pieces: createHash('sha1').update(payload).digest(),
        bep49: {},
        files: [
          {
            path: ['arbitrary.torrent'],
            length: child.length,
            sha1: createHash('sha1').update(child).digest(),
          },
          { path: ['meta', 'readme.txt'], length: note.length },
          {
            path: ['.pad', 'tail'],
            length: payload.length - child.length - note.length,
            attr: 'p',
          },
        ],
      },
    }),
  );
  const rootHash = await metadataInfoHash(root),
    prefetched = [],
    io = {
      async call(op, args) {
        if (op === 'prefetch') prefetched.push([args.infoHash, args.ranges]);
        if (op === 'metadata') return args.infoHash === rootHash ? root : child;
        if (op === 'read')
          return new Uint8Array(
            (args.infoHash === rootHash ? payload : bytes).subarray(
              args.offset,
              args.offset + args.length,
            ),
          );
      },
      close() {},
    };
  const client = await createClient({
    io,
    sources: { trackers: [] },
    protocol: {
      verify: verifier,
      call() {
        throw Error('No application runtime');
      },
    },
  });
  const snapshot = await client.openPublication({ infoHash: rootHash }),
    files = await snapshot.entries();
  assert.deepEqual(
    files.map((f) => f.id),
    ['arbitrary.torrent/arbitrary.bin', 'meta/readme.txt'],
  );
  assert.equal(files[0].infoHash, childHash);
  assert.deepEqual(
    Buffer.from(await snapshot.readRange(files[0].id, { offset: 0, length: bytes.length })),
    bytes,
  );
  assert.deepEqual(
    Buffer.from(await snapshot.readRange(files[1].id, { offset: 0, length: note.length })),
    note,
  );
  await snapshot.prefetch(files[1].id, [{ offset: 1, length: 3 }]);
  assert.deepEqual(prefetched, [[rootHash, [{ offset: child.length + 1, length: 3 }]]]);
  await client.close();
});

test('concurrent catalog readers share metadata, cancel independently and charge each hash once', async () => {
  const child = torrent('a.bin', Buffer.from('x'));
  const hashOf = (bytes) => createHash('sha1').update(bytes).digest();
  const root = Buffer.from(
    bencode.encode({
      info: {
        name: 'root',
        'piece length': 16384,
        pieces: hashOf(child),
        bep49: {},
        files: [{ path: ['a.torrent'], length: child.length, sha1: hashOf(child) }],
      },
    }),
  );
  const hash = await metadataInfoHash(root);
  let reads = 0,
    metadata = 0,
    release,
    started;
  const gate = new Promise((resolve) => {
      release = resolve;
    }),
    reading = new Promise((resolve) => {
      started = resolve;
    });
  const io = {
    async call(op, args, signal) {
      if (op === 'metadata') {
        if (args.infoHash === hash) return root;
        metadata++;
        return child;
      }
      if (op === 'read') {
        reads++;
        started();
        await gate;
        signal.throwIfAborted();
        return child;
      }
    },
  };
  const client = await createClient({
    io,
    sources: { trackers: [] },
    protocol: { verify: verifier },
  });
  try {
    const snapshot = await client.openPublication({ infoHash: hash });
    const controller = new AbortController();
    const first = snapshot.entries({ signal: controller.signal });
    await reading;
    const second = snapshot.entries(),
      third = snapshot.entries();
    controller.abort();
    await assert.rejects(first, { name: 'AbortError' });
    release();
    const [a, b] = await Promise.all([second, third]);
    assert.equal(a, b);
    assert.equal(a[0].id, 'a.torrent/a.bin');
    assert.equal(reads, 1);
    assert.equal(metadata, 1);
    assert.equal(snapshot.metadataBytes, root.length + child.length);
    assert.equal(snapshot.pending.size, 0);
  } finally {
    release();
    await client.close();
  }
});

test('the last canceled catalog reader stops transport and an immediate retry starts fresh', async () => {
  const child = torrent('a.bin', Buffer.from('x'));
  const digest = createHash('sha1').update(child).digest();
  const root = Buffer.from(
    bencode.encode({
      info: {
        name: 'root',
        'piece length': 16384,
        pieces: digest,
        bep49: {},
        files: [{ path: ['a.torrent'], length: child.length, sha1: digest }],
      },
    }),
  );
  const hash = await metadataInfoHash(root);
  let started,
    reads = 0,
    stops = 0;
  const active = new Promise((resolve) => {
    started = resolve;
  });
  const io = {
    async call(op, args, signal) {
      if (op === 'metadata') return args.infoHash === hash ? root : child;
      if (op === 'read' && ++reads === 1) {
        started();
        return new Promise((_, reject) =>
          signal.addEventListener(
            'abort',
            () => {
              stops++;
              reject(signal.reason);
            },
            { once: true },
          ),
        );
      }
      if (op === 'read') return child;
    },
  };
  const client = await createClient({
    io,
    sources: { trackers: [] },
    protocol: { verify: verifier },
  });
  try {
    const snapshot = await client.openPublication({ infoHash: hash });
    const a = new AbortController(),
      b = new AbortController();
    const first = assert.rejects(snapshot.entries({ signal: a.signal }), { name: 'AbortError' });
    const second = assert.rejects(snapshot.entries({ signal: b.signal }), { name: 'AbortError' });
    await active;
    a.abort();
    assert.equal(stops, 0);
    b.abort();
    assert.equal(stops, 1);
    const retry = snapshot.entries();
    await Promise.all([first, second]);
    assert.equal((await retry)[0].id, 'a.torrent/a.bin');
    assert.equal(reads, 2);
    assert.equal(snapshot.metadataBytes, root.length + child.length);
    assert.equal(snapshot.pending.size, 0);
  } finally {
    await client.close();
  }
});

test('BEP46 catalog sources accept canonical omitted empty salt and reject duplicate identities', () => {
  verifyCatalogSource('magnet:?xs=urn:btpk:' + key, { key, salt: '' });
  verifyCatalogSource('magnet:?xs=urn:btpk:' + key + '&s=', { key, salt: '' });
  verifyCatalogSource('magnet:?xs=urn:btpk:' + key.toUpperCase() + '&s=00FF', {
    key,
    salt: '00ff',
  });
  assert.throws(
    () => verifyCatalogSource('magnet:?xs=urn:btpk:' + key + '&s=00&s=00', { key, salt: '00' }),
    { code: 'INVALID_PUBLICATION' },
  );
  assert.throws(() => verifyCatalogSource('magnet:?xs=urn:btpk:' + key, { key, salt: '00' }), {
    code: 'INVALID_PUBLICATION',
  });
});

test('large catalog metainfo is fetched through bounded exact range calls', async () => {
  const count = 52429,
    pieceLength = 262144,
    child = Buffer.from(
      bencode.encode({
        info: {
          name: 'huge.bin',
          length: count * pieceLength,
          'piece length': pieceLength,
          pieces: Buffer.alloc(count * 20),
        },
      }),
    ),
    childHash = await metadataInfoHash(child);
  assert(child.length > 1024 * 1024);
  const padding = (16384 - (child.length % 16384)) % 16384,
    payload = Buffer.concat([child, Buffer.alloc(padding)]),
    pieces = [];
  for (let offset = 0; offset < payload.length; offset += 16384)
    pieces.push(
      createHash('sha1')
        .update(payload.subarray(offset, offset + 16384))
        .digest(),
    );
  const root = Buffer.from(
    bencode.encode({
      info: {
        name: 'publication',
        'piece length': 16384,
        pieces: Buffer.concat(pieces),
        bep49: {},
        files: [
          {
            path: ['huge.torrent'],
            length: child.length,
            sha1: createHash('sha1').update(child).digest(),
          },
          { path: ['.pad', 'tail'], length: padding, attr: 'p' },
        ],
      },
    }),
  );
  const hash = await metadataInfoHash(root),
    reads = [],
    io = {
      async call(op, args) {
        if (op === 'metadata') return args.infoHash === hash ? root : child;
        if (op === 'read') {
          reads.push(args);
          assert(args.length <= 1024 * 1024);
          return new Uint8Array(payload.subarray(args.offset, args.offset + args.length));
        }
      },
      close() {},
    };
  const client = await createClient({
      io,
      sources: { trackers: [] },
      protocol: {
        verify: verifier,
        call() {
          throw Error('No application runtime');
        },
      },
    }),
    snapshot = await client.openPublication({ infoHash: hash }),
    files = await snapshot.entries();
  assert.equal(files[0].infoHash, childHash);
  assert.equal(reads.length, 2);
  assert.equal(
    reads.reduce((sum, r) => sum + r.length, 0),
    child.length,
  );
  await assert.rejects(snapshot.readRange(files[0].id, { offset: 0, length: 1024 * 1024 + 1 }), {
    code: 'INVALID_RANGE',
  });
  await client.close();
});

test('reading publication status from its observer does not send another notification', async () => {
  const { PublicationJob } = createPublisher({
    storage: {},
    identity: { key, salt: '' },
    records: {},
  });
  const updates = [];
  const job = new PublicationJob({
    publicKey: key,
    sources: { trackers: ['ws://127.0.0.1'] },
    io: { async call() {} },
    onStatus(status) {
      updates.push(status);
      assert.ok(updates.length <= 3, 'Unexpected recursive notification');
      assert.deepEqual(job.current(), status);
    },
  });
  const replicas = { complete: 1, fraction: 0, connected: 2, unavailable: 0, label: '1' };
  assert.equal(job.current().state, 'idle');
  assert.equal(job.target, '');
  assert.equal(updates.length, 0);
  job.replication(replicas);
  assert.deepEqual(job.current().replicas, replicas);
  job.seedingError({ code: 'OFFLINE', message: 'Disconnected' });
  assert.equal(job.current().seedError.code, 'OFFLINE');
  await job.stop();
  assert.equal(job.current().state, 'stopped');
  assert.equal(updates.length, 3);
  assert.equal(updates[0].active, true);
  assert.equal(updates[2].active, false);
});

test('stopping during a lookup prevents a late signing request', async () => {
  const calls = [];
  const { PublicationJob } = createPublisher({
    storage: {
      async openDatabase() {
        throw Error('Unexpected signing transaction');
      },
    },
    identity: { key, salt: '' },
    records: {
      async resolveRecord() {
        await job.stop();
        return null;
      },
    },
  });
  const job = new PublicationJob({
    publicKey: key,
    sources: { trackers: ['ws://127.0.0.1'] },
    io: {
      async call(name) {
        calls.push(name);
      },
    },
  });
  const snapshot = { infoHash: 'ab'.repeat(20), parts: [] };
  await assert.rejects(job.start(snapshot), { code: 'CANCELLED' });
  await assert.rejects(job.start(snapshot), { code: 'CANCELLED' });
  assert.deepEqual(calls, ['create', 'close']);
  assert.equal(job.current().state, 'stopped');
});

// These jobs inject a signed record directly. Model the pre-send read of
// two empty stores without introducing storage delays into the observer.
function emptyPublicationStorage() {
  return {
    recordKey: (key) => key,
    async openDatabase() {
      return {
        close() {},
        transaction() {
          const requests = [];
          const tx = {
            objectStore: () => ({
              get() {
                const request = {};
                requests.push(request);
                return request;
              },
            }),
          };
          queueMicrotask(() => {
            for (const request of requests) request.onsuccess?.();
            tx.oncomplete();
          });
          return tx;
        },
      };
    },
  };
}

function writer(put) {
  return {
    async call(op, args) {
      if (op === 'dhtWriters') return ['a', 'b'];
      if (op === 'dhtPut') return put(args.provider);
    },
  };
}

test('a bridge conflict prevents fallback and requires a fresh lookup', async () => {
  const target = 'ab'.repeat(20);
  let conflict = true;
  const events = [];
  const io = writer((provider) => {
    events.push(provider);
    if (conflict) {
      conflict = false;
      throw Object.assign(Error('conflict'), { conflict: true });
    }
    return { target, acknowledged_nodes: 1 };
  });
  const { PublicationJob } = createPublisher({
    storage: emptyPublicationStorage(),
    identity: { key, salt: '' },
    records: {
      async observeRecord() {},
      async resolveRecord(_, options) {
        if (options.confirm) {
          assert.deepEqual(options.exclude, ['a']);
          return options.confirm;
        }
        events.push('lookup');
        return null;
      },
    },
  });
  const job = new PublicationJob({
    publicKey: key,
    sources: {
      trackers: ['ws://127.0.0.1'],
    },
    io,
  });
  job.target = target;
  job.record = record('7');
  try {
    const blocked = await job.announce();
    assert.deepEqual(events, ['lookup', 'a']);
    assert.equal(blocked.error.code, 'BRIDGE_CONFLICT');
    assert.equal((await job.announce()).state, 'seeding');
    assert.deepEqual(events, ['lookup', 'a', 'lookup', 'a']);
  } finally {
    await job.stop();
  }
});
test('stopping a publication is final even when storage completes late', async (t) => {
  const target = 'ab'.repeat(20);
  let sent = 0;
  const io = writer(async () => {
    sent++;
    return { target, acknowledged_nodes: 1 };
  });
  for (const mode of ['success', 'failure', 'stop from observer']) {
    const seen = Promise.withResolvers(),
      release = Promise.withResolvers();
    const { PublicationJob } = createPublisher({
      storage: emptyPublicationStorage(),
      identity: { key, salt: '' },
      records: {
        async observeRecord() {
          seen.resolve();
          await release.promise;
          if (mode === 'failure') throw Error('Storage unavailable');
        },
      },
    });
    const updates = [];
    const job = new PublicationJob({
      publicKey: key,
      sources: { trackers: ['ws://127.0.0.1'] },
      io,
      onStatus({ state }) {
        updates.push(state);
        if (mode === 'stop from observer' && state === 'announcing') void job.stop();
      },
    });
    job.target = target;
    job.record = { sequence: '1', signature: '00', value: '00' };
    const flight = job.announce(undefined, false);
    await Promise.race([seen.promise, flight]);
    await job.stop();
    release.resolve();
    assert.equal((await flight).state, 'stopped');
    assert.equal((await job.announce()).state, 'stopped');
    assert.deepEqual(updates, ['announcing', 'stopped']);
  }
  assert.equal(sent, 2);
});

test('a status observer joins an announcement in progress instead of starting another', async (t) => {
  const target = 'ab'.repeat(20);
  let reads = 0,
    puts = 0,
    nested;
  const gate = Promise.withResolvers();
  const { PublicationJob } = createPublisher({
    storage: emptyPublicationStorage(),
    identity: { key, salt: '' },
    records: {
      async observeRecord() {},
      async resolveRecord(_, options) {
        if (options.confirm) return options.confirm;
        reads++;
        await gate.promise;
        return null;
      },
    },
  });
  const io = writer(async () => {
    puts++;
    return { target, acknowledged_nodes: 1 };
  });
  let reenter = true;
  const job = new PublicationJob({
    publicKey: key,
    sources: { trackers: ['ws://127.0.0.1'] },
    io,
    onStatus({ state }) {
      if (state === 'announcing' && reenter) {
        reenter = false;
        nested = job.announce();
      }
    },
  });
  job.target = target;
  job.record = { sequence: '1', signature: '00', value: '00' };
  try {
    const first = job.announce();
    gate.resolve();
    await first;
    await nested;
    assert.equal(reads, 1);
    assert.equal(puts, 1);
    assert.equal(nested, first);
  } finally {
    await job.stop();
  }
});

test('a confirmed publication retries its local record write without another PUT', async (t) => {
  const target = 'ab'.repeat(20);
  let puts = 0,
    writes = 0;
  const io = writer(async () => {
    puts++;
    return { target, acknowledged_nodes: 1 };
  });
  const { PublicationJob } = createPublisher({
    storage: emptyPublicationStorage(),
    identity: { key, salt: '' },
    records: {
      async resolveRecord(_, options) {
        if (options.confirm) return options.confirm;
        return null;
      },
      async observeRecord() {
        if (++writes === 1) throw Error('Storage unavailable');
      },
    },
  });
  const job = new PublicationJob({
    publicKey: key,
    sources: { trackers: ['ws://127.0.0.1'] },
    io,
  });
  job.target = target;
  job.record = record('7');
  const scheduled = [];
  job.schedule = (ms) => scheduled.push(ms);
  try {
    assert.equal((await job.announce(undefined, false)).state, 'unconfirmed');
    assert.equal((await job.announce()).state, 'seeding');
    assert.deepEqual(
      { puts, writes, scheduled },
      { puts: 1, writes: 2, scheduled: [15000, 1200000] },
    );
  } finally {
    await job.stop();
  }
});

test('a busy verifier retries the acknowledged version automatically without another PUT', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 });
  const target = 'ab'.repeat(20);
  let puts = 0,
    checks = 0,
    writes = 0;
  const { PublicationJob } = createPublisher({
    identity: { key, salt: '' },
    storage: emptyPublicationStorage(),
    records: {
      async observeRecord() {
        writes++;
      },
      async resolveRecord(_, options) {
        assert.deepEqual(options.exclude, ['a']);
        assert.equal(options.confirm.sequence, '7');
        if (++checks === 1)
          throw Object.assign(Error('DHT bridge busy'), { code: 'PUBLICATION_UNAVAILABLE' });
        return options.confirm;
      },
    },
  });
  const job = new PublicationJob({
    publicKey: key,
    sources: { trackers: ['ws://127.0.0.1'] },
    io: writer(() => {
      puts++;
      return { target, acknowledged_nodes: 1 };
    }),
  });
  job.record = record('7');
  job.target = target;
  try {
    const pending = await job.announce(undefined, false);
    assert.equal(pending.state, 'unconfirmed');
    assert(pending.acknowledged && !pending.verified);
    t.mock.timers.tick(14999);
    assert.equal(checks, 1);
    t.mock.timers.tick(1);
    await job.flight;
    assert.equal(job.current().state, 'seeding');
    assert(job.current().verified);
    assert.deepEqual({ checks, puts, writes }, { checks: 2, puts: 1, writes: 1 });
  } finally {
    await job.stop();
  }
});

test('an uncertain PUT rotates to another writer while verification excludes both', async () => {
  const events = [],
    target = 'ab'.repeat(20);
  const { PublicationJob } = createPublisher({
    identity: { key, salt: '' },
    storage: emptyPublicationStorage(),
    records: {
      async observeRecord() {},
      async resolveRecord(_, options) {
        if (!options.confirm) return null;
        events.push(options.exclude);
        return options.confirm;
      },
    },
  });
  const job = new PublicationJob({
    publicKey: key,
    sources: { trackers: ['ws://127.0.0.1'] },
    io: writer((provider) => {
      events.push(provider);
      if (provider === 'a') throw Error('Disconnected after sending');
      return { acknowledged_nodes: 1, target };
    }),
  });
  job.record = record('7');
  job.target = target;
  try {
    assert.equal((await job.announce()).acknowledged, false);
    const result = await job.announce();
    assert.equal(result.verified, true);
    assert.deepEqual(events, ['a', 'b', ['a', 'b']]);
  } finally {
    await job.stop();
  }
});

test('overlapping handovers preserve retry deadlines and do not restart a conflict', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 });
  const { PublicationJob } = createPublisher({
    identity: { key, salt: '' },
    storage: emptyPublicationStorage(),
  });
  const job = new PublicationJob({
    publicKey: key,
    sources: { trackers: ['ws://127.0.0.1'] },
    io: writer(),
  });
  let attempts = 0;
  job.announce = async () => {
    attempts++;
  };
  try {
    await job.suspend();
    job.resume();
    t.mock.timers.tick(20 * 60_000);
    assert.equal(attempts, 0);
    job.schedule(15000);
    t.mock.timers.tick(5000);
    await job.suspend();
    await job.suspend();
    job.resume();
    t.mock.timers.tick(9000);
    assert.equal(attempts, 0);
    job.resume();
    t.mock.timers.tick(999);
    assert.equal(attempts, 0);
    t.mock.timers.tick(1);
    assert.equal(attempts, 1);
  } finally {
    await job.stop();
  }
});

test(
  'closing the Window cancels a held protocol load and any live owned client',
  { timeout: 3000 },
  async (t) => {
    const started = Promise.withResolvers();
    t.mock.method(globalThis, 'fetch', async (_url, { signal } = {}) => {
      started.resolve();
      return new Promise((_, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    });
    const first = new MessageChannel(),
      second = new MessageChannel();
    try {
      const opening = createClient({ port: first.port1, storage: {} });
      await started.promise;
      first.port2.postMessage({ type: 'closed' });
      await assert.rejects(opening, { code: 'CANCELLED' });
      const client = await createClient({ port: second.port1, storage: {}, protocol: {} });
      second.port2.postMessage({ type: 'closed' });
      await new Promise((resolve) =>
        client.lifetime.signal.addEventListener('abort', resolve, { once: true }),
      );
      await client.close();
      assert.equal(client.closed, true);
      assert.equal(client.io.pending.size, 0);
    } finally {
      for (const channel of [first, second]) {
        channel.port1.close();
        channel.port2.close();
      }
    }
  },
);

test(
  'failed protocol startup releases an owned port and leaves borrowed transports open',
  { timeout: 3000 },
  async (t) => {
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
    const channel = new MessageChannel(),
      closed = Promise.withResolvers();
    channel.port2.onmessage = ({ data }) => closed.resolve(data);
    try {
      await assert.rejects(createClient({ port: channel.port1, storage: {} }), {
        code: 'PROTOCOL_UNAVAILABLE',
      });
      assert.deepEqual(await closed.promise, { op: 'closed' });
      let stopped = false;
      await assert.rejects(
        createClient({
          io: {
            call() {},
            close() {
              stopped = true;
            },
          },
          storage: {},
        }),
        { code: 'PROTOCOL_UNAVAILABLE' },
      );
      assert.equal(stopped, false);
    } finally {
      channel.port2.close();
    }
  },
);
