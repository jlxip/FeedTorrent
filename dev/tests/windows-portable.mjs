import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { copyFile, cp, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve, toNamespacedPath } from 'node:path';
import bencode from 'bencode';
import { checkPrivateFile } from './private-file.mjs';
import { waitForImageRelease } from './windows-stop.mjs';
import { cleanup, hash, seed, startApp, temporary, wait } from './helpers.mjs';
import { managedPath, readAuthor } from './author-fixture.mjs';

assert.equal(process.platform, 'win32');
const candidate = resolve(process.env.FEEDTORRENT_TEST_BINARY || 'target/release/feedtorrent.exe');
const root = await temporary();
const first = join(root, 'Feed Torrent ñ');
const moved = join(root, 'Movido 日本');
const copy = join(root, 'Copia á');
const custom = moved + ' descargas';
const cwd = join(root, 'otro directorio');
const original = join(root, 'vídeo 中.bin');
const env = { ...process.env };
for (const name of Object.keys(env)) if (name.toUpperCase() === 'HOME') delete env[name];

const exe = (dir) => join(dir, 'feedtorrent.exe');
const launch = (dir, args = []) =>
  startApp(root, args, {
    binary: exe(dir),
    cwd,
    env,
    defaultData: true,
    defaultDownloads: true,
    freshStart: true,
  });
const key = (path) => toNamespacedPath(path).toLowerCase();
const same = (path, expected) => assert.equal(key(path), key(expected));
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
const missing = (path) => assert.rejects(stat(path), { code: 'ENOENT' });

// Model a volume that permits ordinary reads and writes but not WRITE_DAC.
// Limit the change to the DACL of a private fixture, leaving cleanup possible.
function denyPermissionChanges(file) {
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      [
        "$ErrorActionPreference = 'Stop'",
        '$file = $env:FT_TEST_FILE',
        '$acl = [IO.File]::GetAccessControl($file, [Security.AccessControl.AccessControlSections]::Access)',
        "if (!$acl.AreAccessRulesProtected) { throw 'Expected a private file' }",
        "$everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')",
        "$deny = [Security.AccessControl.FileSystemAccessRule]::new($everyone, 'ChangePermissions', 'Deny')",
        '$acl.AddAccessRule($deny)',
        '[IO.File]::SetAccessControl($file, $acl)',
      ].join('; '),
    ],
    { windowsHide: true, env: { ...process.env, FT_TEST_FILE: file } },
  );
}

function torrent(name) {
  const bytes = Buffer.from('local content of ' + name);
  const info = {
    name,
    length: bytes.length,
    'piece length': 16384,
    pieces: createHash('sha1').update(bytes).digest(),
  };
  const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
  return { id, name, bytes, data: Buffer.from(bencode.encode({ info })) };
}

async function snapshot(path) {
  const meta = await stat(path, { bigint: true });
  if (!meta.isDirectory()) return [meta.mtimeNs, hash(await readFile(path))];
  const files = {};
  for (const name of await readdir(path)) files[name] = await snapshot(join(path, name));
  return files;
}

const local = torrent('archivo ñ.bin');
const external = torrent('external.bin');
const next = torrent('new.bin');
const mapping = external.name + '\t' + original + '\n';
let app, other;
const storage = () => app.command({ type: 'storage_list' });
const pub = (body) => app.api('/api/publishing', body);
const transfer = (id, state) =>
  wait(
    async () => {
      const t = (await app.api()).transfers.find((item) => item.id === id);
      if (t?.error && state !== 'Error') throw Error(t.error);
      return t?.state === state && t;
    },
    state + ' ' + id,
  );

async function checkPortable(dir, activeRoot) {
  const torrents = join(dir, 'torrents');
  const user = join(dir, 'user');
  const { layout, records } = await json(join(user, 'transfers.json'));
  same(layout.profile, user);
  same(layout.current, activeRoot);
  const previous = activeRoot === torrents ? [] : [torrents];
  assert.deepEqual(layout.previous.map(key), previous.map(key));
  same(layout.detached[external.id], torrents);
  assert.equal(records.length, 1);
  same(records[0].path, join(torrents, local.id));
  const paused = await transfer(local.id, 'Paused');
  assert(!paused.active && paused.pinned);
  same(paused.save_path, records[0].path);
  assert.deepEqual(await readFile(join(paused.save_path, local.name)), local.bytes);
  assert.deepEqual(await readFile(join(torrents, local.id + '.source')), local.data);
  const list = await storage();
  assert.deepEqual(list.locations.map(key).sort(), [activeRoot, ...previous].map(key).sort());
  assert.deepEqual(list.unavailable, []);
  assert.equal(list.orphans.length, 1);
  const [orphan] = list.orphans;
  assert.equal(orphan.id, external.id);
  assert.equal(orphan.status, 'Ready');
  same(orphan.path, join(torrents, external.id));
  assert.equal(await readFile(join(torrents, external.id + '.external'), 'utf8'), mapping);
}

