import { managedPath, readPost } from './author-fixture.mjs';
import { checkFileImports } from './file-import-fixtures.mjs';
import { sourceEntries } from './helpers.mjs';
import { verify, createPublicKey } from 'node:crypto';
import assert from 'node:assert/strict';
import {
  rmdir,
  chmod,
  mkdir,
  writeFile,
  open,
  readFile,
  stat,
  symlink,
  utimes,
  readdir,
  rename,
} from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { createWriteStream } from 'node:fs';
import WebTorrent from 'webtorrent';
import bencode from 'bencode';
import { temporary, startApp, wait, cleanup, dhtNetwork } from './helpers.mjs';
const verifyMutable = (signature, message, key) => {
  try {
    return verify(
      null,
      Buffer.from(message),
      createPublicKey({
        key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(key)]),
        type: 'spki',
        format: 'der',
      }),
      Buffer.from(signature),
    );
  } catch {
    return false;
  }
};
const root = await temporary();
let app, restored, network, client;
const digest = async (path) => {
  const hash = createHash('sha256');
  for await (const b of createReadStream(path)) hash.update(b);
  return hash.digest('hex');
};
const create = async (title, paths, copy = true, post = false) => {
  const d = await app.api('/api/creation', { action: 'create_draft' });
  const { entries } = await sourceEntries(paths);
  d.draft.pages[0].title = title;
  d.draft.pages[0].entries = entries;
  return app.api('/api/creation', {
    action: 'save_draft',
    id: d.id,
    revision: d.revision,
    post,
    copy_files: copy,
    draft: d.draft,
  });
};
const generate = async (d) => {
  await app.api('/api/creation', { action: 'create_torrent', id: d.id, revision: d.revision });
  return wait(async () => {
    const current = await app.api('/api/creation', { action: 'get_draft', id: d.id });
    if (current.error) throw Error(current.error);
    return current.result && current;
  }, 'created torrent');
};
const complete = async (id, target = app) =>
  wait(async () => {
    const t = (await target.api()).transfers.find((t) => t.id === id);
    if (t?.error) throw Error(t.error);
    return t?.progress === 1 && t.state === 'Seeding' && t;
  }, 'created source seeding');

