import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join, toNamespacedPath } from 'node:path';
import bencode from 'bencode';
import {
  cleanup,
  exact,
  retainForRemoval,
  seed,
  startApp,
  temporary,
  tracker,
  wait,
} from './helpers.mjs';
import { storageCatalogs } from './storage-catalogs.mjs';

const root = await temporary();
const open = (cwd, freshStart = false) =>
  startApp(cwd, process.platform === 'win32' ? ['--data-dir', join(cwd, 'user')] : [], {
    cwd,
    defaultData: true,
    defaultDownloads: true,
    freshStart,
  });
const json = async (path) => JSON.parse(await readFile(path));
let app, other, source, tr;
const list = async () => (await app.command({ type: 'storage_list' })).orphans;
const find = async (id) => (await app.api()).transfers.find((t) => t.id === id);
const configure = async (changes, move_existing) =>
  app.command({
    type: 'configure',
    settings: { ...(await app.api()).settings, ...changes },
    move_existing,
  });
const completed = (id, state = 'Seeding') =>
  wait(async () => {
    const t = await find(id);
    if (t?.error) throw Error(t.error);
    return t?.progress === 1 && t.state === state && t;
  }, 'restored torrent ' + id);

try {
  tr = await tracker();
  source = await seed(join(root, 'source'), [65536, 0], { tracker: true, announce: [tr.http] });
  const { id, bytes: data, originals } = source;
  const requested = new Set();
  source.torrent.on('wire', (wire) => wire.on('request', (index) => requested.add(index)));
  const original = join(root, 'original'),
    torrents = join(original, 'torrents');
  app = await open(original);
  await app.command({ type: 'add_torrent', data });
  const first = await exact(app, source),
    file = first.files.find((f) => f.length > 0).name,
    payload = join(torrents, id, file);
  assert.equal(first.save_path, join(torrents, id));
  const settings = (await app.api()).settings;
  await assert.rejects(async () => {
    other = await startApp(join(root, 'concurrent'), ['--download-dir', torrents], { cwd: root });
  }, /locked|already|in use|another/i);
  // A blocked resume file must not lose the native handle before a Pin
  // can rescue the transfer from its failed cleanup.
  const resume = join(torrents, id + '.resume');
  const obstacle = join(resume, 'keep');
  await rm(resume, { force: true });
  await mkdir(resume);
  await writeFile(obstacle, 'keep');
  const unpin = await app.command({ type: 'preview_removal', target: { kind: 'unpin', id } });
  await app.command({ type: 'set_pin', id, pinned: false, revision: unpin.revision });
  const blocked = await wait(
    async () => (await app.api()).cleanup.find((job) => job.error),
    'blocked cleanup',
  );
  assert.match(blocked.error, /resume/);
  assert.equal(await readFile(obstacle, 'utf8'), 'keep');
  await rm(obstacle);
  await rmdir(resume);
  await app.command({ type: 'set_pin', id, pinned: true });
  await app.command({ type: 'retry_cleanup', id: blocked.id });
  await wait(async () => !(await app.api()).cleanup.length, 'cleanup canceled by Pin');
  const rescued = await find(id);
  assert.equal(rescued.error, '');
  assert.equal(rescued.active, first.active);
  // A checkpoint can meet the same obstacle. Only its own temporary
  // may be removed, even on failure.
  await rm(resume, { force: true });
  await mkdir(resume);
  await writeFile(resume + '.tmp', 'keep', { flag: 'wx' });
  await app.stop();
  app = undefined;
  assert.equal(await readFile(resume + '.tmp', 'utf8'), 'keep');
  assert.deepEqual(
    (await readdir(torrents)).filter((name) => name.startsWith(id + '.resume.')),
    [id + '.resume.tmp'],
  );
  await rm(resume + '.tmp');
  await rmdir(resume);
  app = await open(original);
  await exact(app, source);
  await retainForRemoval(app, id, data);
  await wait(async () => !(await app.api()).cleanup.length, 'Pin released');
  const target = { kind: 'torrent', id, delete_files: false };
  const { revision } = await app.command({ type: 'preview_removal', target });
  await app.command({ type: 'remove', id, delete_files: false, revision });
  await wait(async () => !(await find(id)), 'retired torrent');
  await app.stop();
  app = undefined;
  assert.deepEqual(await readFile(payload), originals[0]);
  assert.deepEqual(await readFile(join(torrents, id + '.source')), Buffer.from(data));
  assert.equal((await json(join(torrents, id + '.transfer.json'))).retired, true);

  const changed = Buffer.from(originals[0]);
  changed[2 * 16384] ^= 1;
  await writeFile(payload, changed);
  requested.clear();
  app = await open(original);
  assert.equal((await app.api()).transfers.length, 0);
  assert.equal((await list()).find((t) => t.id === id)?.status, 'Ready');
  await assert.rejects(app.command({ type: 'storage_delete', id }));
  const next = join(original, 'new-torrents');
  await configure({ download_dir: next }, false);
  await app.stop();
  app = await open(original);
  assert.equal((await app.api()).settings.download_dir, next);
  assert.equal((await app.api()).transfers.length, 0);
  await app.command({ type: 'add_torrent', data });
  assert.equal((await exact(app, source)).save_path, first.save_path);
  assert.deepEqual([...requested], [2]);
  await app.command({ type: 'add_torrent', data });
  assert.equal((await app.api()).transfers.length, 1);
  assert.deepEqual(await list(), []);
  await assert.rejects(stat(join(next, id)), { code: 'ENOENT' });
  await app.stop();
  app = undefined;
  await source.stop();
  source = undefined;
  console.log(
    'PASS exclusive root, Remove keeps bytes, re-add checks old location and repairs only the damaged piece',
  );

  const copy = join(root, 'copy'),
    copied = join(copy, 'torrents');
  await cp(torrents, copied, { recursive: true });
  const manifest = join(copied, id + '.transfer.json');
  const metadata = await json(manifest);
  await writeFile(manifest, JSON.stringify({ ...metadata, kind: 'owned_catalog', pinned: false }));
  app = await open(copy, true);
  assert.equal((await app.api()).transfers.length, 0);
  const [orphan] = await list();
  assert.equal(orphan.id, id);
  assert.equal(orphan.status, 'Ready');
  assert.equal(orphan.path, join(copied, id));
  assert(orphan.name && orphan.size === originals[0].length);
  await configure({ seed_by_default: false });
  await app.command({ type: 'storage_recover', id });
  const recovered = await completed(id, 'Completed');
  assert(recovered.active && recovered.pinned);
  assert.equal((await app.api()).publishing.has_key, false);
  assert.equal((await app.api()).publishing.posts.length, 0);
  assert.deepEqual(await readFile(join(recovered.save_path, file)), originals[0]);
  assert.equal((await json(manifest)).pinned, true);
  await assert.rejects(app.command({ type: 'storage_delete', id }));
  assert.deepEqual(await list(), []);

  const duplicate = join(root, 'duplicate');
  await cp(join(copied, id), join(duplicate, id), { recursive: true });
  const plan = (path) => app.command({ type: 'storage_plan', path });
  assert((await plan(duplicate)).conflicts.length > 0);
  await assert.rejects(configure({ download_dir: duplicate }, true));
  for (const dir of [duplicate, copied])
    assert.deepEqual(await readFile(join(dir, id, file)), originals[0]);
  const moved = join(root, 'moved');
  const preview = await plan(moved);
  assert.equal(preview.count, 1);
  assert(preview.bytes >= originals[0].length);
  assert.deepEqual(preview.conflicts, []);
  const expected = (await app.api()).settings;
  const proposed = { ...expected, download_dir: moved, seed_by_default: !expected.seed_by_default };
  for (const move_revision of [undefined, (await plan(join(root, 'other-target'))).revision]) {
    await assert.rejects(
      app.command({
        type: 'configure',
        settings: proposed,
        expected,
        move_existing: true,
        move_revision,
      }),
      /Review the move again/,
    );
    assert.deepEqual((await app.api()).settings, expected);
    assert.deepEqual(await readFile(join(copied, id, file)), originals[0]);
    await assert.rejects(stat(moved), { code: 'ENOENT' });
  }
  await configure({ download_dir: moved }, true);
  await wait(async () => (await find(id))?.save_path === join(moved, id), 'moved transfer');
  await app.stop();
  app = await open(copy);
  assert.equal((await completed(id, 'Completed')).save_path, join(moved, id));
  assert.deepEqual(await readFile(join(moved, id, file)), originals[0]);
  await assert.rejects(stat(join(copied, id)), { code: 'ENOENT' });
  await app.stop();
  app = undefined;
  console.log(
    'PASS explicit recovery follows current seeding policy without ownership, move preserves files and refuses conflicts',
  );

  const incomplete = join(root, 'incomplete'),
    partial = join(incomplete, 'torrents');
  const variant = bencode.decode(Buffer.from(data));
  variant.info.source = 'Other publisher';
  const twin = createHash('sha1').update(bencode.encode(variant.info)).digest('hex');
  assert.notEqual(twin, id);
  for (const hash of [id, twin])
    await cp(join(torrents, id), join(partial, hash), { recursive: true });
  app = await open(incomplete, true);
  assert.equal((await app.api()).transfers.length, 0);
  const missing = await list();
  assert.equal(missing.length, 2);
  assert(missing.every((o) => o.status === 'Missing metadata'));
  const otherData = [...bencode.encode(variant)];
  await assert.rejects(app.command({ type: 'storage_recover', id, data: otherData }));
  assert.equal((await app.api()).transfers.length, 0);
  assert.deepEqual(await readFile(join(partial, id, file)), originals[0]);
  await app.command({ type: 'storage_recover', id, data });
  await app.command({ type: 'storage_recover', id: twin, data: otherData });
  for (const hash of [id, twin]) {
    const t = await completed(hash);
    assert.equal(t.save_path, join(partial, hash));
    assert.deepEqual(await readFile(join(t.save_path, file)), originals[0]);
  }
  assert.equal((await app.api()).transfers.length, 2);
  await app.stop();
  app = undefined;
  console.log(
    'PASS missing metadata requires the original infohash, distinct hashes retain equal payloads independently',
  );

  const deletion = join(root, 'deletion'),
    files = join(deletion, 'torrents');
  await cp(torrents, files, { recursive: true });
  app = await open(deletion, true);
  assert((await list()).find((t) => t.id === id)?.can_delete);
  const extra = join(files, id, 'unrelated.txt');
  await writeFile(extra, 'Keep me');
  await assert.rejects(app.command({ type: 'storage_delete', id }));
  assert.equal(await readFile(extra, 'utf8'), 'Keep me');
  assert.deepEqual(await readFile(join(files, id, file)), originals[0]);
  await rm(extra);
  assert((await list()).find((t) => t.id === id)?.can_delete);
  await app.command({ type: 'storage_delete', id });
  assert.deepEqual(await list(), []);
  for (const suffix of ['', '.transfer.json', '.source'])
    await assert.rejects(stat(join(files, id + suffix)), { code: 'ENOENT' });
  await app.stop();
  app = undefined;
  console.log('PASS deletion rechecks orphan contents and preserves unrelated files');

  const legacy = join(root, 'legacy'),
    user = join(legacy, 'user');
  const downloads = join(user, 'downloads');
  await cp(torrents, downloads, { recursive: true });
  const registry = {
    version: 4,
    settings: { ...settings, download_dir: 'user/downloads' },
    records: [{ id, path: join(downloads, id), magnet: false, active: false, seed: true }],
  };
  await writeFile(join(user, 'transfers.json'), JSON.stringify(registry));
  app = await open(legacy);
  await wait(async () => (await find(id))?.state === 'Paused', 'migrated pause');
  assert.equal((await find(id)).save_path, join(legacy, 'torrents', id));
  assert.deepEqual(await readFile(join(legacy, 'torrents', id, file)), originals[0]);
  assert.deepEqual(await json(join(user, 'previous/transfers.json')), registry);
  await assert.rejects(stat(join(downloads, id)), { code: 'ENOENT' });
  console.log('PASS legacy transfer migration preserves pause, registry and exact payload');
  // Stop after the move itself but before updating the profile. A failed
  // write to the previous-generation ledger must not recreate old sidecars.
  const ledger = join(user, 'previous/movements.json');
  const movedAgain = join(legacy, 'relocated');
  const savedLedger = ledger + '.saved';
  await rename(ledger, savedLedger);
  await mkdir(ledger);
  await assert.rejects(configure({ download_dir: movedAgain }, true));
  assert.deepEqual(await readFile(join(movedAgain, id, file)), originals[0]);
  await assert.rejects(app.command({ type: 'resume', id }), /restart/i);
  await app.stop();
  app = undefined;
  assert.equal(
    (await json(join(user, 'transfers.json'))).records[0].path,
    toNamespacedPath(join(legacy, 'torrents', id)),
  );
  await stat(join(user, 'storage-change.json'));
  for (const suffix of ['', '.transfer.json', '.source']) {
    await assert.rejects(stat(join(legacy, 'torrents', id + suffix)), { code: 'ENOENT' });
  }
  await rmdir(ledger);
  await rename(savedLedger, ledger);
  app = await open(legacy);
  const resumed = await wait(
    async () => (await find(id))?.state === 'Paused' && find(id),
    'resumed move',
  );
  assert.equal(resumed.save_path, join(movedAgain, id));
  assert.deepEqual(await readFile(join(movedAgain, id, file)), originals[0]);
  assert.equal(
    (await json(ledger)).filter((m) => m.id === id && m.to === toNamespacedPath(movedAgain)).length,
    1,
  );
  assert.deepEqual(await json(join(user, 'previous/transfers.json')), registry);
  for (const journal of ['storage-change.json', 'storage-moves.json']) {
    await assert.rejects(stat(join(user, journal)), { code: 'ENOENT' });
  }
  console.log(
    'PASS interrupted move freezes writes and resumes exactly once with the paused transfer and recovery ledger',
  );
} finally {
  await cleanup(root, tr, source, app, other);
}

