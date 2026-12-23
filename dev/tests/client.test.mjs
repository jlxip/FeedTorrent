import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign, verify, createHash } from 'node:crypto';
import bencode from 'bencode';
import {
  publicationIdentity,
  verifyRecord,
  compareRecords,
  verifyMetadata,
  verifyCatalogItem,
  metadataInfoHash,
  verifyCatalogSource,
} from '../../lib/client/protocol.js';
import { createClient } from '../../lib/client/worker.js';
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
  const value = Buffer.from(bencode.encode({ ih: Buffer.from(hash, 'hex') })),
    s = Buffer.from(salt, 'hex');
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
test('independent range handles preserve cancellation, exact bounds and other readers', async () => {
  const bytes = Buffer.from('independent range content'),
    meta = torrent('sample.bin', bytes),
    hash = await metadataInfoHash(meta),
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
      if (op === 'prefetch') return;
    },
    close() {
      throw Error('Shared transport must not be closed');
    },
  };
  const client = await createClient({
    io,
    sources: { gateways: [], trackers: [] },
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
    io = {
      async call(op, args) {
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
    sources: { gateways: [], trackers: [] },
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
    sources: { gateways: [], trackers: [] },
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
    sources: { gateways: [], trackers: [] },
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
      sources: { gateways: [], trackers: [] },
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
