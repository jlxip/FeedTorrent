import { test, expect, webkit, type Browser, type BrowserContext } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile, rm } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { temporary } from './helpers.mjs';
import { identity, signedRecord } from './client-fixture.mjs';
import { checkSignature } from './dht-gateway-fixture.mjs';
import { createHash } from 'node:crypto';
import bencode from 'bencode';
const hash = '42'.repeat(20),
  pointer = signedRecord(hash, 1);
async function fixture(browser: Browser) {
  const root = await temporary(),
    assets = resolve('dist/browser'),
    sockets = new Set<any>();
  let currentPointer = pointer;
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url!, 'http://localhost').pathname;
      if (path === '/empty') {
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><title>Authorization fixture</title>');
        return;
      }
      if (path.startsWith('/dht/')) {
        const known = path.endsWith(identity.key) && req.method === 'GET';
        res.writeHead(known ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(known ? currentPointer : {}));
        return;
      }
      const file = resolve(assets, '.' + (path === '/' ? '/index.html' : path));
      if (!file.startsWith(assets + sep)) throw Error('Invalid path');
      res.setHeader(
        'Content-Type',
        (
          {
            '.html': 'text/html',
            '.js': 'text/javascript',
            '.wasm': 'application/wasm',
            '.css': 'text/css',
          } as any
        )[extname(file)] || 'application/octet-stream',
      );
      res.end(await readFile(file));
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + (server.address() as any).port;
  let context: BrowserContext | undefined;
  async function close() {
    try {
      await context?.close();
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((r) => server.close(() => r()));
      await rm(root, { recursive: true, force: true });
    }
  }
  try {
    context =
      browser.browserType() === webkit
        ? await webkit.launchPersistentContext(join(root, 'profile'), { headless: true })
        : await browser.newContext();
    await context.route('**/*', async (route) => {
      const url = route.request().url();
      if (url.startsWith(base + '/') || url.startsWith('blob:')) await route.continue();
      else await route.abort();
    });
    const page = context.pages()[0] ?? (await context.newPage());
    return {
      base,
      context,
      page,
      setPointer(value: any) {
        currentPointer = value;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

test('Web Open, pending approval, Download once and Follow reuse verified metadata', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const info = {
      name: 'Large catalog',
      files: [{ path: ['model.bin'], length: 9 * 1048576, sha1: Buffer.alloc(20, 1) }],
      'piece length': 1048576,
      pieces: Buffer.alloc(9 * 20, 2),
      bep49: {},
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    f.setPointer(signedRecord(id, 1));
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ base, identity, bytes, id, newer, conflict }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const { default: WebTorrent, Buffer } = await import('./browser/webtorrent.js' as string);
        const { publicRecord } = await import('./browser/network.js' as string);
        const app = new BrowserApp(),
          add = WebTorrent.prototype.add;
        const sources: string[] = [],
          phases: string[] = [];
        try {
          await app.start({ deferBackground: true });
          await app.command({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              browser_dht_mode: 'manual',
              browser_gateways: [base],
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          });
          let lookups = 0;
          const lookup = app.network.lookup.bind(app.network);
          app.network.lookup = (...args: any[]) => {
            if (args[0].key !== identity.key) return null;
            lookups++;
            return lookup(...args);
          };
          WebTorrent.prototype.add = function (input: any, ...args: any[]) {
            sources.push(typeof input === 'string' ? 'magnet' : 'metainfo');
            return add.call(this, typeof input === 'string' ? Buffer.from(bytes) : input, ...args);
          };
          const source = {
            kind: 'post',
            uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
          };
          const request = { source, refresh: false, approved: null };
          const title = await app.previews.resolve(source.uri);
          const approval = await app.reading.load(request);
          const reopened = await app.reading.load(request);
          const beforeRefresh = { lookups, sources: [...sources] };
          const original = app.reading.record(source.uri);
          let next = publicRecord(newer);
          app.network.lookup = async ({ key }: any) => (key === identity.key ? next : null);
          const updated = await app.reading.load({ ...request, refresh: true });
          next = publicRecord(conflict);
          const conflictError = await app.reading.load({ ...request, refresh: true }).catch(String);
          next = original;
          const unchanged = await app.reading.load({ ...request, refresh: true });
          const sequence = app.reading.record(source.uri).sequence;
          const wrong = await app.reading
            .load({ ...request, approved: '0'.repeat(40) })
            .catch(String);
          const controller = new AbortController();
          const stopped = await app.reading
            .load({ ...request, approved: id }, controller.signal, (p: any) => {
              phases.push(p.phase);
              if (p.phase === 'downloading') controller.abort(Error('Download started'));
            })
            .catch(String);
          next = publicRecord(newer);
          const command = {
            type: 'follow_post',
            uri: source.uri,
            config: { name: 'Large', mode: 'current_catalog', automatic_limit: 8 * 1048576 },
          };
          await app.command(command);
          const deadline = performance.now() + 8000;
          let transfer;
          while (performance.now() < deadline) {
            transfer = (await app.snapshot()).transfers.find((t: any) => t.id === id);
            if (transfer?.state === 'Awaiting approval' || transfer?.error) break;
            await new Promise((resolve) => setTimeout(resolve, 30));
          }
          const enabled = app.data.transfers[id]?.payload_enabled;
          return {
            approval,
            title,
            reopened,
            beforeRefresh,
            updated,
            conflictError,
            unchanged,
            sequence,
            wrong,
            stopped,
            phases,
            lookups,
            sources,
            transfer,
            enabled,
          };
        } finally {
          WebTorrent.prototype.add = add;
          await app.close();
        }
      },
      {
        base: f.base,
        identity,
        bytes: Array.from(bencode.encode({ info })),
        id,
        newer: signedRecord(id, 2),
        conflict: signedRecord('f'.repeat(40), 2),
      },
    );
    expect(result.title).toEqual({ title: 'Large catalog' });
    expect(result.reopened).toEqual(result.approval);
    expect(result.beforeRefresh).toEqual({ lookups: 1, sources: ['magnet'] });
    expect(result.updated).toEqual(result.approval);
    expect(result.conflictError).toContain('Conflicting');
    expect(result.unchanged).toEqual(result.approval);
    expect(result.sequence).toBe('2');
    expect(result.approval).toMatchObject({ phase: 'approval', id, total: 9 * 1048576 });
    expect(result.wrong).toContain('Approval expired');
    expect(result.stopped).toContain('Download started');
    expect(result.phases).toEqual(['downloading']);
    expect(result.lookups).toBe(1);
    expect(result.transfer).toMatchObject({
      name: 'Large catalog',
      held: true,
      verified: 0,
      state: 'Awaiting approval',
      error: '',
    });
    expect(result.enabled).toBe(false);
    expect(result.sources).toEqual(['magnet', 'metainfo', 'metainfo']);
  } finally {
    await f.close();
  }
});