async function remount() {
  const root = await temporary();
  const directory = join(root, 'disk');
  const appAt = (name) => startApp(join(root, name), ['--download-dir', directory]);
  const payload = Buffer.from('Offline transfer');
  const info = {
    'piece length': 16384,
    name: 'data.bin',
    length: payload.length,
    pieces: createHash('sha1').update(payload).digest(),
  };
  const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
  const sidecar = join(directory, id + '.transfer.json');
  let first, second;
  try {
    await mkdir(join(directory, id), { recursive: true });
    await writeFile(join(directory, id, info.name), payload);
    first = await appAt('one');
    await assert.rejects(
      first.command({ type: 'storage_plan', path: join(root, 'one/state/previous/archive') }),
      /separate/i,
    );
    await first.command({ type: 'add_torrent', data: Array.from(bencode.encode({ info })) });
    await first.command({ type: 'pause', id });
    await first.stop();
    first = undefined;
    await rename(directory, directory + '.offline');
    first = await appAt('one');
    await wait(
      async () => (await first.api()).transfers.some((t) => t.id === id && t.state === 'Error'),
      'disconnected volume',
    );
    await rename(directory + '.offline', directory);
    second = await appAt('two');
    await second.command({ type: 'storage_recover', id });
    await wait(
      async () => (await second.api()).transfers.some((t) => t.id === id && t.active),
      'mounted in second profile',
    );
    const active = await readFile(sidecar, 'utf8');
    assert(JSON.parse(active).active);
    await assert.rejects(first.command({ type: 'resume', id }), /in use/i);
    await first.command({ type: 'pause', id });
    assert.equal(
      await readFile(sidecar, 'utf8'),
      active,
      'disconnected profile overwrote the new owner',
    );
    await first.stop();
    first = undefined;
    assert.equal(await readFile(sidecar, 'utf8'), active, 'shutdown rewrote another profile');
    console.log(
      'PASS reconnecting a volume does not let a disconnected profile overwrite the active owner',
    );
  } finally {
    await cleanup(root, first, second);
  }
}

