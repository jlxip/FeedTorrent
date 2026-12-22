import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary, startApp, cleanup } from './helpers.mjs';
const magnet =
  'magnet:?xs=urn:btpk:f06e8643399cde68d059352ac559afbe7804d60957160386f2a7f1071e69373e&s=64726166743a38303733343866383134323336653935656534356436633962326637636334643132383133326332';
const root = await temporary();
let app;
try {
  const dir = join(root, 'new');
  app = await startApp(dir, [], { freshStart: true });
  const state = await app.api();
  assert.equal(state.posts.length, 1);
  const post = state.posts[0];
  assert.equal(state.initial_post, post.id);
  assert.equal(post.magnet, magnet);
  assert.equal(post.mode, 'current_catalog');
  assert.equal(post.automatic_limit, 8 * 1024 * 1024);
  await app.stop();
  app = await startApp(dir, [], { freshStart: true });
  await mkdir(join(dir, 'state', 'posts.tmp'));
  await assert.rejects(app.command({ type: 'take_initial_post' }));
  assert.equal(
    JSON.parse(await readFile(join(dir, 'state', 'posts.json'), 'utf8')).initial_post,
    post.id,
  );
  await rm(join(dir, 'state', 'posts.tmp'), { recursive: true });
  assert.deepEqual(await app.command({ type: 'take_initial_post' }), { id: post.id });
  assert.deepEqual(await app.command({ type: 'take_initial_post' }), { id: null });
  assert.equal((await app.api()).initial_post, null);
  await app.deletePost('followed', post.id);
  await app.stop();
  app = await startApp(dir, [], { freshStart: true });
  assert.equal((await app.api()).posts.length, 0);
  assert.deepEqual(await app.command({ type: 'take_initial_post' }), { id: null });
  await app.stop();
  app = null;
  console.log(
    'PASS new native install follows once, no-open preserves pending route, consumption and deletion survive restart',
  );
  const existing = join(root, 'existing');
  app = await startApp(existing);
  assert.equal((await app.api()).posts.length, 0);
  assert.deepEqual(await app.command({ type: 'take_initial_post' }), { id: null });
  await app.stop();
  app = null;
  console.log('PASS existing empty installation never gains an initial post');
  const damaged = join(root, 'damaged');
  await mkdir(join(damaged, 'state'), { recursive: true });
  await writeFile(join(damaged, 'state', 'posts.json'), 'broken');
  await assert.rejects(
    startApp(damaged, [], { freshStart: true }),
    /Post|post|expected|Cannot|invalid/i,
  );
  assert.equal(await readFile(join(damaged, 'state', 'posts.json'), 'utf8'), 'broken');
  console.log('PASS damaged state is preserved without bootstrap');
  const blocked = join(root, 'blocked');
  await mkdir(join(blocked, 'state'), { recursive: true });
  await mkdir(join(blocked, 'state', 'posts.json'));
  await assert.rejects(startApp(blocked, [], { freshStart: true }));
  assert.deepEqual(
    await import('node:fs/promises').then((fs) => fs.readdir(join(blocked, 'state', 'posts.json'))),
    [],
  );
  console.log('PASS inaccessible post state is not replaced by a first-run state');
} finally {
  await cleanup(root, app);
}
