import { managedPath, readPost, snapshotAuthor } from './author-fixture.mjs';
import { evidencePath } from './runtime.mjs';
import assert from 'node:assert/strict';
import { writeFile, readFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, startApp, temporary, sourceEntries } from './helpers.mjs';
import { png, imageTorrent, preloadImages } from './image-fixtures.mjs';
const root = await temporary(),
  checks = [];
let app;
const pass = (s) => {
  checks.push(s);
  console.log('PASS', s);
};
const image = async (query, options = {}) =>
  fetch(app.url + '/api/image?' + new URLSearchParams(query), {
    headers: { Cookie: app.cookie },
    ...options,
  });
try {
  app = await startApp(join(root, 'app'));
  assert.deepEqual((await app.api()).image_preferences, { automatic: false, posts: {} });
  const id = 'a'.repeat(40);
  await app.command({
    type: 'set_image_preferences',
    update: { scope: 'post', id: id.toUpperCase(), policy: 'ask' },
  });
  await app.command({
    type: 'set_image_preferences',
    update: { scope: 'global', automatic: true },
  });
  await app.command({ type: 'configure', settings: (await app.api()).settings });
  assert.deepEqual((await app.api()).image_preferences, {
    automatic: true,
    posts: { [id]: 'ask' },
  });
  await assert.rejects(() =>
    app.command({
      type: 'set_image_preferences',
      update: { scope: 'post', id: 'invalid', policy: 'always' },
    }),
  );
  await app.stop();
  app = await startApp(join(root, 'app'));
  assert.equal((await app.api()).image_preferences.posts[id], 'ask');
  await app.command({ type: 'set_image_preferences', update: { scope: 'post', id, policy: null } });
  assert.deepEqual((await app.api()).image_preferences.posts, {});
  pass(
    'global/post image preferences are partial, normalized, durable and independent of download settings',
  );
  const file = join(root, 'photo.png');
  await writeFile(file, png());
  const sources = await sourceEntries([file]);
  sources.entries[0].copy = false;
  const password = 'image test passphrase';
  await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
  const post = await app.api('/api/publishing', { action: 'create_post', title: 'Photos' });
  let revision = 1;
  let draft = {
    root: 1,
    pages: [
      { id: 1, title: 'Photos', body: '![Local photo](photo.png)', entries: sources.entries },
    ],
  };
  const save = async () => {
    const r = await app.api('/api/publishing', {
      action: 'save_draft',
      id: post.id,
      revision,
      draft,
    });
    revision = r.revision;
  };
  await save();
  const query = () => ({
    context: 'own',
    id: post.id,
    page: '1',
    revision: String(revision),
    path: 'photo.png',
  });
  const state = join(root, 'app/state');
  const before = await snapshotAuthor(state, post.id);
  const r = await image(query());
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), png());
  assert.deepEqual(await (await image({ ...query(), inspect: 'true' })).json(), { state: 'ready' });
  assert.equal((await image(query(), { headers: {} })).status, 401);
  assert.equal(
    (await image(query(), { headers: { Cookie: app.cookie, Origin: 'http://untrusted.invalid' } }))
      .status,
    403,
  );
  for (const path of ['/etc/passwd', '../photo.png', '%2e%2e/photo.png', 'missing.png', 'a\\b'])
    assert.equal((await image({ ...query(), path })).status, 400);
  assert.equal((await image({ ...query(), page: '2' })).status, 400);
  assert.equal((await image({ ...query(), revision: '0' })).status, 400);
  assert.deepEqual(await snapshotAuthor(state, post.id), before);
  pass(
    'owned draft attachment streams exact bytes with authentication, context/revision and path checks without writing the draft',
  );
  await writeFile(file, Buffer.alloc(png().length, 42));
  assert.equal((await image(query())).status, 400);
  await rm(file);
  assert.equal((await image(query())).status, 400);
  await symlink(join(state, 'author.json'), file);
  assert.equal((await image(query())).status, 400);
  await rm(file);
  pass('modified, missing and substituted symlink sources cannot be served');
  await writeFile(file, png());
  draft.pages[0].entries = (await sourceEntries([file])).entries;
  await save();
  const managed = await readPost(state, post.id);
  const local = managedPath(
    join(state, 'posts', post.id, 'draft'),
    managed.draft.pages[0].entries[0].files[0].source,
  );
  assert.deepEqual(await readFile(local), png());
  await rm(file);
  const fromDraft = await image(query());
  assert.equal(fromDraft.status, 200);
  assert.deepEqual(Buffer.from(await fromDraft.arrayBuffer()), png());
  pass('copied images remain available from the draft after removing the external original');
  for (const text of [
    '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    '<html><script>alert(1)</script></html>',
  ]) {
    await writeFile(file, text);
    draft.pages[0].entries = (await sourceEntries([file])).entries;
    await save();
    assert.equal((await image(query())).status, 415);
  }
  pass('HTML and SVG bytes are rejected even when named as a PNG');
  const t = imageTorrent('Photo catalog');
  await preloadImages(root, app, t);
  await app.command({ type: 'pause', id: t.id });
  const transfer = (await app.api()).transfers.find((x) => x.id === t.id),
    catalogQuery = { context: 'torrent', id: t.id, path: 'photo.png' };
  assert.equal((await image({ ...catalogQuery, path: 'missing.png' })).status, 400);
  const result = await image(catalogQuery);
  assert.equal(result.status, 200);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), png());
  const after = (await app.api()).transfers.find((x) => x.id === t.id);
  for (const key of ['active', 'pinned', 'held', 'save_path', 'error'])
    assert.deepEqual(after[key], transfer[key]);
  const path = join(root, 'app', 'downloads', t.id, t.name, 'photo.png');
  await writeFile(path, Buffer.alloc(png().length, 42));
  assert.equal((await image(catalogQuery)).status, 400);
  pass(
    'verified catalog image uses original file index through padding, preserves pause/Pin and rejects a changed SHA-1',
  );
  assert.deepEqual(
    await (
      await image({ context: 'torrent', id: 'f'.repeat(40), path: 'photo.png', inspect: 'true' })
    ).json(),
    { state: 'pending' },
  );
  assert.equal(
    (await image({ context: 'torrent', id: 'f'.repeat(40), path: 'photo.png' })).status,
    409,
  );
  pass('unavailable torrent attachments remain pending without adding or resuming any transfer');
  await app.stop();
  const registry = join(root, 'app', 'state', 'transfers.json'),
    old = JSON.parse(await readFile(registry, 'utf8'));
  delete old.image_preferences;
  await writeFile(registry, JSON.stringify(old));
  app = await startApp(join(root, 'app'));
  assert.deepEqual((await app.api()).image_preferences, { automatic: false, posts: {} });
  pass('existing registries without image preferences load with conservative defaults');
  await writeFile(
    evidencePath('images.json'),
    JSON.stringify({ status: 'pass', checks }, null, 2) + '\n',
  );
} finally {
  await cleanup(root, app);
}
