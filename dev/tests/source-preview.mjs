import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { postFixture, magnet } from './post-fixtures.mjs';
import { temporary, startApp, cleanup, wait, seed } from './helpers.mjs';
const root = await temporary(),
  probeRoot = join(root, 'probes');
await mkdir(probeRoot);
let app, fx, privateSeed;
const token = () => randomBytes(16).toString('hex');
const preview = (uri, t = token()) => app.api('/api/source-preview', { uri, token: t });
const inventory = async () => {
  const result = {};
  for (const file of await readdir(join(root, 'app/state'))) {
    if (/^(transfers|posts|publishing).*json$/.test(file))
      result[file] = await readFile(join(root, 'app/state', file), 'utf8');
  }
  return result;
};
try {
  fx = await postFixture(root);
  app = await startApp(join(root, 'app'), ['--dht-bootstrap', fx.bootstrap], {
    env: { ...process.env, TMPDIR: probeRoot },
  });
  const before = await inventory(),
    tempBefore = (await readdir(probeRoot))
      .filter((n) => n.startsWith('feedtorrent-preview-'))
      .sort();
  assert.deepEqual(await preview(fx.postMagnet + '&dn=Wrong'), { title: 'Reading list' });
  assert.equal(fx.head.requests, 0);
  assert.equal(fx.contentRequests, 0);
  const source = magnet(fx.content.id) + '&dn=Wrong&tr=' + encodeURIComponent(fx.tr.http);
  assert.deepEqual(await preview(source), { title: 'source' });
  assert.equal(fx.contentRequests, 0);
  assert.deepEqual((await app.api()).transfers, []);
  assert.deepEqual((await app.api()).posts, []);
  assert.deepEqual(await inventory(), before);
  console.log(
    'PASS real post and torrent title, no payload requests, no persistent application changes',
  );
  privateSeed = await seed(join(root, 'private'), [19001], {
    private: true,
    tracker: true,
    announce: [fx.tr.http],
  });
  let privateRequests = 0;
  privateSeed.torrent.on('wire', (w) => w.on('request', () => privateRequests++));
  await assert.rejects(
    () => preview(magnet(privateSeed.id) + '&tr=' + encodeURIComponent(fx.tr.http)),
    /Private/,
  );
  assert.equal(privateRequests, 0);
  const jobs = Array.from({ length: 4 }, () => ({ token: token() }));
  for (const job of jobs) job.promise = preview(magnet('9'.repeat(40)), job.token).catch((e) => e);
  await wait(
    async () =>
      (await readdir(probeRoot)).filter((n) => n.startsWith('feedtorrent-preview-')).length ===
      tempBefore.length + 4,
    'preview slots active',
  );
  await assert.rejects(() => preview(source), /busy/);
  for (const job of jobs)
    await fetch(app.url + '/api/source-preview/' + job.token, {
      method: 'DELETE',
      headers: { Cookie: app.cookie, Origin: app.url },
    });
  for (const result of await Promise.all(jobs.map((j) => j.promise)))
    assert.match(result.message, /canceled/);
  await wait(
    async () =>
      JSON.stringify(
        (await readdir(probeRoot)).filter((n) => n.startsWith('feedtorrent-preview-')).sort(),
      ) === JSON.stringify(tempBefore),
    'preview cleanup',
  );
  assert.deepEqual(await preview(source), { title: 'source' });
  assert.deepEqual(await inventory(), before);
  console.log(
    'PASS private metadata, bounded concurrent probes, cancellation and cleanup, slot reuse',
  );
  const canceledFirst = token();
  await fetch(app.url + '/api/source-preview/' + canceledFirst, {
    method: 'DELETE',
    headers: { Cookie: app.cookie, Origin: app.url },
  });
  await assert.rejects(() => preview(source, canceledFirst), /canceled/);
  const started = Date.now();
  await assert.rejects(() => preview(magnet('9'.repeat(40))), /unavailable/);
  assert(Date.now() - started < 35000);
  await wait(
    async () =>
      JSON.stringify(
        (await readdir(probeRoot)).filter((n) => n.startsWith('feedtorrent-preview-')).sort(),
      ) === JSON.stringify(tempBefore),
    'timeout cleanup',
  );
  assert.deepEqual(await inventory(), before);
  console.log('PASS 30-second timeout, no persisted state or leaked probe directories');
  // The title probe authenticated the original pointer. The first open must
  // consume that exact revision even if the publisher changes it in the meantime.
  const next = await fx.catalog('A later revision', [{ path: ['new'], data: Buffer.from('New') }]);
  await fx.publish(next);
  const load = (refresh = false) =>
    app.api('/api/post-read', {
      type: 'load',
      token: token(),
      source: { kind: 'post', uri: fx.postMagnet },
      refresh,
    });
  const read = await load();
  assert.deepEqual(read, { id: fx.head.id, name: 'Reading list', total: 16384, phase: 'ready' });
  const page = await app.api('/api/post-read', {
    type: 'query',
    id: read.id,
    query: { type: 'page', offset: 0 },
  });
  assert.equal(page.entries[0].name, 'source');
  const note = page.entries.find((entry) => entry.name === 'note.txt');
  const file = await fetch(
    app.url + '/api/post-read/' + read.id + '?type=file&index=' + note.index,
    { headers: { Cookie: app.cookie } },
  );
  assert.equal(file.status, 200);
  assert.equal(await file.text(), 'An opaque catalog item');
  const empty = page.entries.find((entry) => entry.name === 'empty');
  const emptyFile = await fetch(
    app.url + '/api/post-read/' + read.id + '?type=file&index=' + empty.index,
    { headers: { Cookie: app.cookie } },
  );
  assert.equal(emptyFile.status, 200);
  assert.equal((await emptyFile.arrayBuffer()).byteLength, 0);
  assert.equal(fx.contentRequests, 0);
  const requested = fx.head.requests;
  assert(requested > 0);
  assert.deepEqual(await load(), read);
  await fx.publish(fx.head);
  await fx.head.stop();
  assert.deepEqual(await load(true), read);
  assert.equal(fx.head.requests, requested);
  await fx.publish(next);
  assert.equal((await load(true)).id, next.id);
  assert.equal((await load()).name, 'A later revision');
  console.log(
    'PASS title to reader revision, refresh with the original seed offline and changed head',
  );
  assert.deepEqual(await inventory(), before);
  await next.stop();
  await new Promise((resolve) => fx.content.torrent.destroy(resolve));
  await app.command({
    type: 'follow_post',
    uri: fx.postMagnet,
    config: { name: 'Limited', mode: 'current_catalog', automatic_limit: 1 },
  });
  const held = await wait(
    async () =>
      (await app.api()).transfers.find((t) => t.id === next.id && t.state === 'Awaiting approval'),
    'Follow with offline source and restricted limit',
  );
  assert.equal(held.name, 'A later revision');
  assert.equal(held.held, true);
  assert.equal(held.verified, 0);
  await app.command({ type: 'add_magnet', uri: source });
  const ordinary = await wait(
    async () => (await app.api()).transfers.find((t) => t.id === fx.content.id && t.files.length),
    'Open with offline torrent source',
  );
  assert.equal(ordinary.name, 'source');
  assert.equal(ordinary.verified, 0);
  console.log('PASS offline Open and limited Follow reuse metadata without payload');
  await app.stop();
  const cache = join(root, 'app/state/.post-reading');
  await assert.rejects(() => readdir(cache), { code: 'ENOENT' });
  await mkdir(join(cache, 'orphan'), { recursive: true });
  app = await startApp(join(root, 'app'), ['--dht-bootstrap', fx.bootstrap]);
  assert.deepEqual(await readdir(cache), []);
  console.log(
    'PASS verified reader, attachment, cache hit, durable isolation, shutdown and orphan cleanup',
  );
} finally {
  await cleanup(root, privateSeed, app, fx);
}
