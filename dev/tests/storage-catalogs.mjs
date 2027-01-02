import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import bencode from 'bencode';
import { cleanup, complete, dhtNetwork, hash, startApp, temporary, wait } from './helpers.mjs';
import { encryptVault, publicKey } from './key-vault-fixture.mjs';
import { target } from '../fixtures/bep50-node.mjs';
import { checkPrivateFile } from './private-file.mjs';

const password = 'isolated catalog fixture password';
const desktop = { title: 'Ubuntu Desktop', count: 213, bytes: 27587213 };
const server = { title: 'Ubuntu Server', count: 437, bytes: 32587143 };
const sha1 = (bytes) => createHash('sha1').update(bytes).digest();
const json = async (path) => JSON.parse(await readFile(path));
const modified = async (path) => (await stat(path, { bigint: true })).mtimeNs;
const piece = (index) => Buffer.alloc(16384, index % 256);

function item({ title, bytes, count }, index) {
  const size = Math.floor(bytes / count) + Number(index < bytes % count);
  const pieces = index === 0 ? 1 : Math.floor((size - 280) / 20);
  const info = {
    name: title + '-' + index + '.iso',
    length: pieces * 16384,
    'piece length': 16384,
    pieces: Buffer.alloc(pieces * 20, sha1(piece(index))),
  };
  const spare = size - bencode.encode({ info, comment: '' }).length;
  const comment = Buffer.alloc(spare - String(spare).length + 1, 65);
  const data = Buffer.from(bencode.encode({ info, comment }));
  assert.equal(data.length, size);
  return { name: info.name + '.torrent', data, id: sha1(bencode.encode(info)).toString('hex') };
}

// Emit the two legacy manifests one entry at a time, keeping the JS heap bounded.
async function legacy(path, edition, wrap) {
  const draft = { root: 1, pages: [{ id: 1, title: edition.title, body: '', entries: 'INLINE' }] };
  const [before, after] = JSON.stringify(wrap(draft)).split('"INLINE"');
  function* chunks() {
    yield before + '[';
    for (let i = 0; i < edition.count; i++) {
      const { name, data } = item(edition, i);
      if (i) yield ',';
      yield (
        '{"kind":"torrent","name":' + JSON.stringify(name) + ',"data":[' + data.join(',') + ']}'
      );
    }
    yield ']' + after;
  }
  const digest = createHash('sha256');
  function* measured() {
    for (const chunk of chunks()) {
      digest.update(chunk);
      yield chunk;
    }
  }
  await pipeline(measured(), createWriteStream(path, { mode: 0o600, flags: 'wx' }));
  return { size: (await stat(path)).size, digest: digest.digest('hex') };
}

async function checkPrevious(path, expected) {
  const info = await stat(path);
  assert.equal(info.size, expected.size);
  await checkPrivateFile(path);
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  assert.equal(digest.digest('hex'), expected.digest);
}

async function checkDraft(folder, draft, edition, count = edition.count) {
  const entries = draft.pages[0].entries;
  assert.equal(entries.length, count);
  const manifest = join(folder, 'draft.json');
  assert.deepEqual((await json(manifest)).draft, draft);
  assert((await stat(manifest)).size < 1024 * 1024);
  let bytes = 0;
  for (const [i, entry] of entries.entries()) {
    const expected = item(edition, i);
    const digest = hash(expected.data);
    assert.equal(entry.kind, 'stored_torrent');
    assert.equal(entry.name, expected.name);
    assert.deepEqual(entry.data, {
      source: 'sources/' + digest,
      length: expected.data.length,
      infohash: expected.id,
      sha256: digest,
    });
    const data = await readFile(join(folder, 'files', digest));
    assert.deepEqual(data, expected.data);
    bytes += data.length;
  }
  if (count === edition.count) assert.equal(bytes, edition.bytes);
}

async function checkCatalog(root, id, edition) {
  const post = await json(join(root, 'state/posts', id, 'post.json'));
  const catalog = post.published.root;
  const path = join(root, 'downloads', catalog, edition.title);
  const metadata = bencode.decode(await readFile(join(root, 'downloads', catalog + '.source')));
  assert.equal(sha1(bencode.encode(metadata.info)).toString('hex'), catalog);
  const pointer = bencode.decode(Buffer.from(post.record.value));
  assert.equal(Buffer.from(pointer.ih).toString('hex'), catalog);
  for (let i = 0; i < edition.count; i++) {
    const { name, data } = item(edition, i);
    assert.deepEqual(await readFile(join(path, name)), data);
  }
  await assert.rejects(stat(join(path, 'metadata/body.md')), { code: 'ENOENT' });
  return post;
}

