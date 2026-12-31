import { managedPath, readPost, snapshotAuthor } from './author-fixture.mjs';
import { evidencePath } from './runtime.mjs';
import assert from 'node:assert/strict';
import { writeFile, readFile, symlink, rm, mkdir, rename, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, startApp, temporary, sourceEntries, wait } from './helpers.mjs';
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
  const setAutomatic = (automatic) =>
    app.command({
      type: 'set_image_preferences',
      update: { scope: 'global', automatic },
    });
  assert.deepEqual(await setAutomatic(true), { ok: true });
  const priorView = await app.api();
  assert.deepEqual(await app.command({ type: 'configure', settings: priorView.settings }), {
    ok: true,
  });
  const reply = await app.command({
    type: 'configure',
    settings: { ...priorView.settings, seed_by_default: !priorView.settings.seed_by_default },
    expected: priorView.settings,
    include_settings: true,
  });
  const followingView = await app.api();
  assert.ok(priorView.snapshot_epoch);
  assert.equal(reply.snapshot_epoch, priorView.snapshot_epoch);
  assert.equal(reply.snapshot_epoch, followingView.snapshot_epoch);
  assert.equal(reply.settings.seed_by_default, !priorView.settings.seed_by_default);
  assert(
    priorView.snapshot_serial < reply.snapshot_serial &&
      reply.snapshot_serial < followingView.snapshot_serial,
  );
  assert.equal(reply.automatic, true);
  assert.deepEqual(reply.settings, followingView.settings);
  await app.command({ type: 'configure', settings: priorView.settings });
  const saved = await app.command({
    type: 'set_image_preferences',
    update: { scope: 'global', automatic: false },
    include_settings: true,
  });
  const imageView = await app.api();
  assert.equal(saved.snapshot_epoch, imageView.snapshot_epoch);
  assert.equal(saved.snapshot_epoch, followingView.snapshot_epoch);
  assert.deepEqual(saved.settings, imageView.settings);
  assert(
    followingView.snapshot_serial < saved.snapshot_serial &&
      saved.snapshot_serial < imageView.snapshot_serial,
  );
  assert.equal(saved.automatic, false);
  assert.equal(imageView.image_preferences.automatic, false);
  assert.deepEqual(saved.settings, priorView.settings);
  await setAutomatic(true);
  const expected = { automatic: true, posts: { [id]: 'ask' } };
  assert.deepEqual((await app.api()).image_preferences, expected);
  await assert.rejects(() =>
    app.command({
      type: 'set_image_preferences',
      update: { scope: 'post', id: 'invalid', policy: 'always' },
    }),
  );
  await app.stop();
  app = await startApp(join(root, 'app'));
  assert.deepEqual((await app.api()).image_preferences, expected);
  await app.command({ type: 'set_image_preferences', update: { scope: 'post', id, policy: null } });
  assert.deepEqual((await app.api()).image_preferences, { automatic: true, posts: {} });
  pass(
    'global/post image preferences are partial, normalized, durable and independent of download settings',
  );
  const file = join(root, 'photo.png');
  await writeFile(file, png());
  const sources = await sourceEntries([file]);
  sources.entries[0].copy = false;
  const password = 'image test passphrase';
  await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
  const state = join(root, 'app/state');
  const checkAutomatic = async (automatic) => {
    const saved = JSON.parse(await readFile(join(state, 'transfers.json'), 'utf8'));
    assert.equal(saved.image_preferences.automatic, automatic);
    assert.deepEqual((await app.api()).image_preferences, saved.image_preferences);
  };
  const createPost = () => app.api('/api/publishing', { action: 'create_post', title: 'Photos' });
  let post;
  if (process.platform === 'win32') post = await createPost();
  else {
    // Replacing an open directory on Unix prevents the next retention refresh.
    const downloads = join(root, 'app', 'downloads');
    const replaced = async () =>
      (await app.api()).warning.includes('Torrent directory was replaced');
    await rename(downloads, downloads + '.original');
    await mkdir(downloads);
    try {
      post = await createPost();
      await wait(replaced, 'replaced download directory');
      await setAutomatic(false);
      await checkAutomatic(false);
    } finally {
      await rmdir(downloads);
      await rename(downloads + '.original', downloads);
    }
    await wait(async () => !(await replaced()), 'original download directory restored');
    await checkAutomatic(false);
    await setAutomatic(true);
    pass('a confirmed image setting is visible even if the transfer snapshot cannot refresh');
  }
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
  const before = await snapshotAuthor(state, post.id);
  const { instance } = await app.api('/api/publishing', { action: 'get_post', id: post.id });
  assert(instance);
  assert.deepEqual(Buffer.from(await (await image({ ...query(), instance })).arrayBuffer()), png());
  assert.equal((await image({ ...query(), instance: 'previous' })).status, 400);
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
  const manifest = join(root, 'app', 'downloads', t.id + '.transfer.json');
  await checkAutomatic(true);
  await rename(manifest, manifest + '.saved');
  await mkdir(manifest);
  try {
    await setAutomatic(false);
    await checkAutomatic(false);
  } finally {
    await rmdir(manifest);
    await rename(manifest + '.saved', manifest);
  }
  const obstacle = join(state, 'transfers.tmp');
  await mkdir(obstacle);
  try {
    await assert.rejects(setAutomatic(true), /Unsafe temporary file/);
    await checkAutomatic(false);
  } finally {
    await rmdir(obstacle);
  }
  await setAutomatic(true);
  await checkAutomatic(true);
  pass(
    'image preferences ignore unrelated manifests and keep the last saved value on registry failure',
  );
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
  // The renamed file's disk path is also a different, external member's logical name.
  const body = '![Second photo](second.png)';
  const second = png(19, 17);
  const external = png(21, 11);
  const alias = imageTorrent('Aliased catalog', body, true, [
    {
      path: ['second.png'],
      data: Buffer.alloc(16384 - body.length - png().length),
      padding: true,
    },
    { path: ['second.png'], data: second },
    { path: ['second.1.png'], data: external },
  ]);
  const original = join(root, 'original.png');
  await writeFile(original, external);
  const mapping = join(root, 'app', 'downloads', alias.id + '.external');
  await writeFile(mapping, `${alias.name}/second.1.png\t${original}\n`);
  const localFiles = alias.files.slice(0, -2);
  localFiles.push({ path: ['second.1.png'], data: second });
  await preloadImages(root, app, { ...alias, files: localFiles });
  for (const [name, data] of [
    ['second.png', second],
    ['second.1.png', external],
  ]) {
    const response = await image({ context: 'torrent', id: alias.id, path: name });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), data);
  }
  await rename(mapping, mapping + '.saved');
  try {
    assert.equal(
      (await image({ context: 'torrent', id: alias.id, path: 'second.1.png' })).status,
      400,
    );
    assert.equal(
      (await image({ context: 'torrent', id: alias.id, path: 'second.png' })).status,
      200,
    );
  } finally {
    await rename(mapping + '.saved', mapping);
  }
  pass('a local attachment renamed after padding stays distinct from the external original');
  // A published catalog saved with the original names may contain both files.
  const legacy = imageTorrent('Previous layout', body, true, alias.files.slice(3));
  const folder = join(root, 'app', 'downloads', legacy.id);
  await writeFile(folder + '.source', legacy.bytes);
  await preloadImages(root, app, legacy);
  const checkLegacy = async () => {
    for (const { path, data } of legacy.files.slice(-2)) {
      const result = await image({ context: 'torrent', id: legacy.id, path: path[0] });
      assert.equal(result.status, 200);
      assert.deepEqual(Buffer.from(await result.arrayBuffer()), data);
      assert.deepEqual(await readFile(join(folder, legacy.name, ...path)), data);
    }
  };
  await checkLegacy();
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
  const waitForLegacy = () =>
    wait(async () => {
      const t = (await app.api()).transfers.find((t) => t.id === legacy.id);
      if (t?.error) throw Error(t.error);
      return t?.progress === 1 && t.files.every((f) => f.ready);
    }, 'catalog under its original names');
  await waitForLegacy();
  await checkLegacy();
  pass('reopening a previous catalog preserves both original attachments');
  await app.stop();
  const extra = join(folder, legacy.name, 'second.1.1.png');
  await writeFile(extra, external, { flag: 'wx' });
  app = await startApp(join(root, 'app'));
  const conflict = await wait(
    async () => (await app.api()).transfers.find((t) => t.id === legacy.id && t.error),
    'mixed storage layouts',
  );
  assert.equal(conflict.active, false);
  await assert.rejects(
    app.command({ type: 'resume', id: legacy.id }),
    /conflicting storage layouts/,
  );
  assert.deepEqual(await readFile(extra), external);
  await rm(extra);
  await app.command({ type: 'resume', id: legacy.id });
  await waitForLegacy();
  await checkLegacy();
  pass('recovery refuses a mix of old and new names and retries after the conflict is removed');
  // Author retention can restore a catalog from its manifest alone.
  await app.stop();
  const postPath = join(state, 'posts', post.id, 'post.json');
  const storedPost = JSON.parse(await readFile(postPath, 'utf8'));
  storedPost.history = [legacy.id];
  await writeFile(postPath, JSON.stringify(storedPost));
  const registryData = JSON.parse(await readFile(registry, 'utf8'));
  registryData.records = registryData.records.filter((record) => record.id !== legacy.id);
  await writeFile(registry, JSON.stringify(registryData));
  const legacyManifest = folder + '.transfer.json';
  const stored = JSON.parse(await readFile(legacyManifest, 'utf8'));
  assert.equal(stored.active, true);
  await writeFile(legacyManifest, JSON.stringify({ ...stored, kind: 'owned_catalog' }));
  await writeFile(extra, external, { flag: 'wx' });
  app = await startApp(join(root, 'app'));
  const restored = async () => (await app.api()).transfers.find((t) => t.id === legacy.id);
  assert.match(
    (await wait(restored, 'restored author catalog')).error,
    /conflicting storage layouts/,
  );
  await app.stop();
  assert.equal(JSON.parse(await readFile(legacyManifest, 'utf8')).active, false);
  await rm(extra);
  app = await startApp(join(root, 'app'));
  assert.equal((await wait(restored, 'paused author catalog')).active, false);
  await app.command({ type: 'resume', id: legacy.id });
  await waitForLegacy();
  await checkLegacy();
  pass('a failed author restore stays paused on disk after the conflict is resolved');
  await writeFile(
    evidencePath('images.json'),
    JSON.stringify({ status: 'pass', checks }, null, 2) + '\n',
  );
} finally {
  await cleanup(root, app);
}
