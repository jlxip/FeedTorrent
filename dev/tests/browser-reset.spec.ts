import { test, expect, chromium, firefox, webkit } from '@playwright/test';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import bencode from 'bencode';
import { readFile, rm } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { temporary, startApp, cleanup } from './helpers.mjs';
import { firefoxOptions } from './firefox.mjs';
const preferences = [
  'themeMode',
  'newsHideRead',
  'postTreeFolded',
  'feedTreeFolded',
  'postArchiveOpen',
  'feedArchiveOpen',
  'publisherViews',
];
const snapshot = (page: any) =>
  page.evaluate(() => (window as any).feedtorrentServices.execute({ kind: 'snapshot' }));
const ready = async (page: any) => {
  await expect.poll(() => page.evaluate(() => !!(window as any).feedtorrentServices)).toBe(true);
  await expect(page.locator('#open-button')).toBeEnabled();
};
async function fixture(browserName: string) {
  const root = await temporary(),
    assets = resolve('dist/browser');
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url!, 'http://localhost').pathname;
      if (path === '/sub/empty') {
        res.setHeader('Content-Type', 'text/html');
        res.end(
          '<!doctype html><div id="notice" hidden><span></span></div><div id="status"></div><div id="network"></div>',
        );
        return;
      }
      if (path === '/pending-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{');
        return;
      }
      if (path.startsWith('/dht/')) {
        res.writeHead(404);
        res.end('{}');
        return;
      }
      if (!path.startsWith('/sub/')) throw Error('Invalid prefix');
      const file = resolve(assets, '.' + (path === '/sub/' ? '/index.html' : path.slice(4)));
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
  const sockets = new Set<any>();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + (server.address() as any).port;
  let context: any;
  try {
    context = await ({ chromium, firefox, webkit } as any)[browserName].launchPersistentContext(
      join(root, 'profile'),
      {
        headless: true,
        ...(browserName === 'chromium'
          ? { channel: 'chrome' }
          : browserName === 'firefox'
            ? firefoxOptions()
            : {}),
      },
    );
  } catch (error) {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  await context.route('**/*', async (route: any) => {
    const u = route.request().url();
    if (!u.startsWith(base + '/') && !u.startsWith('blob:')) await route.abort();
    else await route.continue();
  });
  return {
    base,
    context,
    page: context.pages()[0],
    async close() {
      await context.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
      await rm(root, { recursive: true, force: true });
    },
  };
}
const row = (page: any) =>
  page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('feedtorrent-browser', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('state');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    try {
      return await new Promise<any>((resolve, reject) => {
        const r = db.transaction('state').objectStore('state').get('app');
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    } finally {
      db.close();
    }
  });
const namespaces = (page: any) =>
  page.evaluate(async () => {
    const names = [];
    for await (const [name] of ((await navigator.storage.getDirectory()) as any).entries())
      names.push(name);
    return names.sort();
  });
// The corrupt-store case already starts at /sub/. Wait for a new document
// before checking services, even when reset replaces the URL with itself.
const resetNavigation = (page: any) => {
  const target = new URL('/sub/', page.url()).href;
  return page.waitForEvent(
    'framenavigated',
    (frame: any) => frame === page.mainFrame() && frame.url() === target,
  );
};
const reset = async (page: any) => {
  const navigation = resetNavigation(page);
  await page.evaluate(() => {
    void (window as any)._full_reset();
  });
  await navigation;
  await ready(page);
};

test('Web renders from one snapshot while a paused cache is being verified', async ({
  browserName,
}) => {
  const f = await fixture(browserName),
    { page, context, base } = f;
  try {
    await page.goto(base + '/sub/');
    await ready(page);
    await page.goto(base + '/sub/empty');
    await expect
      .poll(() =>
        page.evaluate(() =>
          navigator.locks.request(
            'feedtorrent-browser-owner',
            { ifAvailable: true },
            (lock) => !!lock,
          ),
        ),
      )
      .toBe(true);
    const pieceLength = 16384,
      pieceCount = 20,
      length = pieceLength * pieceCount,
      name = 'Paused startup fixture';
    const bits = createHash('sha1').update(Buffer.alloc(pieceLength, 71)).digest();
    const info = {
      length,
      name,
      'piece length': pieceLength,
      pieces: Buffer.concat(Array(pieceCount).fill(bits)),
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    const metainfo = Array.from(bencode.encode({ info }));
    await page.evaluate(
      async ({ id, metainfo, pieceLength, pieceCount, name, length }) => {
        const db = await new Promise<IDBDatabase>((ok, fail) => {
          const request = indexedDB.open('feedtorrent-browser', 1);
          request.onsuccess = () => ok(request.result);
          request.onerror = () => fail(request.error);
        });
        try {
          const state = await new Promise<any>((ok, fail) => {
            const request = db.transaction('state').objectStore('state').get('app');
            request.onsuccess = () => ok(request.result);
            request.onerror = () => fail(request.error);
          });
          const origin = await navigator.storage.getDirectory(),
            root = await origin.getDirectoryHandle('feedtorrent-' + state.storage_namespace);
          const pieces = await root.getDirectoryHandle('pieces', { create: true }),
            dir = await pieces.getDirectoryHandle(id, { create: true });
          const bytes = new Uint8Array(pieceLength).fill(71);
          for (let i = 0; i < pieceCount; i++) {
            if (i === pieceCount - 1) bytes[0] = 0;
            const file = await dir.getFileHandle(String(i), { create: true }),
              writer = await file.createWritable();
            await writer.write(bytes);
            await writer.close();
          }
          state.transfers = {
            [id]: {
              id,
              name,
              metainfo: new Uint8Array(metainfo),
              active: false,
              payload_enabled: true,
              permission: 'explicit',
              pinned: true,
              owners: [],
              error: '',
              kind: 'torrent',
              sourceTrackers: [],
              cachedFiles: [{ name, length, verified: length, ready: true }],
            },
          };
          await new Promise<void>((ok, fail) => {
            const tx = db.transaction('state', 'readwrite');
            tx.oncomplete = () => ok();
            tx.onabort = () => fail(tx.error);
            tx.objectStore('state').put(state, 'app');
          });
        } finally {
          db.close();
        }
      },
      { id, metainfo, pieceLength, pieceCount, name, length },
    );

    await page.addInitScript(() => {
      const NativeWorker = globalThis.Worker;
      let steps = 0;
      globalThis.Worker = class extends NativeWorker {
        postMessage(data: any, ...options: any[]) {
          const send = () =>
            Reflect.apply(NativeWorker.prototype.postMessage, this, [data, ...options]);
          if (data?.value?.op === 'cached_step' && ++steps === 2) {
            (window as any).releaseCacheStep = send;
            return;
          }
          send();
        }
      };
    });
    await context.route('**/browser/entry.js', async (route) => {
      const response = await route.fetch(),
        source = await response.text();
      const marker = "await import('../main.js');";
      expect(source).toContain(marker);
      await route.fulfill({
        response,
        body: source.replace(
          marker,
          `
    const execute=window.feedtorrentServices.execute;
    window.initialSnapshots=0;
    window.feedtorrentServices.execute=async(operation,...args)=>{
     if(operation.kind==='snapshot'&&++window.initialSnapshots===1)
      await new Promise(resolve=>window.releaseInitialSnapshot=resolve);
     return execute(operation,...args);
    };
    const scanCatalogs=app.scanCatalogs.bind(app);
    app.scanCatalogs=()=>{window.scanningCatalogs=true;return scanCatalogs();};
   ` + marker,
        ),
      });
    });
    await page.goto(base + '/sub/#/new', { waitUntil: 'commit' });
    await page.waitForFunction(() => !!(window as any).releaseInitialSnapshot);
    await expect(page.locator('#status')).toHaveText('Starting…');
    await expect(page.locator('#news-view')).toBeHidden();
    await page.evaluate(() => (window as any).releaseInitialSnapshot());
    await ready(page);
    await page.waitForFunction(() => !!(window as any).releaseCacheStep);
    await expect(page.locator('#news-heading')).toBeVisible();
    expect(await page.evaluate(() => (window as any).initialSnapshots)).toBe(1);

    await page.locator('#transfers-nav').click();
    expect((await snapshot(page)).transfers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id, state: 'Checking', active: false, verified: 0, files: [] }),
      ]),
    );
    const readError = await page.evaluate(async (id) => {
      try {
        await (window as any).feedtorrentServices.execute({
          kind: 'command',
          command: { type: 'reveal', id, file: 0 },
        });
        return 'unexpected';
      } catch (error) {
        return String(error);
      }
    }, id);
    expect(readError).toContain('Piece verification failed');

    await page.evaluate((id) => {
      const w = window as any;
      w.previewFinished = false;
      w.removalPreview = w.feedtorrentServices
        .execute({
          kind: 'command',
          command: { type: 'preview_removal', target: { kind: 'torrent', id, delete_files: true } },
        })
        .then(
          () => true,
          () => false,
        )
        .finally(() => {
          w.previewFinished = true;
        });
    }, id);
    await page.waitForFunction(() => (window as any).scanningCatalogs === true);
    expect(await page.evaluate(() => (window as any).previewFinished)).toBe(false);
    await page.evaluate(() => (window as any).releaseCacheStep());
    expect(await page.evaluate(() => (window as any).removalPreview)).toBe(true);
    await expect
      .poll(async () => (await snapshot(page)).transfers.find((t: any) => t.id === id))
      .toMatchObject({
        state: 'Paused',
        active: false,
        verified: length - pieceLength,
        files: [expect.objectContaining({ ready: false })],
      });
  } finally {
    await f.close();
  }
});