test('Web recovery lets other posts progress while peers or metadata are missing', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { Restorations } = await import('./browser/restoration.js' as string);
      const posts = ['a', 'b', 'c'].map((id, i) => ({ id, restoration: { operation: i + 1 } }));
      const records: Record<string, any> = {},
        opening = new Set<string>(),
        live = new Map<string, any>();
      const started: string[] = [],
        finished: string[] = [],
        enabled: string[] = [];
      const transfers = {
        records,
        opening,
        live,
        add: async (_: string, { owner }: { owner: string }) => {
          const id = owner.split(':')[1];
          opening.add(id);
          return (records[id] = { id, active: true, metainfo: new Uint8Array([1]) });
        },
        enablePayload: async (record: any) => {
          enabled.push(record.id);
          record.payload_enabled = true;
        },
      };
      const queue = new Restorations({
        domain: { publishing: { posts } },
        transfers,
        changed() {},
        warning(e: Error) {
          throw e;
        },
        network: { lookup: async () => null },
        storage: { call: async () => [] },
        reconcile: async () => {},
      });
      queue.job = async (id: string) => ({
        id,
        operation: posts.find((p) => p.id === id)!.restoration.operation,
        magnet: 'magnet:?xs=urn:btpk:test',
        next: { hash: id },
      });
      queue.change = async ({ id }: { id: string }, action: string) => {
        if (action === 'begin') started.push(id);
        else if (action === 'catalog') {
          finished.push(id);
          posts.splice(
            posts.findIndex((p) => p.id === id),
            1,
          );
        } else throw Error(action);
        return { complete: action === 'catalog' };
      };
      const tick = async () => {
        queue.pump();
        await Promise.all(queue.running.values());
      };
      const ready = (id: string, done: boolean) => {
        opening.delete(id);
        records[id].meta = { catalog: true };
        live.set(id, { ready: true, done });
      };
      await tick();
      const first = started.slice();
      ready('a', false);
      await tick();
      await tick();
      ready('c', true);
      await tick();
      const whileWaiting = finished.slice();
      posts.splice(
        posts.findIndex((p) => p.id === 'b'),
        1,
      );
      live.get('a').done = true;
      await tick();
      return { first, started, enabled, whileWaiting, finished, pending: queue.waiting.size };
    });
    expect(result).toEqual({
      first: ['a', 'b'],
      started: ['a', 'b', 'c'],
      enabled: ['a', 'c'],
      whileWaiting: ['c'],
      finished: ['c', 'a'],
      pending: 0,
    });
  } finally {
    await f.close();
  }
});

test('Web transfer permission and payload release are independent of metadata', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { Transfers } = await import('./browser/transfers.js' as string),
        engine: any = Object.create(Transfers.prototype);
      engine.live = new Map();
      engine.pendingPaused = new Map();
      engine.authorizations = {};
      engine.closed = false;
      const record: any = {
        id: 'a'.repeat(40),
        active: true,
        payload_enabled: false,
        permission: 'policy',
        owners: [],
        warning: 'Tracker unavailable',
      };
      const before = engine.view(record);
      engine.authorizations[record.id] = 'not_requested';
      const unsolicited = engine.view(record);
      engine.authorizations[record.id] = 'required';
      const unknown = engine.view(record);
      const torrent: any = {
        ready: true,
        files: [{ path: 'body.md', length: 10, downloaded: 0 }],
        pieces: [1],
        length: 10,
        done: false,
        select() {
          selections++;
        },
      };
      let selections = 0;
      engine.live.set(record.id, torrent);
      record.meta = { total: 10 };
      const required = engine.view(record);
      record.permission = 'explicit';
      const explicit = engine.view(record);
      record.permission = 'recovery';
      const recovery = engine.view(record);
      record.permission = 'policy';
      engine.authorizations[record.id] = 'granted';
      const automatic = engine.view(record);
      let release: any;
      engine.save = () => new Promise<void>((r) => (release = r));
      const pending = engine.enablePayload(record, torrent),
        beforeCommit = selections;
      release();
      await pending;
      const afterCommit = selections;
      record.payload_enabled = false;
      engine.save = async () => {
        throw Error('quota');
      };
      let failure = '';
      try {
        await engine.enablePayload(record, torrent);
      } catch (e) {
        failure = String(e);
      }
      const rolledBack = record.payload_enabled;
      record.payload_enabled = false;
      engine.save = () => new Promise<void>((r) => (release = r));
      const pausing = engine.enablePayload(record, torrent).catch((e: any) => String(e));
      record.active = false;
      release();
      const pausedFailure = await pausing;
      const paused = engine.view(record);
      record.error = 'Invalid metadata';
      const invalid = engine.view(record);
      return {
        before,
        unsolicited,
        unknown,
        required,
        explicit,
        recovery,
        automatic,
        beforeCommit,
        afterCommit,
        failure,
        rolledBack,
        pausedFailure,
        selections,
        paused,
        invalid,
      };
    });
    expect(result.unsolicited.state).toBe('Not downloaded');
    expect(result.before.state).toBe('Waiting for metadata');
    expect(result.unknown.state).toBe('Waiting for metadata');
    expect(result.before.warning).toBe('Tracker unavailable');
    expect(result.before.approval_size).toBeNull();
    expect(result.required.state).toBe('Awaiting approval');
    expect(result.explicit.state).toBe('Checking');
    expect(result.recovery.state).toBe('Checking');
    expect(result.automatic.state).toBe('Checking');
    expect(result.beforeCommit).toBe(0);
    expect(result.afterCommit).toBe(1);
    expect(result.failure).toContain('quota');
    expect(result.rolledBack).toBe(false);
    expect(result.selections).toBe(1);
    expect(result.pausedFailure).toContain('paused');
    expect(result.paused.state).toBe('Paused');
    expect(result.invalid.state).toBe('Error');
  } finally {
    await f.close();
  }
});