try {
  await mkdir(cwd);
  const torrents = join(first, 'torrents');
  for (const item of [local, external]) {
    await mkdir(join(torrents, item.id), { recursive: true });
    await writeFile(join(torrents, item.id + '.source'), item.data);
  }
  await writeFile(join(torrents, local.id, local.name), local.bytes);
  await writeFile(original, external.bytes);
  const originalFile = await snapshot(original);
  await writeFile(join(torrents, external.id + '.external'), mapping);
  await copyFile(candidate, exe(first));

  app = await launch(first);
  assert.deepEqual((await app.api()).transfers, []);
  assert.equal((await storage()).orphans.length, 2);
  await app.command({
    type: 'configure',
    settings: {
      ...(await app.api()).settings,
      webtorrent_trackers: [],
      webtorrent_stun_server: '',
    },
  });
  await app.command({ type: 'storage_recover', id: local.id });
  assert.equal((await transfer(local.id, 'Seeding')).progress, 1);
  await app.command({ type: 'pause', id: local.id });
  await assert.rejects(async () => {
    other = await launch(first);
  }, /already running|in use|locked/i);
  await assert.rejects(async () => {
    other = await launch(first, [
      '--data-dir',
      join(root, 'other'),
      '--download-dir',
      join(first, 'TORRENTS'),
    ]);
  }, /already|in use|locked/i);

  const password = 'isolated portability fixture';
  await pub({ action: 'create_key', password, confirmation: password });
  const { id } = await pub({ action: 'create_post', title: 'Notas' });
  const { revision, draft } = await pub({ action: 'get_post', id });
  draft.pages[0].body = 'Pendiente de edición';
  draft.pages[0].entries.push({ kind: 'torrent', name: 'local.torrent', data: [...local.data] });
  await pub({ action: 'save_draft', id, revision, draft });
  const { vault } = await readAuthor(join(first, 'user'));
  const replica = await readFile(join(first, 'user', 'replica-id.key'));
  await app.stop();
  await waitForImageRelease(exe(first));
  await rename(first, moved);
  app = await launch(moved);
  await checkPortable(moved, join(moved, 'torrents'));
  await missing(first);
  await app.command({
    type: 'configure',
    settings: { ...(await app.api()).settings, download_dir: custom },
    move_existing: false,
  });
  await app.stop();
  console.log('PASS executable defaults without HOME, exclusive locks, rename, Pin and pause');

  // Retain a competing copy on disk. A stale absolute path must not write through to it.
  await cp(moved, copy, { recursive: true });
  const untouched = await snapshot(moved);
  app = await launch(copy);
  await checkPortable(copy, custom);
  const localKey = join(copy, 'user', 'replica-id.key');
  assert.deepEqual(await readFile(localKey), replica);
  await checkPrivateFile(localKey);
  await checkPrivateFile(join(copy, 'user', 'author.json'));
  assert(!(await app.api()).warning.includes('Replica identification unavailable'));
  same((await app.api()).settings.download_dir, custom);
  assert.deepEqual((await readAuthor(join(copy, 'user'))).vault, vault);
  assert.equal((await app.api()).publishing.public_key, vault.public_key);
  const { draft: reopened } = await pub({ action: 'get_post', id });
  assert.equal(reopened.pages[0].body, draft.pages[0].body);
  const [entry] = reopened.pages[0].entries;
  const asset = managedPath(join(copy, 'user/posts', id, 'draft'), entry.data.source);
  assert.deepEqual(await readFile(asset), local.data);
  await app.command({ type: 'storage_recover', id: external.id });
  const recovered = await transfer(external.id, 'Seeding');
  same(recovered.save_path, join(copy, 'torrents', external.id));
  assert.equal(recovered.progress, 1);
  await app.command({ type: 'add_torrent', data: [...local.data] });
  await app.command({ type: 'add_torrent', data: [...next.data] });
  await app.command({ type: 'pause', id: next.id });
  same((await transfer(next.id, 'Paused')).save_path, join(custom, next.id));
  assert.equal((await app.api()).transfers.length, 3);
  assert.deepEqual((await storage()).orphans, []);
  await missing(join(custom, local.id));
  await missing(join(custom, external.id));
  await app.stop();
  console.log('PASS copied profile, author assets, old portable root and new custom destination');

  await rename(custom, custom + '.offline');
  app = await launch(copy);
  assert.deepEqual((await storage()).unavailable.map(key), [key(custom)]);
  same((await transfer(next.id, 'Error')).save_path, join(custom, next.id));
  await missing(join(copy, 'torrents', next.id));
  await missing(custom);
  await app.stop();
  await rename(custom + '.offline', custom);
  denyPermissionChanges(localKey);
  app = await launch(copy);
  same((await transfer(next.id, 'Paused')).save_path, join(custom, next.id));
  assert(!(await app.api()).warning.includes('Replica identification unavailable'));
  assert.deepEqual(await readFile(localKey), replica);
  await app.stop();
  assert.deepEqual(await snapshot(moved), untouched);
  assert.deepEqual(await snapshot(original), originalFile);
  assert.deepEqual(await readdir(cwd), []);
  console.log('PASS absent custom volume, remount and untouched external file and original copy');

  const locked = join(copy, 'relocated');
  denyPermissionChanges(join(copy, 'user', 'author.json'));
  await rename(join(copy, 'user'), locked);
  const preserved = await snapshot(locked);
  await assert.rejects(async () => {
    other = await launch(copy, ['--data-dir', locked]);
  }, /Cannot protect .*author[.]json.*change file permissions/);
  assert.deepEqual(await snapshot(locked), preserved);
  console.log(
    'PASS private replica needs only read access, denied protection preserves the relocated profile',
  );

  const profile = join('profiles', 'one');
  const dir = join(cwd, profile);
  const old = join(dir, 'downloads');
  const path = join(old, local.id);
  const legacy = {
    version: 4,
    settings: {
      download_dir: 'user/downloads',
      peer_port: 0,
      webtorrent_trackers: [],
      webtorrent_stun_server: '',
    },
    records: [{ id: local.id, path, magnet: false, active: false, seed: true }],
  };
  await mkdir(path, { recursive: true });
  await writeFile(join(path, local.name), local.bytes);
  await writeFile(join(old, local.id + '.source'), local.data);
  await writeFile(join(dir, 'transfers.json'), JSON.stringify(legacy));
  const port = createServer();
  await new Promise((ok, fail) => port.once('error', fail).listen(0, '127.0.0.1', ok));
  const previous = join(dir, 'previous');
  try {
    await assert.rejects(async () => {
      other = await launch(copy, [
        '--data-dir',
        profile,
        '--http-port',
        String(port.address().port),
      ]);
    }, /Web ports already in use|Cannot bind web port/);
  } finally {
    await new Promise((done) => port.close(done));
  }
  assert.equal((await json(join(dir, 'format.json'))).version, 1);
  assert.deepEqual(await json(join(previous, 'transfers.json')), legacy);
  await checkPrivateFile(join(previous, 'transfers.json'));
  assert((await stat(join(previous, 'movements.json'))).size > 0);
  const saved = await snapshot(previous);
  await missing(path);
  app = await launch(copy, ['--data-dir', profile]);
  assert.equal((await app.api()).transfers.length, 1);
  const migrated = await transfer(local.id, 'Paused');
  same(migrated.save_path, join(cwd, 'profiles', 'torrents', local.id));
  assert.deepEqual(await readFile(join(migrated.save_path, local.name)), local.bytes);
  assert.deepEqual(await snapshot(previous), saved);
  await app.stop();
  console.log(
    'PASS port failure after migration, previous generation and single transfer on restart',
  );
  app = await launch(copy, ['--data-dir', profile, '--download-dir', 'explicit']);
  const registry = await json(join(dir, 'transfers.json'));
  same(registry.layout.current, join(cwd, 'explicit'));
  await app.stop();
  assert.deepEqual(await snapshot(previous), saved);
  const marker = join(dir, 'format.json');
  await writeFile(marker, JSON.stringify({ version: 998 }));
  const before = await snapshot(dir);
  await assert.rejects(async () => {
    other = await launch(copy, ['--data-dir', profile]);
  }, /Unsupported storage format 998/);
  assert.deepEqual(await snapshot(dir), before);
  console.log('PASS CLI overrides, migration, previous generation and future format guard');
} finally {
  await cleanup(root, app, other);
}