async function checkRecreate(other) {
  const name = 'recreated.txt',
    file = join(root, name);
  const bytes = Buffer.from('New torrent from the same source');
  await writeFile(file, bytes);
  const prepare = () => create('Recreate', [file]);
  const first = await complete((await generate(await prepare())).result);
  const { id, save_path: folder } = first;
  const sidecar = folder + '.transfer.json';
  const original = await readFile(sidecar);
  const checkpoint = async () =>
    JSON.parse(await readFile(join(root, 'app/state/posts.json'), 'utf8')).checkpoint;
  const retire = async () => {
    await app.command({ type: 'pause', id });
    const p = await app.command({ type: 'preview_removal', target: { kind: 'unpin', id } });
    await app.command({ type: 'set_pin', id, pinned: false, revision: p.revision });
    await wait(async () => {
      const s = await app.api();
      return !s.transfers.some((t) => t.id === id) && !s.cleanup.length;
    }, 'created transfer removed');
    assert((await checkpoint()).suppressed.includes(id));
  };
  await retire();
  // Matching paths and lengths do not prove that the local copy is complete.
  const path = join(folder, first.files[0].name),
    damaged = Buffer.alloc(bytes.length, 42);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, damaged);
  const draft = await prepare();
  await assert.rejects(generate(draft), /Cannot reuse the existing torrent/);
  const saved = await app.api('/api/creation', { action: 'get_draft', id: draft.id });
  assert.equal(saved.phase, 'Draft');
  assert.equal(saved.draft.pages[0].entries.length, 1);
  assert.deepEqual(await readFile(path), damaged);
  const previous = await checkpoint();
  assert(previous.suppressed.includes(id) && !previous.approvals.includes(id));
  assert(!(await app.api()).transfers.some((t) => t.id === id));
  await rename(folder, join(root, 'damaged'));
  // An absent payload does not make an older manifest disposable.
  await writeFile(sidecar, original, { flag: 'wx' });
  await assert.rejects(generate(saved), /Torrent destination exists/);
  assert.deepEqual(await readFile(sidecar), original);
  await rename(sidecar, join(root, 'damaged.transfer.json'));
  const retry = await app.api('/api/creation', { action: 'get_draft', id: draft.id });
  assert.notEqual(retry.operation, saved.operation);
  await assert.rejects(
    app.api('/api/creation', { action: 'cancel', id: retry.id, operation: saved.operation }),
    /Creation superseded/,
  );
  // Seeding this new transfer must not depend on rewriting another one.
  const manifest = other.save_path + '.transfer.json';
  await rename(manifest, manifest + '.saved');
  try {
    await mkdir(manifest);
    assert.equal((await generate(retry)).result, id);
  } finally {
    await rmdir(manifest);
    await rename(manifest + '.saved', manifest);
  }
  await complete(id);
  const approved = await checkpoint();
  assert(approved.approvals.includes(id) && !approved.suppressed.includes(id));
  await retire();
  // A previous external reference cannot satisfy a new local copy.
  await mkdir(folder);
  const external = folder + '.external',
    mapping = first.files[0].name + '\t' + file + '\n';
  await writeFile(external, mapping, { flag: 'wx' });
  const copy = await prepare();
  await assert.rejects(generate(copy), /different source paths or copy settings/);
  assert.equal(await readFile(external, 'utf8'), mapping);
  await rename(external, join(root, 'damaged.external'));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  const fresh = await app.api('/api/creation', { action: 'get_draft', id: copy.id });
  assert.equal((await generate(fresh)).result, id);
  await complete(id);
  assert.deepEqual(await readFile(file), bytes);
  await retire();
  console.log(
    'PASS creation preserves an occupied folder and seeds a verified copy independently of other manifests',
  );
}
try {
  const sources = join(root, 'sources');
  await mkdir(join(sources, 'folder', 'nested'), { recursive: true });
  await writeFile(
    join(sources, 'folder', 'nested', 'data.txt'),
    'source bytes for a conventional torrent',
  );
  await writeFile(join(sources, 'folder', 'cross-file.bin'), Buffer.alloc(700003, 19));
  network = await dhtNetwork({ verify: verifyMutable });
  const flags = ['--dht-bootstrap', network.bootstrap.map((n) => `${n.host}:${n.port}`).join(',')];
  app = await startApp(join(root, 'app'), flags);

  await symlink(
    join(sources, 'folder'),
    join(sources, 'unsafe-link'),
    process.platform === 'win32' ? 'junction' : undefined,
  );
  await assert.rejects(() => sourceEntries([join(sources, 'unsafe-link')]), /symlink/i);
  const settings = (await app.api()).settings;
  await app.command({ type: 'configure', settings: { ...settings, seed_by_default: false } });
  let d = await create('Copied folder', [join(sources, 'folder')]);
  assert.equal((await app.api()).publishing.has_key, false);
  await app.stop();
  app = await startApp(join(root, 'app'), flags);
  assert.equal(
    (await app.api('/api/creation', { action: 'get_draft', id: d.id })).draft.pages[0].title,
    'Copied folder',
  );
  // Adoption is final even when the draft's private copies cannot
  // be retired until the next start.
  const copies = join(root, 'app', 'state', 'posts', 'drafts', d.id, 'files');
  const mode = (await stat(copies)).mode;
  const blocked = process.platform !== 'win32' && process.getuid() !== 0;
  let generated, successor;
  if (blocked) await chmod(copies, 0o500);
  try {
    generated = await generate(d);
    assert.equal(generated.phase, 'Created');
    if (blocked) assert((await readdir(copies)).length > 0);
    await app.stop();
    app = await startApp(join(root, 'app'), flags);
    const completedDraft = await app.api('/api/creation', {
      action: 'get_draft',
      id: generated.id,
    });
    assert.equal(completedDraft.result, generated.result);
    assert.equal(completedDraft.phase, 'Created');
    if (blocked) {
      successor = await app.api('/api/creation', { action: 'create_draft' });
      await assert.rejects(
        app.api('/api/creation', { action: 'get_draft', id: generated.id }),
        /Draft unavailable/,
      );
    } else {
      assert.deepEqual(await readdir(copies), []);
    }
  } finally {
    if (blocked) await chmod(copies, mode);
  }
  if (successor) {
    await app.stop();
    app = await startApp(join(root, 'app'), flags);
    const current = await app.api('/api/creation', { action: 'get_draft', id: successor.id });
    assert.equal(current.id, successor.id);
    await assert.rejects(
      app.api('/api/creation', { action: 'get_draft', id: generated.id }),
      /Draft unavailable/,
    );
    assert.deepEqual(
      await readdir(copies).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
        return [];
      }),
      [],
    );
    await app.api('/api/creation', {
      action: 'delete_draft',
      id: successor.id,
      revision: successor.revision,
    });
  }
  const copied = await complete(generated.result);
  const response = await fetch(app.url + '/api/torrent?id=' + copied.id, {
    headers: { Cookie: app.cookie },
  });
  assert(response.ok);
  const metainfo = Buffer.from(await response.arrayBuffer());
  const info = bencode.decode(metainfo).info;
  assert(!info.bep49);
  assert.equal(info.files.length, 2);
  assert(!metainfo.includes(Buffer.from(sources)));
  assert(
    info.files.some(
      (f) => f.path.map((x) => Buffer.from(x).toString()).join('/') === 'folder/nested/data.txt',
    ),
  );
  client = new WebTorrent({ dht: false, tracker: false, lsd: false });
  client.on('error', (e) => console.error(e));
  const torrent = await new Promise((resolve, reject) => {
    const t = client.add(metainfo, { path: join(root, 'independent') });
    t.once('metadata', () => resolve(t));
    t.once('error', reject);
    t.once('ready', () => resolve(t));
  });
  torrent.addPeer(`127.0.0.1:${(await app.api()).listen_port}`);
  await wait(() => torrent.done, 'independent download');
  for (const file of torrent.files) {
    const target = join(root, 'independent', file.path);
    assert.equal(await digest(target), await digest(join(copied.save_path, file.path)));
  }
  await new Promise((resolve) => client.destroy(resolve));
  client = undefined;
  console.log(
    'PASS durable keyless draft, legacy source compatibility, v1 metainfo and independent exact-byte download',
  );
  await checkRecreate(copied);
  // Equal lengths cannot expose a mix-up between logical and physical file order.
  const prefix = 'x'.repeat(239);
  const names = [prefix + 'x'.repeat(11), prefix + 'a'.repeat(7) + '.bin'];
  const longSources = names.map((name) => join(sources, name));
  for (const [index, path] of longSources.entries()) {
    await writeFile(path, Buffer.alloc(17_345, 33 + index));
  }
  const longTorrentIds = [];
  for (const [title, copy] of [
    ['Referenced', false],
    ['.legacy-originals', true],
  ]) {
    const draft = await create(title, longSources, copy);
    const transfer = await complete((await generate(draft)).result);
    const metadata = await fetch(app.url + '/api/torrent?id=' + transfer.id, {
      headers: { Cookie: app.cookie },
    });
    assert(metadata.ok);
    const { info } = bencode.decode(Buffer.from(await metadata.arrayBuffer()));
    assert.equal(Buffer.from(info.name).toString(), title);
    assert.deepEqual(
      info.files.map((file) => Buffer.from(file.path[0]).toString()),
      names,
    );
    assert.equal(transfer.files.length, names.length);
    if (!copy) {
      const expected = transfer.files.map((file, i) => file.name + '\t' + longSources[i] + '\n');
      const manifest = join(root, 'app/downloads', transfer.id + '.external');
      assert.equal(await readFile(manifest, 'utf8'), expected.join(''));
    }
    for (const [index, source] of longSources.entries()) {
      const file = join(transfer.save_path, transfer.files[index].name);
      if (copy) assert.equal(await digest(file), await digest(source));
      else await assert.rejects(() => stat(file), { code: 'ENOENT' });
    }
    longTorrentIds.push(transfer.id);
  }
  console.log(
    'PASS original torrent names survive host path normalization for copies and references',
  );
  const original = join(sources, 'external.bin');
  await writeFile(original, Buffer.alloc(2 * 1024 * 1024, 37));
  const before = await digest(original);
  d = await create('External source', [original], false);
  const external = await generate(d);
  let source = await complete(external.result);
  await app.stop();
  app = await startApp(join(root, 'app'), flags);
  source = await complete(source.id);
  for (const id of longTorrentIds) await complete(id);
  await rename(original, original + '.moved');
  await wait(
    async () => (await app.api()).transfers.find((t) => t.id === source.id)?.error,
    'missing original detected',
  );
  await rename(original + '.moved', original);
  await app.command({ type: 'resume', id: source.id });
  await complete(source.id);
  const old = await stat(original);
  await writeFile(original, Buffer.alloc(2 * 1024 * 1024, 38));
  await utimes(original, old.atime, old.mtime);
  await app.stop();
  app = await startApp(join(root, 'app'), flags);
  await wait(
    async () => (await app.api()).transfers.find((t) => t.id === source.id)?.error,
    'modified original detected',
  );
  const mutated = await digest(original);
  const preview = await app.command({
    type: 'preview_removal',
    target: { kind: 'unpin', id: source.id },
  });
  await app.command({ type: 'set_pin', id: source.id, pinned: false, revision: preview.revision });
  await wait(
    async () => !(await app.api()).transfers.some((t) => t.id === source.id),
    'external source removed',
  );
  assert.notEqual(mutated, before);
  assert.equal(await digest(original), mutated);
  assert.equal((await stat(original)).size, 2 * 1024 * 1024);
  console.log('PASS read-only originals survive restart, corruption detection and delete-files');
  const large = join(sources, 'large.bin');
  const fd = await open(large, 'w');
  await fd.truncate(270 * 1024 * 1024);
  await fd.close();
  d = await create('Large copied payload', [large], true);
  const largeCommon = await generate(d);
  await complete(largeCommon.result);
  let post = await create('Mixed files', [large, ...longSources], false, true);
  post.draft.pages[0].body = 'Large embedded content';
  const linked = await sourceEntries([join(sources, 'folder')]);
  linked.entries[0].linked = true;
  linked.entries[0].copy = false;
  post.draft.pages[0].entries.push(...linked.entries);
  post = await app.api('/api/creation', {
    action: 'save_draft',
    id: post.id,
    revision: post.revision,
    post: true,
    copy_files: false,
    draft: post.draft,
  });
  const password = 'creation native test password';
  const bound = await app.api('/api/creation', {
    action: 'bind_post',
    id: post.id,
    revision: post.revision,
    password,
    confirmation: password,
  });
  await app.api('/api/publishing', {
    action: 'publish',
    id: bound.id,
    revision: bound.revision,
    password,
  });
  let phase = '';
  await wait(
    async () => {
      const snapshot = await app.api();
      const p = snapshot.publishing.posts.find((p) => p.id === bound.id);
      const next = JSON.stringify([p?.phase, p?.error, snapshot.dht_nodes]);
      if (phase !== next) {
        phase = next;
        console.log('POST', phase);
      }
      if (p?.error && !p.operation) throw Error(p.error);
      return p?.published_sequence === '0';
    },
    'mixed post published',
    120000,
  );
  assert(
    (await app.api()).transfers.some(
      (t) => t.total >= 270 * 1024 * 1024 && t.kind === 'owned_catalog' && t.progress === 1,
    ),
  );
  const author = await readPost(join(root, 'app/state'), bound.id);
  const linkedId = author.history.find((id) => id !== author.published.root);
  assert(linkedId);
  assert.notEqual(linkedId, copied.id);
  const archive = join(root, 'large.zip');
  const backup = await fetch(app.url + '/api/publishing/backup?full=true', {
    headers: { Cookie: app.cookie },
  });
  assert(backup.ok);
  assert.equal(backup.headers.get('content-type'), 'application/zip');
  await pipeline(Readable.fromWeb(backup.body), createWriteStream(archive));
  assert((await stat(archive)).size > 256 * 1024 * 1024);
  restored = await startApp(join(root, 'restored'), flags);
  const imported = await fetch(restored.url + '/api/publishing/import', {
    method: 'POST',
    headers: {
      Cookie: restored.cookie,
      Origin: restored.url,
      'Content-Type': 'application/zip',
      'X-FeedTorrent-Password': Buffer.from(password).toString('hex'),
    },
    body: createReadStream(archive),
    duplex: 'half',
  });
  assert(imported.ok, await imported.text());
  await restored.stop();
  restored = await startApp(join(root, 'restored'), flags);
  const catalog = await wait(
    async () =>
      (await restored.api()).transfers.find(
        (t) => t.id === author.published.root && t.total >= 270 * 1024 * 1024 && t.progress === 1,
      ),
    'large restored catalog',
  );
  const restoredState = join(root, 'restored/state'),
    restoredPost = await readPost(restoredState, bound.id),
    draftDir = join(restoredState, 'posts', bound.id, 'draft');
  assert.deepEqual(restoredPost.history, author.history);
  assert.equal(restoredPost.active, false);
  const entries = restoredPost.draft.pages[0].entries.filter((e) => e.kind === 'files');
  assert.equal(entries.length, 2 + names.length);
  for (const name of names) {
    assert(entries.some((entry) => entry.files.some((file) => file.path[0] === name)));
  }
  for (const entry of entries) {
    assert.equal(entry.copy, true);
    for (const file of entry.files) {
      const expected = await digest(join(sources, ...file.path));
      assert.equal(await digest(managedPath(draftDir, file.source)), expected);
    }
  }
  const transferRoot = join(root, 'restored/downloads');
  const restoredInfo = bencode.decode(
    await readFile(join(transferRoot, catalog.id + '.source')),
  ).info;
  const members = restoredInfo.files.filter((file) => !Buffer.from(file.attr ?? []).includes('p'));
  for (const [index, name] of names.entries()) {
    const offset = members.findIndex((file) => Buffer.from(file.path.at(-1)).toString() === name);
    assert(offset >= 0);
    const file = join(catalog.save_path, catalog.files[offset].name);
    assert.equal(await digest(file), await digest(longSources[index]));
  }
  const linkedTransfer = await wait(
    async () => (await restored.api()).transfers.find((t) => t.id === linkedId && t.progress === 1),
    'restored linked torrent',
  );
  assert.equal(linkedTransfer.files.length, 2);
  for (const file of linkedTransfer.files) {
    const [, ...parts] = file.name.split('/');
    assert.equal(
      await digest(join(transferRoot, linkedId, file.name)),
      await digest(join(sources, ...parts)),
    );
  }
  for (const unrelated of [largeCommon.result, copied.id]) {
    await assert.rejects(() => stat(join(transferRoot, unrelated)), { code: 'ENOENT' });
    await assert.rejects(() => stat(join(transferRoot, unrelated + '.source')), { code: 'ENOENT' });
  }
  console.log(
    'PASS streamed 270 MiB author ZIP restores embedded and linked files, excluding unrelated transfers',
  );
  // The conflict precedes reservation, but the copied payload still needs cleanup.
  const downloads = join(root, 'app/downloads');
  const preparations = async () =>
    (await readdir(downloads)).filter((name) => name.startsWith('.create-')).sort();
  const prior = join(downloads, linkedId + '.source');
  const originalSource = await readFile(prior);
  const existing = await preparations();
  const attachment = join(sources, 'folder', 'cross-file.bin');
  const attachmentDigest = await digest(attachment);
  const publish = (action, fields) => app.api('/api/publishing', { action, ...fields });
  const { id } = await publish('create_post', { title: 'Conflicting attachment' });
  const { draft, revision } = await publish('get_post', { id });
  draft.pages[0].entries = [{ ...linked.entries[0], copy: true }];
  const saved = await publish('save_draft', { id, revision, draft });
  try {
    await writeFile(prior, metainfo);
    await publish('publish', { id, revision: saved.revision, password });
    const error = await wait(async () => {
      const current = (await app.api()).publishing.posts.find((p) => p.id === id);
      return !current.operation && current.error;
    }, 'linked source conflict');
    assert.match(error, /Linked torrent source conflicts/);
    assert.deepEqual(await readFile(prior), metainfo);
    assert.deepEqual(await preparations(), existing);
    assert.equal(await digest(attachment), attachmentDigest);
  } finally {
    await writeFile(prior, originalSource);
  }
  console.log('PASS linked source conflict removes only its own staging payload');
  const canceled = await create('Canceled large copy', [large]);
  await app.api('/api/creation', {
    action: 'create_torrent',
    id: canceled.id,
    revision: canceled.revision,
  });
  let running = await app.api('/api/creation', { action: 'get_draft', id: canceled.id });
  await app.api('/api/creation', {
    action: 'cancel',
    id: canceled.id,
    operation: running.operation,
  });
  await wait(
    async () =>
      (await app.api('/api/creation', { action: 'get_draft', id: canceled.id })).phase === 'Draft',
    'canceled creation',
  );
  assert(
    !(await readdir(join(root, 'app', 'downloads'))).some((n) =>
      n.startsWith('.create-' + canceled.id),
    ),
  );
  console.log('PASS cancellation preserves draft and removes its staging payload');
} finally {
  if (client) await new Promise((r) => client.destroy(r));
  await cleanup(root, app, restored);
  if (network) await network.stop();
}

await checkFileImports();
