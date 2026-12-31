import { evidencePath } from './runtime.mjs';
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { postFixture, magnet } from './post-fixtures.mjs';
import { cleanup, hash, startApp, temporary, wait } from './helpers.mjs';

// A rejected command must not take effect on a later tick or restart.
async function rejectPostWrite(request) {
  const obstacle = join(root, 'app/state/posts.tmp');
  await mkdir(obstacle);
  try {
    await assert.rejects(app.command(request), /Unsafe temporary file/);
  } finally {
    await rm(obstacle, { recursive: true });
  }
}

async function rejectPermissionWrites(id, request) {
  const state = join(root, 'app/state');
  const manifest = join(root, 'app/downloads', id + '.transfer.json');
  const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
  const permissions = async () => {
    const { checkpoint } = await read(join(state, 'posts.json'));
    const record = (await read(join(state, 'transfers.json'))).records.find((r) => r.id === id);
    return {
      approved: checkpoint.approvals.includes(id),
      suppressed: checkpoint.suppressed.includes(id),
      manual: checkpoint.manual_downloads?.[fx.postId]?.includes(id) ?? false,
      held: record.held,
      active: record.active,
      manifest: await read(manifest),
    };
  };
  const before = await permissions();
  if (request.type === 'pause') assert(before.active);
  else if (request.type === 'resume') assert(!before.active);
  else assert(before.held && !before.approved);
  for (const file of [manifest, join(state, 'transfers.json'), join(state, 'posts.json')]) {
    const obstacle = file.slice(0, -4) + 'tmp';
    await mkdir(obstacle);
    try {
      await assert.rejects(app.command(request), /Unsafe temporary file/);
      assert.deepEqual(await permissions(), before);
    } finally {
      await rm(obstacle, { recursive: true });
    }
    const transfer = (await app.api()).transfers.find((t) => t.id === id);
    assert.equal(transfer.held, before.held);
    assert.equal(transfer.active, before.active);
  }
}

async function checkCatalogRetention(dir, { head, content }) {
  app = await startApp(dir);
  // Neither transfer was opened through the other. The first removal preview
  // must discover the reference in film.torrent, even after a read failure.
  await app.command({ type: 'add_torrent', data: Array.from(head.bytes) });
  await app.command({ type: 'add_magnet', uri: magnet(content.id) });
  const catalog = await wait(
    async () =>
      (await app.api()).transfers.find(
        (t) => t.id === head.id && t.progress === 1 && t.files.every((f) => f.ready),
      ),
    'pinned catalog download',
  );
  const initialFile = catalog.files.find((f) => f.name.endsWith('film.torrent'));
  const initialPath = join(catalog.save_path, initialFile.name);
  await rename(initialPath, initialPath + '.unavailable');
  try {
    await app.command({ type: 'pause', id: head.id });
  } finally {
    await rename(initialPath + '.unavailable', initialPath);
  }
  const preview = (id) => app.command({ type: 'preview_removal', target: { kind: 'unpin', id } });
  // An interrupted restore must not turn a pinned parent into an empty catalog.
  await app.stop();
  const source = join(dir, 'downloads', head.id + '.source');
  await rename(source, source + '.unavailable');
  try {
    app = await startApp(dir);
    await assert.rejects(preview(content.id), /Unable to check catalog/);
    await app.stop();
  } finally {
    await rename(source + '.unavailable', source);
  }
  app = await startApp(dir);
  // A paused handle can start at zero verified bytes until explicitly resumed.
  await assert.rejects(preview(content.id), /Unable to check catalog.*verification pending/);
  assert.equal((await app.api()).transfers.find((t) => t.id === head.id).active, false);
  await app.command({ type: 'resume', id: head.id });
  // Resume can return before the disk check. The first preview may wait
  // for verification but must never offer to delete the protected child.
  await preview(content.id).then(
    (result) => assert.deepEqual(result.protected, [content.id]),
    (error) => assert.match(error.message, /Unable to check catalog.*verification pending/),
  );
  await wait(
    async () =>
      (await app.api()).transfers.some(
        (t) => t.id === head.id && t.progress === 1 && t.files.every((f) => f.ready),
      ),
    'catalog restored',
  );
  await app.command({ type: 'pause', id: head.id });
  const file = catalog.files.find((f) => f.name.endsWith('film.torrent'));
  const path = join(catalog.save_path, file.name);
  await rename(path, path + '.unavailable');
  try {
    await assert.rejects(preview(content.id), /Unable to check catalog/);
    assert.deepEqual((await preview(head.id)).deleting, [head.id]);
  } finally {
    await rename(path + '.unavailable', path);
  }
  assert.deepEqual((await preview(content.id)).protected, [content.id]);
}

