import assert from 'node:assert/strict';
import { keysWithoutPosts, legacyKeys } from './ownership-fixture.mjs';
import { createServer } from 'node:http';
import { createSocket } from 'node:dgram';
import { localIceAddress } from './ice-address.mjs';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join, extname, sep } from 'node:path';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { chromium, firefox, webkit } from '@playwright/test';
import Tracker from 'bittorrent-tracker/server';
import bencode from 'bencode';
import { firefoxOptions } from './firefox.mjs';
import { startApp, complete, stopAll } from './helpers.mjs';
import { signaling } from './webtorrent-fixture.mjs';
const root = resolve('dist/browser'),
  run = await mkdtemp(resolve('.runtime/browser-527-'));
const records = new Map(),
  puts = [],
  requests = [],
  signalTrace = [];
let failPut = false,
  corruptGet = false,
  badAck = false,
  injectAfterGet = null;
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    requests.push(req.url);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,PUT,OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname.startsWith('/dht/mutable/')) {
      const key = url.pathname.split('/').at(-1),
        salt = url.searchParams.get('salt') || '',
        id = key + '/' + salt;
      if (req.method === 'GET') {
        const value = records.get(id);
        res.writeHead(value ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            value
              ? { ...value, ...(corruptGet ? { signature: '00'.repeat(64) } : {}) }
              : { error: 'not found' },
          ),
        );
        if (injectAfterGet?.id === id) {
          records.set(id, injectAfterGet.record);
          injectAfterGet = null;
        }
        return;
      }
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const value = JSON.parse(Buffer.concat(body));
      assert.deepEqual(Object.keys(value).sort(), ['sequence', 'signature', 'value']);
      const pub = Buffer.from(key, 'hex'),
        saltBytes = Buffer.from(salt, 'hex'),
        bytes = Buffer.concat([
          ...(saltBytes.length ? [Buffer.from('4:salt' + saltBytes.length + ':'), saltBytes] : []),
          Buffer.from('3:seqi' + value.sequence + 'e1:v'),
          Buffer.from(value.value, 'hex'),
        ]);
      assert(
        verify(
          null,
          bytes,
          createPublicKey({
            key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub]),
            format: 'der',
            type: 'spki',
          }),
          Buffer.from(value.signature, 'hex'),
        ),
        'invalid signed publication',
      );
      puts.push({ key, salt, ...value });
      if (failPut) {
        res.writeHead(504, { 'Content-Type': 'application/json' });
        res.end('{"error":"test outage"}');
        return;
      }
      const current = records.get(id);
      if (
        current &&
        (BigInt(current.sequence) > BigInt(value.sequence) ||
          (current.sequence === value.sequence && current.signature !== value.signature))
      ) {
        res.writeHead(409);
        res.end('{}');
        return;
      }
      records.set(id, { key, salt, ...value });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          target: badAck
            ? '00'.repeat(20)
            : createHash('sha1').update(pub).update(saltBytes).digest('hex'),
          acknowledged_nodes: 1,
        }),
      );
      return;
    }
    if (url.pathname === '/peer') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>Independent peer fixture</title>');
      return;
    }
    const path = resolve(
      root,
      '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname),
    );
    if (!path.startsWith(root + sep)) {
      res.writeHead(403);
      res.end();
      return;
    }
    const bytes = await readFile(path);
    res.writeHead(200, {
      'Content-Type':
        {
          '.html': 'text/html',
          '.js': 'text/javascript',
          '.css': 'text/css',
          '.wasm': 'application/wasm',
          '.json': 'application/json',
        }[extname(path)] || 'application/octet-stream',
    });
    res.end(bytes);
  } catch (error) {
    res.writeHead(404);
    res.end(String(error.message || error));
  }
});
const sockets = new Set();
server.on('connection', (socket) => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
});
const tracker = new Tracker({
  http: false,
  udp: false,
  ws: { noServer: true },
  stats: false,
  interval: 1000,
});
tracker.on('warning', () => {});
tracker.on('error', () => {});
server.on('upgrade', (req, socket, head) =>
  tracker.ws.handleUpgrade(req, socket, head, (ws) => {
    ws.on('message', (data) => {
      try {
        const m = JSON.parse(data),
          descriptions = [...(m.offers || []).map((o) => o.offer), m.offer, m.answer].filter(
            Boolean,
          );
        signalTrace.push({
          peer: Buffer.from(m.peer_id || '', 'binary').toString('hex'),
          hash: Buffer.from(m.info_hash || '', 'binary').toString('hex'),
          event: m.event,
          offers: m.offers?.length,
          offer: !!m.offer,
          answer: !!m.answer,
          candidates: descriptions.flatMap((d) =>
            d.sdp.split('\r\n').filter((l) => l.startsWith('a=candidate:')),
          ),
        });
      } catch {}
    });
    tracker.ws.emit('connection', ws, req);
  }),
);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port,
  base = 'http://127.0.0.1:' + port,
  signal = 'ws://127.0.0.1:' + port + '/tracker';