// Read each file once, the first time FeedTorrent makes it available.
// libtorrent can have all pieces in memory with writes still queued on NTFS.
const download = await temporary();
let peer, receiver;
try {
  peer = await seed(join(download, 'sender'), [3 * 1024 ** 2 + 111, 5 * 1024 ** 2 + 23], {
    torrentHost: '127.0.0.1',
  });
  receiver = await startApp(download);
  await receiver.command({
    type: 'add_magnet',
    uri: 'magnet:?xt=urn:btih:' + peer.id + '&x.pe=127.0.0.1:' + peer.client.torrentPort,
  });
  const checked = new Set();
  await wait(async () => {
    const t = (await receiver.api()).transfers.find((row) => row.id === peer.id);
    if (!t) return false;
    if (t.error) throw Error(t.error);
    for (const [i, bytes] of peer.originals.entries()) {
      if (checked.has(i)) continue;
      const file = t.files.find((f) => f.name.endsWith('file-' + i + '.bin'));
      if (!file?.ready) continue;
      assert.equal(hash(await readFile(join(t.save_path, file.name))), hash(bytes));
      checked.add(i);
    }
    if (t.state !== 'Seeding') return false;
    assert.equal(t.progress, 1);
    assert.equal(checked.size, peer.originals.length);
    return true;
  }, 'completed files readable on disk');
  console.log('PASS files match on first ready snapshot, before closing the session');
} finally {
  await cleanup(download, peer, receiver);
}