test('Web approval commits and selects once, deletion never checks the discarded pieces', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { Transfers } = await import('./browser/transfers.js' as string);
      const id = 'a'.repeat(40),
        calls: string[] = [];
      const record = {
        id,
        active: true,
        permission: 'policy',
        payload_enabled: false,
        meta: { total: 8388608 },
        metainfo: new Uint8Array([1]),
      };
      const torrent = {
        ready: true,
        pieces: Array(512),
        select() {
          calls.push('select');
        },
        destroy(_: any, done: () => void) {
          calls.push('stop');
          done();
        },
      };
      const engine = Object.assign(Object.create(Transfers.prototype), {
        records: { [id]: record },
        retained: {},
        pendingPaused: new Map(),
        opening: new Map(),
        live: new Map([[id, torrent]]),
        changed() {},
        async save() {
          calls.push('save');
        },
        storage: {
          async call({ op }: any) {
            calls.push(op);
          },
        },
      });
      await engine.resume(id);
      await engine.resume(id);
      await engine.enablePayload(record, torrent);
      const resume = calls.splice(0);
      await engine.remove(id, true);
      return { resume, remove: calls };
    });
    expect(result.resume).toEqual(['save', 'select']);
    expect(result.remove).toEqual(['stop', 'save', 'delete']);
  } finally {
    await f.close();
  }
});

test('Web restores only source trackers after global trackers are cleared', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    const source = 'wss://source.test/announce',
      global = 'wss://global.test/announce';
    const info = {
      name: 'tiny.bin',
      length: 1,
      'piece length': 16384,
      pieces: Buffer.alloc(20, 1),
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    await f.page.routeWebSocket(/.*/, (socket) => socket.close());
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ bytes, id, global }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        let app = new BrowserApp();
        const configure = (urls: string[]) =>
          app.execute({
            kind: 'command',
            command: {
              type: 'configure',
              settings: {
                ...app.domain.settings,
                webtorrent_trackers: urls,
                webtorrent_stun_server: '',
              },
            },
          });
        try {
          await app.start({ deferBackground: true });
          await configure([global]);
          await app.execute({ kind: 'command', command: { type: 'add_torrent', data: bytes } });
          const torrent = await app.transfers.open(app.data.transfers[id]);
          const initial = torrent.announce;
          const original = Array.from(app.data.transfers[id].metainfo);
          app.data.transfers[id].metainfo = new Uint8Array(torrent.torrentFile);
          await configure([]);
          const current = torrent.discovery._announce;
          await app.close();
          app = new BrowserApp();
          await app.start({ deferBackground: true });
          const restored = await app.transfers.open(app.data.transfers[id]);
          return { original, initial, current, restored: restored.announce };
        } finally {
          await app.close();
        }
      },
      { bytes: Array.from(bencode.encode({ announce: source, info })), id, global },
    );
    expect(result).toEqual({
      original: Array.from(bencode.encode({ announce: source, info })),
      initial: [source, global],
      current: [source],
      restored: [source],
    });
  } finally {
    await f.close();
  }
});

test('Web cached reads reuse the file layout, verify pieces again and omit derived records on disk', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const payload = Buffer.from('cached file');
    const info = {
      name: 'tiny.bin',
      length: payload.length,
      'piece length': 16384,
      pieces: createHash('sha1').update(payload).digest(),
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ id, bytes, payload }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        let app = new BrowserApp();
        try {
          await app.start({ deferBackground: true });
          const legacy = {
            id,
            kind: 'torrent',
            active: false,
            owners: [],
            name: 'tiny.bin',
            pinned: true,
            permission: 'policy',
            payload_enabled: false,
            metainfo: new Uint8Array(bytes),
            meta: { pieces: [42], info: [42] },
            cachedFiles: [{ ready: true }],
          };
          const old = await app.storage.call({ op: 'load' });
          old.transfers[id] = legacy;
          const retainedId = 'b'.repeat(40);
          old.retained[retainedId] = { ...legacy, id: retainedId };
          await app.storage.call({ op: 'put', hash: id, index: 0, data: new Uint8Array(payload) });
          await app.storage.call({ op: 'save', state: old });
          await app.close();
          app = new BrowserApp();
          await app.start({ deferBackground: true });
          await app.transfers.verifyPaused();
          const check = await app.storage.call({ op: 'read_cached', id, index: 0 });
          const record = app.data.transfers[id];
          const ready = record.cachedFiles[0].ready;
          await app.save();
          const compact = await app.storage.call({ op: 'load' });
          await app.storage.call({
            op: 'put',
            hash: id,
            index: 0,
            data: new Uint8Array(payload.length),
          });
          const error = await app.transfers.file(id, 0).catch(String);
          return {
            text: await check.text(),
            ready,
            error,
            metainfo: Array.from(compact.transfers[id].metainfo),
            derived: [compact.transfers[id], compact.retained[retainedId]].some(
              (r) => 'meta' in r || 'cachedFiles' in r,
            ),
          };
        } finally {
          await app.close();
        }
      },
      { id, bytes: Array.from(bencode.encode({ info })), payload: Array.from(payload) },
    );
    expect(result.text).toBe('cached file');
    expect(result.ready).toBe(true);
    expect(result.metainfo).toEqual(Array.from(bencode.encode({ info })));
    expect(result.derived).toBe(false);
    expect(result.error).toContain('Piece verification failed');
  } finally {
    await f.close();
  }
});