const stun = createSocket('udp4');
let stunRequests = 0;
stun.on('message', (message, peer) => {
  if (
    message.length < 20 ||
    message.readUInt16BE(0) !== 1 ||
    message.readUInt32BE(4) !== 0x2112a442
  )
    return;
  stunRequests++;
  const reply = Buffer.alloc(32);
  reply.writeUInt16BE(0x0101, 0);
  reply.writeUInt16BE(12, 2);
  message.copy(reply, 4, 4, 20);
  reply.writeUInt16BE(0x0020, 20);
  reply.writeUInt16BE(8, 22);
  reply[25] = 1;
  reply.writeUInt16BE(peer.port ^ 0x2112, 26);
  const ip = peer.address.split('.').map(Number);
  for (let i = 0; i < 4; i++) reply[28 + i] = ip[i] ^ message[4 + i];
  stun.send(reply, peer.port, peer.address);
});
const stunHost = await localIceAddress();
await new Promise((resolve) => stun.bind(0, stunHost, resolve));
const stunServer = stunHost + ':' + stun.address().port;
const engines = process.env.FEEDTORRENT_BROWSER_ENGINES?.split(',') || [
  'chromium',
  'firefox',
  'webkit',
];
const results = [];
function publicationPut(post, sequence) {
  const uri = new URL(post.magnet),
    key = uri.searchParams.get('xs').slice('urn:btpk:'.length),
    salt = uri.searchParams.get('s') || '';
  const record = puts.findLast((p) => p.key === key && p.salt === salt && p.sequence === sequence);
  assert(record, `Missing PUT for ${post.id} sequence ${sequence}`);
  return record;
}
async function call(page, path, command) {
  return page.evaluate(
    async ({ path, command }) => {
      const response = await window.browserTestRequest('./api/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
      });
      const result = await response.json();
      if (!response.ok) throw Error(result.error);
      return result;
    },
    { path, command },
  );
}
async function snapshot(page) {
  return page.evaluate(async () => {
    const r = await window.browserTestRequest('./api/snapshot');
    const value = await r.json();
    if (!r.ok) throw Error(value.error);
    return value;
  });
}
async function until(fn, predicate, label, timeout = 45000) {
  const start = Date.now();
  let value;
  while (Date.now() - start < timeout) {
    value = await fn();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Error(label + ' timed out: ' + JSON.stringify(value));
}
async function open(context) {
  const page = await context.newPage();
  await page.addInitScript(() => {
    // Test transport helper keeps byte-oriented fixtures while exercising semantic AppServices.
    window.browserTestRequest = async (input, init = {}) => {
      try {
        const url = new URL(input, location.href),
          path = url.pathname.slice(5),
          service = window.feedtorrentServices;
        let result;
        if (path === 'snapshot') result = await service.execute({ kind: 'snapshot' });
        else if (['commands', 'publishing', 'creation'].includes(path))
          result = await service.execute({
            kind: path === 'commands' ? 'command' : path,
            command: JSON.parse(init.body),
          });
        else if (path.startsWith('file-imports')) {
          const parts = path.split('/');
          if (parts.length === 1)
            result = await service.execute({ kind: 'import_start', ...JSON.parse(init.body) });
          else if (init.method === 'DELETE')
            result = await service.execute({ kind: 'import_cancel', id: parts[1] });
          else if (parts[2] === 'commit')
            result = await service.execute({ kind: 'import_commit', id: parts[1] });
          else {
            await service.upload(
              parts[1],
              Number(parts[2]),
              new File([init.body], 'fixture'),
              init.signal || new AbortController().signal,
              () => {},
            );
            result = { ok: true };
          }
        } else if (path === 'publishing/backup') {
          const full = url.searchParams.get('full') === 'true',
            prepared = await service.execute({ kind: 'backup_prepare', full });
          return new Response(
            await service.resource({ kind: 'backup', full, token: prepared.token }),
          );
        } else if (path === 'publishing/import') {
          const hex = new Headers(init.headers).get('X-FeedTorrent-Password');
          const password = new TextDecoder().decode(
            Uint8Array.from(hex.match(/../g), (s) => parseInt(s, 16)),
          );
          result = await service.execute({ kind: 'backup_import', file: init.body, password });
        } else if (path === 'torrent')
          return new Response(
            await service.resource({ kind: 'torrent', id: url.searchParams.get('id') }),
          );
        else throw Error('Unsupported test route ' + path);
        return Response.json(result === undefined ? null : result);
      } catch (error) {
        return Response.json({ error: String(error.message || error) }, { status: 400 });
      }
    };
  });
  page.on('pageerror', (error) => {
    console.error('PAGE', error.message);
  });
  // Transport/publication fixtures use an existing empty store. Fresh installs have dedicated coverage.
  await page.goto(base + '/peer');
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open('feedtorrent-browser', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('state');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('state', 'readwrite'),
          store = tx.objectStore('state'),
          r = store.get('app');
        r.onsuccess = () => {
          if (r.result === undefined)
            store.put(
              {
                version: 2,
                application: null,
                checkpoint: null,
                transfers: {},
                retained: {},
                storage_namespace: crypto.randomUUID().replaceAll('-', ''),
              },
              'app',
            );
        };
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  });
  await page.goto(base);
  await until(
    () =>
      page.evaluate(() => ({
        ready: !!window.feedtorrentServices,
        error: document.querySelector('#notice')?.textContent,
      })),
    (v) => v.ready,
    'browser startup',
    20000,
  );
  await page.locator('#open-button:enabled').waitFor();
  return page;
}
async function configure(page, trackers = [signal]) {
  const s = await snapshot(page);
  await call(page, 'commands', {
    type: 'configure',
    settings: {
      ...s.settings,
      browser_dht_mode: 'manual',
      browser_gateways: [base],
      webtorrent_trackers: trackers,
      webtorrent_stun_server: stunServer,
    },
  });
}
async function resetDuringDownload(browser, name) {
  // The separate origin protects the other persistent profiles while resetting every namespace.
  const resetServer = createServer(server.listeners('request')[0]),
    resetSockets = new Set();
  resetServer.on('connection', (socket) => {
    resetSockets.add(socket);
    socket.on('close', () => resetSockets.delete(socket));
  });
  await new Promise((resolve) => resetServer.listen(0, '127.0.0.1', resolve));
  const resetBase = 'http://127.0.0.1:' + resetServer.address().port;
  let context;
  try {
    context = await browser.newContext({ acceptDownloads: true });
    await context.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ||
      route.request().url().startsWith('blob:')
        ? route.continue()
        : route.abort(),
    );
    const peer = await context.newPage();
    await peer.goto(resetBase + '/peer');
    const partial = await peer.evaluate(
      async ({ signal, stun }) => {
        const { default: WebTorrent, Buffer } = await import('./browser/webtorrent.js');
        class Memory {
          constructor(length) {
            this.chunkLength = length;
            this.pieces = new Map();
          }
          put(i, b, cb) {
            this.pieces.set(i, Buffer.from(b));
            cb(null);
          }
          get(i, o, cb) {
            if (typeof o === 'function') {
              cb = o;
              o = {};
            }
            const b = this.pieces.get(i);
            if (!b) return cb(Error('Missing piece'));
            cb(
              null,
              b.subarray(
                o.offset || 0,
                o.length === undefined ? undefined : (o.offset || 0) + o.length,
              ),
            );
          }
          close(cb) {
            cb?.();
          }
          destroy(cb) {
            this.pieces.clear();
            cb?.();
          }
        }
        window.peerClient = new WebTorrent({
          dht: false,
          lsd: false,
          webSeeds: false,
          uploadLimit: 65536,
          tracker: { rtcConfig: { iceServers: [{ urls: 'stun:' + stun }] } },
        });
        const bytes = Uint8Array.from(
          { length: 2 * 1024 * 1024 + 91 },
          (_, i) => (i * 19 + 3) & 255,
        );
        const torrent = await new Promise((resolve, reject) => {
          window.peerClient.once('error', reject);
          window.peerClient.seed(
            new File([bytes], 'partial.bin'),
            { announce: [signal], pieceLength: 16384, store: Memory },
            resolve,
          );
        });
        return { id: torrent.infoHash, metainfo: Array.from(torrent.torrentFile) };
      },
      { signal, stun: stunServer },
    );
    const page = await context.newPage();
    await page.goto(resetBase);
    await until(
      () => page.evaluate(() => !!window.feedtorrentServices),
      Boolean,
      'reset receiver startup',
    );
    await page.evaluate(
      async ({ base, signal, stun, metainfo }) => {
        const s = window.feedtorrentServices,
          state = await s.execute({ kind: 'snapshot' });
        await s.execute({
          kind: 'command',
          command: {
            type: 'configure',
            settings: {
              ...state.settings,
              browser_dht_mode: 'manual',
              browser_gateways: [base],
              webtorrent_trackers: [signal],
              webtorrent_stun_server: stun,
            },
          },
        });
        await s.execute({ kind: 'command', command: { type: 'add_torrent', data: metainfo } });
      },
      { base, signal, stun: stunServer, metainfo: partial.metainfo },
    );
    await until(
      () => page.evaluate(() => window.feedtorrentServices.execute({ kind: 'snapshot' })),
      (s) => s.transfers.some((t) => t.id === partial.id && t.verified > 0 && t.progress < 1),
      'active reset payload pieces',
    );
    const navigation = page.waitForURL((u) => u.pathname === '/' && !u.search && !u.hash, {
      waitUntil: 'commit',
    });
    await page.evaluate(() => {
      void window._full_reset();
    });
    await navigation;
    await until(
      () => page.evaluate(() => !!window.feedtorrentServices),
      Boolean,
      'reset payload fresh startup',
    );
    const fresh = await page.evaluate(() =>
      window.feedtorrentServices.execute({ kind: 'snapshot' }),
    );
    assert.equal(fresh.transfers.length, 0);
    assert.equal(fresh.posts.length, 1);
    assert.equal(fresh.publishing.has_key, false);
    await page.reload();
    await until(
      () => page.evaluate(() => !!window.feedtorrentServices),
      Boolean,
      'reset payload reload',
    );
    assert.equal(
      (await page.evaluate(() => window.feedtorrentServices.execute({ kind: 'snapshot' })))
        .transfers.length,
      0,
    );
    await peer.evaluate(() => new Promise((resolve) => window.peerClient.destroy(resolve)));
    console.log(name, 'full reset during real payload download PASS');
  } finally {
    await context?.close();
    for (const socket of resetSockets) socket.destroy();
    await new Promise((resolve) => resetServer.close(resolve));
  }
}
async function migration(browser, name) {
  const fixture = JSON.parse(await readFile('dev/fixtures/web-v1.json', 'utf8')),
    context = await browser.newContext({ acceptDownloads: true });
  let page;
  try {
    const old = fixture.state;
    old.settings.browser_gateways = [base];
    old.settings.webtorrent_trackers = [signal];
    old.settings.webtorrent_stun_server = '';
    old.storage_namespace = crypto.randomUUID().replaceAll('-', '');
    page = await context.newPage();
    await page.goto(base + '/peer');
    await page.evaluate(async ({ state, sources, pieces }) => {
      const { Storage } = await import('./browser/rpc.js'),
        storage = new Storage();
      try {
        await storage.call({ op: 'init' });
        await storage.call({ op: 'namespace', value: state.storage_namespace });
        for (const source of sources)
          await storage.call({
            op: 'source',
            name: source.name,
            file: new Blob([new Uint8Array(source.data)]),
          });
        for (const piece of pieces)
          await storage.call({
            op: 'put',
            hash: piece.hash,
            index: piece.index,
            data: new Uint8Array(piece.data),
          });
        await storage.call({ op: 'save', state });
      } finally {
        await storage.close();
      }
    }, fixture);
    // Abort exactly the real migration write inside the storage Worker. No product fault hook.
    const fault = async (route) => {
      const response = await route.fetch(),
        source = await response.text();
      assert(source.includes("case 'save':"));
      await route.fulfill({
        response,
        body: source.replace(
          "case 'save':",
          "case 'save':if(v.state.version===4)throw new DOMException('Injected migration quota','QuotaExceededError');",
        ),
      });
    };
    await context.route('**/browser/worker.js', fault);
    await page.goto(base);
    await page.locator('#notice').waitFor({ state: 'visible' });
    assert.match(await page.locator('#notice').textContent(), /storage|space|quota/i);
    const preserved = await page.evaluate(async () => {
      const { Storage } = await import('./browser/rpc.js'),
        storage = new Storage();
      try {
        await storage.call({ op: 'init' });
        const saved = await storage.call({ op: 'load' });
        await storage.call({ op: 'namespace', value: saved.storage_namespace });
        return {
          version: saved.version,
          post: Object.values(saved.library.posts)[0],
          source: Array.from(
            new Uint8Array(
              await (
                await storage.call({
                  op: 'source_blob',
                  name: Object.values(saved.library.posts)[0].draft.pages[0].entries.find(
                    (e) => e.kind === 'files',
                  ).files[0].source,
                })
              ).arrayBuffer(),
            ),
          ),
        };
      } finally {
        await storage.close();
      }
    });
    assert.equal(preserved.version, 1);
    assert.deepEqual(preserved.post.pending.record, old.library.posts[fixture.post].pending.record);
    assert.deepEqual(preserved.source, fixture.sources[0].data);
    await context.unroute('**/browser/worker.js', fault);
    await page.close();
    page = await open(context);
    await configure(page);
    const restored = await until(
      () => snapshot(page),
      (v) => v.publishing.posts.find((p) => p.id === fixture.post)?.published_sequence === '1',
      'v1 signed migration replay',
    );
    const own = restored.publishing.posts.find((p) => p.id === fixture.post),
      record = old.library.posts[fixture.post].pending.record,
      attempt = puts.findLast(
        (p) =>
          p.key === Buffer.from(record.key).toString('hex') &&
          p.salt === Buffer.from(record.salt).toString('hex'),
      );
    assert.equal(attempt.signature, Buffer.from(record.signature).toString('hex'));
    assert.equal(attempt.value, Buffer.from(record.value).toString('hex'));
    assert.equal(own.published_revision, old.library.posts[fixture.post].pending.revision);
    for (const transfer of restored.transfers)
      assert.equal(transfer.active, false, 'migration replay must preserve explicit pauses');
    const draft = await call(page, 'creation', { action: 'get_draft', id: fixture.draft });
    assert(draft.draft.pages[0].body.includes('Unfinished legacy draft'));
    assert.equal(draft.id, fixture.draft + '00000000');
    const root = old.library.posts[fixture.post].pending.built.root,
      content = await call(page, 'commands', { type: 'read_content', id: root, offset: 0 });
    assert.equal(content.body_state, 'ready');
    assert(content.body);
    assert.equal(content.entries.find((e) => e.name === 'legacy.bin')?.kind, 'file');
    await page.reload();
    await until(
      () => page.evaluate(() => !!window.feedtorrentServices),
      Boolean,
      'v2 migration restart',
    );
    const after = await snapshot(page);
    assert.equal(after.publishing.posts[0].published_sequence, '1');
    assert(after.transfers.every((t) => !t.active));
    await page.evaluate((id) => (location.hash = '#/create/' + id), fixture.draft);
    await until(
      () => page.locator('#creation-body').inputValue(),
      (text) => text.includes('Unfinished legacy draft'),
      'migrated draft editor loaded',
    );
    await until(
      () => page.evaluate(() => location.hash),
      (hash) => hash === '#/create/' + fixture.draft + '00000000',
      'legacy draft route canonicalization',
    );
    await page.locator('#creation-body').fill('Edited after migration');
    await until(
      () => call(page, 'creation', { action: 'get_draft', id: fixture.draft }),
      (d) => d.draft.pages[0].body === 'Edited after migration',
      'migrated draft autosave',
    );
    console.log(
      name,
      'v1 migration, failed commit rollback, immutable replay and paused reads PASS',
    );
  } finally {
    await context.close();
  }
}
try {
  for (const name of engines) {
    let browser, receiverBrowser, a, b, c, native, tls;
    const receiverEngine =
      process.env.FEEDTORRENT_BROWSER_CROSS === '1'
        ? { chromium: 'firefox', firefox: 'webkit', webkit: 'chromium' }[name]
        : name;
    try {
      let profile = 0;
      browser =
        name === 'webkit'
          ? {
              newContext: (options) =>
                webkit.launchPersistentContext(join(run, 'webkit-profile-' + profile++), options),
              close: async () => {},
            }
          : await { chromium, firefox, webkit }[name].launch(
              name === 'firefox'
                ? firefoxOptions()
                : name === 'chromium'
                  ? { channel: 'chrome' }
                  : {},
            );
      a = await browser.newContext({ acceptDownloads: true, ignoreHTTPSErrors: true });
      receiverBrowser =
        receiverEngine === name
          ? browser
          : receiverEngine === 'webkit'
            ? {
                newContext: (options) =>
                  webkit.launchPersistentContext(
                    join(run, 'receiver-webkit-' + profile++),
                    options,
                  ),
                close: async () => {},
              }
            : await { chromium, firefox }[receiverEngine].launch(
                receiverEngine === 'firefox' ? firefoxOptions() : { channel: 'chrome' },
              );
      b = await receiverBrowser.newContext({ acceptDownloads: true, ignoreHTTPSErrors: true });
      a.setDefaultTimeout(15000);
      b.setDefaultTimeout(15000);
      for (const context of [a, b])
        await context.route('**/*', (route) =>
          new URL(route.request().url()).hostname === '127.0.0.1' ||
          route.request().url().startsWith('blob:')
            ? route.continue()
            : route.abort(),
        );
      if (process.env.FEEDTORRENT_BROWSER_RESET_ONLY === '1') {
        await resetDuringDownload(browser, name);
        results.push({ engine: name, ok: true, reset_download: true });
        continue;
      }
      if (process.env.FEEDTORRENT_BROWSER_EXTENDED === '1') await migration(browser, name);
      const page = await open(a);
      console.log(name, 'started');
      await configure(page);
      console.log(name, 'configured');
      assert.equal(await page.locator('#post-mode').isVisible(), false);
      await page.locator('#settings-open').click();
      assert.equal(await page.locator('#download-dir').isVisible(), false);
      assert.equal(await page.locator('#storage-settings').isVisible(), false);
      assert.equal(await page.locator('#own-export-full').evaluate((node) => node.hidden), true);
      assert.equal(
        await page.locator('#own-import-password').evaluate((node) => node.required),
        true,
      );
      await page.locator('#browser-dht-mode').selectOption('manual');
      assert.equal(await page.locator('#browser-gateways').isVisible(), true);
      await page.locator('#browser-gateways').fill(base);
      await page.locator('#webtorrent-trackers').fill(signal);
      await page.locator('#webtorrent-stun-server').fill(stunServer);
      await page.locator('#settings-dialog [data-close]').click();
      const duplicate = await a.newPage();
      await duplicate.goto(base);
      await duplicate.locator('#notice').waitFor({ state: 'visible' });
      assert.match(await duplicate.locator('#notice').textContent(), /another tab/);
      await duplicate.close();
      await configure(page);
      console.log(name, 'ownership checked');
      // Drive the real shared creation UI, then its public service boundary.
      await page.locator('#post-add').click();
      console.log(name, 'editor opened');
      await page.locator('#creation-title').fill('Browser publication');
      await page.locator('#creation-body').fill('# Browser publication\n\nVerified **content**.');
      await until(
        async () => {
          const v = await call(page, 'creation', { action: 'list' });
          return v.drafts[0]
            ? call(page, 'creation', { action: 'get_draft', id: v.drafts[0].id })
            : null;
        },
        (v) => v?.draft.pages[0].body.includes('Verified'),
        'draft autosave',
      );
      const d = (await call(page, 'creation', { action: 'list' })).drafts[0];
      const payload = Array.from({ length: 896 * 1024 + 317 }, (_, i) => (i * 31 + 17) & 255);
      await page.evaluate(
        async ({ id, revision, payload }) => {
          const req = (path, body, method = 'POST') =>
            window
              .browserTestRequest('./api/file-imports' + path, {
                method,
                headers: { 'Content-Type': 'application/json' },
                body:
                  typeof body === 'string' || body instanceof Blob ? body : JSON.stringify(body),
              })
              .then(async (r) => {
                const v = await r.json();
                if (!r.ok) throw Error(v.error);
                return v;
              });
          const task = await req('', {
            owner: { kind: 'creation', id },
            page: 1,
            revision,
            files: [{ path: ['payload.bin'], size: payload.length }],
          });
          await req('/' + task.id + '/0', new Blob([new Uint8Array(payload)]), 'PUT');
          await req('/' + task.id + '/commit');
        },
        { id: d.id, revision: d.revision, payload },
      );
      console.log(name, 'files imported');
      let fresh = await call(page, 'creation', { action: 'get_draft', id: d.id });
      const source = fresh.draft.pages[0].entries.find((e) => e.kind === 'files').files[0];
      fresh.draft.pages[0].entries.push({
        kind: 'files',
        name: 'Linked payload',
        linked: true,
        copy: true,
        files: [{ ...source, path: ['linked.bin'] }],
      });
      fresh = await call(page, 'creation', {
        action: 'save_draft',
        id: fresh.id,
        revision: fresh.revision,
        post: true,
        copy_files: true,
        draft: fresh.draft,
      });
      const password = 'correct horse browser test';
      const own = await call(page, 'creation', {
        action: 'bind_post',
        id: fresh.id,
        revision: fresh.revision,
        password,
        confirmation: password,
      });
      await call(page, 'publishing', {
        action: 'publish',
        id: own.id,
        revision: own.revision,
        password: 'wrong',
      });
      const rejected = await until(
        () => snapshot(page),
        (v) => v.publishing.posts.find((p) => p.id === own.id)?.state === 'Error',
        'incorrect password rejected asynchronously',
      );
      assert.match(
        rejected.publishing.posts.find((p) => p.id === own.id).error,
        /password|damaged/,
      );
      await call(page, 'publishing', {
        action: 'publish',
        id: own.id,
        revision: own.revision,
        password,
      });
      const published = await until(
        () => snapshot(page),
        (v) => v.publishing.posts.find((p) => p.id === own.id)?.state === 'Published',
        'publication',
        60000,
      );
      const post = published.publishing.posts.find((p) => p.id === own.id);
      assert.equal(post.published_sequence, '0');
      assert.equal(published.warning, '');
      assert(puts.length);
      console.log(name, 'published', post.id);
      const receiver = await open(b);
      await configure(receiver);
      const previewBefore = await snapshot(receiver);
      const preview = await receiver.evaluate(
        (uri) => window.feedtorrentServices.execute({ kind: 'source_preview', uri }),
        post.magnet,
      );
      assert.equal(preview.title, 'Browser publication');
      const previewAfter = await snapshot(receiver);
      assert.deepEqual(previewAfter.posts, previewBefore.posts);
      assert.deepEqual(previewAfter.transfers, previewBefore.transfers);
      assert.deepEqual(previewAfter.library_posts, previewBefore.library_posts);
      const ordinary = await receiver.evaluate(
        (uri) => window.feedtorrentServices.execute({ kind: 'source_preview', uri }),
        'magnet:?xt=urn:btih:' +
          published.transfers.find((t) => t.post === post.id || t.name === 'Browser publication')
            .id,
      );
      assert.equal(ordinary.title, 'Browser publication');
      console.log(name, 'real verified post/torrent previews without persistent transfers PASS');
      const readingURL = base + '/#/open?magnet=' + encodeURIComponent(post.magnet);
      const readingHash = published.transfers.find(
        (t) => t.post === post.id || t.name === 'Browser publication',
      ).id;
      const beforeReading = signalTrace.length;
      await receiver.goto(readingURL);
      const reading = receiver.locator('#post-reading');
      await until(
        async () => ({
          route: await receiver.evaluate(() => location.hash),
          text: await reading.innerText(),
        }),
        (value) => {
          if (value.text.includes('Error:')) throw Error(value.route + ' ' + value.text);
          return value.route.startsWith('#/read?') && value.text.includes('Verified content.');
        },
        'verified temporary Web reader',
        60000,
      );
      const sessions = () =>
        signalTrace
          .slice(beforeReading)
          .filter((item) => item.hash === readingHash && item.event === 'started');
      const readingPeer = await until(
        () => sessions()[0]?.peer,
        Boolean,
        'temporary reader announces',
      );
      await until(
        () =>
          signalTrace
            .slice(beforeReading)
            .some((item) => item.peer === readingPeer && item.event === 'stopped'),
        Boolean,
        'temporary reader disconnects',
      );
      assert(
        !signalTrace
          .slice(beforeReading)
          .some((item) => item.peer === readingPeer && item.event === 'completed'),
      );
      assert.equal(await receiver.locator('dialog[open]').count(), 0);
      const readSnapshot = await snapshot(receiver);
      assert.deepEqual(readSnapshot.posts, previewBefore.posts);
      assert.deepEqual(readSnapshot.transfers, previewBefore.transfers);
      const included = reading
        .locator('.reader-row', { hasText: 'payload.bin' })
        .getByRole('button', { name: 'Download file' });
      const cachedDownload = receiver.waitForEvent('download');
      await included.click();
      assert.deepEqual(
        new Uint8Array(await readFile(await (await cachedDownload).path())),
        new Uint8Array(payload),
      );
      await receiver.locator('#new-nav').click();
      await receiver.goBack();
      await reading.locator('.reader-body').filter({ hasText: 'Verified content.' }).waitFor();
      assert.equal(sessions().length, 1, 'returning to the cached post does not announce again');
      await receiver.locator('#new-nav').click();
      console.log(name, 'real verified read-only Web post PASS');
      await call(receiver, 'commands', {
        type: 'follow_post',
        uri: post.magnet,
        config: { name: 'Followed', mode: 'current_catalog', automatic_limit: 8 * 1024 * 1024 },
      });
      const received = await until(
        () => snapshot(receiver),
        // Cached bytes can reach 100% while the catalog is still being checked.
        (v) => {
          const head = v.posts[0]?.head;
          return (
            head &&
            v.posts[0].available === head &&
            v.transfers.some((t) => t.id === head && t.progress === 1 && t.state === 'Seeding')
          );
        },
        'followed publication',
        60000,
      );
      const catalog = received.posts[0].head;
      const content = await call(receiver, 'commands', {
        type: 'read_content',
        id: catalog,
        offset: 0,
      });
      assert.equal(content.body_state, 'ready');
      assert(content.body);
      assert.equal(content.entries.find((e) => e.name === 'payload.bin')?.kind, 'file');
      assert.equal(
        content.entries.find((e) => e.name === 'Linked payload')?.kind,
        'torrent',
        'linked files use ordinary torrent semantics shared with native',
      );
      await receiver.locator('#news-refresh:enabled').click();
      const news = receiver.locator('#news-list');
      await until(
        () => news.locator('.news-excerpt').textContent(),
        (text) => text?.includes('Verified content.'),
        'verified news excerpt',
      );
      assert.equal(await news.locator('.news-row').count(), 1);
      assert.equal((await snapshot(receiver)).news_unread, 1);
      await news.locator('.news-open').click();
      await until(
        () => snapshot(receiver),
        (s) => s.news_unread === 0,
        'opening follows the same news read rule in Web',
      );
      await receiver.locator('#new-nav').click();
      const download = receiver.waitForEvent('download');
      await call(receiver, 'commands', {
        type: 'reveal_entry',
        catalog,
        index: content.entries.find((e) => e.name === 'payload.bin').index,
      });
      const file = await download;
      assert.deepEqual(new Uint8Array(await readFile(await file.path())), new Uint8Array(payload));
      await receiver.reload();
      await until(
        () => receiver.evaluate(() => !!window.feedtorrentServices),
        Boolean,
        'reload startup',
      );
      await receiver.locator('#open-button:enabled').waitFor();
      await configure(receiver);
      await until(
        () => snapshot(receiver),
        (v) => v.transfers.some((t) => t.progress === 1),
        'reload verification',
      );
      const before = await snapshot(page);
      const pack = await page.evaluate(async () => {
        const r = await window.browserTestRequest('./api/publishing/backup?full=false');
        return Array.from(new Uint8Array(await r.arrayBuffer()));
      });
      assert.deepEqual(pack.slice(0, 4), [0x50, 0x4b, 3, 4]);
      if (process.env.FEEDTORRENT_BROWSER_EXTENDED === '1') {
        const loaded = await call(page, 'publishing', { action: 'get_post', id: post.id });
        loaded.draft.pages[0].body += '\n\nUpdated version';
        const saved = await call(page, 'publishing', {
          action: 'save_draft',
          id: post.id,
          revision: loaded.revision,
          draft: loaded.draft,
        });
        failPut = true;
        await call(page, 'publishing', {
          action: 'publish',
          id: post.id,
          revision: saved.revision,
          password,
        });
        const uncertain = await until(
          () => snapshot(page),
          (v) =>
            v.publishing.posts.find((p) => p.id === post.id)?.state === 'Publication pending' &&
            v.publishing.posts.find((p) => p.id === post.id)?.pending_sequence === '1',
          'uncertain publication',
        );
        const pending = uncertain.publishing.posts.find((p) => p.id === post.id);
        assert.equal(pending.pending_sequence, '1', JSON.stringify(pending));
        await until(
          () => {
            const uri = new URL(post.magnet);
            return puts.some(
              (p) =>
                p.key === uri.searchParams.get('xs').slice('urn:btpk:'.length) &&
                p.salt === (uri.searchParams.get('s') || '') &&
                p.sequence === '1',
            );
          },
          Boolean,
          'signed PUT observed',
        );
        const attempt = publicationPut(post, '1');
        failPut = false;
        await page.reload();
        await until(
          () => page.evaluate(() => !!window.feedtorrentServices),
          Boolean,
          'signed publication recovery startup',
        );
        await until(
          () => snapshot(page),
          (v) => v.publishing.posts.find((p) => p.id === post.id)?.published_sequence === '1',
          'publication retry',
        );
        const retried = publicationPut(post, '1');
        assert.equal(retried.signature, attempt.signature);
        assert.equal(retried.value, attempt.value);
        await call(receiver, 'commands', { type: 'refresh_post', id: post.id });
        const updated = await until(
          () => snapshot(receiver),
          (v) => v.posts[0].sequence === '1' && v.posts[0].available === v.posts[0].head,
          'post update',
        );
        assert.notEqual(updated.posts[0].head, catalog);
        assert.equal(
          (await call(receiver, 'commands', { type: 'read_content', id: catalog, offset: 0 }))
            .body_state,
          'ready',
        );
        const newsPage = await call(receiver, 'commands', {
          type: 'news_page',
          offset: 0,
          anchor: null,
          hide_read: true,
        });
        assert.deepEqual(
          newsPage.entries.map(({ post, catalog, read }) => ({ post, catalog, read })),
          [{ post: post.id, catalog: updated.posts[0].head, read: false }],
        );
        assert.equal(updated.news_unread, 1);
        const regular = await call(page, 'creation', { action: 'create_draft' });
        regular.draft.pages[0].title = 'Common torrent';
        const mode = await call(page, 'creation', {
          action: 'save_draft',
          id: regular.id,
          revision: regular.revision,
          post: false,
          copy_files: true,
          draft: regular.draft,
        });
        await page.evaluate(
          async ({ id, revision, payload }) => {
            const req = (path, body, method = 'POST') =>
              window
                .browserTestRequest('./api/file-imports' + path, {
                  method,
                  headers: { 'Content-Type': 'application/json' },
                  body: body instanceof Blob ? body : JSON.stringify(body),
                })
                .then(async (r) => {
                  const v = await r.json();
                  if (!r.ok) throw Error(v.error);
                  return v;
                });
            const task = await req('', {
              owner: { kind: 'creation', id },
              page: 1,
              revision,
              files: [{ path: ['common.bin'], size: payload.length }],
            });
            await req('/' + task.id + '/0', new Blob([new Uint8Array(payload)]), 'PUT');
            await req('/' + task.id + '/commit');
          },
          { id: mode.id, revision: mode.revision, payload },
        );
        const regularFresh = await call(page, 'creation', { action: 'get_draft', id: mode.id });
        await call(page, 'creation', {
          action: 'create_torrent',
          id: mode.id,
          revision: regularFresh.revision,
        });
        const completed = await until(
          () => call(page, 'creation', { action: 'get_draft', id: mode.id }),
          (d) => d.phase === 'Created',
          'asynchronous common torrent creation',
        );
        const common = { id: completed.result };
        const metainfo = await page.evaluate(async (id) => {
          const r = await window.browserTestRequest('./api/torrent?id=' + id);
          return Array.from(new Uint8Array(await r.arrayBuffer()));
        }, common.id);
        c = await browser.newContext({ acceptDownloads: true, ignoreHTTPSErrors: true });
        c.setDefaultTimeout(15000);
        const other = await open(c);
        await configure(other);
        const restoreTo = async (target, bytes, password) =>
          target.evaluate(
            async ({ bytes, password }) => {
              const response = await window.browserTestRequest('./api/publishing/import', {
                method: 'POST',
                headers: {
                  'X-FeedTorrent-Password': Array.from(new TextEncoder().encode(password), (b) =>
                    b.toString(16).padStart(2, '0'),
                  ).join(''),
                },
                body: new Blob([new Uint8Array(bytes)]),
              });
              const result = await response.json();
              if (!response.ok) throw Error(result.error);
              return result;
            },
            { bytes, password },
          );
        const omittedContext = await browser.newContext({
          acceptDownloads: true,
          ignoreHTTPSErrors: true,
        });
        try {
          const omitted = await open(omittedContext);
          await configure(omitted);
          await restoreTo(omitted, Array.from(keysWithoutPosts(pack)), password);
          assert.equal(
            (await snapshot(omitted)).publishing.public_key,
            before.publishing.public_key,
          );
          await restoreTo(omitted, Array.from(legacyKeys(pack)), password);
          assert.equal((await snapshot(omitted)).publishing.posts.length, 0);
          await call(omitted, 'commands', {
            type: 'follow_post',
            uri: post.magnet,
            config: { name: 'Welcome!', mode: 'current_catalog', automatic_limit: 8 * 1024 * 1024 },
          });
          await until(
            () => snapshot(omitted),
            (s) =>
              s.editable_posts.includes(post.id) &&
              s.posts.some((p) => p.id === post.id && p.available),
            'omitted post ownership',
          );
          assert.equal((await snapshot(omitted)).publishing.posts.length, 0);
          await omitted.goto(base + '/#/posts/' + post.id);
          await omitted.locator('#post-edit').click();
          await until(
            () => snapshot(omitted),
            (s) => s.publishing.posts.some((p) => p.id === post.id && !p.restoration),
            'omitted post recovery',
          );
          const draft = await call(omitted, 'publishing', { action: 'get_post', id: post.id });
          assert.match(draft.draft.pages[0].body, /Updated version/);
          assert.equal(
            (await snapshot(omitted)).library_posts.filter((p) => p.id === post.id).length,
            1,
          );
          await omitted.locator('#own-body:enabled').waitFor();
          await omitted.locator('#own-body').fill('Local unpublished work');
          await until(
            () => call(omitted, 'publishing', { action: 'get_post', id: post.id }),
            (p) => p.draft.pages[0].body === 'Local unpublished work',
            'omitted draft save',
          );
          await omitted.goto(base + '/#/posts/' + post.id);
          await omitted.locator('#post-edit').click();
          await omitted.waitForURL((url) => url.hash === '#/own/' + post.id);
          await omitted.locator('#own-body:enabled').waitFor();
          assert.equal(await omitted.locator('#own-body').inputValue(), 'Local unpublished work');
          assert.equal(
            (await call(omitted, 'publishing', { action: 'get_post', id: post.id })).draft.pages[0]
              .body,
            'Local unpublished work',
          );
          await omitted.reload();
          await until(
            () => omitted.evaluate(() => !!window.feedtorrentServices),
            Boolean,
            'omitted reload',
          );
          assert.equal((await snapshot(omitted)).posts.filter((p) => p.id === post.id).length, 1);
          console.log(
            name,
            'omitted backup post: key recognition, lazy Edit recovery, one entry and local draft preservation PASS',
          );
        } finally {
          await omittedContext.close();
        }
        const knownSignedRecords = new Set(
            puts.map((p) => JSON.stringify([p.key, p.salt, p.sequence, p.signature, p.value])),
          ),
          recoveryRelays = [];
        c.on('request', (request) => {
          const url = new URL(request.url());
          if (request.method() === 'PUT' && url.pathname.startsWith('/dht/mutable/')) {
            const body = request.postDataJSON();
            recoveryRelays.push(
              JSON.stringify([
                url.pathname.split('/').at(-1),
                url.searchParams.get('salt') || '',
                body.sequence,
                body.signature,
                body.value,
              ]),
            );
          }
        });
        const restore = (bytes, password) => restoreTo(other, bytes, password);
        await assert.rejects(restore(pack, 'wrong'), /password|damaged/);
        assert.equal((await snapshot(other)).publishing.has_key, false);
        let releaseLookup;
        const lookupGate = new Promise((resolve) => (releaseLookup = resolve));
        await c.route('**/dht/mutable/**', async (route) => {
          await lookupGate;
          await route.continue().catch(() => {});
        });
        await restore(pack, password);
        assert.equal((await snapshot(other)).publishing.public_key, before.publishing.public_key);
        assert.equal((await snapshot(other)).publishing.posts[0].active, false);
        await other.goto(base + '/#/own/' + post.id + '/read');
        await other.locator('#own-indicator[data-state="pending"]').waitFor();
        assert.equal(await other.locator('#own-publish').isEnabled(), false);
        assert.match(
          await other.locator('#own-indicator').getAttribute('aria-label'),
          /Resolving post/,
        );
        await assert.rejects(
          call(other, 'publishing', {
            action: 'save_draft',
            id: post.id,
            revision: post.revision,
            draft: {
              root: 1,
              pages: [{ id: 1, title: 'Forbidden edit', body: 'overwritten', entries: [] }],
            },
          }),
          /recovery/,
        );
        await other.reload();
        await until(
          () => other.evaluate(() => !!window.feedtorrentServices),
          Boolean,
          'pending keys recovery reload',
        );
        assert((await snapshot(other)).publishing.posts[0].restoration);
        releaseLookup();
        await c.unroute('**/dht/mutable/**');
        const recovered = await until(
          () => snapshot(other),
          (v) =>
            v.publishing.posts.find((p) => p.id === post.id) &&
            !v.publishing.posts.find((p) => p.id === post.id).restoration,
          'keys-only post recovery',
          60000,
        );
        const restoredPost = recovered.publishing.posts.find((p) => p.id === post.id);
        assert.equal(restoredPost.active, false);
        assert.equal(restoredPost.sequence, '1');
        assert(
          recoveryRelays.every((record) => knownSignedRecords.has(record)),
          'recovery may renew known signatures but must not author a publication',
        );
        const restoredDraft = await call(other, 'publishing', { action: 'get_post', id: post.id });
        assert.match(restoredDraft.draft.pages[0].body, /Updated version/);
        assert(
          restoredDraft.draft.pages[0].entries.some(
            (e) => e.kind === 'files' && e.files.some((f) => f.path.at(-1) === 'payload.bin'),
          ),
        );
        assert(
          restoredDraft.draft.pages[0].entries.some(
            (e) =>
              e.kind === 'stored_torrent' &&
              e.name === 'Linked payload.torrent' &&
              e.data.source === e.original.source,
          ),
        );
        assert.equal(restoredDraft.draft_differs, false);
        await until(
          () => other.locator('#own-indicator').getAttribute('aria-label'),
          (v) => v === 'Restored; publishing disabled',
          'restored indicator',
        );
        assert.notEqual(
          await other.locator('#own-indicator').getAttribute('data-state'),
          'published',
        );
        await other.reload();
        await until(
          () => other.evaluate(() => !!window.feedtorrentServices),
          Boolean,
          'completed keys recovery reload',
        );
        assert.equal((await snapshot(other)).publishing.posts[0].restoration, undefined);
        assert.deepEqual(
          (await call(other, 'publishing', { action: 'get_post', id: post.id })).draft,
          restoredDraft.draft,
        );
        console.log(
          name,
          'keys-only import: pending indicator, edit fence, reload, latest signed content, raw files, linked torrent, no author publication PASS',
        );
        const nextPassword = 'replacement browser password';
        await call(other, 'publishing', {
          action: 'change_password',
          old: password,
          password: nextPassword,
          confirmation: nextPassword,
        });
        await assert.rejects(
          call(other, 'publishing', {
            action: 'change_password',
            old: password,
            password: 'new',
            confirmation: 'new',
          }),
          /password|damaged/,
        );
        await call(other, 'commands', { type: 'add_torrent', data: metainfo });
        await until(
          () => snapshot(other),
          (v) => v.transfers.some((t) => t.id === common.id && t.progress === 1),
          'common torrent transfer',
        );
        assert.equal(
          (await snapshot(other)).transfers.find((t) => t.id === common.id).kind,
          'torrent',
        );
        const privateInfo = bencode.decode(new Uint8Array(metainfo));
        privateInfo.info.private = 1;
        await assert.rejects(
          call(other, 'commands', {
            type: 'add_torrent',
            data: Array.from(bencode.encode(privateInfo)),
          }),
          /Private torrents/,
        );
        if (name === 'chromium') {
          const quotaDraft = await call(other, 'creation', { action: 'create_draft' }),
            cdp = await c.newCDPSession(other);
          await cdp.send('Storage.overrideQuotaForOrigin', { origin: base, quotaSize: 1 });
          try {
            const failure = await other.evaluate(async (d) => {
              const api = (path, body, method = 'POST') =>
                window.browserTestRequest('./api/file-imports' + path, {
                  method,
                  headers: { 'Content-Type': 'application/json' },
                  body: body instanceof Blob ? body : JSON.stringify(body),
                });
              const r = await api('', {
                owner: { kind: 'creation', id: d.id },
                page: 1,
                revision: d.revision,
                files: [{ path: ['quota.bin'], size: 1024 * 1024 }],
              });
              const task = await r.json();
              const upload = await api(
                '/' + task.id + '/0',
                new Blob([new Uint8Array(1024 * 1024)]),
                'PUT',
              );
              const value = await upload.json();
              await api('/' + task.id, undefined, 'DELETE');
              return { status: upload.status, error: value.error };
            }, quotaDraft);
            assert.equal(failure.status, 400);
            assert.match(failure.error, /storage|space|quota/i);
          } finally {
            await cdp.send('Storage.overrideQuotaForOrigin', { origin: base });
            await cdp.detach();
          }
          await other.reload();
          await until(
            () => other.evaluate(() => !!window.feedtorrentServices),
            Boolean,
            'quota recovery startup',
          );
          assert.equal((await snapshot(other)).publishing.public_key, before.publishing.public_key);
          assert.equal(
            (await call(other, 'creation', { action: 'get_draft', id: quotaDraft.id })).draft
              .pages[0].entries.length,
            0,
          );
        }
        // The native executable is an independent peer and backup implementation.
        if (name === 'chromium' && process.env.FEEDTORRENT_BROWSER_NATIVE === '1') {
          tls = await signaling(join(run, 'tls'));
          native = await startApp(join(run, 'native'), [], { env: tls.env });
          await native.command({
            type: 'configure',
            settings: {
              ...(await native.api()).settings,
              webtorrent_trackers: [tls.url],
              webtorrent_stun_server: '',
            },
          });
          for (const target of [page, other]) {
            const settings = (await snapshot(target)).settings;
            await call(target, 'commands', {
              type: 'configure',
              settings: { ...settings, webtorrent_trackers: [signal, tls.url] },
            });
          }
          // A live Settings update must make the native rendezvous possible without reloading.
          await native.command({ type: 'add_torrent', data: metainfo });
          const downloaded = await complete(native, common.id);
          const stored = downloaded.files.find((f) => f.name.endsWith('common.bin'));
          assert(stored);
          assert.deepEqual(
            new Uint8Array(await readFile(join(downloaded.save_path, stored.name))),
            new Uint8Array(payload),
          );
          const browserPeers = new Set(
            tls.announces
              .filter((a) => a.hash === common.id && a.peer.startsWith('2d5757'))
              .map((a) => a.peer),
          );
          const nativePeer = tls.announces.findLast(
            (a) => a.hash === common.id && a.peer.startsWith('2d4c54'),
          ).peer;
          await call(page, 'commands', { type: 'pause', id: common.id });
          await call(other, 'commands', { type: 'pause', id: common.id });
          const preview = await call(other, 'commands', {
            type: 'preview_removal',
            target: { kind: 'unpin', id: common.id },
          });
          await call(other, 'commands', {
            type: 'set_pin',
            id: common.id,
            pinned: false,
            revision: preview.revision,
          });
          await until(
            () =>
              [...browserPeers].every((peer) =>
                tls.announces.some(
                  (a) => a.hash === common.id && a.peer === peer && a.event === 'stopped',
                ),
              ),
            Boolean,
            'old browser tracker subscriptions stopped',
          );
          // Register the new receiver before the restarted seed spends its initial offer.
          await native.stop();
          await until(
            () => tls.deliveries.some((d) => d.peer === nativePeer && d.closed),
            Boolean,
            'native tracker disconnected',
          );
          // The restored catalogs in the existing pages share their RTC slots with
          // this torrent. Use an empty store so only the restarted seed can supply it.
          const sinkContext = await browser.newContext({
            acceptDownloads: true,
            ignoreHTTPSErrors: true,
          });
          try {
            const sink = await open(sinkContext);
            await configure(sink, [tls.url]);
            const announceStart = tls.announces.length;
            await call(sink, 'commands', { type: 'add_torrent', data: metainfo });
            await until(
              () =>
                tls.announces
                  .slice(announceStart)
                  .some(
                    (a) =>
                      a.hash === common.id &&
                      a.peer.startsWith('2d5757') &&
                      !browserPeers.has(a.peer) &&
                      a.event === 'started',
                  ),
              Boolean,
              'fresh browser receiver registered',
            );
            native = await startApp(join(run, 'native'), [], { env: tls.env });
            await complete(native, common.id);
            const roundTrip = await until(
              () => snapshot(sink),
              (v) => v.transfers.some((t) => t.id === common.id && t.progress === 1),
              'native to browser',
            );
            const index = roundTrip.transfers
                .find((t) => t.id === common.id)
                .files.findIndex((f) => f.name.endsWith('common.bin')),
              retrieved = sink.waitForEvent('download');
            await call(sink, 'commands', { type: 'reveal', id: common.id, file: index });
            assert.deepEqual(
              new Uint8Array(await readFile(await (await retrieved).path())),
              new Uint8Array(payload),
            );
          } finally {
            await sinkContext.close();
          }
          const imported = await fetch(native.url + '/api/publishing/import', {
            method: 'POST',
            headers: {
              Cookie: native.cookie,
              Origin: native.url,
              'Content-Type': 'application/zip',
              'X-FeedTorrent-Password': Buffer.from(password).toString('hex'),
            },
            body: new Uint8Array(pack),
          });
          assert(imported.ok, await imported.text());
          await until(
            () => native.api(),
            (v) => v.publishing.public_key === before.publishing.public_key,
            'native key restoration',
          );
          const nativeBackup = await fetch(native.url + '/api/publishing/backup?full=false', {
            headers: { Cookie: native.cookie },
          });
          assert(nativeBackup.ok);
          const nativeKeys = Array.from(new Uint8Array(await nativeBackup.arrayBuffer()));
          const existing = await call(other, 'publishing', { action: 'get_post', id: post.id });
          await assert.rejects(
            restore(nativeKeys, password),
            /Backup conflicts with an existing post or draft/,
          );
          const preserved = await call(other, 'publishing', { action: 'get_post', id: post.id });
          assert.deepEqual(preserved.draft, existing.draft);
          assert.equal(preserved.revision, existing.revision);
          assert.equal((await snapshot(other)).publishing.public_key, before.publishing.public_key);
          const destinationContext = await browser.newContext({
            acceptDownloads: true,
            ignoreHTTPSErrors: true,
          });
          try {
            const destination = await open(destinationContext);
            await configure(destination);
            await restoreTo(destination, nativeKeys, password);
            const restored = await until(
              () => snapshot(destination),
              (v) => v.publishing.posts.some((p) => p.id === post.id && !p.restoration),
              'native keys into a fresh browser store',
              60000,
            );
            const restoredOwn = restored.publishing.posts.find((p) => p.id === post.id);
            assert.equal(restored.publishing.public_key, before.publishing.public_key);
            assert.equal(restoredOwn.active, false);
            assert.equal(restoredOwn.sequence, '1');
            assert.deepEqual(
              (
                await call(destination, 'publishing', { action: 'get_post', id: post.id })
              ).draft.pages.map((p) => ({ title: p.title, body: p.body })),
              restoredDraft.draft.pages.map((p) => ({ title: p.title, body: p.body })),
            );
          } finally {
            await destinationContext.close();
          }
          console.log(
            name,
            'native keys restore into a fresh browser store; existing recovered draft protected PASS',
          );
        }
        if (name === 'chromium') {
          const publishRemote = async (body, sequence) => {
            const draft = await call(other, 'publishing', { action: 'get_post', id: post.id });
            draft.draft.pages[0].body = body;
            const saved = await call(other, 'publishing', {
              action: 'save_draft',
              id: post.id,
              revision: draft.revision,
              draft: draft.draft,
            });
            await call(other, 'publishing', {
              action: 'publish',
              id: post.id,
              revision: saved.revision,
              password: nextPassword,
            });
            await until(
              () => snapshot(other),
              (v) =>
                v.publishing.posts.find((p) => p.id === post.id)?.published_sequence === sequence,
              'publication from second device',
            );
            await call(page, 'commands', { type: 'refresh_post', id: post.id });
          };
          const view = async () =>
            (await snapshot(page)).publishing.posts.find((p) => p.id === post.id);
          await page.goto(base + '/#/own/' + post.id);
          await until(
            () => page.locator('#own-body').inputValue(),
            (text) => text.includes('Updated version'),
            'opened outdated editor',
          );
          await publishRemote('Externally published version 2', '2');
          await until(
            view,
            (p) => p.published_sequence === '2' && !p.synchronization,
            'automatic editor synchronization',
            60000,
          );
          await until(
            () => page.locator('#own-body').inputValue(),
            (text) => text === 'Externally published version 2',
            'open editor refreshed',
          );
          assert.equal((await view()).active, false);
          assert.deepEqual(
            (
              await call(page, 'commands', {
                type: 'news_page',
                offset: 0,
                anchor: null,
                hide_read: true,
              })
            ).entries
              .filter((e) => e.post === post.id)
              .map((e) => e.sequence),
            ['2'],
          );

          await page.locator('#own-body').fill('Unpublished local changes');
          await until(
            () => call(page, 'publishing', { action: 'get_post', id: post.id }),
            (p) => p.draft.pages[0].body === 'Unpublished local changes',
            'local change saved',
          );
          await publishRemote('Externally published version 3', '3');
          await until(
            view,
            (p) => p.synchronization?.conflict && p.synchronization.sequence === '3',
            'external conflict',
          );
          await page
            .locator('#own-sync-message')
            .filter({ hasText: /Version 3\b/ })
            .waitFor({ state: 'visible' });
          assert.equal(await page.locator('#own-body').inputValue(), 'Unpublished local changes');
          assert.equal(await page.locator('#own-publish').isDisabled(), true);
          await page.locator('#own-sync-action').click();
          await page.locator('#own-discard-submit').click();
          await until(
            view,
            (p) => p.published_sequence === '3' && !p.synchronization,
            'confirmed discard',
            60000,
          );
          await until(
            () => page.locator('#own-body').inputValue(),
            (text) => text === 'Externally published version 3',
            'editor loaded after discard',
          );
          await page.reload();
          await until(
            () => page.evaluate(() => !!window.feedtorrentServices),
            Boolean,
            'synchronized editor startup',
          );
          await until(
            view,
            (p) => p?.published_sequence === '3',
            'synchronized revision survived reload',
          );

          await call(page, 'commands', {
            type: 'configure_post',
            id: post.id,
            config: { name: '', mode: 'current_catalog', automatic_limit: 1 },
          });
          await publishRemote('Update requires approval', '4');
          const waiting = await until(
            view,
            (p) => p.synchronization?.waiting && p.synchronization.sequence === '4',
            'automatic limit respected',
          );
          assert.equal(waiting.published_sequence, '3');
          await page
            .locator('#own-sync-message')
            .filter({ hasText: /version 4\b/i })
            .waitFor({ state: 'visible' });
          assert.equal(
            await page.locator('#own-body').inputValue(),
            'Externally published version 3',
          );
          await page.locator('#own-sync-action').click();
          await until(
            view,
            (p) => p.published_sequence === '4' && !p.synchronization,
            'explicit download completes the update',
            60000,
          );
          await until(
            () => page.locator('#own-body').inputValue(),
            (text) => text === 'Update requires approval',
            'editor loaded after explicit download',
          );

          const sign = ({ sequence, hash }) =>
            page.evaluate(
              async ({ pack, password, sequence, hash }) => {
                const { Storage } = await import('./browser/rpc.js'),
                  { readBackup } = await import('./browser/backup.js');
                const storage = new Storage();
                try {
                  await storage.call({ op: 'init' });
                  const library = JSON.parse(
                    await readBackup(new Blob([new Uint8Array(pack)]), storage),
                  );
                  return await storage.wasm({
                    op: 'sign',
                    vault: library.vault,
                    password,
                    sequence,
                    hash,
                    salt: new URL(library.posts[0].magnet).searchParams.get('s') || '',
                  });
                } finally {
                  await storage.close();
                }
              },
              { pack, password, sequence, hash },
            );
          const external = await sign({ sequence: '6', hash: '88'.repeat(20) }),
            prior = publicationPut(post, '4'),
            recordId = prior.key + '/' + prior.salt;
          const externalRecord = {
            key: prior.key,
            salt: prior.salt,
            sequence: '6',
            signature: Buffer.from(external.signature).toString('hex'),
            value: Buffer.from(external.value).toString('hex'),
          };
          const current = await call(page, 'publishing', { action: 'get_post', id: post.id });
          current.draft.pages[0].body = 'Another local edit';
          const local = await call(page, 'publishing', {
            action: 'save_draft',
            id: post.id,
            revision: current.revision,
            draft: current.draft,
          });
          injectAfterGet = { id: recordId, record: externalRecord };
          const count = puts.length;
          await call(page, 'publishing', {
            action: 'publish',
            id: post.id,
            revision: local.revision,
            password,
          });
          const blocked = await until(
            view,
            (p) => p.synchronization?.conflict && p.synchronization.sequence === '6',
            'DHT publication guard',
          );
          assert.equal(blocked.published_sequence, '4');
          await assert.rejects(
            call(page, 'publishing', {
              action: 'publish',
              id: post.id,
              revision: local.revision,
              password,
            }),
            /Synchronize/,
          );
          assert.deepEqual(records.get(recordId), externalRecord);
          for (const put of puts.slice(count))
            assert.deepEqual(
              put,
              externalRecord,
              'local changes must never be announced over the remote record',
            );
          const lookup = () =>
            page.evaluate(
              async ({ base, post }) => {
                const { Storage } = await import('./browser/rpc.js'),
                  { Network } = await import('./browser/network.js');
                const storage = new Storage();
                try {
                  await storage.call({ op: 'init' });
                  const uri = new URL(post.magnet);
                  return await new Network(storage, () => ({
                    browser_dht_mode: 'manual',
                    browser_gateways: [base],
                  })).lookup({
                    key: uri.searchParams.get('xs').slice(9),
                    salt: uri.searchParams.get('s') || '',
                    magnet: post.magnet,
                  });
                } finally {
                  await storage.close();
                }
              },
              { base, post },
            );
          corruptGet = true;
          try {
            await assert.rejects(lookup(), /signature/i);
          } finally {
            corruptGet = false;
          }
          const currentRecord = await lookup();
          badAck = true;
          try {
            await assert.rejects(
              page.evaluate(
                async ({ base, record, magnet }) => {
                  const { Storage } = await import('./browser/rpc.js'),
                    { Network } = await import('./browser/network.js');
                  const storage = new Storage();
                  try {
                    await storage.call({ op: 'init' });
                    return await new Network(storage, () => ({
                      browser_dht_mode: 'manual',
                      browser_gateways: [base],
                    })).put(record, magnet);
                  } finally {
                    await storage.close();
                  }
                },
                { base, record: currentRecord, magnet: post.magnet },
              ),
              /identity mismatch/,
            );
          } finally {
            badAck = false;
          }
          records.set(recordId, prior);
          const damaged = pack.slice();
          damaged[0] ^= 1;
          await assert.rejects(restore(damaged, password), /backup/);
          for (const { id, active } of (await snapshot(other)).transfers) {
            if (active) await call(other, 'commands', { type: 'pause', id });
          }
          // A throttled independent peer leaves real verified OPFS pieces across reload.
          const peer = await c.newPage();
          await peer.goto(base + '/peer');
          const partial = await peer.evaluate(
            async ({ signal, stun }) => {
              const { default: WebTorrent, Buffer } = await import('./browser/webtorrent.js');
              class Memory {
                constructor(length) {
                  this.chunkLength = length;
                  this.pieces = new Map();
                }
                put(i, b, cb) {
                  this.pieces.set(i, Buffer.from(b));
                  cb(null);
                }
                get(i, o, cb) {
                  if (typeof o === 'function') {
                    cb = o;
                    o = {};
                  }
                  const b = this.pieces.get(i);
                  if (!b) return cb(Error('Missing piece'));
                  cb(
                    null,
                    b.subarray(
                      o.offset || 0,
                      o.length === undefined ? undefined : (o.offset || 0) + o.length,
                    ),
                  );
                }
                close(cb) {
                  cb?.();
                }
                destroy(cb) {
                  this.pieces.clear();
                  cb?.();
                }
              }
              window.peerClient = new WebTorrent({
                dht: false,
                lsd: false,
                webSeeds: false,
                uploadLimit: 65536,
                tracker: { rtcConfig: { iceServers: [{ urls: 'stun:' + stun }] } },
              });
              const bytes = Uint8Array.from(
                { length: 2 * 1024 * 1024 + 91 },
                (_, i) => (i * 19 + 3) & 255,
              );
              const torrent = await new Promise((resolve, reject) => {
                window.peerClient.once('error', reject);
                window.peerClient.seed(
                  new File([bytes], 'partial.bin'),
                  { announce: [signal], pieceLength: 16384, store: Memory },
                  resolve,
                );
              });
              return { id: torrent.infoHash, metainfo: Array.from(torrent.torrentFile) };
            },
            { signal, stun: stunServer },
          );
          const ownReference = await call(other, 'publishing', { action: 'get_post', id: post.id });
          ownReference.draft.pages[0].entries.push({
            kind: 'torrent',
            name: 'partial.torrent',
            data: partial.metainfo,
          });
          await call(other, 'publishing', {
            action: 'save_draft',
            id: post.id,
            revision: ownReference.revision,
            draft: ownReference.draft,
          });
          await call(other, 'commands', {
            type: 'add_torrent',
            data: partial.metainfo,
            origin: { kind: 'own', id: post.id },
          });
          const progress = await until(
            () => snapshot(other),
            (v) => v.transfers.some((t) => t.id === partial.id && t.verified > 0 && t.progress < 1),
            'partial verified pieces',
          );
          const bytesBefore = progress.transfers.find((t) => t.id === partial.id).verified;
          // Repeated announces from a live peer must leave the page's RTC slots available.
          const slots = await peer.evaluate(async () => {
            const { Buffer } = await import('./browser/webtorrent.js');
            const tracker = window.peerClient.torrents[0].discovery.tracker._trackers[0];
            const pc = new RTCPeerConnection();
            try {
              pc.createDataChannel('repeat');
              const offer = await pc.createOffer(),
                { connected, pending } = tracker._discovery;
              const [live] = connected,
                before = pending.size;
              const peer_id = Buffer.from(live.id, 'hex').toString('binary');
              for (let i = 0; i < 12; i++)
                tracker._onAnnounceResponse({
                  info_hash: tracker.client._infoHashBinary,
                  peer_id,
                  offer,
                  offer_id: String(i).padStart(20, '0'),
                });
              const incoming = pending.size - before;
              for (let i = 0; i < 12; i++) tracker.announce({ left: 0, numwant: 5 });
              return { incoming, outgoing: Object.keys(tracker.peers).length };
            } finally {
              pc.close();
            }
          });
          assert.equal(slots.incoming, 0, 'duplicate offers consumed RTC slots');
          assert.equal(slots.outgoing, 1, 'connected tracker must keep a single discovery offer');
          await call(other, 'commands', { type: 'pause', id: partial.id });
          await call(other, 'commands', { type: 'set_pin', id: partial.id, pinned: true });
          await assert.rejects(
            call(other, 'commands', {
              type: 'preview_removal',
              target: { kind: 'torrent', id: partial.id, delete_files: true },
            }),
            /Pin/,
          );
          const preview = await call(other, 'commands', {
            type: 'preview_removal',
            target: { kind: 'unpin', id: partial.id },
          });
          assert(preview.shared.includes(partial.id), 'canonical Unpin preserves a post reference');
          await call(other, 'commands', {
            type: 'set_pin',
            id: partial.id,
            pinned: false,
            revision: preview.revision,
          });
          await other.reload();
          await until(
            () => other.evaluate(() => !!window.feedtorrentServices),
            Boolean,
            'partial restart',
          );
          assert.equal(
            (await snapshot(other)).transfers.find((t) => t.id === partial.id).active,
            false,
          );
          await call(other, 'commands', { type: 'resume', id: partial.id });
          await until(
            () => snapshot(other),
            (v) => v.transfers.find((t) => t.id === partial.id)?.verified >= bytesBefore,
            'partial piece revalidation',
          );
          await peer.evaluate(() => window.peerClient.throttleUpload(-1));
          await until(
            () => snapshot(other),
            (v) => v.transfers.find((t) => t.id === partial.id)?.progress === 1,
            'partial completion',
          );
          const exact = other.waitForEvent('download');
          await call(other, 'commands', { type: 'reveal', id: partial.id, file: 0 });
          assert.deepEqual(
            new Uint8Array(await readFile(await (await exact).path())),
            Uint8Array.from({ length: 2 * 1024 * 1024 + 91 }, (_, i) => (i * 19 + 3) & 255),
          );
          await peer.evaluate(() => new Promise((resolve) => window.peerClient.destroy(resolve)));
          await peer.close();
          console.log(
            name,
            'conflicts, gateway validation, corrupt backup, references and partial recovery PASS',
          );
        }
        const pinOwner = await call(page, 'publishing', {
            action: 'create_post',
            title: 'Pin lineage',
          }),
          pinDraft = await call(page, 'publishing', { action: 'get_post', id: post.id });
        pinDraft.draft.pages.find((p) => p.id === pinDraft.draft.root).title = 'Pin lineage';
        const pinTarget = await call(page, 'publishing', { action: 'get_post', id: pinOwner.id }),
          pinSaved = await call(page, 'publishing', {
            action: 'save_draft',
            id: pinOwner.id,
            revision: pinTarget.revision,
            draft: pinDraft.draft,
          });
        await call(page, 'publishing', {
          action: 'publish',
          id: pinOwner.id,
          revision: pinSaved.revision,
          password,
        });
        const pinnedPost = await until(
          () => snapshot(page),
          (v) => v.publishing.posts.find((p) => p.id === pinOwner.id)?.state === 'Published',
          'Pin lineage publication',
        );
        const parent = pinnedPost.library_posts.find((p) => p.id === pinOwner.id).representative,
          linked = (
            await call(page, 'commands', { type: 'read_content', id: parent, offset: 0 })
          ).entries.find((e) => e.name === 'Linked payload').infohash;
        await call(page, 'commands', { type: 'set_pin', id: parent, pinned: true });
        const protectedPost = await call(page, 'commands', {
          type: 'preview_removal',
          target: { kind: 'post', post_kind: 'own', id: pinOwner.id },
        });
        assert(protectedPost.protected.includes(linked), 'Pin inherits the verified catalog edge');
        await call(page, 'commands', {
          type: 'delete_post',
          post_kind: 'own',
          id: pinOwner.id,
          revision: protectedPost.revision,
        });
        await until(
          () => snapshot(page),
          (v) => v.cleanup.length === 0,
          'protected post cleanup',
        );
        const inherited = (await snapshot(page)).transfers.find((t) => t.id === linked);
        assert(inherited.protected_by.includes(parent));
        const unpin = await call(page, 'commands', {
          type: 'preview_removal',
          target: { kind: 'unpin', id: parent },
        });
        assert(unpin.shared.includes(linked));
        await call(page, 'commands', {
          type: 'set_pin',
          id: parent,
          pinned: false,
          revision: unpin.revision,
        });
        await until(
          () => snapshot(page),
          (v) => v.cleanup.length === 0,
          'Unpin lineage cleanup',
        );
        assert(!(await snapshot(page)).transfers.some((t) => t.id === parent));
        assert(
          (await snapshot(page)).transfers.some((t) => t.id === linked),
          'another post retains the linked torrent',
        );
        const flight = await call(page, 'publishing', {
            action: 'create_post',
            title: 'In-flight recovery',
          }),
          flightDraft = await call(page, 'publishing', { action: 'get_post', id: flight.id });
        flightDraft.draft.pages[0].body = 'Signed before tab closes';
        const flightSaved = await call(page, 'publishing', {
          action: 'save_draft',
          id: flight.id,
          revision: flightDraft.revision,
          draft: flightDraft.draft,
        });
        const flightPost = (await snapshot(page)).publishing.posts.find((p) => p.id === flight.id),
          flightURI = new URL(flightPost.magnet),
          flightKey = flightURI.searchParams.get('xs').slice('urn:btpk:'.length),
          flightSalt = flightURI.searchParams.get('s') || '';
        let hold = true,
          heldBody,
          release;
        const held = new Promise((resolve) => (release = resolve)),
          handler = async (route) => {
            const target = new URL(route.request().url());
            if (
              route.request().method() === 'PUT' &&
              target.pathname === '/dht/mutable/' + flightKey &&
              (target.searchParams.get('salt') || '') === flightSalt &&
              hold
            ) {
              heldBody = route.request().postDataJSON();
              await held;
              await route.abort().catch(() => {});
            } else await route.continue();
          };
        await page.route('**/dht/mutable/**', handler);
        await call(page, 'publishing', {
          action: 'publish',
          id: flight.id,
          revision: flightSaved.revision,
          password,
        });
        await until(
          () => snapshot(page),
          (v) => {
            const own = v.publishing.posts.find((p) => p.id === flight.id);
            if (own?.state === 'Error') throw Error(own.error);
            return !!heldBody;
          },
          'in-flight signed PUT',
        );
        assert.equal(
          (await snapshot(page)).publishing.posts.find((p) => p.id === flight.id).pending_sequence,
          '0',
        );
        hold = false;
        await page.reload();
        release();
        await page.unroute('**/dht/mutable/**', handler);
        await until(
          () => page.evaluate(() => !!window.feedtorrentServices),
          Boolean,
          'in-flight reload startup',
        );
        await until(
          () => snapshot(page),
          (v) => v.publishing.posts.find((p) => p.id === flight.id)?.published_sequence === '0',
          'in-flight signed replay',
        );
        const replay = publicationPut(flightPost, '0');
        assert.equal(replay.signature, heldBody.signature);
        assert.equal(replay.value, heldBody.value);
        assert.equal(replay.sequence, heldBody.sequence);
        await until(
          () => snapshot(page),
          (v) => {
            const followed = v.posts.find((p) => p.id === flight.id);
            return (
              followed?.sequence === '0' &&
              followed.catalogs.some((c) => c.id === followed.head && c.ready)
            );
          },
          'replayed publication indexed by the local reader',
        );
        const retire = await call(page, 'commands', {
          type: 'preview_removal',
          target: { kind: 'post', post_kind: 'own', id: flight.id },
        });
        await call(page, 'commands', {
          type: 'delete_post',
          post_kind: 'own',
          id: flight.id,
          revision: retire.revision,
        });
        await until(
          () => snapshot(page),
          (v) => v.cleanup.length === 0,
          'in-flight recovery fixture cleanup',
        );
        await c.close();
        c = null;
        console.log(name, 'extended PASS');
      }
      if (process.env.FEEDTORRENT_BROWSER_EXTENDED === '1')
        await resetDuringDownload(browser, name);
      // Stop publisher before restoring the same identity into a separate origin store.
      const exportPath = join(run, name + '-keys.zip');
      await writeFile(exportPath, new Uint8Array(pack));
      await page.evaluate((id) => (location.hash = '#/own/' + id + '/read/1'), post.id);
      await page.locator('#own-preview').waitFor({ state: 'visible' });
      await page.screenshot({
        path: join(run, name + '-desktop.png'),
        fullPage: true,
        animations: 'disabled',
      });
      await receiver.setViewportSize({ width: 390, height: 844 });
      await receiver.evaluate(
        ({ id, catalog }) => (location.hash = '#/posts/' + id + '/' + catalog + '/0'),
        { id: post.id, catalog },
      );
      await until(
        () => receiver.locator('#post-help').textContent(),
        (text) => text?.includes('Version 0'),
        'mobile reader version',
      );
      await receiver
        .locator('#post-reader .reader-body')
        .filter({ hasText: 'Verified content.' })
        .waitFor({ state: 'visible' });
      await receiver.screenshot({
        path: join(run, name + '-mobile.png'),
        fullPage: true,
        animations: 'disabled',
      });
      assert.equal(
        await receiver.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      const pauseId = (await snapshot(receiver)).transfers[0].id;
      await call(receiver, 'commands', { type: 'pause', id: pauseId });
      await receiver.reload();
      await until(
        () => receiver.evaluate(() => !!window.feedtorrentServices),
        Boolean,
        'reload startup',
      );
      await receiver.locator('#open-button:enabled').waitFor();
      assert.equal(
        (await snapshot(receiver)).transfers.find((t) => t.id === pauseId).active,
        false,
      );
      assert.equal(
        requests.some((p) => p.startsWith('/api/')),
        false,
        'browser operations must not reach an administrative HTTP API',
      );
      results.push({
        engine: name,
        receiver: receiverEngine,
        ok: true,
        post: post.id,
        bytes: payload.length,
        sha256: createHash('sha256').update(new Uint8Array(payload)).digest('hex'),
        sequence: (await snapshot(page)).publishing.posts.find((p) => p.id === post.id)
          .published_sequence,
        backup: pack.length,
        transfers: before.transfers.length,
        extended: process.env.FEEDTORRENT_BROWSER_EXTENDED === '1',
        native: !!native,
        stun_requests: stunRequests,
      });
      console.log(name, 'PASS');
    } catch (error) {
      await writeFile(
        join(run, name + '-gateway-failure.json'),
        JSON.stringify({ puts, records: [...records], signalTrace, stunRequests }, null, 2),
      );
      if (native)
        await writeFile(
          join(run, name + '-native-failure.json'),
          JSON.stringify(
            {
              snapshot: await native.api().catch((e) => String(e)),
              logs: native.logs,
              exitCode: native.child.exitCode,
              signal: native.child.signalCode,
              announces: tls?.announces,
              deliveries: tls?.deliveries,
              tlsErrors: tls?.tlsErrors,
            },
            null,
            2,
          ),
        );
      await writeFile(
        join(run, name + '-browser-failure.json'),
        JSON.stringify(
          await Promise.all(
            [a, b, c]
              .filter(Boolean)
              .map(async (context) =>
                Promise.all(context.pages().map((p) => snapshot(p).catch((e) => String(e)))),
              ),
          ),
          null,
          2,
        ),
      );
      for (const p of a?.pages() || [])
        await p
          .screenshot({
            path: join(run, name + '-failure-' + a.pages().indexOf(p) + '.png'),
            fullPage: true,
          })
          .catch(() => {});
      results.push({ engine: name, ok: false, error: String(error.stack || error) });
      console.error(name, error);
      throw error;
    } finally {
      try {
        await c?.close();
        await a?.close();
        await b?.close();
        if (receiverBrowser && receiverBrowser !== browser) await receiverBrowser.close();
        await browser?.close();
      } finally {
        await stopAll(native, tls);
      }
    }
  }
  await writeFile(join(run, 'results.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ run, results }, null, 2));
} finally {
  await writeFile(join(run, 'results.json'), JSON.stringify(results, null, 2));
  for (const socket of sockets) socket.destroy();
  tracker.ws?.clients?.forEach((client) => client.terminate());
  await new Promise((resolve) => tracker.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => stun.close(resolve));
}