test('Web can retry startup after the owning tab closes', async ({ browserName }) => {
  const f = await fixture(browserName),
    { page, context, base } = f;
  try {
    await page.goto(base + '/sub/');
    await ready(page);
    const other = await context.newPage(),
      target = base + '/sub/#/library';
    await other.goto(target);
    await expect(other.locator('#notice')).toContainText('already active in another tab');
    await expect(other.locator('#open-button')).toBeDisabled();

    await page.close();
    await expect
      .poll(() =>
        other.evaluate(() =>
          navigator.locks.request(
            'feedtorrent-browser-owner',
            { ifAvailable: true },
            (lock) => !!lock,
          ),
        ),
      )
      .toBe(true);
    await expect(other.locator('#notice')).toBeVisible();

    await other.getByRole('button', { name: 'Retry', exact: true }).click({ timeout: 3000 });
    await ready(other);
    await expect(other.locator('#notice')).toBeHidden();
    await expect(other).toHaveURL(target);
  } finally {
    await f.close();
  }
});

test('Web reset removes owned data, preserves neighbors, rejects another owner and retries partial errors', async ({
  browserName,
}) => {
  const f = await fixture(browserName),
    { page, context, base } = f;
  const errors: string[] = [];
  page.on('pageerror', (e: any) => errors.push(e.message));
  try {
    await page.goto(base + '/sub/?old=1#/library');
    await ready(page);
    await page.evaluate(
      async ({ preferences, base }) => {
        const service = (window as any).feedtorrentServices,
          exec = (kind: string, command: any) => service.execute({ kind, command });
        const state = await exec('snapshot', undefined);
        await exec('command', {
          type: 'configure',
          settings: {
            ...state.settings,
            browser_dht_mode: 'manual',
            browser_gateways: [base],
            webtorrent_trackers: [],
            webtorrent_stun_server: '',
          },
        });
        const password = 'reset test password';
        await exec('publishing', { action: 'create_key', password, confirmation: password });
        await exec('publishing', { action: 'create_post', title: 'Erase this post' });
        const { id } = await exec('creation', { action: 'create_draft' }),
          draft = await exec('creation', { action: 'get_draft', id });
        const task = await service.execute({
          kind: 'import_start',
          owner: { kind: 'creation', id },
          page: draft.draft.root,
          revision: draft.revision,
          files: [{ path: ['erase.bin'], size: 3 }],
        });
        await service.upload(
          task.id,
          0,
          new File([new Uint8Array([9, 8, 7])], 'erase.bin'),
          new AbortController().signal,
          () => {},
        );
        await service.execute({ kind: 'import_commit', id: task.id });
        for (const name of preferences)
          localStorage.setItem(name, name === 'themeMode' ? 'dark' : 'true');
        localStorage.setItem('neighbor', 'keep');
        const root = await navigator.storage.getDirectory();
        await root.getDirectoryHandle('feedtorrent-' + 'a'.repeat(32), { create: true });
        await root.getDirectoryHandle('feedtorrent-short', { create: true });
        await root.getFileHandle('feedtorrent-' + 'b'.repeat(32), { create: true });
        const foreign = await root.getDirectoryHandle('neighbor', { create: true }),
          file = await foreign.getFileHandle('keep', { create: true }),
          writer = await file.createWritable();
        await writer.write('foreign bytes');
        await writer.close();
        const db = await new Promise<IDBDatabase>((resolve) => {
          const r = indexedDB.open('neighbor', 1);
          r.onupgradeneeded = () => r.result.createObjectStore('keep');
          r.onsuccess = () => resolve(r.result);
        });
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('keep', 'readwrite');
          tx.objectStore('keep').put('foreign state', 'key');
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
        db.close();
      },
      { preferences, base },
    );
    const before = await row(page),
      oldNames = await namespaces(page);
    expect((await snapshot(page)).publishing.has_key).toBe(true);
    const other = await context.newPage();
    await other.goto(base + '/sub/');
    await expect(other.locator('#status')).toHaveText('Unavailable');
    expect(
      await other.evaluate(async () => {
        try {
          await (window as any)._full_reset();
          return 'unexpected';
        } catch (e) {
          return String(e);
        }
      }),
    ).toMatch(/another tab/);
    expect(await row(page)).toEqual(before);
    expect(await namespaces(page)).toEqual(oldNames);
    await other.close();
    // Fail after one namespace has been deleted, retaining ownership and stopping services.
    await page.evaluate(() => {
      const original = navigator.storage.getDirectory.bind(navigator.storage);
      (window as any).restoreOPFS = () => (navigator.storage.getDirectory = original);
      navigator.storage.getDirectory = async () => {
        const root = await original();
        let removed = false;
        return new Proxy(root, {
          get(target, key) {
            if (key === 'removeEntry')
              return async (...args: any[]) => {
                if (removed) throw Error('Injected OPFS reset failure');
                removed = true;
                return (target.removeEntry as any)(...args);
              };
            const v = (target as any)[key];
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      };
    });
    const concurrent = await page.evaluate(async () => {
      const a = (window as any)._full_reset(),
        b = (window as any)._full_reset();
      return {
        same: a === b,
        error: await a.then(
          () => '',
          (e: any) => String(e),
        ),
      };
    });
    expect(concurrent.same).toBe(true);
    expect(concurrent.error).toContain('Injected OPFS reset failure');
    await expect(page.locator('#notice')).toContainText('Injected OPFS reset failure');
    expect(page.url()).toContain('?old=1');
    expect(
      await page.evaluate(async () => {
        try {
          await (window as any).feedtorrentServices.execute({ kind: 'snapshot' });
          return '';
        } catch (e) {
          return String(e);
        }
      }),
    ).toContain('closed');
    const observer = await context.newPage();
    await observer.goto(base + '/sub/empty');
    expect(
      await observer.evaluate(() =>
        navigator.locks.request(
          'feedtorrent-browser-owner',
          { ifAvailable: true },
          (lock) => !!lock,
        ),
      ),
    ).toBe(false);
    await observer.close();
    await page.evaluate(() => {
      (window as any).restoreOPFS();
      const original = indexedDB.deleteDatabase.bind(indexedDB);
      (window as any).restoreIDB = () => (indexedDB.deleteDatabase = original);
      indexedDB.deleteDatabase = () => {
        const req: any = { error: Error('Injected IDB reset failure') };
        queueMicrotask(() => req.onerror());
        return req;
      };
    });
    expect(
      await page.evaluate(() =>
        (window as any)._full_reset().then(
          () => '',
          (e: any) => String(e),
        ),
      ),
    ).toContain('Injected IDB reset failure');
    expect(page.url()).toContain('?old=1');
    expect((await row(page)).storage_namespace).toBe(before.storage_namespace);
    await page.evaluate(() => (window as any).restoreIDB());
    const blocker = await context.newPage();
    await blocker.goto(base + '/sub/empty');
    await blocker.evaluate(async () => {
      (window as any).blockedDB = await new Promise((resolve) => {
        const r = indexedDB.open('feedtorrent-browser');
        r.onsuccess = () => resolve(r.result);
      });
    });
    expect(
      await page.evaluate(() =>
        (window as any)._full_reset().then(
          () => '',
          (e: any) => String(e),
        ),
      ),
    ).toContain('Close other FeedTorrent tabs');
    expect(page.url()).toContain('?old=1');
    await blocker.evaluate(() => (window as any).blockedDB.close());
    await blocker.close();
    await reset(page);
    const after = await snapshot(page);
    expect(after.posts).toHaveLength(1);
    expect(after.publishing.has_key).toBe(false);
    expect(after.publishing.posts).toHaveLength(0);
    expect(after.transfers).toHaveLength(0);
    expect((await row(page)).storage_namespace).not.toBe(before.storage_namespace);
    expect(
      await page.evaluate(() =>
        (window as any).feedtorrentServices.execute({
          kind: 'creation',
          command: { action: 'list' },
        }),
      ),
    ).toMatchObject({ drafts: [] });
    expect(await namespaces(page)).toEqual(
      expect.arrayContaining(['feedtorrent-short', 'feedtorrent-' + 'b'.repeat(32), 'neighbor']),
    );
    for (const name of oldNames.filter(
      (n: string) => /^feedtorrent-[a-f0-9]{32}$/.test(n) && n !== 'feedtorrent-' + 'b'.repeat(32),
    ))
      expect(await namespaces(page)).not.toContain(name);
    expect(
      await page.evaluate(async (preferences) => {
        const root = await navigator.storage.getDirectory(),
          db = await new Promise<IDBDatabase>((resolve) => {
            const r = indexedDB.open('neighbor');
            r.onsuccess = () => resolve(r.result);
          });
        try {
          return {
            preferences: preferences.map((n) => localStorage.getItem(n)),
            local: localStorage.getItem('neighbor'),
            file: await (
              await (await root.getDirectoryHandle('neighbor')).getFileHandle('keep')
            )
              .getFile()
              .then((f) => f.text()),
            row: await new Promise((resolve) => {
              const r = db.transaction('keep').objectStore('keep').get('key');
              r.onsuccess = () => resolve(r.result);
            }),
          };
        } finally {
          db.close();
        }
      }, preferences),
    ).toEqual({
      preferences: preferences.map(() => null),
      local: 'keep',
      file: 'foreign bytes',
      row: 'foreign state',
    });
    await page.reload();
    await ready(page);
    expect((await snapshot(page)).posts).toHaveLength(1);
    expect((await row(page)).initial_post).toBeNull();
    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});

test('Web reset is available for corrupt stores and while startup owns the lock', async ({
  browserName,
}) => {
  const f = await fixture(browserName),
    { page, context, base } = f;
  let release = () => {};
  try {
    await page.goto(base + '/sub/empty');
    await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('feedtorrent-browser', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('state');
        r.onsuccess = () => resolve(r.result);
      });
      await new Promise<void>((resolve) => {
        const tx = db.transaction('state', 'readwrite');
        tx.objectStore('state').put(null, 'app');
        tx.oncomplete = () => resolve();
      });
      db.close();
    });
    await page.goto(base + '/sub/');
    await expect(page.locator('#status')).toHaveText('Unavailable');
    expect(await row(page)).toBeNull();
    await reset(page);
    expect((await snapshot(page)).posts).toHaveLength(1);
    // Hold real Worker initialization in flight; reset must not release ownership or publish services.
    let requested = false;
    const gate = new Promise<void>((r) => (release = r));
    await context.route('**/browser/feedtorrent.wasm', async (route: any) => {
      requested = true;
      await gate;
      await route.continue();
    });
    await page.goto(
      base + '/sub/?magnet=old#/open?magnet=magnet%3A%3Fxt%3Durn%3Abtih%3A' + 'a'.repeat(40),
      { waitUntil: 'domcontentloaded' },
    );
    await expect.poll(() => requested).toBe(true);
    await page.evaluate(() => {
      (window as any).resetResult = (window as any)._full_reset().catch((e: any) => {
        (window as any).resetError = String(e);
      });
    });
    const observer = await context.newPage();
    await observer.goto(base + '/sub/empty');
    expect(
      await observer.evaluate(() =>
        navigator.locks.request(
          'feedtorrent-browser-owner',
          { ifAvailable: true },
          (lock) => !!lock,
        ),
      ),
    ).toBe(false);
    await observer.close();
    expect(await page.evaluate(() => !!(window as any).feedtorrentServices)).toBe(false);
    await context.unroute('**/browser/feedtorrent.wasm');
    const navigation = resetNavigation(page);
    release();
    await navigation;
    await ready(page);
    expect((await snapshot(page)).posts).toHaveLength(1);
    await expect(page.locator('#open-dialog')).toBeHidden();
  } finally {
    release();
    await f.close();
  }
});

test('Web reset fences active import, transfer, preview and publication I/O before deletion', async ({
  browserName,
}) => {
  const f = await fixture(browserName),
    { page, context, base } = f;
  let releasePut = () => {};
  try {
    await page.goto(base + '/sub/empty');
    await page.evaluate(async (base) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string),
        { registerFullReset } = await import('./browser/reset.js' as string);
      const app = ((window as any).testApp = new BrowserApp());
      registerFullReset(app, (e: any) => {
        (window as any).resetError = String(e);
      });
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
      const password = 'active reset password';
      await app.execute({
        kind: 'publishing',
        command: { action: 'create_key', password, confirmation: password },
      });
      const post = await app.execute({
        kind: 'publishing',
        command: { action: 'create_post', title: 'Active publication' },
      });
      (window as any).resetPost = post.id;
      const draft = await app.execute({
        kind: 'publishing',
        command: { action: 'get_post', id: post.id },
      });
      draft.draft.pages[0].body = '# Active publication';
      const saved = await app.execute({
        kind: 'publishing',
        command: {
          action: 'save_draft',
          id: post.id,
          revision: draft.revision,
          draft: draft.draft,
        },
      });
      (window as any).resetRevision = saved.revision;
      const { id } = await app.execute({ kind: 'creation', command: { action: 'create_draft' } }),
        d = await app.execute({ kind: 'creation', command: { action: 'get_draft', id } }),
        task = await app.execute({
          kind: 'import_start',
          owner: { kind: 'creation', id },
          page: d.draft.root,
          revision: d.revision,
          files: [{ path: ['active.bin'], size: 3 * 1024 * 1024 }],
        });
      const call = app.storage.call.bind(app.storage);
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      (window as any).releaseImport = release;
      app.storage.call = async (v: any) => {
        if (v.op === 'source_write' && v.offset === 1024 * 1024) {
          (window as any).importWaiting = true;
          await gate;
        }
        return call(v);
      };
      (window as any).upload = app
        .upload(
          task.id,
          0,
          new File([new Uint8Array(3 * 1024 * 1024)], 'active.bin'),
          new AbortController().signal,
          () => {},
        )
        .then(
          () => false,
          () => true,
        );
      void app
        .execute({
          kind: 'command',
          command: { type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + 'c'.repeat(40) },
        })
        .catch(() => {});
    }, base);
    await expect.poll(() => page.evaluate(() => (window as any).importWaiting)).toBe(true);
    let putWaiting = false;
    const putGate = new Promise<void>((r) => (releasePut = r));
    await context.route('**/dht/mutable/**', async (route: any) => {
      if (route.request().method() === 'PUT') {
        putWaiting = true;
        await putGate;
        await route.abort().catch(() => {});
      } else await route.fulfill({ status: 404, body: '{}' });
    });
    await page.evaluate(() => {
      const app = (window as any).testApp;
      void app.execute({
        kind: 'publishing',
        command: {
          action: 'publish',
          id: (window as any).resetPost,
          revision: (window as any).resetRevision,
          password: 'active reset password',
        },
      });
      (window as any).preview = app
        .execute({ kind: 'source_preview', uri: 'magnet:?xt=urn:btih:' + 'c'.repeat(40) })
        .catch(() => {});
    });
    await expect
      .poll(async () => {
        const post = await page.evaluate(async () => {
          const app = (window as any).testApp;
          return (await app.snapshot()).publishing.posts.find(
            (p: any) => p.id === (window as any).resetPost,
          );
        });
        if (post?.state === 'Error') throw Error(post.error);
        return putWaiting;
      })
      .toBe(true);
    await expect
      .poll(() => page.evaluate(() => (window as any).testApp.previews.active.size))
      .toBe(1);
    await page.evaluate((base) => {
      (window as any).pendingBody = (window as any).testApp.network
        .request(base + '/pending-json')
        .then(
          () => false,
          () => true,
        );
    }, base);
    await expect
      .poll(() => page.evaluate(() => (window as any).testApp.network.controllers.size))
      .toBe(2);
    expect(await page.evaluate(() => (window as any).testApp.transfers.live.size)).toBeGreaterThan(
      0,
    );
    // Delay deletion after shutdown to inspect the fence and let the old upload resume.
    await page.evaluate(() => {
      const storage = navigator.storage,
        original = storage.getDirectory;
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      // WebKit can collect the StorageManager wrapper and its override during shutdown.
      // Keep the wrapper alive from the page until the test releases the gate.
      (window as any).releaseReset = () => {
        storage.getDirectory = original;
        release();
      };
      storage.getDirectory = async () => {
        (window as any).deleting = true;
        await gate;
        return original.call(storage);
      };
      (window as any).reset = (window as any)._full_reset();
    });
    await expect.poll(() => page.evaluate(() => (window as any).deleting)).toBe(true);
    expect(
      await page.evaluate(async () => {
        const app = (window as any).testApp;
        (window as any).releaseImport();
        return {
          uploadRejected: await (window as any).upload,
          bodyRejected: await (window as any).pendingBody,
          closed: app.storage.closed,
          pending: app.storage.pending.size,
          transfers: app.transfers.live.size,
          network: app.network.controllers.size,
          previews: app.previews.active.size,
          same: app.close() === app.close(),
        };
      }),
    ).toEqual({
      uploadRejected: true,
      bodyRejected: true,
      closed: true,
      pending: 0,
      transfers: 0,
      network: 0,
      previews: 0,
      same: true,
    });
    const navigation = resetNavigation(page);
    await page.evaluate(() => (window as any).releaseReset());
    await navigation;
    await ready(page);
    const state = await snapshot(page);
    expect(state.publishing.has_key).toBe(false);
    expect(state.publishing.posts).toHaveLength(0);
    expect(state.transfers).toHaveLength(0);
    expect(state.posts).toHaveLength(1);
  } finally {
    releasePut();
    await f.close();
  }
});