async function downloadedHead(app, fx) {
  let offered = false;
  return wait(async () => {
    const { transfers, listen_port } = await app.api();
    const t = transfers.find((t) => t.id === fx.head.id);
    if (!t) return;
    if (t.progress === 1 && t.files.every((f) => f.ready)) return t;
    // The follower resolves the signed head on its own. Its announcement
    // need not reach any of our bootstrap nodes, so let the seed connect
    // once the follower has requested this catalog.
    if (!offered && t.active) {
      fx.head.torrent.addPeer('127.0.0.1:' + listen_port);
      offered = true;
    }
  }, 'followed catalog download');
}

async function checkSupersededRemoval(app, fx) {
  const { id } = fx.head;
  await app.command({ type: 'follow_post', uri: fx.postMagnet, config: config() });
  const catalog = await downloadedHead(app, fx);
  const file = join(
    catalog.save_path,
    catalog.files.find((f) => f.name.endsWith('film.torrent')).name,
  );
  const marker = join(catalog.save_path, 'untracked');
  const remove = async (delete_files) => {
    const target = { kind: 'torrent', id, delete_files };
    const { revision } = await app.command({ type: 'preview_removal', target });
    return app.command({ type: 'remove', id, delete_files, revision });
  };
  await writeFile(marker, 'Untracked');
  await assert.rejects(remove(true), /Unexpected file/);
  const [failed] = (await app.api()).cleanup;
  assert.match(failed.error, /Unexpected file/);
  await rm(marker);
  await remove(false);
  assert.deepEqual(await readFile(file), Buffer.from(fx.content.bytes));
  await app.command({ type: 'open_catalog', post: fx.postId, id });
  assert.equal((await downloadedHead(app, fx)).pinned, false);
  await assert.rejects(
    app.command({ type: 'retry_cleanup', id: failed.id }),
    /Cleanup unavailable/,
  );
  assert.deepEqual((await app.api()).cleanup, []);
  assert.deepEqual(await readFile(file), Buffer.from(fx.content.bytes));
}

async function checkRefollowDuringCleanup(app, fx, next) {
  const prior = (await app.api()).transfers.find((t) => t.id === fx.head.id);
  const marker = join(prior.save_path, 'untracked');
  await writeFile(marker, 'Untracked');
  await app.deletePost('followed', fx.postId);
  const job = await wait(
    async () => (await app.api()).cleanup.find((j) => j.error),
    'failed post cleanup',
  );
  assert.match(job.error, /Unexpected file/);
  // Follow again before removing the obstruction. The old cleanup must
  // preserve the same file even though the native handle cannot reopen yet.
  const file = join(prior.save_path, prior.files.find((f) => f.name.endsWith('film.torrent')).name);
  const original = await stat(file);
  const requests = fx.head.requests;
  await app.command({
    type: 'follow_post',
    uri: fx.postMagnet,
    config: config('current_catalog', 1),
  });
  await rm(marker);
  await app.command({ type: 'retry_cleanup', id: job.id });
  await wait(async () => !(await app.api()).cleanup.length, 'retire previous subscription');
  assert.equal((await stat(file)).ino, original.ino);
  assert.deepEqual(await readFile(file), Buffer.from(fx.content.bytes));
  await app.command({ type: 'refresh_post', id: fx.postId });
  await indexed(fx.head);
  assert.equal(fx.head.requests, requests);
  await writeFile(marker, 'Untracked');
  await app.deletePost('followed', fx.postId);
  const retry = await wait(
    async () => (await app.api()).cleanup.find((j) => j.error),
    'second failed withdrawal',
  );
  assert.match(retry.error, /Unexpected file/);
  await rm(marker);
  await fx.publish({ id: next }, 102);
  await app.command({
    type: 'follow_post',
    uri: fx.postMagnet,
    config: config('current_catalog', 1),
  });
  await app.command({ type: 'refresh_post', id: fx.postId });
  const transfer = async () => (await app.api()).transfers.find((t) => t.id === next);
  await wait(async () => {
    const post = (await app.api()).posts.find((p) => p.id === fx.postId);
    const catalog = post?.catalogs.find((c) => c.id === next);
    if (catalog?.error) throw Error(catalog.error);
    return transfer();
  }, 'request the new revision');
  await app.command({ type: 'retry_cleanup', id: retry.id });
  await wait(async () => !(await app.api()).cleanup.length, 'retire the previous revision');
  const current = await transfer();
  assert(current.active && current.held && !current.pinned);
  assert(current.used_by.includes('followed:' + fx.postId));
}