test('Web metadata reads use bytes directly and verify every intersecting piece of a paused file', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const piece = 16384,
      start = 13,
      length = 2 * piece + 37;
    const payload = Buffer.from(
      Array.from({ length: start + length + 11 }, (_, i) => (i * 31 + 17) & 255),
    );
    const parts = [0, piece, 2 * piece].map((offset) => payload.subarray(offset, offset + piece));
    const files = [start, length, 11].map((length, i) => ({ path: ['file' + i], length }));
    const info = {
      name: 'multi',
      'piece length': piece,
      files,
      pieces: Buffer.concat(parts.map((p) => createHash('sha1').update(p).digest())),
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ id, piece, start, length, metainfo }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = new BrowserApp();
        try {
          await app.start({ deferBackground: true });
          const transfers = app.transfers;
          const payload = Uint8Array.from(
            { length: start + length + 11 },
            (_, i) => (i * 31 + 17) & 255,
          );
          const matches = (bytes: Uint8Array) =>
            bytes instanceof Uint8Array &&
            bytes.length === length &&
            bytes.every((b, i) => b === payload[start + i]);
          let reads = 0;
          const file = {
            length,
            downloaded: length,
            async arrayBuffer() {
              reads++;
              return payload.slice(start, start + length).buffer;
            },
            blob() {
              throw Error('An internal read must not create a Blob');
            },
          };
          transfers.live.set(id, { ready: true, files: [null, file] });
          const active = matches(await transfers.bytes(id, 1, length));
          const over = await transfers.bytes(id, 1, length - 1).catch(String);
          file.downloaded--;
          const incomplete = await transfers.bytes(id, 1, length).catch(String);
          transfers.live.delete(id);
          transfers.records[id] = { id, metainfo: Uint8Array.from(metainfo), active: false };
          for (let i = 0; i < 3; i++)
            await app.storage.call({
              op: 'put',
              hash: id,
              index: i,
              data: payload.slice(i * piece, (i + 1) * piece),
            });
          const paused = matches(await transfers.bytes(id, 1, length));
          const tooBig = await transfers.bytes(id, 1, length - 1).catch(String);
          const download = await transfers.file(id, 1);
          const delivered =
            download instanceof Blob && matches(new Uint8Array(await download.arrayBuffer()));
          const last = payload.slice(2 * piece);
          last[0] ^= 1;
          await app.storage.call({ op: 'put', hash: id, index: 2, data: last });
          const changed = await transfers.bytes(id, 1, length).catch(String);
          return { active, reads, over, incomplete, paused, tooBig, delivered, changed };
        } finally {
          await app.close();
        }
      },
      { id, piece, start, length, metainfo: Array.from(bencode.encode({ info })) },
    );
    expect(result).toMatchObject({ active: true, reads: 1, paused: true, delivered: true });
    expect(result.over).toContain('exceeds limit');
    expect(result.incomplete).toContain('not downloaded and verified');
    expect(result.tooBig).toContain('exceeds limit');
    expect(result.changed).toContain('Piece verification failed');
  } finally {
    await f.close();
  }
});

test('Web signed post waits for metadata without requesting approval, including after reload', async ({
  browser,
}) => {
  const f = await fixture(browser),
    { page, base } = f;
  try {
    await page.goto(base);
    await expect(page.locator('#open-button')).toBeEnabled();
    const id = await page.evaluate(
      async ({ base, identity }) => {
        const service = (window as any).feedtorrentServices,
          s = await service.execute({ kind: 'snapshot' });
        await service.execute({
          kind: 'command',
          command: {
            type: 'configure',
            settings: {
              ...s.settings,
              browser_dht_mode: 'manual',
              browser_gateways: [base],
              webtorrent_trackers: [base.replace('http:', 'ws:') + '/unavailable'],
              webtorrent_stun_server: '',
            },
          },
        });
        return (
          await service.execute({
            kind: 'command',
            command: {
              type: 'follow_post',
              uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
              config: {
                name: 'Genesis fixture',
                mode: 'current_catalog',
                automatic_limit: 8 * 1048576,
              },
            },
          })
        ).id;
      },
      { base, identity },
    );
    const count = page.locator('#new-count'),
      row = page.locator(`#news-list [data-post="${id}"]`);
    await expect(count).toHaveText('1');
    await page.locator('#new-nav').click();
    await expect(row.locator('.news-dot')).toBeVisible();
    await page.locator(`#post-tree .post-link[data-post="${id}"]`).click();
    await expect(page).toHaveURL(base + '/#/posts/' + id);
    await expect(count).toBeHidden();
    await page.locator('#new-nav').click();
    await page.reload();
    await expect(row.locator('.news-read')).toBeVisible();
    await page.locator('#news-unread').click();
    await expect(row).toHaveCount(0);
    await page.locator(`#post-tree .post-link[data-post="${id}"]`).click();
    await expect(page.locator('#post-reader .content-totals [role=status]')).toHaveText(
      'Waiting for metadata',
    );
    await expect(page.getByText('Waiting for metadata', { exact: true })).toHaveCount(1);
    await expect(page.locator('#post-approve')).toBeHidden();
    await page.reload();
    await expect(page.locator('#open-button')).toBeEnabled();
    await expect(page.locator('#post-reader .state')).toHaveText('Waiting for metadata');
    await expect(page.locator('#post-approve')).toBeHidden();
    const actual = await page.evaluate(async (hash: string) => {
      const s = await (window as any).feedtorrentServices.execute({ kind: 'snapshot' });
      return s.transfers.find((t: any) => t.id === hash);
    }, hash);
    expect(actual.state).toBe('Waiting for metadata');
    expect(actual.total).toBe(0);
    expect(actual.files).toEqual([]);
    expect(actual.held).toBe(true);
    const toolbar = page.locator('#post-reader .reader-action-icons'),
      pin = toolbar.getByRole('button', { name: 'Pin', exact: true });
    await expect(toolbar.getByRole('button', { name: 'Show in Folder' })).toHaveCount(0);
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await expect(toolbar.getByRole('button', { name: 'Remove', exact: true })).toBeDisabled();
  } finally {
    await f.close();
  }
});

