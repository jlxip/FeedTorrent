import { readAuthor, readPost } from './author-fixture.mjs';
import { keysWithoutPosts } from './ownership-fixture.mjs';
import { publicationFlow } from './publication-flow.mjs';
import { evidencePath } from './runtime.mjs';
import { decryptVault, encryptVault } from './key-vault-fixture.mjs';
import assert from 'node:assert/strict';
import { checkPrivateFile } from './private-file.mjs';
import { join } from 'node:path';
import { readFile, readdir, writeFile, stat, mkdir, chmod, rename } from 'node:fs/promises';
import { createHash, createPrivateKey, createPublicKey, verify } from 'node:crypto';
import DHT from 'bittorrent-dht';
import bencode from 'bencode';
import { temporary, startApp, wait, reference, cleanup } from './helpers.mjs';
const report = { checks: [], status: 'running' };
const pass = (name) => {
  report.checks.push(name);
  console.log('PASS', name);
};
const digest = (bytes) => createHash('sha1').update(bytes).digest();
const check = (sig, msg, key) => {
  try {
    return verify(
      null,
      msg,
      createPublicKey({
        key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key]),
        format: 'der',
        type: 'spki',
      }),
      sig,
    );
  } catch {
    return false;
  }
};
const root = await temporary(),
  nodes = [],
  resources = [];