async function pendingUnpin(app, { id, bytes }) {
  await app.command({ type: 'add_torrent', data: Array.from(bytes) });
  await app.command({ type: 'pause', id });
  const other = (await app.api()).transfers.find((t) => t.id === id);
  const marker = join(other.save_path, 'untracked');
  await writeFile(marker, 'Keep this file');
  const { revision } = await app.command({
    type: 'preview_removal',
    target: { kind: 'unpin', id },
  });
  await app.command({ type: 'set_pin', id, pinned: false, revision });
  const pending = (await app.api()).cleanup.find((job) => job.target.id === id);
  assert.match(pending.error, /Unexpected file/);
  await rm(marker);
  return pending.id;
}

async function checkRemoveKeepingFiles(app, fx, other) {
  const { id } = fx.head;
  await app.command({ type: 'follow_post', uri: fx.postMagnet, config: config() });
  const catalog = await downloadedHead(app, fx);
  assert(!catalog.pinned && catalog.used_by.includes('followed:' + fx.postId));
  await app.command({ type: 'pause', id });
  const file = join(
    catalog.save_path,
    catalog.files.find((f) => f.name.endsWith('film.torrent')).name,
  );
  const target = { kind: 'torrent', id, delete_files: false };
  const job = await pendingUnpin(app, other);
  await rename(file, file + '.unavailable');
  try {
    // The full scan for Unpin must wait. Remove can proceed despite the post.
    await app.command({ type: 'retry_cleanup', id: job });
    assert.deepEqual(
      (await app.api()).cleanup.map((j) => j.id),
      [job],
    );
    const preview = await app.command({ type: 'preview_removal', target });
    assert.deepEqual(preview.deleting, [id]);
    await app.command({ type: 'remove', id, delete_files: false, revision: preview.revision });
    await wait(async () => {
      const snapshot = await app.api();
      return !snapshot.transfers.some((t) => t.id === id) && !snapshot.cleanup.length;
    }, 'Remove keeping files');
    assert((await app.api()).posts.some((p) => p.id === fx.postId));
    assert.deepEqual(await readFile(file + '.unavailable'), Buffer.from(fx.content.bytes));
  } finally {
    await rename(file + '.unavailable', file);
  }
}

const report = {
  time: new Date().toISOString(),
  checks: [],
};
const pass = (s) => {
  report.checks.push(s);
  console.log('PASS', s);
};
let app, fx;
const root = await temporary();
const config = (mode = 'current_catalog', automatic_limit = 8 * 1024 * 1024) => ({
  name: 'Reading list',
  mode,
  automatic_limit,
});
const post = async () => (await app.api()).posts.find((f) => f.id === fx.postId);
const indexed = async (catalog) =>
  wait(async () => {
    let p;
    try {
      p = await app.command({
        type: 'catalog_page',
        post: fx.postId,
        catalog: catalog.id,
        offset: 0,
      });
    } catch (e) {
      if (/Catalog not found/.test(e.message)) return false;
      throw e;
    }
    return (
      p.entries.length === catalog.entries.length &&
      p.entries.every((e) => e.kind !== 'pending' || e.error) &&
      p
    );
  }, 'indexed catalog');