test('Web v2 permission migration commits atomically and preserves namespace, bytes, keys and drafts', async ({
  browser,
}) => {
  const f = await fixture(browser),
    { page, context, base } = f;
  try {
    await page.goto(base + '/empty');
    const original = await page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string),
        app = new BrowserApp();
      await app.start();
      const password = 'authorization migration';
      await app.execute({
        kind: 'publishing',
        command: { action: 'create_key', password, confirmation: password },
      });
      await app.execute({
        kind: 'publishing',
        command: { action: 'create_post', title: 'Keep this draft' },
      });
      await app.close();
      const { Storage } = await import('./browser/rpc.js' as string),
        storage = new Storage();
      try {
        await storage.call({ op: 'init' });
        const state = await storage.call({ op: 'load' });
        state.version = 2;
        state.retained = {};
        await storage.call({ op: 'namespace', value: state.storage_namespace });
        await storage.call({
          op: 'put',
          hash: '9'.repeat(40),
          index: 0,
          data: new Uint8Array([9, 8, 7]),
        });
        await storage.call({ op: 'save', state });
        return state;
      } finally {
        await storage.close();
      }
    });
    const fault = async (route: any) => {
      const response = await route.fetch(),
        source = await response.text();
      await route.fulfill({
        response,
        body: source.replace(
          "case 'save':",
          "case 'save':if(v.state.version===4)throw new DOMException('Migration quota','QuotaExceededError');",
        ),
      });
    };
    await context.route('**/browser/worker.js', fault);
    const failure = await page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string),
        app = new BrowserApp();
      try {
        await app.start();
        return '';
      } catch (e) {
        return String(e);
      } finally {
        await app.close();
      }
    });
    expect(failure).toMatch(/storage|quota|space/i);
    const preserved = await page.evaluate(async () => {
      const { Storage } = await import('./browser/rpc.js' as string),
        storage = new Storage();
      try {
        await storage.call({ op: 'init' });
        return await storage.call({ op: 'load' });
      } finally {
        await storage.close();
      }
    });
    expect(preserved).toEqual(original);
    await context.unroute('**/browser/worker.js', fault);
    const migrated = await page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string),
        app = new BrowserApp();
      try {
        await app.start();
        const snapshot = await app.snapshot(),
          state = await app.storage.call({ op: 'load' }),
          bytes = await app.storage.call({
            op: 'get',
            hash: '9'.repeat(40),
            index: 0,
            offset: 0,
            length: 3,
          });
        return { state, bytes: Array.from(bytes), snapshot };
      } finally {
        await app.close();
      }
    });
    expect(migrated.state.version).toBe(4);
    expect(migrated.state.storage_namespace).toBe(original.storage_namespace);
    expect(migrated.bytes).toEqual([9, 8, 7]);
    expect(migrated.snapshot.publishing.has_key).toBe(true);
    expect(migrated.snapshot.publishing.posts.some((p: any) => p.title === 'Keep this draft')).toBe(
      true,
    );
    const permissions = await page.evaluate(async () => {
      const { migrateStorage } = await import('./browser/storage-state.js' as string);
      const old = {
        version: 2,
        transfers: {
          a: { authorized: true, active: false, owners: [] },
          b: { authorized: false, active: true, owners: [] },
        },
        retained: { c: { authorized: false, active: false, owners: ['restoring:own'] } },
        storage_namespace: 'a'.repeat(32),
      };
      const next = migrateStorage(old, 'b'.repeat(32));
      return { old, next };
    });
    expect(permissions.old.transfers.a.authorized).toBe(true);
    expect(permissions.next.transfers.a.payload_enabled).toBe(true);
    expect(permissions.next.transfers.a.permission).toBe('policy');
    expect(permissions.next.transfers.a.active).toBe(false);
    expect(permissions.next.transfers.b.payload_enabled).toBe(false);
    expect(permissions.next.retained.c.permission).toBe('recovery');
    expect(permissions.next.retained.c.active).toBe(false);
    expect(permissions.next.transfers.a).not.toHaveProperty('authorized');
  } finally {
    await f.close();
  }
});