test('native entry does not expose the browser reset', async ({ page }) => {
  const root = await temporary();
  let app: any;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    await expect(page.locator('#open-button')).toBeEnabled();
    expect(await page.evaluate(() => typeof (window as any)._full_reset)).toBe('undefined');
  } finally {
    await cleanup(root, app);
  }
});

test('An unchanged Web profile opens and polls without rewriting its drafts', async ({
  browserName,
}) => {
  const f = await fixture(browserName);
  try {
    await f.page.goto(f.base + '/sub/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const setup = new BrowserApp();
      let id: string;
      try {
        await setup.storage.call({ op: 'init' });
        await setup.storage.call({
          op: 'save',
          state: {
            version: 2,
            application: null,
            checkpoint: null,
            transfers: {},
            retained: {},
            storage_namespace: 'd'.repeat(32),
          },
        });
      } finally {
        await setup.close();
      }
      const writer = new BrowserApp();
      try {
        await writer.start({ deferBackground: true });
        const draft = await writer.execute({
          kind: 'creation',
          command: { action: 'create_draft' },
        });
        id = draft.id;
        draft.draft.pages[0].body = 'x'.repeat(256 * 1024);
        await writer.execute({
          kind: 'creation',
          command: {
            action: 'save_draft',
            id,
            revision: draft.revision,
            post: true,
            copy_files: true,
            draft: draft.draft,
          },
        });
      } finally {
        await writer.close();
      }
      const reader = new BrowserApp();
      const send = reader.storage.call.bind(reader.storage);
      let writes = 0;
      reader.storage.call = (request: any) => {
        if (request.op === 'save') writes++;
        return send(request);
      };
      try {
        await reader.start({ deferBackground: true });
        const listed = await reader.execute({ kind: 'creation', command: { action: 'list' } });
        const draft = await reader.execute({
          kind: 'creation',
          command: { action: 'get_draft', id },
        });
        await reader.tick();
        const snapshot = await reader.snapshot();
        return {
          writes,
          ready: snapshot.ready,
          listed: listed.drafts.length,
          length: draft.draft.pages[0].body.length,
          warning: snapshot.warning,
        };
      } finally {
        await reader.close();
      }
    });
    expect(result).toEqual({ writes: 0, ready: true, listed: 1, length: 256 * 1024, warning: '' });
  } finally {
    await f.close();
  }
});
