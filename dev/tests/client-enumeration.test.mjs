import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import bencode from 'bencode';
import { metadataInfoHash } from '../../lib/client/protocol.js';

// Expose the private budget only to this test module, with small quotas.
// Production exports and the public client options remain unchanged.
const hooks = registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith('/lib/client/worker.js')) return result;
    const source =
      typeof result.source === 'string' ? result.source : new TextDecoder().decode(result.source);
    return { ...result, source: source + '\nexport { enumerationBudget, enumerationPaths };' };
  },
});
let createClient, enumerationBudget, enumerationPaths;
try {
  ({ createClient, enumerationBudget, enumerationPaths } =
    await import('../../lib/client/worker.js'));
} finally {
  hooks.deregister();
}
const digest = (bytes) => createHash('sha1').update(bytes).digest();
const signal = () => new AbortController().signal;

test('enumeration budget counts repeated visits and bytes with independent small quotas', () => {
  const visits = enumerationBudget(signal(), 3, 20);
  visits(0);
  visits(1, 4);
  visits(1, 4);
  assert.throws(() => visits(1, 4), /visit budget/);
  const bytes = enumerationBudget(signal(), 10, 8);
  bytes(0);
  bytes(1, 4);
  bytes(1, 4);
  assert.throws(() => bytes(1, 1), /byte budget/);
  const fresh = enumerationBudget(signal(), 3, 8);
  fresh(0);
  fresh(1, 8);
  const depth = enumerationBudget(signal(), 2, 8);
  depth(16);
  assert.throws(() => depth(17), /nesting/);
  const controller = new AbortController();
  const canceled = enumerationBudget(controller.signal, 2, 8);
  controller.abort(Error('Enumeration canceled'));
  assert.throws(() => canceled(0), /Enumeration canceled/);
});

async function leaf(name = 'a.bin') {
  const payload = Buffer.from('x');
  const metadata = Buffer.from(
    bencode.encode({
      info: {
        name,
        length: 1,
        'piece length': 16384,
        pieces: digest(payload),
      },
    }),
  );
  return { metadata, payload, hash: await metadataInfoHash(metadata) };
}
async function catalog(children) {
  const payload = Buffer.concat(children.map(([, child]) => child.metadata));
  const metadata = Buffer.from(
    bencode.encode({
      info: {
        name: 'catalog',
        'piece length': 16384,
        pieces: digest(payload),
        bep49: {},
        files: children.map(([name, child]) => ({
          path: [name + '.torrent'],
          length: child.metadata.length,
          sha1: digest(child.metadata),
        })),
      },
    }),
  );
  return { metadata, payload, hash: await metadataInfoHash(metadata) };
}
async function fixture({ nested = true, depth, filename } = {}) {
  const file = await leaf(filename),
    all = [file];
  let child = file;
  if (depth !== undefined) {
    for (let i = 0; i < depth; i++) {
      child = await catalog([['next', child]]);
      all.push(child);
    }
  } else {
    if (nested) {
      child = await catalog([['leaf', child]]);
      all.push(child);
    }
    child = await catalog([
      ['left', child],
      ['right', child],
    ]);
    all.push(child);
  }
  const root = child,
    byHash = new Map(all.map((item) => [item.hash, item]));
  const reads = [],
    metadata = [];
  let beforeRead = async () => {};
  const client = await createClient({
    sources: { gateways: [], trackers: [] },
    protocol: { verify: () => true },
    io: {
      async call(op, args, current) {
        const item = byHash.get(args.infoHash);
        if (op === 'metadata') {
          metadata.push(args.infoHash);
          return item.metadata;
        }
        if (op === 'read') {
          reads.push(args.infoHash);
          await beforeRead(current);
          current.throwIfAborted();
          return new Uint8Array(item.payload.subarray(args.offset, args.offset + args.length));
        }
      },
    },
  });
  const publication = await client.openPublication({ infoHash: root.hash });
  return {
    client,
    publication,
    all,
    reads,
    metadata,
    beforeRead: (fn) => {
      beforeRead = fn;
    },
  };
}