test('Web invalid post metadata reports Error without releasing its payload', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const info = {
        length: 3,
        name: 'invalid-post',
        'piece length': 16384,
        pieces: createHash('sha1').update('abc').digest(),
      },
      metainfo = Array.from(bencode.encode({ info })),
      id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    f.setPointer(signedRecord(id, 1));
    await f.page.goto(f.base + '/empty');
    await f.page.evaluate(
      async ({ base, identity, metainfo }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string),
          app = ((window as any).testApp = new BrowserApp());
        await app.start();
        await app.execute({
          kind: 'command',
          command: {
            type: 'configure',
            settings: {
              ...app.domain.settings,
              browser_dht_mode: 'manual',
              browser_gateways: [base],
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          },
        });
        // Supply the exact received metainfo at the transport boundary; validation stays real.
        const add = app.transfers.add.bind(app.transfers);
        app.transfers.add = (_input: any, options: any) => add(new Uint8Array(metainfo), options);
        await app.execute({
          kind: 'command',
          command: {
            type: 'follow_post',
            uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
            config: {
              name: 'Invalid post fixture',
              mode: 'current_catalog',
              automatic_limit: 8 * 1048576,
            },
          },
        });
      },
      { base: f.base, identity, metainfo },
    );
    await expect
      .poll(() =>
        f.page.evaluate(async (id: string) => {
          const s = await (window as any).testApp.snapshot();
          return s.transfers.find((t: any) => t.id === id)?.state;
        }, id),
      )
      .toBe('Error');
    const actual = await f.page.evaluate(async (id: string) => {
      const app = (window as any).testApp,
        s = await app.snapshot();
      return {
        transfer: s.transfers.find((t: any) => t.id === id),
        enabled: app.data.transfers[id].payload_enabled,
      };
    }, id);
    expect(actual.enabled).toBe(false);
    expect(actual.transfer.held).toBe(true);
    expect(actual.transfer.error).not.toBe('');
    await f.page.evaluate(() => (window as any).testApp.close());
  } finally {
    await f.close();
  }
});

test('Web moves v3 metainfo to OPFS atomically and reads only on use', async ({ browser }) => {
  const f = await fixture(browser),
    { page, context, base } = f;
  const info = { length: 1, name: 'x', 'piece length': 16384, pieces: Buffer.alloc(20, 7) };
  const bytes = Array.from(bencode.encode({ info }));
  const infohash = createHash('sha1').update(bencode.encode(info)).digest('hex');
  const sha256 = createHash('sha256').update(Buffer.from(bytes)).digest('hex');
  try {
    await page.goto(base + '/empty');
    const id = await page.evaluate(async (bytes) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string),
        app = new BrowserApp();
      try {
        await app.start({ deferBackground: true });
        const password = 'migration test';
        await app.core({
          kind: 'publishing',
          command: { action: 'create_key', password, confirmation: password },
        });
        await app.core({ kind: 'publishing', command: { action: 'create_post', title: 'Local' } });
        const state = await app.storage.call({ op: 'load' }),
          saved = JSON.parse(state.application);
        const id = Object.keys(saved.library.posts)[0];
        saved.library.posts[id].draft.pages[0].entries = [
          { kind: 'torrent', name: 'one.torrent', data: bytes },
          {
            kind: 'torrent',
            name: 'two.torrent',
            data: bytes,
            original: {
              source: 'sources/missing',
              path: ['two.torrent'],
              modified: 'browser',
              length: bytes.length,
            },
          },
        ];
        await app.storage.call({
          op: 'save',
          state: { ...state, version: 3, application: JSON.stringify(saved) },
        });
        return id;
      } finally {
        await app.close();
      }
    }, bytes);
    const fault = async (route: any) => {
      const response = await route.fetch(),
        source = await response.text();
      await route.fulfill({
        response,
        body: source.replace("case 'save':", "case 'save':throw Error('migration aborted');"),
      });
    };
    await context.route('**/browser/worker.js', fault);
    const failed = await page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string),
        app = new BrowserApp();
      try {
        await app.start({ deferBackground: true });
        return '';
      } catch (error) {
        return String(error);
      } finally {
        await app.close();
      }
    });
    expect(failed).toContain('migration aborted');
    await context.unroute('**/browser/worker.js', fault);
    const result = await page.evaluate(
      async ({ id, infohash, bytes }) => {
        const { Storage } = await import('./browser/rpc.js' as string),
          storage = new Storage();
        await storage.call({ op: 'init' });
        const previous = await storage.call({ op: 'load' });
        await storage.close();
        const { BrowserApp } = await import('./browser/runtime.js' as string),
          app = new BrowserApp();
        try {
          await app.start({ deferBackground: true });
          const row = await app.storage.call({ op: 'load' });
          const post = await app.publishing({ action: 'get_post', id });
          const entries = post.draft.pages[0].entries;
          const source = entries[0].data.source;
          const preview = await app.publishing({ action: 'inspect_entry', id, page: 1, infohash });
          const built = await app.storage.wasm({
            op: 'build',
            draft: post.draft,
            magnet: app.domain.publishing.posts.find((p: any) => p.id === id).magnet,
            previous: {},
            time: 1700000000,
          });
          const task = await app.execute({
            kind: 'import_start',
            owner: { kind: 'own', id },
            page: 1,
            revision: post.revision,
            files: [{ path: ['three.torrent'], size: bytes.length }],
          });
          await app.upload(
            task.id,
            0,
            new Blob([new Uint8Array(bytes)]),
            new AbortController().signal,
            () => {},
          );
          const imported = await app.execute({ kind: 'import_commit', id: task.id });
          const damaged = Uint8Array.from(bytes);
          damaged[damaged.length - 3] ^= 1;
          await app.storage.call({
            op: 'source_write',
            name: source,
            offset: 0,
            data: damaged,
            total: damaged.length,
          });
          return {
            previous: previous.version,
            old: JSON.parse(previous.application).library.posts[id].draft.pages[0].entries[0].data,
            version: row.version,
            entries: JSON.parse(row.application).library.posts[id].draft.pages[0].entries,
            keep: app.domain.sources,
            ids: post.torrent_ids,
            preview: preview.source,
            root: built.root,
            imported: imported.draft.pages[0].entries[2],
          };
        } finally {
          await app.close();
        }
      },
      { id, infohash, bytes },
    );
    expect(result.previous).toBe(3);
    expect(result.old).toEqual(bytes);
    expect(result.version).toBe(4);
    expect(result.entries[0]).toMatchObject({
      kind: 'stored_torrent',
      data: { length: bytes.length, sha256, infohash },
    });
    expect(result.entries[1].data).toEqual(result.entries[0].data);
    expect(result.keep).toContain(result.entries[0].data.source);
    expect(result.ids.map((v: any) => v.infohash)).toEqual([infohash, infohash]);
    expect(result.preview).toEqual(bytes);
    expect(result.root).toMatch(/^[a-f0-9]{40}$/);
    expect(result.imported.kind).toBe('stored_torrent');
    expect(result.imported.data.source).toBe(result.imported.original.source);
    const after = await page.evaluate(
      async ({ id, infohash }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string),
          app = new BrowserApp();
        try {
          await app.start({ deferBackground: true });
          const post = await app.publishing({ action: 'get_post', id });
          const errors = [];
          for (const run of [
            () => app.publishing({ action: 'inspect_entry', id, page: 1, infohash }),
            () =>
              app.storage.wasm({ op: 'build', draft: post.draft, previous: {}, time: 1700000000 }),
          ])
            try {
              await run();
            } catch (e) {
              errors.push(String(e));
            }
          return { count: post.torrent_ids.length, errors };
        } finally {
          await app.close();
        }
      },
      { id, infohash },
    );
    expect(after.count).toBe(3);
    expect(after.errors).toHaveLength(2);
    for (const error of after.errors) expect(error).toMatch(/metadata does not match/);
  } finally {
    await f.close();
  }
});

