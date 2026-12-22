import assert from 'node:assert/strict';
import { join } from 'node:path';
import { postFixture } from './post-fixtures.mjs';
import { cleanup, startApp, temporary, wait } from './helpers.mjs';
const root = await temporary();
let app, fx;
try {
  fx = await postFixture(root);
  app = await startApp(join(root, 'app'), ['--dht-bootstrap', fx.bootstrap]);
  const asset = await fetch(app.url + '/post-version.js');
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /javascript/);
  assert.match(await asset.text(), /class ReadingVersion/);
  await app.command({
    type: 'follow_post',
    uri: fx.postMagnet,
    config: { name: 'Versions', mode: 'current_catalog', automatic_limit: 1 },
  });
  await wait(
    async () => (await app.api()).posts.find((p) => p.id === fx.postId)?.sequence === '1',
    'signed record observed',
  );
  const read = (sequence) =>
    app.command({ type: 'read_post_version', post: fx.postId, catalog: fx.head.id, sequence });
  assert.deepEqual(await read(null), { sequence: '1' });
  assert.deepEqual(await read('1'), { sequence: '1' });
  assert.deepEqual(await read('2'), { sequence: null });
  assert.deepEqual(
    await app.command({ type: 'read_post_version', post: fx.postId, catalog: 'a'.repeat(40) }),
    { sequence: null },
  );
  await assert.rejects(() =>
    app.command({ type: 'read_post_version', post: fx.postId, catalog: 'invalid' }),
  );
  const abort = new AbortController(),
    events = await fetch(app.url + '/api/events', {
      headers: { Cookie: app.cookie },
      signal: abort.signal,
    });
  let snapshots = 0;
  const reader = events.body.getReader(),
    listening = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          snapshots += (new TextDecoder().decode(value).match(/event: snapshot/g) || []).length;
        }
      } catch (e) {
        if (!abort.signal.aborted) throw e;
      }
    })();
  await wait(() => snapshots > 0, 'initial snapshot');
  const before = snapshots,
    started = Date.now();
  for (let i = 0; i < 20; i++) assert.deepEqual(await read('1'), { sequence: '1' });
  assert(
    snapshots - before <= Math.ceil((Date.now() - started) / 1000) + 1,
    'read-only queries forced snapshots',
  );
  abort.abort();
  await listening;
  console.log(
    'PASS signed version API, validation, exact selection and read-only snapshot dispatch',
  );
} finally {
  await cleanup(root, app, fx);
}