test('entries preserves the same nested child under distinct prefixes', async () => {
  const f = await fixture();
  try {
    const entries = await f.publication.entries();
    assert.deepEqual(
      entries.map((item) => item.id),
      ['left.torrent/leaf.torrent/a.bin', 'right.torrent/leaf.torrent/a.bin'],
    );
    assert.equal(f.reads.length, 4);
    assert.equal(f.metadata.length, 3);
    assert.equal(
      f.publication.metadataBytes,
      f.all.reduce((sum, item) => sum + item.metadata.length, 0),
    );
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(f.publication.entries({ signal: controller.signal }), {
      name: 'AbortError',
    });
    assert.equal(f.reads.length, 4);
  } finally {
    await f.client.close();
  }
});

test('entries rejects a first child at depth 17 before reading or fetching its metadata', async () => {
  // A small linear chain, with no branching or repeated expansion.
  const f = await fixture({ depth: 17 });
  try {
    await assert.rejects(f.publication.entries(), /nesting/);
    assert.equal(f.reads.length, 16);
    assert.equal(f.reads.includes(f.all[1].hash), false);
    assert.equal(f.metadata.includes(f.all[0].hash), false);
    assert.equal(f.publication.files, undefined);
  } finally {
    await f.client.close();
  }
});

test('concurrent entries share traversal while one canceled caller leaves the other active', async () => {
  const f = await fixture();
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  f.beforeRead(async () => {
    started.resolve();
    await release.promise;
  });
  try {
    const controller = new AbortController();
    const first = assert.rejects(f.publication.entries({ signal: controller.signal }), {
      name: 'AbortError',
    });
    await started.promise;
    const second = f.publication.entries();
    controller.abort();
    release.resolve();
    await first;
    assert.equal((await second).length, 2);
    assert.equal(f.reads.length, 4);
    assert.equal(f.publication.pending.size, 0);
  } finally {
    release.resolve();
    await f.client.close();
  }
});

test('a canceled traversal can retry immediately with cached metadata and a fresh budget', async () => {
  const f = await fixture();
  const started = Promise.withResolvers();
  let first = true;
  f.beforeRead(async (current) => {
    if (!first) return;
    first = false;
    started.resolve();
    await new Promise((_, reject) =>
      current.addEventListener('abort', () => reject(current.reason), { once: true }),
    );
  });
  try {
    const controller = new AbortController();
    const canceled = assert.rejects(f.publication.entries({ signal: controller.signal }), {
      name: 'AbortError',
    });
    await started.promise;
    controller.abort();
    const retry = f.publication.entries();
    await canceled;
    assert.equal((await retry).length, 2);
    assert.equal(f.reads.length, 5);
    assert.equal(f.publication.pending.size, 0);
  } finally {
    await f.client.close();
  }
});

test('path text charges a repeated prefix per output before copying, joining or appending', () => {
  const location = enumerationPaths(signal(), 14);
  const output = [location(['abc'], ['de'])];
  assert.equal(output[0].id, 'abc/de');
  const original = Array.prototype.join;
  let joins = 0,
    copies = 0;
  Array.prototype.join = function (separator) {
    joins++;
    return original.call(this, separator);
  };
  try {
    const prefix = ['abc'];
    prefix[Symbol.iterator] = function* () {
      copies++;
      yield 'abc';
    };
    assert.throws(() => output.push(location(prefix, ['de'])), /text budget/);
    assert.equal(joins, 0);
    assert.equal(copies, 0);
    assert.equal(output.length, 1);
  } finally {
    Array.prototype.join = original;
  }
});

test('path text measures UTF-16 units including separators and surrogate pairs', () => {
  const location = enumerationPaths(signal(), 16);
  assert.equal(location(['中'], ['😀']).id, '中/😀');
  assert.equal(location(['中'], ['😀']).id, '中/😀');
  assert.throws(() => location([], ['a']), /text budget/);
  const surrogate = enumerationPaths(signal(), 4);
  assert.equal(surrogate([], ['\ud800']).id, '\ud800');
  assert.equal(surrogate([], ['\udc00']).id, '\udc00');
  assert.throws(() => surrogate([], ['a']), /text budget/);
});

test('nested enumeration preserves reasonable long Unicode components', async () => {
  const filename = 'long-'.repeat(60) + '中😀.bin';
  const f = await fixture({ filename });
  try {
    const entries = await f.publication.entries();
    assert.deepEqual(
      entries.map((entry) => entry.id),
      ['left.torrent/leaf.torrent/' + filename, 'right.torrent/leaf.torrent/' + filename],
    );
    assert.deepEqual(entries[0].path, ['left.torrent', 'leaf.torrent', filename]);
    assert.equal(Object.isFrozen(entries[0].path), true);
  } finally {
    await f.client.close();
  }
});