test('Web colors local catalog references from WASM and Library state', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    const sha = (bytes: Uint8Array) => createHash('sha1').update(bytes).digest();
    const childData = Buffer.from('Model payload');
    const child = {
      name: 'model.bin',
      length: childData.length,
      'piece length': 16384,
      pieces: sha(childData),
    };
    const childId = sha(bencode.encode(child)).toString('hex');
    const files = [
      {
        path: ['metadata', 'body.md'],
        bytes: Buffer.from(`[Model](model.torrent) · [Magnet](magnet:?xt=urn:btih:${childId})`),
      },
      { path: ['model.torrent'], bytes: Buffer.from(bencode.encode({ info: child })) },
    ];
    const info = {
      name: 'Local catalog',
      'piece length': 16384,
      pieces: sha(Buffer.concat(files.map((f) => f.bytes))),
      files: files.map((f) => ({ path: f.path, length: f.bytes.length, sha1: sha(f.bytes) })),
      bep49: {},
    };
    const catalog = sha(bencode.encode(info)).toString('hex');
    const pack = {
      metainfo: Array.from(bencode.encode({ info })),
      files: files.map((f) => ({ path: f.path, data: Array.from(f.bytes) })),
    };
    await f.page.goto(f.base + '/empty');
    await f.page.evaluate(
      async ({ pack, catalog }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = new BrowserApp();
        try {
          await app.start({ deferBackground: true });
          await app.transfers.seed(pack, null);
          await app.core({ kind: 'pin', id: catalog });
        } finally {
          await app.close();
        }
      },
      { pack, catalog },
    );
    await f.page.goto(f.base + '/#/library/' + catalog);
    const reader = f.page.locator('#library-reader');
    const links = ['Model', 'Magnet', 'model.bin'].map((name) =>
      reader.getByRole('link', { name, exact: true }),
    );
    for (const link of links) await expect(link).toHaveAccessibleDescription('Not in Library');

    await f.page.evaluate(
      async ({ childId, bytes }) => {
        const call = (command: object) =>
          (window as any).feedtorrentServices.execute({ kind: 'command', command });
        await call({ type: 'add_torrent', data: bytes });
        await call({ type: 'pause', id: childId });
      },
      { childId, bytes: Array.from(bencode.encode({ info: child })) },
    );
    for (const link of links) await expect(link).toHaveAccessibleDescription('In Library');
  } finally {
    await f.close();
  }
});

