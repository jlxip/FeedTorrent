// Protocol/persistence coverage formerly repeated by every browser.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { readAuthor, readPost, snapshotAuthor } from './author-fixture.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicKey, verify } from 'node:crypto';
import DHT from 'bittorrent-dht';
import bencode from 'bencode';
import { createHash } from 'node:crypto';
import { temporary, startApp, wait, cleanup } from './helpers.mjs';
import { evidencePath } from './runtime.mjs';
export async function publicationFlow({ synchronizationOnly = false } = {}) {
  const root = await temporary(),
    authorDir = join(root, 'publisher/state'),
    nodes = [],
    report = { checks: [] };
  let app,
    reader,
    rejectPuts = true;
  const pass = (s) => {
      report.checks.push(s);
      console.log('PASS', s);
    },
    password = 'publication flow test password';
  try {
    for (let i = 0; i < 6; i++) {
      const n = new DHT({
        bootstrap: false,
        host: '127.0.0.1',
        verify: (sig, msg, key) => {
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
        },
      });
      n.on('error', () => {});
      const get = n._onget.bind(n),
        put = n._onput.bind(n);
      n._onget = (q, p) => (rejectPuts ? n._rpc.response(p, q, { id: n.nodeId }) : get(q, p));
      n._onput = (q, p) =>
        rejectPuts ? n._rpc.error(p, q, [203, 'test write unavailable']) : put(q, p);
      await new Promise((r) => n.listen(0, '127.0.0.1', r));
      nodes.push(n);
    }
    for (const a of nodes)
      for (const b of nodes) if (a !== b) a.addNode({ host: '127.0.0.1', port: b.address().port });
    await wait(() => nodes.every((n) => n.nodes.toArray().length >= 5), 'publication flow routing');
    const fixtureNode = ({ id }) => nodes.some((peer) => peer.nodeId.equals(id));
    for (const n of nodes)
      n.on('node', (peer) => {
        if (!fixtureNode(peer)) n.removeNode(peer.id);
      });
    const args = ['--dht-bootstrap', `127.0.0.1:${nodes[0].address().port}`];
    app = await startApp(join(root, 'publisher'), args);
    const pub = (body) => app.api('/api/publishing', body);
    const verifySynchronization = async () => {
      const synchronized = (await pub({ action: 'create_post', title: 'Welcome!' })).id;
      const syncPost = async () =>
        (await app.api()).publishing.posts.find((p) => p.id === synchronized);
      const ownDraft = await pub({ action: 'get_post', id: synchronized });
      ownDraft.draft.pages[0].body = 'Original publication';
      const base = (
        await pub({
          action: 'save_draft',
          id: synchronized,
          revision: ownDraft.revision,
          draft: ownDraft.draft,
        })
      ).revision;
      await pub({ action: 'publish', id: synchronized, revision: base, password });
      await wait(
        async () => (await syncPost())?.published_sequence === '0',
        'original publication',
        90000,
      );
      const backup = await fetch(app.url + '/api/publishing/backup?full=false', {
        headers: { Cookie: app.cookie },
      });
      assert(backup.ok);
      reader = await startApp(join(root, 'second-publisher'), args);
      const imported = await fetch(reader.url + '/api/publishing/import', {
        method: 'POST',
        headers: {
          Cookie: reader.cookie,
          Origin: reader.url,
          'Content-Type': 'application/zip',
          'X-FeedTorrent-Password': Buffer.from(password).toString('hex'),
        },
        body: await backup.arrayBuffer(),
      });
      assert(imported.ok, await imported.text());
      await reader.command({ type: 'prepare_post_edit', id: synchronized });
      const remote = async () =>
        (await reader.api()).publishing.posts.find((p) => p.id === synchronized);
      const other = await wait(
        async () => {
          const draft = await reader.api('/api/publishing', {
            action: 'get_post',
            id: synchronized,
          });
          return draft.draft.pages[0].body === 'Original publication' && draft;
        },
        'restore second publisher',
        90000,
      );
      for (const n of nodes) {
        const routes = n.nodes.toArray();
        assert.equal(routes.length, nodes.length - 1, 'publication DHT route count');
        assert(routes.every(fixtureNode), 'unexpected publication DHT route');
      }
      other.draft.pages[0].body = 'Updated elsewhere';
      const updated = await reader.api('/api/publishing', {
        action: 'save_draft',
        id: synchronized,
        revision: other.revision,
        draft: other.draft,
      });
      await reader.api('/api/publishing', {
        action: 'publish',
        id: synchronized,
        revision: updated.revision,
        password,
      });
      await wait(
        async () => (await remote())?.published_sequence === '1',
        'second device publication',
        90000,
      );
      await app.command({ type: 'refresh_post', id: synchronized });
      await wait(
        async () => {
          const p = await syncPost();
          return p?.published_sequence === '1' && !p.synchronization;
        },
        'clean native editor synchronizes',
        90000,
      );
      assert.equal(
        (await pub({ action: 'get_post', id: synchronized })).draft.pages[0].body,
        'Updated elsewhere',
      );
      assert.equal((await syncPost()).active, false);
      await app.stop();
      app = await startApp(join(root, 'publisher'), args);
      const latest = await pub({ action: 'get_post', id: synchronized });
      assert.equal(latest.draft.pages[0].body, 'Updated elsewhere');
      latest.draft.pages[0].body = 'Published after synchronizing';
      const afterSync = await pub({
        action: 'save_draft',
        id: synchronized,
        revision: latest.revision,
        draft: latest.draft,
      });
      await pub({ action: 'publish', id: synchronized, revision: afterSync.revision, password });
      await wait(
        async () => (await syncPost())?.published_sequence === '2',
        'publication uses adopted catalog after restart',
        90000,
      );
      pass(
        'native synchronization adopts a verified external publication, survives restart and can publish from the adopted catalog',
      );
    };
    if (synchronizationOnly) {
      rejectPuts = false;
      await pub({ action: 'create_key', password, confirmation: password });
      await verifySynchronization();
      report.status = 'pass';
      return;
    }
    await pub({ action: 'create_key', password, confirmation: password });
    const { id } = await pub({ action: 'create_post', title: 'Publication flow' });
    let { draft, revision } = await pub({ action: 'get_post', id });
    draft.pages[0].body = 'This snapshot is published.';
    revision = (await pub({ action: 'save_draft', id, revision, draft })).revision;
    const own = async () => (await app.api()).publishing.posts.find((p) => p.id === id);
    const saved = () => readPost(authorDir, id);
    await pub({ action: 'publish', id, revision, password });
    await wait(
      async () => {
        const f = await own();
        return f?.pending_sequence === '0' && f.next_retry_at !== null;
      },
      'signed zero without acknowledgement',
      90000,
    );
    const before = await saved(),
      operation = before.pending.id,
      preparedAt = before.pending.prepared_at;
    assert.deepEqual(before.pending.signed, before.record);
    assert(!JSON.stringify(before).includes(password));
    assert.equal(before.published_sequence, null);
    draft.pages[0].body = 'Edits remain unpublished.';
    revision = (await pub({ action: 'save_draft', id, revision, draft })).revision;
    const editing = await saved();
    assert.deepEqual(editing.draft, draft);
    assert.deepEqual(editing.pending.draft, before.draft);
    assert.deepEqual(editing.pending.signed, before.record);
    rejectPuts = false;
    await pub({ action: 'retry_publication', id, operation });
    await wait(
      async () => (await own()).state === 'Published',
      'retry acknowledges signed snapshot',
      90000,
    );
    const after = await saved();
    assert.deepEqual(after.record, before.record);
    assert.equal(after.published_revision, before.pending.revision);
    assert(after.revision > after.published_revision);
    assert.equal(after.pending, null);
    assert.equal(after.published_sequence, 0);
    const publishedDates = (await pub({ action: 'get_post', id })).published_dates;
    assert.deepEqual(publishedDates['1'], { created_at: preparedAt, updated_at: preparedAt });
    pass(
      'zero requires ACK; signed snapshot, operation, secret-free persistence and retry signature survive a later draft edit',
    );
    rejectPuts = true;
    await pub({ action: 'publish', id, revision, password });
    await wait(
      async () => {
        const f = await own();
        return f.pending_sequence === '1' && f.next_retry_at !== null;
      },
      'new pending signature',
      90000,
    );
    assert.equal((await own()).published_sequence, '0');
    assert.deepEqual((await pub({ action: 'get_post', id })).published_dates, publishedDates);
    rejectPuts = false;
    await pub({ action: 'retry_publication', id, operation: (await own()).operation });
    await wait(
      async () => (await own()).published_sequence === '1',
      'next confirmed version',
      90000,
    );
    assert.equal(
      (await pub({ action: 'get_post', id })).published_dates['1'].created_at,
      preparedAt,
    );
    reader = await startApp(join(root, 'reader'), args);
    const magnet = (await own()).magnet;
    await reader.command({
      type: 'follow_post',
      uri: magnet,
      config: {
        name: 'Publication flow reader',
        mode: 'current_catalog',
        automatic_limit: 8388608,
      },
    });
    const catalog = await wait(
      async () => (await reader.api()).posts[0]?.catalogs.find((c) => c.ready),
      'independent native reader catalog',
      90000,
    );
    const read = await reader.command({
      type: 'catalog_page',
      post: id,
      catalog: catalog.id,
      offset: 0,
    });
    assert.equal(read.created_at, preparedAt);
    assert.equal(typeof read.updated_at, 'number');
    pass(
      'confirmed dates remain unchanged while another signature is pending; independent follower verifies the published dates',
    );
    await reader.stop();
    reader = null; // It must not acknowledge the deliberately rejected next publication.
    const transfers = (await app.api()).transfers.map((t) => t.id).sort();
    draft.pages[0].body = 'Must not be seeded with an incorrect password.';
    revision = (await pub({ action: 'save_draft', id, revision, draft })).revision;
    await pub({ action: 'publish', id, revision, password: 'incorrect password' });
    await wait(
      async () => (await own()).state === 'Error',
      'incorrect password background failure',
    );
    assert.match((await own()).error, /password/i);
    assert.deepEqual((await app.api()).transfers.map((t) => t.id).sort(), transfers);
    draft.pages[0].entries.push({ kind: 'page', page: 2 });
    draft.pages.push({ id: 2, title: 'Nested', body: 'Nested content', entries: [] });
    revision = (await pub({ action: 'save_draft', id, revision, draft })).revision;
    rejectPuts = true;
    await pub({ action: 'publish', id, revision, password });
    await wait(
      async () => {
        const f = await own();
        return f.pending_sequence === '2' && f.next_retry_at !== null;
      },
      'nested signed operation',
      90000,
    );
    const signed = await saved();
    await pub({ action: 'cancel_publication', id, operation: signed.pending.id });
    const canceled = await wait(async () => {
      const f = await own();
      return f?.state === 'Canceled' && f;
    }, 'cancellation snapshot');
    assert.equal(canceled.state, 'Canceled');
    assert.equal(canceled.operation, null);
    assert.equal(canceled.sequence, '2');
    assert.equal(canceled.published_sequence, '1');
    assert.equal(canceled.pending_sequence, null);
    assert.equal((await pub({ action: 'get_post', id })).draft.pages[1].body, 'Nested content');
    await assert.rejects(
      () => pub({ action: 'cancel_publication', id, operation }),
      /operation|current|pending|publication/i,
    );
    assert((await app.api()).transfers.every((t) => t.active));
    await app.stop();
    app = await startApp(join(root, 'publisher'), args);
    await wait(
      async () => (await own())?.state === 'Canceled',
      'canceled publication after restart',
    );
    assert.equal((await own()).published_sequence, '1');
    assert.equal((await saved()).record.sequence, 2);
    pass(
      'wrong password seeds nothing; nested cancellation fences stale callbacks, keeps downloads active and preserves signed/confirmed sequences after restart',
    );
    // Three confirmed roots plus a nested page: presentation never hides payloads.
    rejectPuts = false;
    const current = await pub({ action: 'get_post', id });
    await pub({ action: 'publish', id, revision: current.revision, password });
    await wait(
      async () => (await own()).state === 'Published',
      'third confirmed version for Library',
      90000,
    );
    const library = (await app.api()).library_posts.find(
      (p) => p.post_kind === 'own' && p.id === id,
    );
    const history = await app.command({ type: 'read_post_history', post_kind: 'own', id });
    assert.equal(history.versions.length, 3);
    assert.equal(history.versions[0].id, library.representative);
    assert(
      library.catalog_ids.length > history.versions.length,
      'nested page belongs in group, not version list',
    );
    assert(
      history.versions.every(
        (v) => v.created_at === preparedAt && typeof v.updated_at === 'number',
      ),
    );
    const beforeRead = await snapshotAuthor(authorDir, id);
    await app.command({ type: 'read_post_history', post_kind: 'own', id });
    assert.deepEqual(await snapshotAuthor(authorDir, id), beforeRead);
    const old = history.versions.at(-1).id;
    await app.command({ type: 'set_pin', id: old, pinned: true });
    assert(
      (await app.command({ type: 'read_post_history', post_kind: 'own', id })).versions.find(
        (v) => v.id === old,
      ).pinned,
    );
    const normalInfo = {
      name: 'standalone.bin',
      length: 1,
      'piece length': 16384,
      pieces: createHash('sha1').update('x').digest(),
    };
    const normal = createHash('sha1').update(bencode.encode(normalInfo)).digest('hex');
    await app.command({ type: 'add_torrent', data: [...bencode.encode({ info: normalInfo })] });
    const grouped = (await app.api()).library_posts.find((p) => p.id === id);
    assert(!grouped.catalog_ids.includes(normal));
    const removal = await app.command({
      type: 'preview_removal',
      target: { kind: 'post', post_kind: 'own', id },
    });
    await app.command({ type: 'delete_post', post_kind: 'own', id, revision: removal.revision });
    await wait(async () => !(await app.api()).cleanup.length, 'Library post cleanup');
    assert(!(await app.api()).library_posts.some((p) => p.id === id));
    assert((await app.api()).transfers.some((t) => t.id === old && t.pinned));
    await assert.rejects(
      () => app.command({ type: 'read_post_history', post_kind: 'own', id }),
      /unavailable/,
    );
    await app.stop();
    app = await startApp(join(root, 'publisher'), args);
    assert((await app.api()).transfers.some((t) => t.id === old && t.pinned));
    assert.equal((await app.api()).library_posts.length, 0);
    pass(
      'Library derives three confirmed roots, excludes subpages from history, preserves verified dates, readonly persistence, Pin and standalone recovery after post removal',
    );
    await verifySynchronization();
    report.status = 'pass';
  } catch (error) {
    report.status = 'fail';
    report.error = String(error.stack || error);
    report.snapshot = await app?.api().catch((e) => String(e));
    report.logs = app?.logs;
    if (reader)
      report.reader = await reader
        .api()
        .then((s) => s.publishing)
        .catch((e) => String(e));
    report.persisted = await readAuthor(authorDir)
      .then(async ({ posts, next_operation }) => ({
        next_operation,
        posts: await Promise.all(posts.map((id) => readPost(authorDir, id))),
      }))
      .catch((e) => String(e));
    throw error;
  } finally {
    try {
      await cleanup(root, app, reader);
    } catch (error) {
      report.cleanup_error = String(error.stack || error);
      if (report.status !== 'fail') {
        report.status = 'fail';
        throw error;
      }
    } finally {
      await Promise.all(nodes.map((n) => new Promise((r) => n.destroy(r))));
      await writeFile(
        evidencePath('publication-flow.json'),
        JSON.stringify(report, null, 2) + '\n',
      );
    }
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  await publicationFlow({ synchronizationOnly: process.argv.includes('--synchronization-only') });
