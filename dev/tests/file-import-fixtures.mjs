import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { readFile, writeFile, readdir, mkdir, stat, rm, rename, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import bencode from 'bencode';
import { managedPath } from './author-fixture.mjs';
import { startApp, temporary, cleanup, wait } from './helpers.mjs';
import { checkPrivateFile } from './private-file.mjs';
// No other client is needed to exercise a request queued before a restore.
async function checkPreviousDraft(app, previous, current) {
  const { id, instance, revision, operation, post, copy_files, draft } = previous;
  assert.match(current.instance, /^[0-9a-f]{40}$/);
  assert.notEqual(current.instance, instance);
  assert.deepEqual(current, { ...previous, instance: current.instance });
  for (const command of [
    { action: 'save_draft', revision, post, copy_files, draft },
    { action: 'create_torrent', revision },
    { action: 'cancel', operation },
    { action: 'bind_post', revision, password: '', confirmation: '' },
    { action: 'delete_draft', revision },
  ]) {
    await assert.rejects(app.api('/api/creation', { id, instance, ...command }), /Draft changed/);
  }
  assert.deepEqual(await app.api('/api/creation', { action: 'get_draft', id }), current);
}
async function checkMetainfoVariants(app, state, recovered, password, meta, restoreDraft) {
  const bind = () =>
    app.api('/api/creation', {
      action: 'bind_post',
      id: recovered.id,
      revision: recovered.revision,
      password,
      confirmation: password,
    });
  const { id, revision } = await bind();
  const pub = (body) => app.api('/api/publishing', body);
  const { draft } = await pub({ action: 'get_post', id });
  assert.deepEqual(draft, recovered.draft);
  // A replay must not discard the restored copy if the installed draft
  // or one of its managed files no longer matches.
  const again = await restoreDraft();
  assert(again.ok, await again.text());
  await checkPreviousDraft(
    app,
    recovered,
    await app.api('/api/creation', { action: 'get_draft', id: recovered.id }),
  );
  const installed = join(state, 'posts', id, 'draft');
  const pending = join(state, 'posts', 'drafts', recovered.id);
  const names = (await readdir(join(installed, 'files'))).map((name) => join('files', name));
  assert.equal(names.length, 2);
  for (const name of [...names, 'draft.json']) {
    const file = join(installed, name);
    const original = await readFile(file);
    const copy = await readFile(join(pending, name));
    const damaged = Buffer.from(original);
    damaged[0] ^= 1;
    await writeFile(file, damaged);
    await assert.rejects(bind());
    assert.deepEqual(await readFile(file), damaged);
    assert.deepEqual(await readFile(join(pending, name)), copy);
    assert((await stat(join(pending, 'draft.json'))).isFile());
    await writeFile(file, original);
  }
  const folder = join(pending, 'files');
  const unrelated = join(folder, 'unrelated');
  await writeFile(unrelated, 'keep');
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    const mode = (await stat(folder)).mode;
    await chmod(folder, 0o500);
    try {
      await assert.rejects(bind());
      assert((await stat(join(pending, 'draft.json'))).isFile());
      for (const name of names)
        assert.deepEqual(
          await readFile(join(pending, name)),
          await readFile(join(installed, name)),
        );
    } finally {
      await chmod(folder, mode);
    }
  }
  assert.equal((await bind()).id, id);
  for (const name of names) await assert.rejects(stat(join(pending, name)), { code: 'ENOENT' });
  assert.equal(await readFile(unrelated, 'utf8'), 'keep');
  await assert.rejects(stat(join(pending, 'draft.json')), { code: 'ENOENT' });
  // A different comment changes the .torrent bytes without changing the payload identity.
  const variant = Buffer.from(bencode.encode({ info: bencode.decode(meta).info, comment: 'alt' }));
  draft.pages[0].entries.push(
    { kind: 'torrent', name: 'copy.torrent', data: [...meta] },
    { kind: 'torrent', name: 'alt.torrent', data: [...variant] },
  );
  const saved = await pub({ action: 'save_draft', id, revision, draft });
  assert.deepEqual(saved.draft, (await pub({ action: 'get_post', id })).draft);
  const entries = saved.draft.pages[0].entries;
  const [first, copy, alt] = entries.filter((e) => e.kind === 'stored_torrent');
  assert.deepEqual(copy.data, first.data);
  assert.equal(alt.data.infohash, first.data.infohash);
  assert.notEqual(alt.data.sha256, first.data.sha256);
  const note = entries.find((e) => e.kind === 'files').files[0];
  assert.deepEqual(
    (await readdir(join(state, 'posts', id, 'draft/files'))).sort(),
    [note.modified, first.data.sha256, alt.data.sha256].sort(),
  );
  for (const bytes of [variant, meta]) {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const infohash = first.data.infohash;
    const view = await pub({ action: 'inspect_entry', id, page: 1, infohash, sha256 });
    assert.equal(view.id, infohash);
    assert.deepEqual(Buffer.from(view.source), bytes);
  }
  assert.deepEqual((await app.api()).transfers, []);
}