test('Web My profile publishes without a salt and recovers the signed pointer after local deletion', async ({
  browser,
}) => {
  const f = await fixture(browser);
  const password = 'Web profile fixture password';
  try {
    await f.page.goto(f.base + '/#/library');
    await f.page.waitForFunction(() => !!(window as any).feedtorrentServices);
    const call = (kind: string, command?: object) =>
      f.page.evaluate(
        ({ kind, command }) => (window as any).feedtorrentServices.execute({ kind, command }),
        { kind, command },
      );
    const snapshot = await call('snapshot');
    await call('command', {
      type: 'configure',
      settings: {
        ...snapshot.settings,
        browser_dht_mode: 'manual',
        browser_gateways: [f.base],
        webtorrent_trackers: [],
      },
    });
    await call('publishing', { action: 'create_key', password, confirmation: password });
    const key = (await call('snapshot')).publishing.public_key;
    const id = createHash('sha1').update(Buffer.from(key, 'hex')).digest('hex');
    let outage = true,
      pointer: any = null,
      puts = 0;
    await f.page.route(
      (url) => url.pathname === '/dht/mutable/' + key,
      async (route: any) => {
        expect(new URL(route.request().url()).searchParams.get('salt')).toBe('');
        if (route.request().method() === 'PUT') {
          const record = route.request().postDataJSON();
          const bytes = Buffer.from(
            bencode.encode({
              seq: Number(record.sequence),
              v: bencode.decode(Buffer.from(record.value, 'hex')),
            }),
          ).subarray(1, -1);
          expect(
            checkSignature(Buffer.from(record.signature, 'hex'), bytes, Buffer.from(key, 'hex')),
          ).toBe(true);
          puts++;
          pointer = { key, salt: '', ...record };
          await route.fulfill({ json: { target: id, acknowledged_nodes: 1 } });
        } else if (outage) {
          await route.fulfill({ status: 503, body: 'Unavailable' });
        } else if (pointer) {
          await route.fulfill({ json: pointer });
        } else {
          await route.fulfill({ status: 404, body: 'Missing' });
        }
      },
    );
    const control = f.page.getByRole('button', { name: 'My profile', exact: true });
    await control.click();
    await expect(f.page.locator('#my-profile-error')).toContainText('503');
    await expect(f.page.locator('#my-profile-create')).toBeHidden();
    outage = false;
    await f.page.locator('#my-profile-retry').click();
    await f.page.locator('#my-profile-create').click();
    await f.page.locator('#creation-body').fill('About this Web publisher');
    await expect(f.page.locator('#creation-status')).toHaveText('Draft saved');
    await f.page.locator('#creation-submit').click();
    await f.page.locator('#creation-password').fill(password);
    await f.page.locator('#creation-password-submit').click();
    await expect
      .poll(async () => (await call('snapshot')).publishing.posts[0]?.published_sequence)
      .toBe('0');
    expect(puts).toBeGreaterThan(0);
    const published = pointer;
    await expect(f.page.locator('#post-tree [data-key="own:' + id + '"]')).toHaveCount(0);
    await control.click();
    await expect(f.page.locator('#own-preview')).toContainText('About this Web publisher');
    await f.page.locator('#own-profile-delete').click();
    await f.page.locator('#post-remove-submit').click();
    await expect(f.page).toHaveURL((url) => url.hash === '#/library');
    await control.click();
    await expect(f.page).toHaveURL(new RegExp('#/own/' + id + '/read'));
    const recovered = (await call('snapshot')).publishing.posts.find((p: any) => p.id === id);
    expect(recovered).toMatchObject({
      magnet: 'magnet:?xs=urn:btpk:' + key,
      sequence: '0',
      active: false,
    });
    expect(pointer).toEqual(published);
  } finally {
    await f.close();
  }
});

test('Web syncs a verified catalog after a busy tick without waiting for the next interval', async ({
  browser,
}) => {
  const f = await fixture(browser),
    { page, base } = f;
  try {
    const body = Buffer.from('Verified catalog');
    const digest = createHash('sha1').update(body).digest();
    const info = {
      name: 'Catalog',
      'piece length': 16384,
      pieces: digest,
      bep49: {},
      files: [{ path: ['metadata', 'body.md'], length: body.length, sha1: digest }],
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    f.setPointer(signedRecord(id, 1));
    await page.goto(base + '/empty');
    const post = await page.evaluate(
      async ({ base, identity, metainfo }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = ((window as any).testApp = new BrowserApp());
        await app.start({ deferBackground: true });
        await app.command({
          type: 'configure',
          settings: {
            ...app.domain.settings,
            browser_dht_mode: 'manual',
            browser_gateways: [base],
            webtorrent_trackers: [],
            webtorrent_stun_server: '',
          },
        });
        const add = app.transfers.add.bind(app.transfers);
        app.transfers.add = (_: unknown, options: unknown) =>
          add(new Uint8Array(metainfo), options);
        const followed = await app.command({
          type: 'follow_post',
          uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
          config: { name: 'Catalog', mode: 'current_catalog', automatic_limit: 8 * 1048576 },
        });
        app.startBackground();
        clearInterval(app.timer); // Only the completion event can trigger the next pass.
        return followed.id;
      },
      { base, identity, metainfo: Array.from(bencode.encode({ info })) },
    );
    await expect
      .poll(() =>
        page.evaluate((id) => {
          const app = (window as any).testApp;
          return app.data.transfers[id]?.payload_enabled;
        }, id),
      )
      .toBe(true);
    const before = await page.evaluate(
      async ({ id, post, data }) => {
        const app = (window as any).testApp,
          torrent = app.transfers.live.get(id);
        const sample = app.following.tick.bind(app.following);
        let ready;
        app.following.tick = async () => {
          app.following.tick = sample;
          // The byte count includes the last block even while its hash is pending.
          Object.defineProperty(torrent, 'downloaded', { value: data.length, configurable: true });
          try {
            await sample();
          } finally {
            delete torrent.downloaded;
          }
          ready = (await app.command({ type: 'catalog_page', post, catalog: id, offset: 0 }))
            .catalog.ready;
          // Make the verified piece arrive after sampling, while the cycle is still busy.
          await app.storage.call({ op: 'put', hash: id, index: 0, data: new Uint8Array(data) });
          await new Promise<void>((ok, fail) =>
            torrent.rescanFiles((err: Error | null) => (err ? fail(err) : ok())),
          );
        };
        await app.tick();
        return { ready, done: torrent.done };
      },
      { id, post, data: Array.from(body) },
    );
    expect(before).toEqual({ ready: false, done: true });
    await expect
      .poll(() =>
        page.evaluate(async (post) => {
          const s = await (window as any).testApp.snapshot();
          return s.posts.find((p: any) => p.id === post).available;
        }, post),
      )
      .toBe(id);
    const content = await page.evaluate(
      async ({ id, post }) => {
        const app = (window as any).testApp;
        return app.command({ type: 'read_catalog_body', post, catalog: id });
      },
      { id, post },
    );
    expect(content.body).toMatchObject({
      kind: 'document',
      children: [{ kind: 'p', children: [{ kind: 'text', text: body.toString() }] }],
    });
  } finally {
    try {
      await page.evaluate(() => (window as any).testApp?.close());
    } finally {
      await f.close();
    }
  }
});