try {
  fx = await postFixture(root);
  const args = ['--dht-bootstrap', fx.bootstrap];
  app = await startApp(join(root, 'app'), args);
  const inspected = await app.command({
    type: 'inspect_source',
    uri: fx.postMagnet + '&dn=Equivalent',
  });
  assert.deepEqual(inspected, { ok: true, kind: 'post', magnet: fx.postMagnet, id: fx.postId });
  assert.deepEqual((await app.api()).posts, []);
  assert.deepEqual((await app.api()).transfers, []);
  assert.equal(fx.head.requests, 0);
  assert.equal(fx.contentRequests, 0);
  pass(
    'post identification returns canonical identity without following or fetching metadata/content',
  );
  const follow = { type: 'follow_post', uri: fx.postMagnet, config: config('current_catalog', 1) };
  await rejectPostWrite(follow);
  assert.equal(await post(), undefined);
  const stopOffering = fx.offerHeadOnAnnounce((await app.api()).listen_port);
  await app.command(follow);
  let t = await wait(
    async () =>
      (await app.api()).transfers.find(
        (t) => t.id === fx.head.id && t.state === 'Awaiting approval',
      ),
    'DHT post resolution/metadata',
  ).finally(stopOffering);
  assert.equal(t.verified, 0);
  assert(t.held);
  await rejectPostWrite({ type: 'configure_post', id: fx.postId, config: config() });
  assert.equal((await post()).automatic_limit, 1);
  await rejectPermissionWrites(t.id, { type: 'pause', id: t.id });
  assert.equal(fx.head.requests, 0);
  assert.equal(fx.contentRequests, 0);
  await assert.rejects(() => app.command({ type: 'resume', id: t.id }), /approval/);
  await app.stop();
  app = await startApp(join(root, 'app'), args);
  await wait(
    async () =>
      (await app.api()).transfers.some(
        (t) => t.id === fx.head.id && t.state === 'Awaiting approval',
      ),
    'held restoration',
  );
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(fx.head.requests, 0);
  pass(
    'real DHT → BEP46 → BEP9/10; metadata hold survives restart and Resume without a single payload request',
  );
  const removedCatalog = await app.command({
    type: 'preview_removal',
    target: { kind: 'torrent', id: t.id, delete_files: true },
  });
  await app.command({
    type: 'remove',
    id: t.id,
    delete_files: true,
    revision: removedCatalog.revision,
  });
  await wait(
    async () =>
      !(await app.api()).transfers.some((x) => x.id === t.id) && !(await app.api()).cleanup.length,
    'removed catalog',
  );
  await app.command({ type: 'open_catalog', post: fx.postId, id: t.id });
  await wait(
    async () =>
      (await app.api()).transfers.some(
        (x) => x.id === t.id && x.state === 'Awaiting approval' && x.held,
      ),
    'Download retries removed catalog',
  );
  await app.command({ type: 'pause', id: t.id });
  await rejectPostWrite({ type: 'open_catalog', post: fx.postId, id: t.id });
  assert(!(await app.api()).transfers.find((x) => x.id === t.id).can_resume);
  await assert.rejects(() => app.command({ type: 'resume', id: t.id }), /approval/);
  await app.deletePost('followed', fx.postId);
  await wait(
    async () => !(await app.api()).transfers.length && !(await app.api()).cleanup.length,
    'delete paused post',
  );
  await app.stop();
  app = await startApp(join(root, 'app'), args);
  await app.command({
    type: 'follow_post',
    uri: fx.postMagnet,
    config: config('current_catalog', 1),
  });
  t = await wait(
    async () =>
      (await app.api()).transfers.find(
        (x) => x.id === fx.head.id && x.state === 'Awaiting approval' && x.held,
      ),
    'refollow retries removed head',
  );
  assert.equal(fx.head.requests, 0);
  assert.equal(fx.contentRequests, 0);
  pass(
    'Download after Remove and refollow after deleting a paused post restore metadata without bypassing the size limit, including restart',
  );
  await app.stop();
  await rm(t.save_path, { recursive: true, force: true });
  await writeFile(t.save_path, 'blocked directory');
  app = await startApp(join(root, 'app'), args);
  const failed = await wait(
    async () => (await app.api()).transfers.find((x) => x.id === t.id && x.state === 'Error'),
    'held restore failure',
  );
  assert(failed.held);
  assert.match(failed.error, /Restore: Invalid torrent directory/);
  await rm(t.save_path);
  assert((await app.api()).transfers.find((x) => x.id === t.id).can_resume);
  // Let background staging win the race with Resume.
  await app.command({ type: 'open_catalog', post: fx.postId, id: t.id });
  await wait(
    async () =>
      (await app.api()).transfers.some(
        (x) => x.id === t.id && x.held && !x.active && x.state === 'Paused',
      ),
    'held catalog restaged after path repair',
  );
  assert.equal(fx.head.requests, 0);
  await app.command({ type: 'resume', id: t.id });
  await wait(
    async () =>
      (await app.api()).transfers.some((x) => x.id === t.id && x.state === 'Awaiting approval'),
    'held restore repaired',
  );
  assert.equal(fx.head.requests, 0);
  pass(
    'per-transfer disk-path failure recovers through Resume without releasing the metadata hold',
  );
  await rejectPermissionWrites(t.id, { type: 'approve_transfer', id: t.id });
  await app.command({ type: 'approve_transfer', id: t.id });
  let page = await indexed(fx.head);
  assert.equal((await post()).automatic_limit, 1);
  assert.equal(page.entries[0].kind, 'torrent');
  assert.equal(page.entries[1].kind, 'file');
  assert.equal(page.entries[2].kind, 'file');
  assert.equal((await app.api()).transfers.length, 1);
  assert.equal(fx.contentRequests, 0);
  const transfer = (await app.api()).transfers.find((t) => t.id === fx.head.id);
  for (let i = 0; i < fx.head.entries.length; i++)
    assert.equal(
      hash(await readFile(join(transfer.save_path, fx.head.info.name, ...fx.head.entries[i].path))),
      hash(fx.head.entries[i].data),
    );
  pass(
    'Download once preserves cap; current catalog indexes exact embedded torrents, opaque and empty items without fetching content',
  );
  await app.command({ type: 'configure_post', id: fx.postId, config: config('mirror_all', 1) });
  t = await wait(
    async () =>
      (await app.api()).transfers.find(
        (t) => t.id === fx.content.id && t.state === 'Awaiting approval',
      ),
    'Mirror content size gate',
  );
  assert.equal(fx.contentRequests, 0);
  await wait(async () => (await post()).mirror_status === 'Incomplete', 'mirror approval status');
  await rejectPermissionWrites(fx.content.id, {
    type: 'download_entry',
    post: fx.postId,
    catalog: fx.head.id,
    index: 0,
  });
  await app.command({ type: 'download_entry', post: fx.postId, catalog: fx.head.id, index: 0 });
  await wait(
    async () => (await app.api()).transfers.some((t) => t.id === fx.content.id && t.progress === 1),
    'explicit content download',
  );
  const content = (await app.api()).transfers.find((t) => t.id === fx.content.id);
  for (let i = 0; i < fx.content.originals.length; i++)
    assert.equal(
      hash(await readFile(join(content.save_path, 'source', `file-${i}.bin`))),
      hash(fx.content.originals[i]),
    );
  await app.command({ type: 'pause', id: fx.content.id });
  await rejectPermissionWrites(fx.content.id, { type: 'resume', id: fx.content.id });
  await app.command({ type: 'refresh_post', id: fx.postId });
  assert.equal((await app.api()).transfers.find((t) => t.id === fx.content.id).state, 'Paused');
  const removal = await app.command({
    type: 'preview_removal',
    target: { kind: 'torrent', id: fx.content.id, delete_files: false },
  });
  await app.command({
    type: 'remove',
    id: fx.content.id,
    delete_files: false,
    revision: removal.revision,
  });
  await app.stop();
  app = await startApp(join(root, 'app'), args);
  await indexed(fx.head);
  assert(!(await app.api()).transfers.some((t) => t.id === fx.content.id));
  pass(
    'Mirror all cap and exact content download; pause/remove override Mirror across process restart',
  );
  const external = await fx.catalog(
    'External',
    [{ path: ['foreign.torrent'], data: Buffer.from(fx.content.bytes) }],
    {
      'bep46 source':
        'magnet:?xs=urn:btpk:' + 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
    },
  );
  const archived = await fx.catalog(
    'Archived revision',
    [{ path: ['old.txt'], data: Buffer.from('retained history') }],
    { 'bep46 source': fx.postMagnet },
  );
  const separate = await fx.catalog(
    'Different salt',
    [{ path: ['other.txt'], data: Buffer.from('other post') }],
    { 'bep46 source': fx.postMagnet.replace(/&s=.*$/, '&s=00010203') },
  );
  const history = await fx.catalog(
    'History',
    [
      { path: ['old.txt'], data: Buffer.from('retained history') },
      { path: ['old.torrent'], data: archived.bytes },
      { path: ['foreign.torrent'], data: separate.bytes },
      { path: ['again.torrent'], data: archived.bytes },
    ],
    { archive: 1 },
  );
  const next = await fx.catalog(
    'Revision',
    [
      { path: ['external.torrent'], data: external.bytes },
      { path: ['content.torrent'], data: Buffer.from(fx.content.bytes) },
    ],
    { prev: magnet(fx.head.id), 'archive next': magnet(history.id) },
  );
  await fx.publish(next);
  await app.command({
    type: 'configure_post',
    id: fx.postId,
    config: config('mirror_catalogs', null),
  });
  await app.command({ type: 'refresh_post', id: fx.postId });
  page = await indexed(next);
  const archivePage = await indexed(history);
  await indexed(archived);
  assert.deepEqual(
    archivePage.entries.slice(1).map((e) => e.kind),
    ['catalog', 'external_post', 'catalog'],
  );
  const plain = await app.command({ type: 'read_content', id: history.id, offset: 0 });
  assert.equal(plain.entries[1].kind, 'external_post');
  const versions = await app.command({
    type: 'read_post_history',
    post_kind: 'followed',
    id: fx.postId,
  });
  assert.deepEqual(
    versions.versions.map((v) => v.id),
    [next.id, fx.head.id, archived.id],
  );
  assert.equal(separate.requests, 0);
  pass(
    'history follows archived versions of the resolved post once, preserving previous order and salt isolation',
  );
  assert.equal(page.entries[0].kind, 'external_post');
  assert.equal(external.requests, 0);
  assert(!(await app.api()).transfers.some((t) => t.id === external.id));
  assert((await app.api()).transfers.some((t) => t.id === fx.head.id));
  assert(!(await app.api()).transfers.some((t) => t.id === fx.content.id));
  pass(
    'new signed revision traverses own history; foreign source stops nested download; previous data and manual removal retained',
  );
  const live = await fx.catalog(
    'Live revision',
    [{ path: ['live.txt'], data: Buffer.from('BEP50 live update') }],
    { prev: magnet(next.id) },
  );
  const pushed = await fx.publish(live, 3);
  await fx.push(await app.api(), pushed);
  await indexed(live);
  await wait(async () => (await post()).update_peers > 0, 'live update contact');
  assert((await app.api()).transfers.some((t) => t.id === next.id));
  pass(
    'independent Node BEP50 discovery delivers a signed live revision without Refresh, retaining previous catalogs',
  );
  const liveTransfer = (await app.api()).transfers.find((t) => t.id === live.id);
  await app.stop();
  const damagedPath = join(liveTransfer.save_path, 'Live revision', 'live.txt');
  const originalStat = await stat(damagedPath);
  await writeFile(damagedPath, Buffer.alloc(live.entries[0].data.length, 204));
  await utimes(damagedPath, originalStat.atime, originalStat.mtime);
  app = await startApp(join(root, 'app'), args);
  await indexed(live);
  await wait(
    async () =>
      hash(await readFile(join(liveTransfer.save_path, 'Live revision', 'live.txt'))) ===
      hash(live.entries[0].data),
    'native repairs corrupted catalog',
  );
  pass('saved catalog is rechecked and repaired before inspection after restart');
  await app.stop();
  await live.stop();
  await rm(join(root, 'app/downloads', live.id + '.resume'), { force: true });
  app = await startApp(join(root, 'app'), args);
  await indexed(live);
  pass(
    'durable original metadata restores an offline catalog without resume data or its publisher',
  );
  const absent = fx.postMagnet.replace(/&s=.*$/, '&s=001122');
  const absentId = (await app.command({ type: 'inspect_source', uri: absent })).id;
  await app.command({ type: 'follow_post', uri: absent, config: config() });
  await wait(
    async () =>
      (await app.api()).posts
        .find((f) => f.id === absentId)
        ?.error.includes('Waiting for a published catalog'),
    'publisher absent',
  );
  await app.deletePost('followed', absentId);
  const auxiliary = await fx.catalog(
    'Bad auxiliary hash',
    [
      {
        path: ['bad.torrent'],
        data: Buffer.from(fx.content.bytes),
        sha1: Buffer.alloc(20),
      },
      { path: ['good.txt'], data: Buffer.from('other branch remains readable') },
    ],
    { prev: magnet(live.id) },
  );
  await fx.publish(auxiliary, 4);
  await app.command({ type: 'refresh_post', id: fx.postId });
  const invalid = await indexed(auxiliary);
  assert.match(invalid.entries[0].error, /SHA-1 mismatch/);
  assert.equal(invalid.entries[1].kind, 'file');
  assert(!(await app.api()).transfers.some((t) => t.id === fx.content.id));
  pass(
    'absent publisher remains explicit; auxiliary corruption blocks one item without blocking other branches',
  );
  await fx.publish(auxiliary, 99, Buffer.from('incompatible signed value'));
  await app.command({ type: 'refresh_post', id: fx.postId });
  await wait(async () => (await post()).sequence === '99', 'incompatible highwater');
  assert.equal((await post()).available, auxiliary.id);
  assert.match((await post()).error, /Unsupported/);
  await app.stop();
  app = await startApp(join(root, 'app'), args);
  await indexed(auxiliary);
  assert.equal((await post()).sequence, '99');
  await app.deletePost('followed', fx.postId);
  assert.equal((await app.api()).posts.length, 0);
  await wait(async () => !(await app.api()).cleanup.length, 'post cleanup');
  assert.equal((await app.api()).transfers.length, 0);
  pass(
    'incompatible signed highwater is durable; readable catalog retained; Delete post collects its exclusively owned downloads',
  );
  const state = JSON.parse(await readFile(join(root, 'app/state/posts.json'), 'utf8'));
  assert.equal(Object.values(state.checkpoint.posts).filter((p) => p.followed).length, 0);
  assert.equal((await app.api()).posts.length, 0);
  pass('single posts.json checkpoint preserves completed Delete post');
  // A signed channel may advertise an ordinary torrent: its role is not proof
  // of BEP49 metadata. Keep that user's transfer independent and out of History.
  await app.command({ type: 'add_torrent', data: fx.content.bytes });
  await fx.publish(fx.content, 100);
  await app.command({
    type: 'follow_post',
    uri: fx.postMagnet,
    config: { name: 'Unconfirmed catalog', mode: 'current_catalog', automatic_limit: 8388608 },
  });
  await wait(async () => {
    const s = await app.api();
    const p = s.posts.find((p) => p.id === fx.postId);
    return p?.head === fx.content.id && p.catalogs.some((c) => c.id === fx.content.id);
  }, 'ordinary torrent advertised as channel catalog');
  const uncertain = await app.api();
  assert(uncertain.transfers.some((t) => t.id === fx.content.id && t.pinned));
  assert(
    !uncertain.library_posts.some((p) => p.catalog_ids.includes(fx.content.id)),
    'unconfirmed catalog must retain its standalone card',
  );
  assert(
    !uncertain.library_posts.some((p) => p.representative === fx.content.id),
    'unconfirmed metadata cannot supply representative metrics',
  );
  assert.deepEqual(
    (await app.command({ type: 'read_post_history', post_kind: 'followed', id: fx.postId }))
      .versions,
    [],
  );
  await app.deletePost('followed', fx.postId);
  await wait(async () => !(await app.api()).cleanup.length, 'invalid channel cleanup');
  const unpin = await app.command({
    type: 'preview_removal',
    target: { kind: 'unpin', id: fx.content.id },
  });
  await app.command({
    type: 'set_pin',
    id: fx.content.id,
    pinned: false,
    revision: unpin.revision,
  });
  await wait(
    async () => !(await app.api()).cleanup.length && !(await app.api()).transfers.length,
    'standalone cleanup',
  );
  pass(
    'unconfirmed catalog advertisements retain ordinary torrents and cannot fabricate post History',
  );
  await app.stop();
  const emptyRoot = join(root, 'undownloaded');
  const empty = [];
  app = await startApp(emptyRoot);
  for (const name of ['First', 'Second']) {
    const item = await fx.catalog(name, [{ path: ['item'], data: Buffer.from('Offline') }]);
    await item.stop();
    await app.command({ type: 'add_torrent', data: Array.from(item.bytes) });
    await app.command({ type: 'pause', id: item.id });
    empty.push(item.id);
  }
  await app.stop();
  app = await startApp(emptyRoot);
  for (const id of empty) {
    const removal = await app.command({ type: 'preview_removal', target: { kind: 'unpin', id } });
    assert.deepEqual(removal.deleting, [id]);
  }
  pass('paused catalogs without local files never block one another');
  await app.stop();
  await checkCatalogRetention(join(root, 'retention'), fx);
  pass('an unreadable pinned catalog preserves its references until verification can retry');
  await app.stop();
  await fx.publish(fx.head, 101);
  app = await startApp(join(root, 'keep-files'), args);
  await checkRemoveKeepingFiles(app, fx, history);
  pass('Remove keeps the unreadable file and the followed post without retaining the transfer');
  await app.stop();
  app = await startApp(join(root, 'superseded-remove'), args);
  await checkSupersededRemoval(app, fx);
  pass('an earlier failed Remove cannot delete a new download from the same post');
  // No peer advertises this hash. The fresh subscription may request metadata
  // while removal of the preceding revision still needs a retry.
  const unresolved = '72'.repeat(20);
  await checkRefollowDuringCleanup(app, fx, unresolved);
  pass('a pending cleanup does not block the new signed revision after refollow');
  await app.stop();
  // Resume must restart metadata discovery without pre-approving an unknown
  // payload, including after a restart.
  // Start with live peers and publish this case's record independently of
  // the earlier catalogs and stopped readers in the previous routing tables.
  await fx.stop();
  fx = undefined;
  fx = await postFixture(join(root, 'paused-publisher'));
  await fx.publish({ id: unresolved }, 102);
  const pausedArgs = ['--dht-bootstrap', fx.bootstrap];
  const pausedRoot = join(root, 'paused-magnet');
  app = await startApp(pausedRoot, pausedArgs);
  const magnetState = async () => (await app.api()).transfers.find((t) => t.id === unresolved);
  await app.command({
    type: 'follow_post',
    uri: fx.postMagnet,
    config: config('current_catalog', 1),
  });
  await wait(
    async () => (await magnetState())?.state === 'Waiting for metadata',
    'unresolved magnet',
  );
  assert.equal((await post()).sequence, '102');
  await app.command({ type: 'pause', id: unresolved });
  await app.stop();
  app = await startApp(pausedRoot, pausedArgs);
  const pausedMagnet = await magnetState();
  assert.equal(pausedMagnet.state, 'Paused');
  assert.equal(pausedMagnet.can_resume, true);
  await assert.rejects(
    () => app.command({ type: 'approve_transfer', id: unresolved }),
    /metadata/i,
  );
  await app.command({ type: 'resume', id: unresolved });
  const resumedMagnet = await magnetState();
  assert(resumedMagnet.active && resumedMagnet.held);
  assert.equal(resumedMagnet.files.length, 0);
  assert.equal((await post()).automatic_limit, 1);
  pass(
    'Resume restarts metadata discovery after a pause and restart without granting payload approval',
  );
  await app.command({ type: 'pause', id: unresolved });
  await app.command({ type: 'set_pin', id: unresolved, pinned: true });
  await app.deletePost('followed', fx.postId);
  await app.stop();
  app = await startApp(pausedRoot, pausedArgs);
  const pinned = await magnetState();
  assert(pinned.pinned && pinned.held && !pinned.active && pinned.can_resume);
  await app.command({ type: 'resume', id: unresolved });
  const detached = await magnetState();
  assert(detached.pinned && detached.held && detached.active);
  assert.equal(detached.files.length, 0);
  assert(!(await app.api()).posts.some((p) => p.id === fx.postId));
  pass('a pinned magnet can resume metadata after its followed post is deleted');
  report.status = 'pass';
} catch (e) {
  report.status = 'fail';
  report.error = e.stack;
  if (app) {
    try {
      report.snapshot = await app.api();
      report.logs = app.logs;
    } catch {}
  }
  console.error(e);
  process.exitCode = 1;
} finally {
  if (app) await app.stop();
  if (fx) await fx.stop();
  await mkdir(evidencePath(), { recursive: true });
  await writeFile(evidencePath('posts.json'), JSON.stringify(report, null, 2) + '\n');
  await cleanup(root);
}

// Keep the independent author-offline renewal regression in the native suite.
if (!process.exitCode) await import('./post-renewal.mjs');

if (!process.exitCode) await import('./latest-mirror.mjs');

if (!process.exitCode) await import('./post-version.mjs');