export async function storageCatalogs() {
  const root = await temporary(),
    origin = join(root, 'author'),
    state = join(origin, 'state');
  const posts = join(state, 'posts');
  const seed = Buffer.alloc(32, 103),
    key = publicKey(seed);
  const vault = { public_key: key.toString('hex'), ciphertext: [...encryptVault(seed, password)] };
  const salt = Buffer.from('draft:' + '12'.repeat(20));
  const first = target(key, salt).toString('hex'),
    token = '34'.repeat(20);
  const magnet = 'magnet:?xs=urn:btpk:' + vault.public_key + '&s=' + salt.toString('hex');
  let network, app, restored;
  try {
    await mkdir(state, { recursive: true });
    const owned = await legacy(join(state, 'publishing.json'), desktop, (draft) => ({
      version: 2,
      vault,
      next_operation: 7,
      posts: {
        [first]: {
          id: first,
          magnet,
          title: desktop.title,
          draft,
          revision: 6,
          published_revision: 0,
          pages: {},
          record: null,
          history: [],
          active: true,
          state: 'Draft',
          error: '',
        },
      },
    }));
    const unbound = await legacy(join(state, 'creation.json'), server, (draft) => ({
      drafts: {
        [token]: {
          id: token,
          revision: 2,
          post: true,
          copy_files: true,
          draft,
          phase: 'Draft',
          error: '',
          done: 0,
          total: 0,
          operation: 0,
          result: null,
        },
      },
    }));
    const estimatedLegacyBytes = owned.size + 2 * unbound.size;
    assert(estimatedLegacyBytes > 256 * 1024 * 1024);
    const publicKeyObject = createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key]),
      format: 'der',
      type: 'spki',
    });
    network = await dhtNetwork({
      verify: (sig, message, k) => key.equals(k) && verify(null, message, publicKeyObject, sig),
    });
    const args = ['--dht-bootstrap', network.bootstrap.map((n) => n.host + ':' + n.port).join(',')];
    const announcements = new Set();
    let hold = false;
    for (const n of network.nodes) {
      const get = n._onget.bind(n),
        put = n._onput.bind(n);
      n._onget = (q, p) => (hold ? n._rpc.response(p, q, { id: n.nodeId }) : get(q, p));
      n._onput = (q, p) => (hold ? n._rpc.error(p, q, [203, 'test write unavailable']) : put(q, p));
      n.on('put', (id) => announcements.add(Buffer.from(id).toString('hex')));
    }
    // Migrating ~215 MB of legacy JSON and 650 entries happens before HTTP starts.
    app = await startApp(origin, args, { cwd: origin, startupTimeout: 90000 });
    const pub = (body) => app.api('/api/publishing', body);
    const status = async (id) => {
      const p = (await app.api()).publishing.posts.find((p) => p.id === id);
      if (p?.error && !p.operation) throw Error(p.error);
      return p;
    };
    const published = (id) =>
      wait(
        async () => {
          const p = await status(id);
          return p?.state === 'Published' && !p.operation && p.published_sequence === '0';
        },
        'confirmed catalog ' + id,
        90000,
      );

    const previous = join(state, 'previous/creation.json');
    await checkPrevious(previous, unbound);
    await checkPrevious(join(state, 'previous/publishing.json'), owned);
    const previousTime = await modified(previous);
    assert.equal((await json(join(state, 'format.json'))).version, 1);
    assert.equal((await app.api()).publishing.public_key, vault.public_key);
    const desktopDraft = await pub({ action: 'get_post', id: first });
    assert.equal(desktopDraft.revision, 6);
    await checkDraft(join(posts, first, 'draft'), desktopDraft.draft, desktop);
    const initial = await app.api('/api/creation', { action: 'get_draft', id: token });
    await checkDraft(join(posts, 'drafts', token), initial.draft, server);
    const publishedDesktop = await pub({ action: 'publish', id: first, revision: 6, password });
    assert.equal(publishedDesktop.operation, 7);
    await published(first);
    await checkCatalog(origin, first, desktop);
    const desktopPost = join(posts, first, 'post.json');
    const desktopTime = await modified(desktopPost);
    const { id, revision } = await app.api('/api/creation', {
      action: 'bind_post',
      id: token,
      revision: initial.revision,
      password,
      confirmation: password,
    });
    assert.equal(id, target(key, Buffer.from('draft:' + token)).toString('hex'));
    const folder = join(posts, id, 'draft'),
      postFile = join(posts, id, 'post.json');
    await assert.rejects(stat(join(posts, 'drafts', token, 'files')), { code: 'ENOENT' });
    const { draft } = await pub({ action: 'get_post', id });
    assert.deepEqual(draft, initial.draft);

    hold = true;
    const { operation } = await pub({ action: 'publish', id, revision, password });
    await wait(
      async () => {
        const p = await status(id);
        return p?.pending_sequence === '0' && p.next_retry_at != null;
      },
      'signed catalog awaiting acknowledgement',
      90000,
    );
    const removed = draft.pages[0].entries.pop();
    draft.pages[0].body = 'Still editing';
    const edit = await pub({ action: 'save_draft', id, revision, draft });
    const signed = await json(postFile);
    assert.equal(signed.pending.revision, revision);
    assert.equal(signed.pending.id, operation);
    assert.equal((await readdir(join(folder, 'files'))).length, server.count);
    assert.deepEqual(
      await readFile(join(folder, 'files', removed.data.sha256)),
      item(server, server.count - 1).data,
    );
    assert.equal(await modified(desktopPost), desktopTime);
    const metadata = [
      join(state, 'author.json'),
      desktopPost,
      join(posts, first, 'draft/draft.json'),
      postFile,
      join(folder, 'draft.json'),
    ];
    const queuedBytes = (
      await Promise.all(metadata.map(async (path) => (await stat(path)).size))
    ).reduce((a, b) => a + b, 0);
    assert(queuedBytes < 2 * 1024 * 1024);
    console.log('CATALOG BYTES', {
      estimatedLegacyBytes,
      queuedBytes,
      binary: desktop.bytes + server.bytes,
    });
    hold = false;
    await pub({ action: 'retry_publication', id, operation });
    await published(id);
    const acknowledged = await checkCatalog(origin, id, server);
    assert.deepEqual(acknowledged.record, signed.pending.signed);
    assert.equal(acknowledged.published_revision, revision);
    assert.equal(acknowledged.revision, edit.revision);
    assert(acknowledged.synchronization.baseline);
    console.log(
      'PASS 213 + 437 exact torrent files, old manifests migrated, queued revision isolated from later edits',
    );

    await app.stop();
    app = undefined;
    const untouched = [join(folder, 'draft.json'), join(posts, first, 'draft/draft.json')];
    for (const [post, page] of [
      [id, draft.pages[0]],
      [first, desktopDraft.draft.pages[0]],
    ])
      for (const item of page.entries)
        untouched.push(join(posts, post, 'draft/files', item.data.sha256));
    const timestamps = await Promise.all(untouched.map(modified));
    const author = join(state, 'author.json');
    const before = (await json(author)).next_operation;
    // Model expiry on the receiving nodes. bittorrent-dht rejects a put
    // with an equal sequence while the old value is still in its cache.
    for (const hash of [first, id]) {
      const copies = network.nodes.map((n) => n._values.remove(hash)).filter(Boolean);
      assert(copies.length);
      const record = (await json(join(posts, hash, 'post.json'))).record;
      for (const copy of copies) {
        assert.equal(copy.seq, record.sequence);
        assert.deepEqual(Buffer.from(copy.sig), Buffer.from(record.signature));
        assert.deepEqual(Buffer.from(bencode.encode(copy.v)), Buffer.from(record.value));
      }
    }
    announcements.clear();
    app = await startApp(origin, args, { cwd: origin });
    await wait(
      async () => {
        if (!announcements.has(id) || !announcements.has(first)) return false;
        // A DHT put precedes acknowledgement. The first snapshot can still
        // describe the previous session until the engine publishes its next tick.
        if ((await json(author)).next_operation !== before + 2) return false;
        if ((await json(postFile)).pending || (await json(desktopPost)).pending) return false;
        const { publishing } = await app.api();
        return (
          publishing.posts.length === 2 &&
          publishing.posts.every((p) => p.state === 'Published' && !p.operation && !p.error)
        );
      },
      'restart renews both signed records',
      90000,
    );
    assert.equal((await json(author)).next_operation, before + 2);
    for (const hash of [first, id]) {
      const copy = network.nodes.map((n) => n._values.peek(hash)).find(Boolean);
      const record = (await json(join(posts, hash, 'post.json'))).record;
      assert(copy);
      assert.equal(copy.seq, record.sequence);
      assert.deepEqual(Buffer.from(copy.sig), Buffer.from(record.signature));
      assert.deepEqual(Buffer.from(bencode.encode(copy.v)), Buffer.from(record.value));
    }
    const renewal = await json(postFile);
    assert.equal(renewal.pending, null);
    assert.deepEqual(renewal.record, acknowledged.record);
    assert.equal(renewal.synchronization.baseline, acknowledged.synchronization.baseline);
    const renewed = await Promise.all(untouched.map(modified));
    const rewritten = renewed.filter((time, i) => timestamps[i] !== time).length;
    console.log('RENEWAL', { checkedDraftFiles: untouched.length, rewritten });
    assert.equal(rewritten, 0);
    assert.equal(await modified(previous), previousTime);
    const reopened = await pub({ action: 'get_post', id });
    assert.deepEqual(reopened.draft, draft);
    assert.equal(reopened.draft_differs, true);
    console.log(
      'PASS signed renewal preserves previous generation, sync baseline and draft files without rewriting',
    );

    const iso = item(desktop, 0);
    const inspect = { action: 'inspect_entry', id: first, page: 1, infohash: iso.id };
    const source = join(posts, first, 'draft/files', hash(iso.data));
    const corrupted = Buffer.from(iso.data);
    corrupted[32] ^= 1; // Same infohash, length and name, different outer metadata.
    await writeFile(source, corrupted);
    await assert.rejects(pub(inspect), /changed|digest|corrupt|mismatch/i);
    await writeFile(source, iso.data);
    assert.deepEqual(Buffer.from((await pub(inspect)).source), iso.data);
    const data = join(origin, 'downloads', iso.id);
    await mkdir(data, { recursive: true });
    await writeFile(join(data, iso.name.slice(0, -8)), piece(0));
    await app.command({
      type: 'add_torrent',
      data: [...iso.data],
      origin: { kind: 'own', id: first },
    });
    await complete(app, iso.id);
    const archive = join(root, 'author.zip');
    const exported = await fetch(app.url + '/api/publishing/backup?full=true', {
      headers: { Cookie: app.cookie },
    });
    if (!exported.ok) throw Error(await exported.text());
    assert.match(exported.headers.get('content-type'), /application\/zip/);
    await pipeline(exported.body, createWriteStream(archive));
    await app.stop();
    app = undefined;
    const copy = join(root, 'restored');
    restored = await startApp(copy, [], { cwd: copy });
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
    restored = await startApp(copy, [], { cwd: copy });
    const snapshot = await restored.api();
    assert.equal(snapshot.publishing.public_key, vault.public_key);
    assert.equal(snapshot.publishing.posts.length, 2);
    assert(snapshot.publishing.posts.every((post) => !post.active && !post.operation));
    for (const [post, edition, expected] of [
      [first, desktop, desktopDraft.draft],
      [id, server, draft],
    ]) {
      const saved = await restored.api('/api/publishing', { action: 'get_post', id: post });
      assert.deepEqual(saved.draft, expected);
      await checkDraft(
        join(copy, 'state/posts', post, 'draft'),
        saved.draft,
        edition,
        expected.pages[0].entries.length,
      );
      const restoredPost = await checkCatalog(copy, post, edition);
      assert.deepEqual(restoredPost.record, (await json(join(posts, post, 'post.json'))).record);
    }
    assert(!snapshot.transfers.some((t) => t.id === iso.id));
    await assert.rejects(stat(join(copy, 'downloads', iso.id)), { code: 'ENOENT' });
    console.log(
      'PASS author ZIP restores signed catalogs and editable drafts without unrelated ISO downloads',
    );

    await restored.stop();
    restored = undefined;
    const disconnected = join(copy, 'offline');
    await rename(join(copy, 'downloads'), disconnected);
    restored = await startApp(copy, [], { cwd: copy, defaultDownloads: true });
    const offline = await restored.api('/api/publishing', { action: 'get_post', id });
    assert.deepEqual(offline.draft, draft);
    const locations = await restored.command({ type: 'storage_list' });
    assert(locations.unavailable.includes(join(copy, 'downloads')));
    const metainfo = await readFile(join(disconnected, acknowledged.published.root + '.source'));
    await assert.rejects(restored.command({ type: 'add_torrent', data: [...metainfo] }));
    await assert.rejects(stat(join(copy, 'downloads')), { code: 'ENOENT' });
    await restored.stop();
    restored = undefined;
    console.log('PASS author drafts remain usable without recreating a missing torrent volume');

    const format = join(state, 'format.json');
    const future = JSON.stringify({ version: 9999 });
    const saved = await readFile(author);
    await writeFile(format, future);
    await assert.rejects(async () => {
      app = await startApp(origin, [], { cwd: origin });
    }, /version|format|newer/i);
    assert.equal(await readFile(format, 'utf8'), future);
    assert.deepEqual(await readFile(author), saved);
    assert.equal(await modified(previous), previousTime);
    console.log('PASS unknown storage format is refused without replacing metadata');
  } finally {
    await cleanup(root, network, app, restored);
  }
}
