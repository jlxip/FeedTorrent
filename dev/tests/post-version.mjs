import assert from 'node:assert/strict';
import { join } from 'node:path';
import { postFixture } from './post-fixtures.mjs';
import { cleanup, startApp, temporary, wait } from './helpers.mjs';
import { assertReadOnly } from './snapshot-events.mjs';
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
  await assertReadOnly(
    app,
    () =>
      assert.rejects(
        () => app.command({ type: 'read_post_version', post: fx.postId, catalog: 'invalid' }),
        /Invalid hexadecimal value/,
      ),
    'rejected version queries forced snapshots',
  );
  await assertReadOnly(
    app,
    async () => assert.deepEqual(await read('1'), { sequence: '1' }),
    'read-only queries forced snapshots',
  );
  // A reader can send its receipt before the next snapshot arrives.
  const mark = (through) =>
    app.command({
      type: 'mark_catalog_read',
      post: fx.postId,
      catalog: fx.head.id,
      sequence: null,
      through,
    });
  assert.equal((await app.api()).news_unread, 1);
  await mark('0');
  assert.equal((await app.api()).news_unread, 1);
  await mark();
  assert.equal((await app.api()).news_unread, 0);
  console.log(
    'PASS signed version API, validation, exact selection and read-only snapshot dispatch',
  );
} finally {
  await cleanup(root, app, fx);
}