let app, reader;
const pw = 'publication test password with spaces';
try {
  for (let i = 0; i < 6; i++) {
    const n = new DHT({ bootstrap: false, host: '127.0.0.1', verify: check });
    n.on('error', () => {});
    await new Promise((r) => n.listen(0, '127.0.0.1', r));
    nodes.push(n);
  }
  for (const n of nodes)
    for (const other of nodes)
      if (n !== other) n.addNode({ host: '127.0.0.1', port: other.address().port });
  await wait(() => nodes.every((n) => n.nodes.toArray().length >= 5), 'DHT fixture');
  const args = ['--dht-bootstrap', `127.0.0.1:${nodes[0].address().port}`];
  app = await startApp(join(root, 'publisher'), args);
  resources.push(app);
  const pub = (command) => app.api('/api/publishing', command);
  await pub({ action: 'create_key', password: pw, confirmation: pw });
  const { id } = await pub({ action: 'create_post', title: 'Field notes' });
  let { draft, revision } = await pub({ action: 'get_post', id });
  draft.pages[0].body =
    '# Field notes\n\n<script>bad()</script>\n\n![alt](https://no.invalid/a.svg)';
  draft.pages[0].entries.push({ kind: 'page', page: 2 });
  draft.pages.push({
    id: 2,
    title: 'Harbour',
    body: '# Harbour\n\nFirst revision.',
    entries: [],
  });
  revision = (await pub({ action: 'save_draft', id, revision, draft })).revision;
  await assert.rejects(
    () => pub({ action: 'save_draft', id, revision: revision - 1, draft }),
    /another tab/,
  );
  const before = (await app.api()).settings;
  await app.command({
    type: 'configure',
    settings: { ...before, seed_by_default: false },
  });
  const initialRevision = revision;
  const published = async (operation, sequence) => {
    const f = (await app.api()).publishing.posts.find((post) => post.id === id);
    if (!f) return false;
    if (f.operation != null) {
      assert.equal(f.operation, operation);
      if (f.phase === 'Retrying' && f.next_retry_at != null) return false;
    }
    if (f.error) throw Error(f.error);
    return (
      f.state === 'Published' &&
      f.operation == null &&
      f.published_sequence === sequence &&
      f.sequence === sequence &&
      f
    );
  };
  const first = await pub({ action: 'publish', id, revision, password: pw });
  draft.pages[0].body += '\n\nUnpublished note.';
  revision = (await pub({ action: 'save_draft', id, revision, draft })).revision;
  const own = await wait(() => published(first.operation, '0'), 'first publication', 90000);
  const authorDir = join(root, 'publisher/state'),
    postDir = join(authorDir, 'posts', id),
    draftPath = join(postDir, 'draft/draft.json'),
    author = await readAuthor(authorDir);
  assert.deepEqual(author.posts, [id]);
  let saved = await readPost(authorDir, id);
  assert.equal(saved.record.sequence, 0);
  assert.equal(saved.published_sequence, 0);
  assert.equal(own.published_sequence, '0');
  assert.equal(own.pending_sequence, null);
  assert.equal(own.sequence, '0');
  assert.equal(saved.published_revision, initialRevision);
  assert.equal(saved.revision, revision);
  assert(initialRevision < revision);
  for (const path of [join(authorDir, 'author.json'), join(postDir, 'post.json'), draftPath])
    await checkPrivateFile(path);
  const seedBytes = decryptVault(author.vault, pw);
  const independentKey = createPublicKey(
    createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seedBytes]),
      format: 'der',
      type: 'pkcs8',
    }),
  )
    .export({ format: 'der', type: 'spki' })
    .subarray(-32);
  assert.equal(independentKey.toString('hex'), author.vault.public_key);
  pass(
    'independent Node decoder verifies Argon2id, authenticated key envelope and Ed25519 identity',
  );
  const signed = saved.record;
  const salt = Buffer.from(signed.salt),
    pk = Buffer.from(signed.key),
    target = digest(Buffer.concat([pk, salt]));
  const value = bencode.decode(Buffer.from(signed.value));
  const message = bencode.encode({ salt, seq: signed.sequence, v: value }).subarray(1, -1);
  assert(check(Buffer.from(signed.signature), message, pk));
  const remote = await new Promise((yes, no) =>
    nodes[1].get(target, { salt }, (e, v) => (e ? no(e) : yes(v))),
  );
  assert(remote);
  assert.equal(Buffer.from(remote.v.ih).toString('hex'), Buffer.from(value.ih).toString('hex'));
  pass(
    'signed BEP46 record stored on independent Node DHT; native catalogs seed despite global seeding off',
  );
  const hash = Buffer.from(value.ih).toString('hex'),
    snapshot = await app.api(),
    rootTransfer = snapshot.transfers.find((t) => t.id === hash);
  assert.equal(rootTransfer.state, 'Seeding');
  const metainfo = await readFile(join(root, 'publisher/downloads', hash + '.source')),
    decoded = bencode.decode(metainfo);
  const pkg = {
    files: await Promise.all(
      decoded.info.files
        .filter((f) => !Buffer.from(f.attr || []).includes(112))
        .map(async (f) => {
          const parts = f.path.map((p) => Buffer.from(p).toString());
          return [
            parts,
            await readFile(
              join(
                root,
                'publisher/downloads',
                hash,
                Buffer.from(decoded.info.name).toString(),
                ...parts,
              ),
            ),
          ];
        }),
    ),
  };
  const declared = JSON.parse(
    Buffer.from(pkg.files.find(([p]) => p.join('/') === 'metadata/dates.json')[1]),
  );
  assert.equal(declared.created_at, declared.updated_at);
  assert.equal(decoded['creation date'], declared.updated_at);
  assert(declared.updated_at > Date.now() / 1000 - 300 && declared.updated_at <= Date.now() / 1000);
  const ownDates = await pub({ action: 'get_post', id });
  assert.deepEqual(ownDates.published_dates['1'], declared);
  assert.equal(ownDates.draft_differs, true);

  assert(decoded.info.bep49);
  assert.equal(digest(bencode.encode(decoded.info)).toString('hex'), hash);
  const independent = await reference();
  resources.push(independent);
  const download = independent.client.add(metainfo, {
    path: join(root, 'independent'),
    announce: [],
  });
  download.on('error', () => {});
  await new Promise((r) => download.once('infoHash', r));
  download.addPeer(`127.0.0.1:${snapshot.listen_port}`);
  await wait(() => download.done, 'WebTorrent reverse catalog download');
  for (const [path, bytes] of pkg.files) {
    const f = download.files.find(
      (f) =>
        f.path.replaceAll('\\', '/') ===
        Buffer.from(decoded.info.name).toString() + '/' + path.join('/'),
    );
    assert(f);
    assert.deepEqual(Buffer.from(await f.arrayBuffer()), Buffer.from(bytes));
  }
  pass(
    'WebTorrent downloads generated catalogs byte-for-byte; canonical metainfo and independent Ed25519 checks',
  );
  // A fresh, independent Node reader derives identity and content only from the post magnet.
  const magnetReader = await reference({
    dht: { bootstrap: nodes.map((n) => ({ host: '127.0.0.1', port: n.address().port })) },
  });
  resources.push(magnetReader);
  await wait(() => magnetReader.client.dht.nodes.toArray().length > 0, 'magnet reader routing');
  const uri = new URL(own.magnet),
    keyFromMagnet = Buffer.from(uri.searchParams.get('xs').slice('urn:btpk:'.length), 'hex'),
    saltFromMagnet = Buffer.from(uri.searchParams.get('s') || '', 'hex');
  const found = await new Promise((yes, no) =>
    magnetReader.client.dht.get(
      digest(Buffer.concat([keyFromMagnet, saltFromMagnet])),
      { salt: saltFromMagnet, verify: check },
      (e, v) => (e ? no(e) : yes(v)),
    ),
  );
  assert(found);
  assert.deepEqual(Buffer.from(found.k), keyFromMagnet);
  const readHash = Buffer.from(found.v.ih).toString('hex');
  const magnetTorrent = magnetReader.client.add('magnet:?xt=urn:btih:' + readHash, {
    path: join(root, 'magnet-reader'),
  });
  await wait(() => magnetTorrent.done, 'independent magnet-only catalog and dates', 90000);
  assert.equal(digest(magnetTorrent.infoBuffer).toString('hex'), hash);
  const datesFile = magnetTorrent.files.find((f) =>
    f.path.replaceAll('\\', '/').endsWith('/metadata/dates.json'),
  );
  assert(datesFile);
  assert.deepEqual(JSON.parse(Buffer.from(await datesFile.arrayBuffer())), declared);
  pass(
    'independent Node reader resolves only post magnet via DHT and downloads verified dates without tracker/manual peer',
  );
  reader = await startApp(join(root, 'reader'), args);
  resources.push(reader);
  await reader.command({
    type: 'follow_post',
    uri: own.magnet,
    config: {
      name: 'Independent reader',
      mode: 'current_catalog',
      automatic_limit: 8 * 1024 * 1024,
    },
  });
  await wait(
    async () => {
      const f = (await reader.api()).posts[0];
      return f?.catalogs.some((c) => c.id === hash && c.ready);
    },
    'post magnet -> metadata -> catalog',
    90000,
  );
  const datePage = await reader.command({
    type: 'catalog_page',
    post: id,
    catalog: hash,
    offset: 0,
  });
  assert.equal(datePage.created_at, declared.created_at);
  assert.equal(datePage.updated_at, declared.updated_at);
  const content = await reader.command({ type: 'read_content', id: hash, offset: 0 });
  assert.equal(content.created_at, declared.created_at);
  assert.equal(content.updated_at, declared.updated_at);
  const body = await reader.command({
    type: 'read_catalog_body',
    post: id,
    catalog: hash,
  });
  const rendered = JSON.stringify(body);
  assert(rendered.includes('<script>'));
  assert(!rendered.includes('Unpublished note'));
  assert(rendered.includes('"kind":"image"'));
  assert(rendered.includes('https://no.invalid/a.svg'));
  assert(!rendered.includes('password'));
  pass('second native instance resolves post magnet, downloads catalog and returns inert Markdown');
  await wait(
    async () => (await reader.api()).posts[0]?.update_peers > 0,
    'own publisher BEP50 discovery',
    90000,
  );
  draft.pages[1].body = '# Harbour\n\nSecond revision.';
  revision = (await pub({ action: 'save_draft', id, revision, draft })).revision;
  const nested = await pub({ action: 'publish', id, revision, password: pw });
  await wait(() => published(nested.operation, '1'), 'nested revision');
  saved = await readPost(authorDir, id);
  assert.equal(saved.history.length, 4);
  const next = Buffer.from(bencode.decode(Buffer.from(saved.record.value)).ih).toString('hex');
  assert.notEqual(next, hash);
  assert((await app.api()).transfers.some((t) => t.id === hash && t.state === 'Seeding'));
  await wait(
    async () => {
      const f = (await reader.api()).posts[0];
      return f?.head === next && f.available === next;
    },
    'reader update',
    90000,
  );
  pass(
    'BEP50 delivers nested revision without Refresh; ancestors rebuild and old seeding catalogs remain',
  );
  const localEdit = structuredClone(draft);
  localEdit.pages[0].body += '\n\nKeep this edit local during renewal.';
  revision = (await pub({ action: 'save_draft', id, revision, draft: localEdit })).revision;
  await pub({ action: 'publish', id, revision, password: 'wrong' });
  await wait(async () => {
    const f = (await app.api()).publishing.posts[0];
    return !f.operation && /password/i.test(f.error);
  }, 'incorrect password');
  const recoveryBefore = await readPost(authorDir, id),
    operationBefore = (await readAuthor(authorDir)).next_operation,
    draftBefore = await stat(draftPath, { bigint: true });
  assert.deepEqual(recoveryBefore.draft, localEdit);
  assert(recoveryBefore.revision > recoveryBefore.published_revision);
  assert(recoveryBefore.synchronization.baseline);
  assert.equal(recoveryBefore.synchronization.baseline, saved.synchronization.baseline);
  assert.equal(recoveryBefore.state, 'Error');
  assert.equal(recoveryBefore.active, false);
  let recoveryPuts = 0;
  const observeRecovery = (key) => {
    if (key.equals(target)) recoveryPuts++;
  };
  for (const node of nodes) node.on('put', observeRecovery);
  await pub({ action: 'set_active', id, active: true });
  await wait(async () => {
    const s = await app.api(),
      f = s.publishing.posts.find((p) => p.id === id);
    return recoveryPuts > 0 && f?.state === 'Published' && !f.operation && s;
  }, 'reactivated Error publication acknowledged by independent DHT');
  const recoveryAfter = await readPost(authorDir, id),
    operationAfter = (await readAuthor(authorDir)).next_operation,
    draftAfter = await stat(draftPath, { bigint: true });
  assert(operationAfter > operationBefore);
  assert.equal(draftAfter.ino, draftBefore.ino);
  assert.equal(draftAfter.mtimeNs, draftBefore.mtimeNs);
  assert.equal(recoveryAfter.active, true);
  assert.equal(recoveryAfter.error, '');
  assert.equal(recoveryAfter.pending, null);
  for (const field of [
    'record',
    'pages',
    'history',
    'draft',
    'synchronization',
    'revision',
    'signed_revision',
    'published_revision',
    'published_sequence',
    'published',
    'changed_at_us',
  ])
    assert.deepEqual(recoveryAfter[field], recoveryBefore[field], field);
  const recoveredLibrary = (await app.api()).library_posts.find(
    (p) => p.post_kind === 'own' && p.id === id,
  );
  assert.equal(recoveredLibrary.state, 'Published');
  assert.equal(recoveredLibrary.error, '');
  // DHT nodes retain the old endpoint. Keep it live for both pages,
  // including the nested one that the current-catalog reader never seeds.
  const publisherPort = (await app.api()).listen_port;
  await app.stop();
  const announced = new Set();
  const observeCatalog = (peer, infoHash) => {
    announced.add(`${peer.port}:${infoHash.toString('hex')}`);
  };
  for (const node of nodes) node.on('announce', observeCatalog);
  const putsBeforeRestart = recoveryPuts;
  app = await startApp(join(root, 'publisher'), [...args, '--peer-port', String(publisherPort)]);
  resources.push(app);
  await wait(async () => {
    const s = await app.api(),
      f = s.publishing.posts.find((p) => p.id === id);
    // The initial snapshot can still show the previous Published state, and
    // another follower can PUT this same key. Require this restarted author's
    // newly allocated renewal to have completed durably before changing policy.
    const persisted = await readPost(authorDir, id),
      nextOperation = (await readAuthor(authorDir)).next_operation;
    return (
      recoveryPuts > putsBeforeRestart &&
      f?.active &&
      f.state === 'Published' &&
      !f.operation &&
      !f.error &&
      nextOperation > operationAfter &&
      persisted.pending === null &&
      persisted.state === 'Published'
    );
  }, 'reactivated publication remains healthy after restart');
  for (const node of nodes) node.off('put', observeRecovery);
  assert.equal((await app.api()).listen_port, publisherPort);
  const pages = Object.values(recoveryAfter.published.pages);
  assert.equal(pages.length, 2);
  await wait(async () => {
    const { transfers } = await app.api();
    return pages.every(
      (page) =>
        announced.has(`${publisherPort}:${page.hash}`) &&
        transfers.some((t) => t.id === page.hash && t.state === 'Seeding'),
    );
  }, 'restarted publisher announced both catalogs on its current port');
  for (const node of nodes) node.off('announce', observeCatalog);
  const restarted = await readPost(authorDir, id);
  assert.deepEqual(restarted.record, recoveryBefore.record);
  assert.deepEqual(restarted.draft, localEdit);
  assert.equal(restarted.synchronization.baseline, recoveryBefore.synchronization.baseline);
  // Restore the fixture's original inactive policy before the backup/password
  // scenarios; otherwise their restart intentionally starts another renewal.
  await pub({ action: 'set_active', id, active: false });
  await pub({ action: 'save_draft', id, revision, draft });
  pass(
    'reactivating Error reannounces the existing signed record, clears Library error and preserves the newer local edit and sync baseline through restart',
  );
  for (const full of [false, true]) {
    const r = await fetch(app.url + `/api/publishing/backup?full=${full}`, {
      headers: { Cookie: app.cookie },
    });
    assert.equal(r.status, 200);
    const name = full ? 'feedtorrent-author.zip' : 'feedtorrent-keys.zip';
    assert.equal(r.headers.get('content-type'), 'application/zip');
    assert(r.headers.get('content-disposition').includes(name));
    const bytes = Buffer.from(await r.arrayBuffer());
    assert.equal(bytes.readUInt32LE(0), 0x04034b50);
    await writeFile(join(root, name), bytes);
    if (!full) {
      const importKeys = async (target) => {
        const imported = await fetch(target.url + '/api/publishing/import', {
          method: 'POST',
          headers: {
            Cookie: target.cookie,
            Origin: target.url,
            'Content-Type': 'application/zip',
            'X-FeedTorrent-Password': Buffer.from(pw).toString('hex'),
          },
          body: keysWithoutPosts(bytes),
        });
        assert.equal(imported.status, 200, await imported.text());
        assert.equal((await target.api()).publishing.posts.length, 0);
      };
      // Without a bootstrap peer, recovery stops at the reserved catalog.
      // No Follow was requested and this profile has no subscription checkpoint.
      const isolated = join(root, 'private-recovery');
      const pending = await startApp(isolated);
      resources.push(pending);
      await importKeys(pending);
      await pending.api('/api/publishing', {
        action: 'prepare_edit',
        title: 'Private recovery',
        magnet: own.magnet,
        record: JSON.stringify(recoveryBefore.record),
      });
      await wait(
        async () => (await pending.api()).transfers.some((t) => t.kind === 'owned_catalog'),
        'pending catalog',
      );
      await pending.stop();
      const resumed = await startApp(isolated);
      resources.push(resumed);
      const snapshot = await resumed.api();
      assert.equal(snapshot.post_error, '');
      assert.equal(snapshot.posts.length, 0);
      const { retention } = JSON.parse(
        await readFile(join(isolated, 'state/transfers.json'), 'utf8'),
      );
      assert(retention.roots['own:' + id].length);
      assert(!retention.roots['followed:' + id]);
      await resumed.stop();

      // Previous versions recorded a synthetic Follow during private recovery.
      // Migrate it before deletion can erase the evidence for that origin.
      const registry = join(isolated, 'state/transfers.json');
      const old = JSON.parse(await readFile(registry, 'utf8'));
      old.retention.roots['followed:' + id] = old.retention.roots['own:' + id];
      old.retention.revision++;
      await writeFile(registry, JSON.stringify(old));
      // A real Follow may have been saved alongside the recovery. A missing
      // index must remain available for repair, not be replaced by an empty one.
      const index = join(isolated, 'state/posts.json');
      await rename(index, index + '.saved');
      const unavailable = await startApp(isolated, [], { freshStart: true });
      resources.push(unavailable);
      assert.match((await unavailable.api()).post_error, /Missing checkpoint/);
      await unavailable.stop();
      await assert.rejects(readFile(index), { code: 'ENOENT' });
      await rename(index + '.saved', index);
      const legacy = await startApp(isolated);
      resources.push(legacy);
      assert.equal((await legacy.api()).post_error, '');
      assert.equal((await legacy.api()).posts.length, 0);
      assert(JSON.parse(await readFile(join(isolated, 'state/posts.json'), 'utf8')).checkpoint);
      await legacy.deletePost('own', id);
      await legacy.stop();

      const missing = await startApp(join(root, 'missing-owned-post'), args);
      resources.push(missing);
      await importKeys(missing);
      await missing.command({
        type: 'follow_post',
        uri: own.magnet,
        config: {
          name: 'Welcome missing from backup',
          mode: 'current_catalog',
          automatic_limit: 8 * 1024 * 1024,
        },
      });
      await wait(async () => {
        const s = await missing.api();
        return s.editable_posts.includes(id) && s.posts.find((p) => p.id === id)?.available;
      }, 'native recognized ownership and verified published content');
      assert.equal(
        (await missing.api()).publishing.posts.length,
        0,
        'recognizing a key must not prepare a draft',
      );
      const accepted = await missing.command({ type: 'prepare_post_edit', id });
      assert.equal(accepted.id, id);
      let recovery;
      try {
        await wait(async () => {
          recovery = await missing.api();
          return recovery.publishing.posts.some((p) => p.id === id && !p.restoration);
        }, 'native recovered omitted post');
      } catch (error) {
        report.status = 'failed';
        report.recovery = {
          publisherPort,
          restoration: recovery?.publishing.posts.find((p) => p.id === id)?.restoration,
          transfers: recovery?.transfers.map(({ id, state, progress, peers, error }) => ({
            id,
            state,
            progress,
            peers,
            error,
          })),
        };
        console.error('Omitted post recovery', JSON.stringify(report.recovery));
        throw error;
      }
      const restored = await missing.api('/api/publishing', { action: 'get_post', id });
      const leftovers = await readdir(join(root, 'missing-owned-post/state/publishing-assets'));
      assert(
        !leftovers.some((name) => name.startsWith('recovered-')),
        'recovery left duplicate files',
      );
      assert.deepEqual(
        restored.draft.pages.map((p) => ({ title: p.title, body: p.body })),
        (await pub({ action: 'get_post', id })).draft.pages.map((p) => ({
          title: p.title,
          body: p.body,
        })),
      );
      const state = await missing.api();
      assert.equal(state.posts.filter((p) => p.id === id).length, 1);
      assert.equal(state.library_posts.filter((p) => p.id === id).length, 1);
      assert.equal(state.publishing.posts[0].active, false);
      restored.draft.pages[0].body += ' Local unpublished work';
      await missing.api('/api/publishing', {
        action: 'save_draft',
        id,
        revision: restored.revision,
        draft: restored.draft,
      });
      await missing.command({ type: 'prepare_post_edit', id });
      assert.match(
        (await missing.api('/api/publishing', { action: 'get_post', id })).draft.pages[0].body,
        /Local unpublished work/,
      );
      await missing.deletePost('own', id);
      const recoveryPort = (await missing.api()).listen_port;
      await missing.stop();
      const restarted = await startApp(join(root, 'missing-owned-post'), [
        ...args,
        '--peer-port',
        String(recoveryPort),
      ]);
      resources.push(restarted);
      const deleted = await wait(async () => {
        const value = await restarted.api();
        return value.ready && value;
      }, 'restarted recovery profile');
      assert.equal(deleted.listen_port, recoveryPort);
      assert.equal(deleted.publishing.posts.length, 0);
      assert.equal(deleted.posts.length, 0);
      pass(
        'native omitted-backup post: capability by key, lazy recovery, exact published pages, one entry, draft preservation and deletion without resurrection',
      );
    }
    const restored = await startApp(join(root, full ? 'full-restore' : 'key-restore'), args);
    resources.push(restored);
    const result = await fetch(restored.url + '/api/publishing/import', {
      method: 'POST',
      headers: {
        Cookie: restored.cookie,
        Origin: restored.url,
        'Content-Type': 'application/zip',
        'X-FeedTorrent-Password': Buffer.from(pw).toString('hex'),
      },
      body: bytes,
    });
    assert.equal(result.status, 200, await result.text());
    await wait(async () => (await restored.api()).publishing.posts.length === 1, 'restored post');
    const f = (await restored.api()).publishing.posts[0];
    assert.equal(f.active, false);
    assert.equal(f.published_sequence, '1');
    assert.equal(f.pending_sequence, null);
    const restoredDraft = await restored.api('/api/publishing', {
      action: 'get_post',
      id,
    });
    assert.equal(restoredDraft.draft.pages.length, full ? 2 : 1);
    if (full) {
      assert.deepEqual(
        restoredDraft.published_dates,
        (await pub({ action: 'get_post', id })).published_dates,
      );
      assert.deepEqual(
        await readFile(join(root, 'full-restore/downloads', hash + '.source')),
        metainfo,
      );
      for (const [parts, bytes] of pkg.files)
        assert.deepEqual(
          await readFile(
            join(
              root,
              'full-restore/downloads',
              hash,
              Buffer.from(decoded.info.name).toString(),
              ...parts,
            ),
          ),
          bytes,
        );
    } else assert.deepEqual(restoredDraft.published_dates, {});
  }
  pass(
    'minimal and complete backups import with encrypted seed and plaintext catalogs; imported publishing stays disabled',
  );
  await pub({
    action: 'change_password',
    old: pw,
    password: 'new test password',
    confirmation: 'new test password',
  });
  assert(!app.logs.includes(pw));
  assert(!JSON.stringify(await app.api()).includes(pw));
  await app.command({ type: 'pause', id: hash });
  await app.stop();
  const restoredLibrary = await readAuthor(authorDir);
  restoredLibrary.vault.ciphertext = Array.from(
    encryptVault(seedBytes, 'new test password', restoredLibrary.vault.public_key),
  );
  seedBytes.fill(0);
  await writeFile(join(authorDir, 'author.json'), JSON.stringify(restoredLibrary));
  // Keep the advertised DHT endpoints live across both restarts. A new
  // ephemeral port leaves a dead contact in the other peers' routing tables.
  app = await startApp(join(root, 'publisher'), [...args, '--peer-port', String(publisherPort)]);
  resources.push(app);
  await wait(
    async () => (await app.api()).transfers.find((t) => t.id === hash)?.state === 'Paused',
    'durable own pause',
  );
  assert.equal((await app.api()).listen_port, publisherPort);
  const after = await app.api('/api/publishing', { action: 'get_post', id });
  assert.equal(after.draft.pages[1].body, draft.pages[1].body);
  await wait(
    async () => (await app.api()).publishing.public_key === own.magnet.match(/btpk:([a-f0-9]+)/)[1],
    'restored public key snapshot',
  );
  const beforeRepublish = await readFile(join(root, 'publisher/downloads', next + '.source'));
  const republish = await pub({
    action: 'publish',
    id,
    revision: after.revision,
    password: 'new test password',
  });
  const started = Date.now();
  let observed;
  await wait(async () => {
    const post = await readPost(authorDir, id);
    const phase = JSON.stringify([
      post.state,
      post.pending?.phase,
      post.error,
      post.record?.sequence,
    ]);
    if (observed !== phase) {
      console.log('Republish', Date.now() - started, 'ms', phase);
      observed = phase;
    }
    if (post.error && !post.pending) throw Error(post.error);
    return published(republish.operation, '2');
  }, 'Rust decrypts independent Node Argon2id key');
  pass(
    'independent Node Argon2id encryption is accepted by Rust; password change, durable drafts, restart, paused old seed and secret-free snapshots/logs',
  );
  const unchanged = await app.api('/api/publishing', { action: 'get_post', id });
  assert.deepEqual(unchanged.published_dates, after.published_dates);
  const version = (await app.api()).publishing.posts[0];
  assert.equal(version.published_sequence, '2');
  assert.equal(version.pending_sequence, null);
  assert.equal(version.sequence, '2');
  assert.deepEqual(
    await readFile(join(root, 'publisher/downloads', next + '.source')),
    beforeRepublish,
  );
  const finalPost = await readPost(authorDir, id);
  assert.equal(
    Buffer.from(bencode.decode(Buffer.from(finalPost.record.value)).ih).toString('hex'),
    next,
  );
  assert.equal(finalPost.history.length, 4);
  pass('unchanged republish after restart preserves every catalog byte, hash and declared date');
  const catalogDir = join(root, 'publisher/downloads', next);
  const inode = (await stat(catalogDir, { bigint: true })).ino;
  await app.command({ type: 'set_pin', id: next, pinned: true });
  await app.deletePost('own', id);
  await wait(
    async () => {
      const s = await app.api(),
        t = s.transfers.find((t) => t.id === next);
      return s.cleanup.length === 0 && t?.save_path === catalogDir && t.pinned && t.progress === 1;
    },
    'published torrent keeps its directory when retained by Pin',
    20000,
  );
  assert.deepEqual(
    await readFile(join(root, 'publisher/downloads', next + '.source')),
    beforeRepublish,
  );
  assert.equal((await stat(catalogDir, { bigint: true })).ino, inode);
  pass('deleting an own post keeps a still-pinned catalog in its original directory');
  // A detached cleanup can outlive its author. A restored owner must be
  // able to publish a new catalog before anyone retries the obsolete job.
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    const password = 'new test password';
    const { id } = await pub({ action: 'create_post', title: 'Restored owner' });
    const post = await pub({ action: 'get_post', id });
    post.draft.pages[0].entries.push({ kind: 'torrent', name: 'old.torrent', data: [...metainfo] });
    const { revision } = await pub({
      action: 'save_draft',
      id,
      revision: post.revision,
      draft: post.draft,
    });
    const headers = { Cookie: app.cookie, Origin: app.url };
    const backup = await fetch(app.url + '/api/publishing/backup?full=true', { headers });
    assert(backup.ok);
    const zip = await backup.arrayBuffer();
    const folder = join(authorDir, 'posts', id, 'draft/files');
    const mode = (await stat(folder)).mode & 0o777;
    let job;
    await chmod(folder, 0o500);
    try {
      const removed = await app.deletePost('own', id);
      job = await wait(
        async () =>
          (await app.api()).cleanup.find((j) => j.id === removed.job && j.detached && j.error),
        'detached cleanup',
      );
    } finally {
      await chmod(folder, mode);
    }
    const result = await fetch(app.url + '/api/publishing/import', {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/zip',
        'X-FeedTorrent-Password': Buffer.from(password).toString('hex'),
      },
      body: zip,
    });
    assert.equal(result.status, 200, await result.text());
    await pub({ action: 'publish', id, revision, password });
    await wait(
      async () => {
        const f = (await app.api()).publishing.posts.find((p) => p.id === id);
        if (f.error) throw Error(f.error);
        return f.state === 'Published' && f.published_revision === revision;
      },
      'published after restore',
      90000,
    );
    await app.command({ type: 'retry_cleanup', id: job.id });
    await wait(
      async () => !(await app.api()).cleanup.some((j) => j.id === job.id),
      'retired cleanup',
    );
    assert.deepEqual(
      (await pub({ action: 'get_post', id })).draft.pages[0].entries.map((e) => e.name),
      ['old.torrent'],
    );
    pass('a restored owner can publish while its old files await cleanup');
  }
  await publicationFlow();
  report.status = 'passed';
} finally {
  for (const n of nodes) await new Promise((r) => n.destroy(r));
  await cleanup(root, ...resources);
  await mkdir(evidencePath(), { recursive: true });
  await writeFile(evidencePath('publishing.json'), JSON.stringify(report, null, 2));
}
