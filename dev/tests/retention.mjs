// Real isolated native transfers and durable retention; never uses the user's data.
import assert from 'node:assert/strict';
import {
  readFile,
  writeFile,
  chmod,
  stat,
  access,
  readdir,
  rename,
  mkdir,
  rmdir,
} from 'node:fs/promises';
import { join } from 'node:path';
import { readAuthor } from './author-fixture.mjs';
import { temporary, startApp, cleanup, seed, tracker, wait, hash } from './helpers.mjs';
const root = await temporary();
let app, tr, ref, other;
const password = 'retention fixture password';
try {
  tr = await tracker();
  ref = await seed(join(root, 'source-a'), [4097], { tracker: true, announce: [tr.http] });
  other = await seed(join(root, 'source-b'), [8003], { tracker: true, announce: [tr.http] });
  const appRoot = join(root, 'app');
  app = await startApp(appRoot);
  const pub = (c) => app.api('/api/publishing', c),
    command = (c) => app.command(c);
  const snapshot = () => app.api();
  const create = async (title) => (await pub({ action: 'create_post', title })).id;
  const attach = async (id, source = ref) => {
    const p = await pub({ action: 'get_post', id });
    p.draft.pages[0].entries.push({ kind: 'torrent', name: 'payload.torrent', data: source.bytes });
    await pub({ action: 'save_draft', id, revision: p.revision, draft: p.draft });
  };
  const download = async (id, source = ref) => {
    await command({ type: 'add_torrent', data: source.bytes, origin: { kind: 'own', id } });
    await wait(
      async () => {
        const t = (await snapshot()).transfers.find((t) => t.id === source.id);
        return t && t.progress === 1 && t.files.every((f) => f.ready);
      },
      'verified transfer',
      20000,
    );
    return (await snapshot()).transfers.find((t) => t.id === source.id);
  };
  const preview = (target) => command({ type: 'preview_removal', target });
  const removePost = async (id) => {
    const p = await preview({ kind: 'post', post_kind: 'own', id });
    return command({ type: 'delete_post', post_kind: 'own', id, revision: p.revision });
  };
  const idle = () =>
    wait(async () => (await snapshot()).cleanup.length === 0, 'cleanup finished', 15000);
  const exists = async (p) => {
    try {
      await access(p);
      return true;
    } catch {
      return false;
    }
  };
  await pub({ action: 'create_key', password, confirmation: password });
  const vault = (await readAuthor(join(appRoot, 'state'))).vault;
  const backupPost = async () => {
    const backup = await fetch(app.url + '/api/publishing/backup?full=true', {
      headers: { Cookie: app.cookie },
    });
    assert(backup.ok);
    const zip = await backup.arrayBuffer();
    return async () => {
      const imported = await fetch(app.url + '/api/publishing/import', {
        method: 'POST',
        headers: {
          Cookie: app.cookie,
          Origin: app.url,
          'Content-Type': 'application/zip',
          'X-FeedTorrent-Password': Buffer.from(password).toString('hex'),
        },
        body: zip,
      });
      if (!imported.ok) throw Error(await imported.text());
    };
  };
  // The author was removed but its followed copy could not yet be detached.
  // Restoring that identity now would let the next retry delete the new copy.
  {
    const creation = (cmd) => app.api('/api/creation', cmd);
    const draft = await creation({ action: 'create_draft' });
    draft.draft.pages[0].title = 'Still deleting';
    draft.draft.pages[0].body = 'Saved before binding';
    const savedDraft = await creation({
      action: 'save_draft',
      id: draft.id,
      revision: draft.revision,
      post: true,
      copy_files: false,
      draft: draft.draft,
    });
    const bind = () =>
      creation({
        action: 'bind_post',
        id: draft.id,
        revision: savedDraft.revision,
        password,
        confirmation: password,
      });
    const restoreDraft = await backupPost();
    const { id, instance } = await bind();
    assert(instance);
    await attach(id);
    assert.equal((await pub({ action: 'get_post', id })).instance, instance);
    const restore = await backupPost();
    const magnet = await wait(
      async () => (await snapshot()).publishing.posts.find((p) => p.id === id)?.magnet,
      'deleting post magnet',
    );
    await command({
      type: 'follow_post',
      uri: magnet,
      config: { name: 'Both', mode: 'current_catalog', automatic_limit: 1 },
    });
    await wait(async () => (await snapshot()).posts.some((p) => p.id === id), 'followed copy');
    const checkpoint = join(appRoot, 'state', 'posts.json'),
      saved = checkpoint + '.before';
    await rename(checkpoint, saved);
    await mkdir(checkpoint);
    let pending;
    try {
      await assert.rejects(removePost(id));
      pending = await wait(
        async () => (await snapshot()).cleanup.find((j) => j.error && j.target.id === id),
        'unfinished post deletion',
      );
      assert.equal(pending.detached, false);
      assert(!(await snapshot()).publishing.posts.some((p) => p.id === id));
    } finally {
      await rmdir(checkpoint);
      await rename(saved, checkpoint);
    }
    await assert.rejects(restore(), /delet/i);
    // Rebinding the same draft also recreates this identity.
    await restoreDraft();
    await assert.rejects(bind(), /delet/i);
    assert(!(await snapshot()).publishing.posts.some((p) => p.id === id));
    await command({ type: 'retry_cleanup', id: pending.id });
    await idle();
    const rebound = await bind();
    assert.equal(rebound.id, id);
    assert.notEqual(rebound.instance, instance);
    assert.equal(
      (await pub({ action: 'get_post', id })).draft.pages[0].body,
      'Saved before binding',
    );
    await removePost(id);
    await idle();
    await assert.rejects(bind(), /completed/i);
    assert(!(await snapshot()).publishing.posts.some((p) => p.id === id));
    await restore();
    await wait(
      async () => (await snapshot()).publishing.posts.some((p) => p.id === id),
      'restored after completed deletion',
    );
    const copy = await pub({ action: 'get_post', id });
    assert.notEqual(copy.instance, instance);
    const origin = { kind: 'own', id, instance };
    await assert.rejects(command({ type: 'add_torrent', data: ref.bytes, origin }), /Post changed/);
    await assert.rejects(
      command({ type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + ref.id, origin }),
      /Post changed/,
    );
    assert(!(await snapshot()).transfers.some((t) => t.id === ref.id));
    assert(!(await snapshot()).posts.some((p) => p.id === id));
    await removePost(id);
    await idle();
    console.log('PASS restoring a post waits for deletion of both copies');
  }
  // A committed restore is a new owner even if the old deletion is still pending.
  {
    const restored = await create('From backup');
    await attach(restored);
    const restore = await backupPost();
    const restoreBeforeRetry = async (folder, kept, restart = false) => {
      const mode = (await stat(folder)).mode & 0o777;
      let pending;
      await chmod(folder, 0o500);
      try {
        const removed = await removePost(restored);
        const failed = async () =>
          (await snapshot()).cleanup.find((j) => j.id === removed.job && j.detached && j.error);
        pending = await wait(failed, 'failed deletion before restore', 15000);
        if (restart) {
          await app.stop();
          app = await startApp(appRoot);
          pending = await wait(failed, 'pending deletion on restart', 15000);
        }
        assert(await exists(kept));
        await restore();
      } finally {
        await chmod(folder, mode);
      }
      await wait(
        async () => (await snapshot()).publishing.posts.some((p) => p.id === restored),
        'restored owner',
      );
      await command({ type: 'retry_cleanup', id: pending.id });
      await idle();
    };
    const t = await download(restored),
      source = join(t.save_path, 'source'),
      payload = join(source, 'file-0.bin');
    await restoreBeforeRetry(source, payload);
    assert(await exists(payload), 'deletion of the old post must respect the restored owner');
    assert.deepEqual(await readFile(payload), Buffer.from(ref.originals[0]));
    const retained = (await snapshot()).transfers.find((t) => t.id === ref.id);
    assert.deepEqual(retained.used_by, ['own:' + restored]);
    assert.equal(retained.pinned, false);
    await command({ type: 'resume', id: ref.id });
    await wait(
      async () =>
        (await snapshot()).transfers.some(
          (t) => t.id === ref.id && t.progress === 1 && t.files.every((f) => f.ready),
        ),
      'restored transfer recheck',
      15000,
    );
    // A newer attachment is not in this backup. Only its managed copy can go.
    await attach(restored, other);
    const files = join(appRoot, 'state', 'posts', restored, 'draft', 'files'),
      newer = join(files, hash(Buffer.from(other.bytes)));
    await restoreBeforeRetry(files, newer);
    assert(!(await snapshot()).publishing.cleanup_warnings?.[restored]);
    assert.equal(
      await exists(newer),
      false,
      'retry must collect the attachment absent from the backup',
    );
    assert.deepEqual(
      await readFile(join(files, hash(Buffer.from(ref.bytes)))),
      Buffer.from(ref.bytes),
    );
    assert.deepEqual(await readFile(payload), Buffer.from(ref.originals[0]));
    // Startup defers an active transfer while the old removal can delete it.
    // Once restored it must verify the original bytes without another Resume.
    await restoreBeforeRetry(files, payload, true);
    await wait(
      async () => {
        const transfer = (await snapshot()).transfers.find((t) => t.id === ref.id);
        return transfer?.active && transfer.progress === 1 && transfer.files.every((f) => f.ready);
      },
      'rescued active transfer rechecks automatically',
      15000,
    );
    assert.deepEqual(await readFile(payload), Buffer.from(ref.originals[0]));
    await removePost(restored);
    await idle();
    assert.equal(await exists(t.save_path), false);
    console.log(
      'PASS restoring the same post before retry rescues its download without pinning it',
    );
  }
  // An interrupted deletion cannot infer absence from an unavailable library.
  const registry = join(appRoot, 'state', 'transfers.json');
  const checkpoint = join(appRoot, 'state', 'posts.json');
  for (const [kind, missing] of [
    ['own', false],
    ['followed', false],
    ['own', true],
    ['followed', true],
  ]) {
    const id = await create('Interrupted ' + kind);
    const magnet = await wait(
      async () => (await snapshot()).publishing.posts.find((p) => p.id === id)?.magnet,
      'own magnet before interruption',
    );
    await command({
      type: 'follow_post',
      uri: magnet,
      config: { name: 'Interrupted', mode: 'current_catalog', automatic_limit: 1 },
    });
    const target = { kind: 'post', post_kind: kind, id };
    const intent = await preview(target);
    assert.deepEqual(intent.deleting, []);
    await app.stop();
    const store = JSON.parse(await readFile(registry, 'utf8'));
    const number = recordDeletion(store.retention, target);
    await writeFile(registry, JSON.stringify(store));
    const file =
      kind === 'followed'
        ? checkpoint
        : missing
          ? join(appRoot, 'state', 'author.json')
          : join(appRoot, 'state', 'posts', id, 'post.json');
    const original = await readFile(file);
    const invalid =
      kind === 'own'
        ? '{'
        : JSON.stringify({ ...JSON.parse(original), checkpoint: { invalid: true } });
    if (missing) await rename(file, file + '.saved');
    else await writeFile(file, invalid);
    // Do not let the fixture initialize a missing posts.json.
    app = await startApp(appRoot, [], { freshStart: true });
    const pending = await wait(async () => {
      const current = await snapshot();
      if (!(kind === 'own' ? current.publishing.error : current.post_error)) return;
      const job = current.cleanup.find((j) => j.id === number);
      assert(job && !job.detached, 'an unavailable view must not confirm deletion');
      return job.error && current;
    }, 'deletion blocked by unavailable ' + kind);
    if (kind === 'own') assert(pending.posts.some((p) => p.id === id));
    await assert.rejects(command({ type: 'retry_cleanup', id: number }));
    assert.equal(
      JSON.parse(await readFile(registry, 'utf8')).retention.jobs[number].detached,
      false,
    );
    await app.stop();
    if (missing) {
      assert.equal(
        await exists(file),
        false,
        'a missing index must not be initialized over an existing root',
      );
      await rename(file + '.saved', file);
    } else {
      assert.equal(await readFile(file, 'utf8'), invalid);
      await writeFile(file, original);
    }
    app = await startApp(appRoot);
    await idle();
    const current = await snapshot();
    assert(!current.posts.some((p) => p.id === id));
    assert.equal(
      current.publishing.posts.some((p) => p.id === id),
      kind === 'followed',
    );
    if (kind === 'followed') {
      await removePost(id);
      await idle();
    }
  }
  console.log('PASS unavailable author and followed state keep an interrupted deletion retryable');
  // Recreate a stop after the author write but before the followed copy is retired.
  const paired = await create('Paired');
  const magnet = await wait(
    async () => (await snapshot()).publishing.posts.find((p) => p.id === paired)?.magnet,
    'own magnet',
  );
  await command({
    type: 'follow_post',
    uri: magnet,
    config: { name: 'Paired', mode: 'current_catalog', automatic_limit: 1 },
  });
  const target = { kind: 'post', post_kind: 'own', id: paired };
  const intent = await preview(target);
  assert.deepEqual(intent.deleting, []);
  const beforeFollow = await readFile(checkpoint);
  const beforeDetach = JSON.parse(await readFile(registry, 'utf8'));
  recordDeletion(beforeDetach.retention, target);
  await command({ type: 'delete_post', post_kind: 'own', id: paired, revision: intent.revision });
  await idle();
  await app.stop();
  await writeFile(checkpoint, beforeFollow);
  await writeFile(registry, JSON.stringify(beforeDetach));
  app = await startApp(appRoot);
  await idle();
  assert(!(await snapshot()).posts.some((p) => p.id === paired));
  assert(!(await snapshot()).publishing.posts.some((p) => p.id === paired));
  console.log('PASS interrupted deletion recovers both copies of a post without transfers');
  // Keep the registry writable while the followed checkpoint cannot be saved.
  await command({
    type: 'follow_post',
    uri: magnet,
    config: { name: 'Retry', mode: 'current_catalog', automatic_limit: 1 },
  });
  const saved = checkpoint + '.saved';
  await rename(checkpoint, saved);
  await mkdir(checkpoint);
  let pending;
  try {
    await assert.rejects(app.deletePost('followed', paired));
    pending = await wait(
      async () => (await snapshot()).cleanup.find((j) => j.error && j.target.id === paired),
      'failed unfollow',
    );
    await assert.rejects(command({ type: 'retry_cleanup', id: pending.id }));
    const current = await snapshot();
    assert(current.posts.some((p) => p.id === paired));
    for (const job of [
      current.cleanup.find((j) => j.id === pending.id),
      JSON.parse(await readFile(registry, 'utf8')).retention.jobs[pending.id],
    ]) {
      assert.equal(job.detached, false);
      assert(job.error, 'Retry must remain available until the post is detached');
    }
  } finally {
    await rmdir(checkpoint);
    await rename(saved, checkpoint);
  }
  await command({ type: 'retry_cleanup', id: pending.id });
  await idle();
  assert(!(await snapshot()).posts.some((p) => p.id === paired));
  console.log('PASS repeated unfollow failures remain retryable without restarting');
  // The two removals share a root. Recover both orders after a failed write.
  for (const [first, restart] of [
    ['followed', false],
    ['own', false],
    ['own', true],
  ]) {
    const overlap = await create('Overlapping removals');
    const uri = await wait(
      async () => (await snapshot()).publishing.posts.find((p) => p.id === overlap)?.magnet,
      'overlapping post magnet',
    );
    const follow = () =>
      command({
        type: 'follow_post',
        uri,
        config: { name: 'Overlap', mode: 'current_catalog', automatic_limit: 1 },
      });
    await follow();
    await rename(checkpoint, saved);
    await mkdir(checkpoint);
    let failed;
    try {
      await assert.rejects(app.deletePost(first, overlap));
      failed = await wait(
        async () =>
          (await snapshot()).cleanup.find((j) => j.error && !j.detached && j.target.id === overlap),
        'pending first deletion',
      );
    } finally {
      await rmdir(checkpoint);
      await rename(saved, checkpoint);
    }
    if (first === 'own') {
      await app.deletePost('followed', overlap);
      await assert.rejects(follow(), /being deleted/i);
      if (restart) {
        await app.stop();
        app = await startApp(appRoot);
        const recovered = (await snapshot()).cleanup.find((j) => j.id === failed.id);
        assert(!recovered?.error, 'an old write error must not prevent cleanup after recovery');
      } else {
        await command({ type: 'retry_cleanup', id: failed.id });
      }
      await idle();
      await follow();
      await app.stop();
      app = await startApp(appRoot);
      assert((await snapshot()).posts.some((p) => p.id === overlap));
      await app.deletePost('followed', overlap);
      await idle();
      continue;
    }
    await removePost(overlap);
    assert(
      !(await snapshot()).cleanup.some((j) => j.id === failed.id && !j.detached),
      'owner deletion must also commit a pending unfollow',
    );
    await idle();
    await app.stop();
    // Older versions could leave this job attached to a retired root.
    const previous = JSON.parse(await readFile(registry, 'utf8'));
    previous.retention.jobs[failed.id] = failed;
    await writeFile(registry, JSON.stringify(previous));
    app = await startApp(appRoot);
    await idle();
    assert(!(await snapshot()).posts.some((p) => p.id === overlap));
    assert(!(await snapshot()).publishing.posts.some((p) => p.id === overlap));
  }
  console.log('PASS owner deletion completes a failed unfollow and protects a later subscription');
  // No transfer to remove. The draft's private copy still needs durable cleanup.
  const detached = await create('Draft only');
  await attach(detached);
  const files = join(appRoot, 'state', 'posts', detached, 'draft', 'files'),
    metainfo = join(files, hash(Buffer.from(ref.bytes))),
    unrelated = join(files, 'keep.txt'),
    originalMode = (await stat(files)).mode & 0o777;
  assert.deepEqual(await readFile(metainfo), Buffer.from(ref.bytes));
  await writeFile(unrelated, 'keep', { flag: 'wx' });
  await chmod(files, 0o500);
  let draftJob;
  try {
    const removed = await removePost(detached);
    assert.equal(removed.cleanup_pending, true, 'a failed draft cleanup must remain pending');
    const failed = async () => {
      const state = await snapshot();
      assert(!state.publishing.posts.some((p) => p.id === detached));
      assert.equal(state.publishing.error, '');
      return state.cleanup.find((j) => j.id === removed.job && j.detached && j.error);
    };
    draftJob = await wait(failed, 'failed draft cleanup');
    assert.equal(draftJob.target.id, detached);
    assert.deepEqual(draftJob.remaining, []);
    await app.stop();
    app = await startApp(appRoot);
    await wait(failed, 'recovered draft cleanup');
    assert.deepEqual(await readFile(metainfo), Buffer.from(ref.bytes));
  } finally {
    await chmod(files, originalMode);
  }
  await command({ type: 'retry_cleanup', id: draftJob.id });
  await idle();
  assert.equal(await exists(metainfo), false);
  assert.equal(await readFile(unrelated, 'utf8'), 'keep');
  console.log(
    'PASS failed draft-only deletion survives restart and retries just the managed files',
  );
  const a = await create('A'),
    b = await create('B');
  await attach(a);
  const t = await download(a);
  assert.equal(t.pinned, false);
  assert.deepEqual(t.used_by, ['own:' + a]);
  const payload = t.save_path;
  const stale = await preview({ kind: 'post', post_kind: 'own', id: a });
  assert.deepEqual(stale.deleting, [ref.id]);
  await attach(b);
  await assert.rejects(
    command({ type: 'delete_post', post_kind: 'own', id: a, revision: stale.revision }),
    /References changed/,
  );
  await assert.rejects(command({ type: 'unfollow_feed', id: a }), /Reload/);
  await assert.rejects(pub({ action: 'remove_feed', id: a }), /reload/i);
  await assert.rejects(pub({ action: 'remove_post', id: a }), /reload/i);
  await assert.rejects(
    command({ type: 'remove', id: ref.id, delete_files: true }),
    /Reload|review/i,
  );
  const shared = await preview({ kind: 'post', post_kind: 'own', id: a });
  assert.equal(shared.deleting.length, 0);
  assert.deepEqual(shared.shared, [ref.id]);
  await removePost(a);
  await idle();
  assert(await exists(payload));
  assert((await snapshot()).transfers.some((t) => t.id === ref.id));
  await command({ type: 'set_pin', id: ref.id, pinned: true });
  await assert.rejects(preview({ kind: 'torrent', id: ref.id, delete_files: true }), /Pin/);
  const protectedPreview = await preview({ kind: 'post', post_kind: 'own', id: b });
  assert.deepEqual(protectedPreview.protected, [ref.id]);
  await removePost(b);
  await idle();
  const unpin = await preview({ kind: 'unpin', id: ref.id });
  assert.deepEqual(unpin.deleting, [ref.id]);
  assert(await exists(payload));
  await command({ type: 'set_pin', id: ref.id, pinned: true });
  await command({ type: 'set_pin', id: ref.id, pinned: false, revision: unpin.revision });
  await idle();
  assert.equal(await exists(payload), false);
  assert.equal((await snapshot()).transfers.length, 0);
  assert.equal(await exists(join(appRoot, 'downloads', ref.id + '.source')), false);
  console.log(
    'PASS shared references, stale confirmation, obsolete mutations rejected, Pin guard, Unpin and physical cleanup',
  );
  // Collection must not suppress a future legitimate download of the same hash.
  const d = await create('D');
  await attach(d);
  const known = await download(d);
  await command({ type: 'pause', id: ref.id });
  const downloads = join(known.save_path, '..');
  const pin = { type: 'set_pin', id: ref.id, pinned: true };
  const rejectPinChange = async (directory, request, pinned, permissions) => {
    const mode = (await stat(directory)).mode & 0o777;
    const before = await readFile(known.save_path + '.transfer.json');
    await chmod(directory, permissions);
    try {
      await assert.rejects(command(request));
    } finally {
      await chmod(directory, mode);
    }
    const current = await snapshot();
    const saved = JSON.parse(await readFile(registry, 'utf8')).retention;
    const manifest = JSON.parse(await readFile(known.save_path + '.transfer.json', 'utf8'));
    assert.equal(
      current.transfers.find((t) => t.id === ref.id)?.pinned,
      pinned,
      'rejected Pin change',
    );
    assert.equal(saved.pins.includes(ref.id), pinned);
    assert.equal(manifest.pinned, pinned);
    assert.deepEqual(await readFile(known.save_path + '.transfer.json'), before);
    assert.deepEqual(current.cleanup, []);
    assert.deepEqual(saved.jobs, {});
  };
  // Deny the write, then allow replacement but deny opening the directory for sync.
  for (const permissions of [0o500, 0o300]) {
    await rejectPinChange(downloads, pin, false, permissions);
    await rejectPinChange(join(appRoot, 'state'), pin, false, permissions);
    await rejectPinChange(downloads, { type: 'add_torrent', data: ref.bytes }, false, permissions);
  }
  // The same rejection must preserve ownership when Open also repairs a failed restore.
  const source = known.save_path + '.source';
  await app.stop();
  await rename(source, source + '.saved');
  app = await startApp(appRoot);
  assert.match((await snapshot()).transfers.find((t) => t.id === ref.id).error, /Restore:/);
  await rename(source + '.saved', source);
  await rejectPinChange(downloads, { type: 'add_torrent', data: ref.bytes }, false, 0o500);
  await command({ type: 'add_torrent', data: ref.bytes });
  const reopened = (await snapshot()).transfers.find((t) => t.id === ref.id);
  assert.equal(reopened.pinned, true);
  assert.equal(reopened.active, false);
  assert.equal((await snapshot()).transfers.length, 1);
  await removePost(d);
  await idle();
  const u = await preview({ kind: 'unpin', id: ref.id });
  for (const permissions of [0o500, 0o300])
    await rejectPinChange(
      downloads,
      { ...pin, pinned: false, revision: u.revision },
      true,
      permissions,
    );
  await app.stop();
  app = await startApp(appRoot);
  assert((await snapshot()).transfers.find((t) => t.id === ref.id)?.pinned);
  assert(await exists(join(known.save_path, 'source', 'file-0.bin')));
  const retry = await preview({ kind: 'unpin', id: ref.id });
  await command({ type: 'set_pin', id: ref.id, pinned: false, revision: retry.revision });
  await idle();
  console.log(
    'PASS collection permits future downloads; Open existing pins without duplication or resume',
  );
  const e = await create('E');
  await attach(e);
  const failedTransfer = await download(e);
  const newSubscription = (await snapshot()).publishing.posts.find((p) => p.id === e).magnet;
  const before = await preview({ kind: 'post', post_kind: 'own', id: e });
  const stateDir = join(appRoot, 'state'),
    stateMode = (await stat(stateDir)).mode & 0o777;
  await chmod(stateDir, 0o500);
  try {
    await assert.rejects(
      command({ type: 'delete_post', post_kind: 'own', id: e, revision: before.revision }),
    );
  } finally {
    await chmod(stateDir, stateMode);
  }
  assert((await snapshot()).publishing.posts.some((p) => p.id === e));
  assert(await exists(failedTransfer.save_path));
  const blocked = join(failedTransfer.save_path, 'source'),
    mode = (await stat(blocked)).mode & 0o777;
  await chmod(blocked, 0o500);
  let job;
  try {
    await removePost(e);
    await wait(
      async () => {
        job = (await snapshot()).cleanup.find((j) => j.error);
        return job;
      },
      'visible failed cleanup',
      10000,
    );
    assert.equal(
      (await snapshot()).publishing.posts.some((p) => p.id === e),
      false,
    );
    assert(await exists(join(blocked, 'file-0.bin')));
    await app.stop();
    app = await startApp(appRoot);
    await wait(async () => {
      job = (await snapshot()).cleanup.find((j) => j.error);
      return job;
    }, 'recovered pending cleanup');
    assert.equal(
      (await snapshot()).publishing.posts.some((p) => p.id === e),
      false,
    );
    assert(await exists(join(blocked, 'file-0.bin')));
    // Follow and unfollow this unpublished post without waiting for the
    // old author's files or for a signed catalog to establish a new root.
    await command({
      type: 'follow_post',
      uri: newSubscription,
      config: { name: 'New subscription', mode: 'current_catalog', automatic_limit: 1 },
    });
    assert((await snapshot()).posts.some((p) => p.id === e));
    await app.deletePost('followed', e);
    assert(!(await snapshot()).posts.some((p) => p.id === e));
    assert((await snapshot()).cleanup.some((j) => j.id === job.id && j.error));
    assert(await exists(join(blocked, 'file-0.bin')));
  } finally {
    await chmod(blocked, mode);
  }
  await command({ type: 'retry_cleanup', id: job.id });
  await idle();
  assert.equal(await exists(failedTransfer.save_path), false);
  console.log(
    'PASS failed intent preserves post/files; committed file-deletion failure is visible and retryable',
  );
  const f = await create('F'),
    g = await create('G');
  await attach(f);
  const rescued = await download(f);
  const blockedAgain = join(rescued.save_path, 'source'),
    againMode = (await stat(blockedAgain)).mode & 0o777;
  await chmod(blockedAgain, 0o500);
  try {
    await removePost(f);
    await wait(
      async () => {
        job = (await snapshot()).cleanup.find((j) => j.error);
        return job;
      },
      'pending collection',
      10000,
    );
  } finally {
    await chmod(blockedAgain, againMode);
  }
  await attach(g);
  await command({ type: 'retry_cleanup', id: job.id });
  await idle();
  assert(await exists(join(blockedAgain, 'file-0.bin')));
  const retained = (await snapshot()).transfers.find((t) => t.id === ref.id);
  assert.equal(retained.error, '');
  assert.equal(retained.active, rescued.active);
  await command({ type: 'resume', id: ref.id });
  await wait(
    async () => {
      const t = (await snapshot()).transfers.find((t) => t.id === ref.id);
      return t?.files.every((f) => f.ready);
    },
    'rescued transfer recheck',
    15000,
  );
  await removePost(g);
  await idle();
  console.log('PASS a new reference rescues pending cleanup and the retained copy can resume');
  const canceled = await create('Canceled publisher');
  const c = await pub({ action: 'get_post', id: canceled });
  await pub({ action: 'publish', id: canceled, revision: c.revision, password });
  await removePost(canceled);
  await idle();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(
    (await snapshot()).publishing.posts.some((p) => p.id === canceled),
    false,
  );
  assert.deepEqual(await readdir(join(appRoot, 'downloads')), []);
  console.log(
    'PASS removal fences in-flight publication; restart resumes retired-post cleanup without restoring its post',
  );
  const h = await create('H');
  await attach(h);
  await download(h);
  // A rejected Download after Remove must not install a live transfer
  // or let the next tick persist its permission.
  const removeTarget = { kind: 'torrent', id: ref.id, delete_files: true };
  const removed = await preview(removeTarget);
  await command({ type: 'remove', id: ref.id, delete_files: true, revision: removed.revision });
  await idle();
  const checkRemoved = async () => {
    assert(!(await snapshot()).transfers.some((t) => t.id === ref.id));
    const state = async (name) =>
      JSON.parse(await readFile(join(appRoot, 'state', name + '.json'), 'utf8'));
    assert(!(await state('transfers')).records.some((r) => r.id === ref.id));
    const { checkpoint } = await state('posts');
    assert(checkpoint.suppressed.includes(ref.id) && !checkpoint.approvals.includes(ref.id));
  };
  await checkRemoved();
  for (const name of ['posts', 'transfers']) {
    const obstacle = join(appRoot, 'state', name + '.tmp');
    await mkdir(obstacle);
    try {
      await assert.rejects(
        command({ type: 'add_torrent', data: ref.bytes, origin: { kind: 'own', id: h } }),
        /Unsafe temporary file/,
      );
      await checkRemoved();
    } finally {
      await rmdir(obstacle);
    }
  }
  const previous = await pub({ action: 'get_post', id: h });
  await app.stop();
  app = await startApp(appRoot);
  await checkRemoved();
  const afterRestart = await pub({ action: 'get_post', id: h });
  assert.equal(afterRestart.revision, previous.revision);
  assert.notEqual(afterRestart.instance, previous.instance);
  await assert.rejects(
    pub({ action: 'get_post', id: h, instance: previous.instance }),
    /Post changed/,
  );
  await download(h);
  // Interrupt a confirmed Remove before detaching its transfer. The
  // recovery path must suppress the hash before collecting the payload.
  await app.stop();
  const interruptedRemove = JSON.parse(await readFile(registry, 'utf8'));
  const removal = recordDeletion(interruptedRemove.retention, removeTarget);
  interruptedRemove.retention.jobs[removal].remaining = [ref.id];
  await writeFile(registry, JSON.stringify(interruptedRemove));
  app = await startApp(appRoot);
  await idle();
  await checkRemoved();
  await download(h);
  console.log(
    'PASS failed Download after Remove stays suppressed through restart until explicit retry',
  );
  await command({ type: 'add_torrent', data: other.bytes });
  await wait(
    async () => (await snapshot()).transfers.some((t) => t.id === other.id && t.progress === 1),
    'manual download',
    20000,
  );
  await app.stop();
  app = await startApp(appRoot);
  await wait(async () => (await snapshot()).ready, 'restart');
  const restarted = await snapshot();
  assert.equal(restarted.transfers.length, 2);
  assert.equal(restarted.transfers.find((t) => t.id === ref.id).pinned, false);
  assert.equal(restarted.transfers.find((t) => t.id === other.id).pinned, true);
  assert.equal(restarted.cleanup.length, 0);
  assert.deepEqual((await readAuthor(join(appRoot, 'state'))).vault, vault);
  assert.equal(
    hash(await readFile(join(root, 'source-a/source/file-0.bin'))),
    hash(ref.originals[0]),
  );
  console.log(
    'PASS restart preserves ownership, Pin decisions, publishing key and source originals',
  );
} finally {
  await cleanup(root, tr, ref, other, app);
}

function recordDeletion(graph, target) {
  const number = graph.next_job++;
  graph.jobs[number] = { id: number, target, detached: false, remaining: [], error: '' };
  graph.revision++;
  return number;
}