export async function checkFileImports() {
  const root = await temporary();
  let app, restored;
  const raw = async (path, method = 'POST', body, signal) => {
    const r = await fetch(app.url + '/api/file-imports' + path, {
      method,
      signal,
      headers: {
        Origin: app.url,
        Cookie: app.cookie,
        ...(body instanceof Uint8Array ? {} : { 'Content-Type': 'application/json' }),
      },
      body:
        body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
    });
    const value = await r.json();
    if (!r.ok) throw Error(value.error || String(r.status));
    return value;
  };
  const get = (id) => app.api('/api/creation', { action: 'get_draft', id });
  const save = (d, post = d.post) =>
    app.api('/api/creation', {
      action: 'save_draft',
      id: d.id,
      revision: d.revision,
      post,
      copy_files: true,
      draft: d.draft,
    });
  const begin = (d, files) =>
    raw('', 'POST', {
      owner: { kind: 'creation', id: d.id, instance: d.instance },
      page: 1,
      revision: d.revision,
      files: files.map(([path, bytes]) => ({ path, size: bytes.length })),
    });
  const stage = async (d, files) => {
    const batch = await begin(d, files);
    for (let i = 0; i < files.length; i++) await raw(`/${batch.id}/${i}`, 'PUT', files[i][1]);
    return batch;
  };
  const partialUpload = (batch, index, size) => {
    const folder = join(root, 'app/state/publishing-assets', 'import-' + batch.id);
    const upload = request(app.url + `/api/file-imports/${batch.id}/${index}`, {
      method: 'PUT',
      headers: { Origin: app.url, Cookie: app.cookie, 'Content-Length': size },
    });
    let error,
      responseStatus,
      closed = false;
    upload.on('error', (value) => {
      error = value;
    });
    upload.on('response', (response) => {
      responseStatus = response.statusCode;
      response.resume();
    });
    upload.once('close', () => {
      closed = true;
    });
    return {
      folder,
      open: () => !closed && !error && responseStatus === undefined,
      async stage(chunk) {
        assert(chunk.length > 0 && chunk.length < size);
        upload.write(chunk);
        const partial = await wait(
          async () => {
            if (error) throw error;
            if (responseStatus !== undefined)
              throw Error(`Partial upload completed early: ${responseStatus}`);
            const parts = (await readdir(folder)).filter((name) =>
              new RegExp(`^${index}-[0-9a-f]{32}\\.part$`).test(name),
            );
            if (parts.length === 0) return false;
            assert.equal(parts.length, 1);
            const path = join(folder, parts[0]);
            return (await stat(path)).size === chunk.length && path;
          },
          'upload has staged the partial request body',
          10000,
        );
        await checkPrivateFile(partial);
        assert.deepEqual(await readFile(partial), chunk);
        return partial;
      },
      async close() {
        upload.destroy();
        await wait(() => closed, 'partial upload connection closed', 10000);
      },
    };
  };
  const commit = async (batch) => ({ batch, ...(await raw('/' + batch.id + '/commit')) });
  const upload = async (d, files) => commit(await stage(d, files));
  try {
    app = await startApp(join(root, 'app'));
    let d = await app.api('/api/creation', { action: 'create_draft' });
    d.draft.pages[0].title = 'Originals';
    d = await save(d, false);
    const data = Buffer.from('abc'),
      meta = Buffer.from(
        bencode.encode({
          info: {
            name: 'payload.txt',
            length: 3,
            'piece length': 16384,
            pieces: createHash('sha1').update(data).digest(),
          },
        }),
      );
    const files = [
      [['folder', 'nested', 'valid.TORRENT'], meta],
      [['folder', 'note.txt'], data],
      [['bad.torrent'], Buffer.from('not metainfo')],
    ];
    const draftDir = join(root, 'app/state/posts/drafts', d.id);
    const draftPath = join(draftDir, 'draft.json');
    const firstBatch = await stage(d, files);
    const firstFolder = join(root, 'app/state/publishing-assets', 'import-' + firstBatch.id);
    const firstManifest = JSON.parse(await readFile(join(firstFolder, 'import.json'), 'utf8'));
    assert.equal(firstManifest.committed, false);
    // Both failed attempts use the real upload handler after a complete upload.
    // Neither attempt may replace the durable bytes that the commit will use.
    await assert.rejects(() => raw(`/${firstBatch.id}/1`, 'PUT', Buffer.from('xy')), /Incomplete/);
    assert.deepEqual(await readFile(join(firstFolder, '1')), data);
    assert.deepEqual(
      (await readdir(firstFolder)).filter((name) => name.endsWith('.part')),
      [],
    );
    const interruptedUpload = partialUpload(firstBatch, 1, data.length);
    try {
      await interruptedUpload.stage(Buffer.from('z'));
      assert.deepEqual(await readFile(join(firstFolder, '1')), data);
    } finally {
      await interruptedUpload.close();
    }
    await wait(
      async () => !(await readdir(firstFolder)).some((name) => name.endsWith('.part')),
      'interrupted upload staging removed',
      10000,
    );
    assert.deepEqual(await readFile(join(firstFolder, '1')), data);
    if (process.platform !== 'win32' && process.getuid() !== 0) {
      const folder = join(root, 'app/state/publishing-assets', 'import-' + firstBatch.id);
      const mode = (await stat(folder)).mode & 0o777;
      await chmod(folder, 0o500);
      try {
        await assert.rejects(commit(firstBatch), /Permission denied/);
        assert.equal((await get(d.id)).revision, d.revision);
      } finally {
        await chmod(folder, mode);
      }
    }
    const first = await commit(firstBatch);
    d = await get(d.id);
    assert.equal(d.revision, first.revision);
    assert.deepEqual(d.draft, first.draft);
    assert(d.draft.pages[0].entries.every((e) => e.kind === 'files'));
    for (const [path, bytes] of files) {
      const file = d.draft.pages[0].entries
        .flatMap((e) => e.files)
        .find((f) => f.path.join('/') === path.join('/'));
      assert.deepEqual(await readFile(managedPath(draftDir, file.source)), bytes);
    }
    const previous = structuredClone(d);
    await assert.rejects(() => save(d, true), /Invalid .torrent/);
    assert.deepEqual(await get(d.id), previous);
    d.draft.pages[0].entries = d.draft.pages[0].entries.filter((e) => e.name !== 'bad.torrent');
    d = await save(d, true);
    const torrent = d.draft.pages[0].entries.find((e) => e.kind === 'stored_torrent');
    const sha256 = createHash('sha256').update(meta).digest('hex');
    assert.deepEqual(torrent.original.path, ['folder', 'nested', 'valid.TORRENT']);
    assert.equal(torrent.original.source, 'sources/' + sha256);
    assert.deepEqual(torrent.data, {
      infohash: createHash('sha1')
        .update(bencode.encode(bencode.decode(meta).info))
        .digest('hex'),
      length: meta.length,
      source: torrent.original.source,
      sha256,
    });
    assert.deepEqual(await readFile(managedPath(draftDir, torrent.original.source)), meta);
    assert.deepEqual(
      (await readdir(join(draftDir, 'files'))).sort(),
      [sha256, createHash('sha256').update(data).digest('hex')].sort(),
    );
    const manifest = JSON.parse(await readFile(draftPath));
    assert.equal(manifest.version, 1);
    assert.deepEqual(manifest.draft, d.draft);
    await app.stop();
    app = await startApp(join(root, 'app'));
    d = await get(d.id);
    assert.deepEqual(
      d.draft.pages[0].entries.find((e) => e.kind === 'stored_torrent'),
      torrent,
    );
    await assert.rejects(() => upload(d, [[['folder', 'note.txt'], data]]), /already selected/);
    await assert.rejects(
      () =>
        begin(d, [
          [['dup'], data],
          [['dup'], data],
        ]),
      /duplicate/,
    );
    await assert.rejects(() => begin(d, [[['..', 'escape'], data]]), /Invalid/);
    const short = await begin(d, [[['short'], data]]);
    await assert.rejects(() => raw('/' + short.id + '/0', 'PUT', Buffer.from('ab')), /Incomplete/);
    await assert.rejects(() => raw('/' + short.id + '/commit'), /missing/);
    await raw('/' + short.id, 'DELETE');
    const conflict = await begin(d, [[['conflict'], data]]);
    await raw('/' + conflict.id + '/0', 'PUT', data);
    d.draft.pages[0].body = 'Concurrent edit';
    d = await save(d);
    const baseline = structuredClone(d);
    await assert.rejects(() => raw('/' + conflict.id + '/commit'), /changed/);
    assert.deepEqual(await get(d.id), baseline);
    await raw('/' + conflict.id, 'DELETE');
    const fault = await begin(d, [[['disk-fault'], data]]);
    await raw('/' + fault.id + '/0', 'PUT', data);
    await rename(draftPath, draftPath + '.prior');
    await mkdir(draftPath);
    try {
      await assert.rejects(() => raw('/' + fault.id + '/commit'));
    } finally {
      await rm(draftPath, { recursive: true });
      await rename(draftPath + '.prior', draftPath);
    }
    assert.deepEqual(await get(d.id), baseline);
    await raw('/' + fault.id, 'DELETE');
    const canceled = await begin(d, [[['cancel'], data]]);
    await raw('/' + canceled.id + '/0', 'PUT', data);
    await raw('/' + canceled.id, 'DELETE');
    await assert.rejects(() => raw('/' + canceled.id + '/commit'), /expired|cancelled/);
    assert.deepEqual(await get(d.id), baseline);
    const silent = await begin(d, [[['cancel-open'], data]]);
    const silentUpload = partialUpload(silent, 0, data.length);
    try {
      await silentUpload.stage(Buffer.from('z'));
      assert(silentUpload.open(), 'upload must still await the rest of its body');
      // Do not send EOF or disconnect: cancellation must wake the upload itself.
      const result = await raw('/' + silent.id, 'DELETE', undefined, AbortSignal.timeout(10000));
      assert.equal(result.ok, true);
      await assert.rejects(stat(silentUpload.folder), { code: 'ENOENT' });
      await assert.rejects(
        () => raw('/' + silent.id + '/commit', 'POST', undefined, AbortSignal.timeout(10000)),
        /expired|cancelled/,
      );
      assert.deepEqual(await get(d.id), baseline);
    } finally {
      await silentUpload.close();
    }
    const limit = await begin(d, [[['large.torrent'], Buffer.alloc(8 * 1024 * 1024 + 1)]]);
    await raw('/' + limit.id + '/0', 'PUT', Buffer.alloc(8 * 1024 * 1024 + 1));
    await assert.rejects(() => raw('/' + limit.id + '/commit'), /8 MiB/);
    assert.deepEqual(await get(d.id), baseline);
    await raw('/' + limit.id, 'DELETE');
    const unfinished = await begin(d, [[['interrupted'], data]]);
    await raw('/' + unfinished.id + '/0', 'PUT', data);
    const unfinishedPath = join(
      root,
      'app',
      'state',
      'publishing-assets',
      'import-' + unfinished.id,
    );
    await stat(unfinishedPath);
    await app.stop();
    app = await startApp(join(root, 'app'));
    await assert.rejects(() => stat(unfinishedPath), /ENOENT/);
    d = await get(d.id);
    await checkPreviousDraft(app, baseline, d);
    await assert.rejects(begin(baseline, [[['stale'], data]]), /Draft changed/);
    const padded = Buffer.from(
      bencode.encode({
        comment: Buffer.alloc(7 * 1024 * 1024, 65),
        info: {
          name: 'payload.txt',
          length: 3,
          'piece length': 16384,
          pieces: createHash('sha1').update(data).digest(),
        },
      }),
    );
    const aggregate = await begin(
      d,
      Array.from({ length: 5 }, (_, i) => [[`large-${i}.torrent`], padded]),
    );
    for (let i = 0; i < 5; i++) await raw('/' + aggregate.id + '/' + i, 'PUT', padded);
    await assert.rejects(() => raw('/' + aggregate.id + '/commit'), /32 MiB/);
    assert.deepEqual(await get(d.id), d);
    await raw('/' + aggregate.id, 'DELETE');
    const checkBackup = async (target, password) => {
      const backup = await fetch(app.url + '/api/publishing/backup?full=true', {
        headers: { Cookie: app.cookie },
      });
      assert(backup.ok);
      assert.equal(backup.headers.get('content-type'), 'application/zip');
      const archive = Buffer.from(await backup.arrayBuffer());
      assert.equal(archive.readUInt32LE(0), 0x04034b50);
      restored = await startApp(join(root, target));
      const restore = (body) =>
        fetch(restored.url + '/api/publishing/import', {
          method: 'POST',
          headers: {
            Cookie: restored.cookie,
            Origin: restored.url,
            'Content-Type': 'application/zip',
            ...(password
              ? { 'X-FeedTorrent-Password': Buffer.from(password).toString('hex') }
              : {}),
          },
          body,
        });
      const broken = await restore(archive.subarray(0, archive.length - 100));
      assert.equal(broken.ok, false);
      await broken.text();
      assert.equal((await restored.api()).publishing.has_key, false);
      assert.deepEqual((await restored.api('/api/creation', { action: 'list' })).drafts, []);
      const result = await restore(archive);
      assert(result.ok, await result.text());
      const recovered = await restored.api('/api/creation', { action: 'get_draft', id: d.id });
      assert.deepEqual(recovered.draft, d.draft);
      const entries = recovered.draft.pages[0].entries;
      const original = entries.find((e) => e.kind === 'stored_torrent').original;
      const note = entries.find((e) => e.kind === 'files').files[0];
      const restoredDir = join(root, target, 'state/posts/drafts', d.id);
      assert.deepEqual(original.path, ['folder', 'nested', 'valid.TORRENT']);
      assert.deepEqual(await readFile(managedPath(restoredDir, original.source)), meta);
      assert.deepEqual(await readFile(managedPath(restoredDir, note.source)), data);
      await wait(async () => {
        const { publishing } = await restored.api();
        return publishing.has_key === Boolean(password);
      }, 'restored publishing identity');
      assert.equal((await app.api()).publishing.has_key, Boolean(password));
      if (password)
        await checkMetainfoVariants(
          restored,
          join(root, target, 'state'),
          recovered,
          password,
          meta,
          () => restore(archive),
        );
      await restored.stop();
      restored = undefined;
    };
    const keys = await fetch(app.url + '/api/publishing/backup?full=false', {
      headers: { Cookie: app.cookie },
    });
    assert.equal(keys.ok, false);
    await keys.text();
    await checkBackup('keyless');
    const password = 'native-import-backup-password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    await wait(async () => (await app.api()).publishing.has_key, 'new publishing identity');
    await checkBackup('restored', password);
    // Raw bodies larger than the JSON limit stay streaming, then durable.
    const large = Buffer.alloc(40 * 1024 * 1024, 39);
    const imported = await upload(d, [[['large.bin'], large]]);
    d = await get(d.id);
    assert.equal(imported.revision, d.revision);
    const f = d.draft.pages[0].entries.find((e) => e.name === 'large.bin').files[0];
    assert.equal((await stat(managedPath(draftDir, f.source))).size, large.length);
    assert.equal(f.source, 'files/' + createHash('sha256').update(large).digest('hex'));
    d = await save(d, false);
    await app.api('/api/creation', { action: 'create_torrent', id: d.id, revision: d.revision });
    const generated = await wait(async () => {
      const v = await get(d.id);
      if (v.error) throw Error(v.error);
      return v.result && v;
    }, 'regular torrent keeps original metainfo');
    const transfer = await wait(
      async () =>
        (await app.api()).transfers.find((t) => t.id === generated.result && t.state === 'Seeding'),
      'original files seeding',
    );
    const importedPath = transfer.files.find((f) =>
      f.name.endsWith('/folder/nested/valid.TORRENT'),
    );
    assert(importedPath);
    assert.deepEqual(await readFile(join(transfer.save_path, importedPath.name)), meta);
    // A manifest from another data directory and an unowned directory are never collected.
    const assets = join(root, 'app', 'state', 'publishing-assets');
    await mkdir(join(assets, 'unowned'));
    await writeFile(join(assets, 'unowned', 'keep'), 'keep');
    const fake = join(assets, 'import-' + 'f'.repeat(40));
    await mkdir(fake);
    await writeFile(
      join(fake, 'import.json'),
      JSON.stringify({ ...firstManifest, directory: '/other' }),
    );
    await app.stop();
    app = await startApp(join(root, 'app'));
    assert.equal(await readFile(join(assets, 'unowned', 'keep'), 'utf8'), 'keep');
    await stat(fake);
    console.log(
      'PASS native file imports: mixed nested files, atomic type conversion, bytes and paths, 40 MiB streaming, duplicates, 8/32 MiB limits, cancellation, disk rollback, revision conflict, ZIP restore with and without keys, same-infohash variants, restart and ownership-safe cleanup',
    );
  } finally {
    await cleanup(root, app, restored);
  }
}