async function legacyNames() {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    // Padding reserves the .pad directory. The old publisher wrote
    // .pad and .1.pad, while a new download uses .1.pad and .1.1.pad.
    const first = Buffer.from('left');
    const second = Buffer.from('next');
    const padding = Buffer.alloc(16384 - first.length - second.length);
    const info = {
      name: 'Previous',
      files: [
        { path: ['.pad', String(padding.length)], length: padding.length, attr: 'p' },
        { path: ['.pad'], length: first.length },
        { path: ['.1.pad'], length: second.length },
      ],
      'piece length': 16384,
      pieces: createHash('sha1')
        .update(Buffer.concat([padding, first, second]))
        .digest(),
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    const data = [...bencode.encode({ info })];
    const dir = join(root, 'app', 'downloads', id, info.name);
    const original = join(dir, '.pad');
    const shared = join(dir, '.1.pad');
    await mkdir(dir, { recursive: true });
    await writeFile(original, second);
    await writeFile(shared, second);
    const recover = () => app.command({ type: 'storage_recover', id, data });
    await assert.rejects(recover(), /original contents differ/);
    await assert.rejects(app.command({ type: 'add_torrent', data }), /original contents differ/);
    const base = join(root, 'app', 'downloads', id);
    await assert.rejects(stat(base + '.source'), { code: 'ENOENT' });
    await writeFile(base + '.source', Buffer.from(data));
    await assert.rejects(
      app.command({ type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + id }),
      /original contents differ/,
    );
    assert.equal((await app.api()).transfers.length, 0);
    await writeFile(original, first);
    await writeFile(base + '.resume', '');
    await recover();
    const transfer = async () => (await app.api()).transfers.find((t) => t.id === id);
    const ready = async () => (await transfer())?.progress === 1;
    await wait(ready, 'previous layout');
    await retainForRemoval(app, id, data);
    await wait(async () => !(await app.api()).cleanup.length, 'Pin released');
    const target = { kind: 'torrent', id, delete_files: false };
    const { revision } = await app.command({ type: 'preview_removal', target });
    await app.command({ type: 'remove', id, delete_files: false, revision });
    await wait(async () => !(await transfer()), 'originals detached');
    await rm(original);
    await assert.rejects(recover(), /Incomplete legacy catalog/);
    assert.deepEqual(await readFile(shared), second);
    await writeFile(original, first);
    await recover();
    await wait(ready, 'restored originals');
    assert.deepEqual(await readFile(original), first);
    assert.deepEqual(await readFile(shared), second);
    console.log(
      'PASS an incomplete old layout cannot overwrite the original with a different member',
    );
  } finally {
    await cleanup(root, app);
  }
}

await legacyNames();
await remount();
await storageCatalogs();
