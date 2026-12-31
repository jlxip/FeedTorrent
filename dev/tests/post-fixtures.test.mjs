import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { assertReadOnly } from './snapshot-events.mjs';
import assert from 'node:assert/strict';
import DHT from 'bittorrent-dht';
import bencode from 'bencode';
import { postFixture } from './post-fixtures.mjs';
import { temporary, cleanup } from './helpers.mjs';

const rpc = (client, node, q, a) =>
  new Promise((resolve, reject) =>
    client._rpc.query({ host: '127.0.0.1', port: node.address().port }, { q, a }, (error, reply) =>
      error ? reject(error) : resolve(reply.r),
    ),
  );

test('a publication advances every bootstrap replica after a follower relays the old signed record', async () => {
  const root = await temporary();
  let fx, reader;
  try {
    fx = await postFixture(root);
    reader = new DHT({ bootstrap: false, host: '127.0.0.1' });
    reader.on('error', () => {});
    await new Promise((r) => reader.listen(0, '127.0.0.1', r));
    const target = Buffer.from(fx.postId, 'hex');
    const old = await rpc(reader, fx.nodes[1], 'get', { target });
    assert.equal(old.seq, 1);
    const bootstrap = await rpc(reader, fx.nodes[0], 'get', { target });
    if (bootstrap.seq !== old.seq)
      await rpc(reader, fx.nodes[0], 'put', {
        k: old.k,
        sig: old.sig,
        salt: Buffer.from([1, 255]),
        seq: old.seq,
        v: old.v,
        token: bootstrap.token,
      });
    assert.equal((await rpc(reader, fx.nodes[0], 'get', { target })).seq, 1);
    const revision = await fx.catalog(
      'Revision',
      [{ path: ['new.txt'], data: Buffer.from('new revision') }],
      { prev: 'magnet:?xt=urn:btih:' + fx.head.id },
    );
    const record = await fx.publish(revision);
    for (const node of fx.nodes) {
      const value = await rpc(reader, node, 'get', { target });
      assert.equal(value.seq, record.seq, 'bootstrap must serve the publication just acknowledged');
      assert.deepEqual(value.sig, record.sig);
      assert.deepEqual(bencode.encode(value.v), bencode.encode(record.v));
    }
  } finally {
    if (reader) await new Promise((r) => reader.destroy(r));
    await fx?.stop();
    await cleanup(root);
  }
});

test('snapshot checks count split event lines and ignore matching text in payloads', async (t) => {
  const app = { url: 'http://localhost' };
  let stream;
  const snapshot = () => {
    for (const byte of Buffer.from('event: snapshot\r\ndata: {}\r\n\r\n'))
      stream.enqueue(Uint8Array.of(byte));
  };
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            stream = controller;
            snapshot();
          },
        }),
      ),
  );
  await assertReadOnly(
    app,
    async () => {
      stream.enqueue(Buffer.from('data: {"title":"event: snapshot"}\n\n'));
      await setImmediate();
    },
    'payload counted as a snapshot',
  );
  await assert.rejects(
    assertReadOnly(
      app,
      async () => {
        snapshot();
        await setImmediate();
      },
      'query forced a snapshot',
    ),
    /query forced a snapshot/,
  );
});
