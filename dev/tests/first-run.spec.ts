import { controlNotifications } from './snapshot-fixture.js';
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { browserSite, storageWorkerURL, storageWasmURL } from './browser-site.mjs';
import { readFile, mkdir, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary, startApp, cleanup } from './helpers.mjs';
import { persistentContext } from './browser-profile.mjs';
const ready = async (page: any) => {
  await expect(page.locator('#status')).toHaveText(/^[0-9]+ active$/);
  await expect(page.locator('#open-button')).toBeEnabled();
};
test('native first entry opens once; explicit routes and deletion persist', async ({ page }) => {
  const root = await temporary();
  let app: any;
  try {
    const dir = join(root, 'new');
    app = await startApp(dir, [], { freshStart: true });
    const post = (await app.api()).posts[0];
    await page.goto(app.url);
    await expect(page).toHaveURL(new RegExp('#/posts/' + post.id + '$'));
    await ready(page);
    await expect(page.locator('#post-dialog')).toBeHidden();
    for (const label of ['#post-title', '#post-tree .post-link span']) {
      await expect(page.locator(label)).toHaveText('Resolving post…');
      await expect(page.locator(label)).toHaveCSS('font-style', 'italic');
    }
    await page.goto(app.url);
    await ready(page);
    await expect(page).toHaveURL(/#\/new$/);
    await app.deletePost('followed', post.id);
    await app.stop();
    app = await startApp(dir, [], { freshStart: true });
    expect((await app.api()).posts).toHaveLength(0);
    await page.goto(app.url);
    await ready(page);
    await expect(page).toHaveURL(/#\/new$/);
    await app.stop();
    app = await startApp(join(root, 'explicit'), [], { freshStart: true });
    await page.goto(app.url + '/#/library');
    await ready(page);
    await expect
      .poll(
        async () =>
          JSON.parse(await readFile(join(root, 'explicit', 'state', 'posts.json'), 'utf8'))
            .initial_post ?? null,
      )
      .toBeNull();
    await expect(page).toHaveURL(/#\/library$/);
    await page.goto(app.url);
    await ready(page);
    await expect(page).toHaveURL(/#\/new$/);
  } finally {
    await cleanup(root, app);
  }
});
test('publisher names share the public key, survive write failure and restart, and reset to the built-in name', async ({
  page,
}) => {
  const root = await temporary(),
    dir = join(root, 'app');
  let app: any;
  const registry = join(dir, 'state', 'transfers.json'),
    blocked = join(dir, 'state', 'transfers.tmp');
  try {
    app = await startApp(dir, [], { freshStart: true });
    const initial = (await app.api()).posts[0];
    const key = initial.magnet.match(/urn:btpk:([0-9a-f]{64})/)[1];
    await app.stop();
    const old = JSON.parse(await readFile(registry, 'utf8'));
    delete old.publisher_names;
    await writeFile(registry, JSON.stringify(old));
    app = await startApp(dir, [], { freshStart: true });
    const follow = async (key: string, salt: string) => {
      const uri = 'magnet:?xs=urn:btpk:' + key + '&s=' + salt;
      await app.command({
        type: 'follow_post',
        uri,
        config: { name: 'Post title', mode: 'current_catalog', automatic_limit: null },
      });
      return (await app.api()).posts.find((p) => p.magnet === uri).id;
    };
    const otherKey = key.slice(0, 12) + 'a'.repeat(52);
    const same = await follow(key, '61'),
      other = await follow(otherKey, '61');
    const route = async (id: string) => {
      await page.evaluate((hash) => {
        location.hash = hash;
      }, '#/posts/' + id);
    };
    await page.goto(app.url + '/#/posts/' + initial.id);
    const by = page.locator('#post-reader .reader-publisher'),
      name = page.locator('#publisher-name');
    const toggle = by.locator('.publisher-toggle'),
      label = by.locator('.publisher-label');
    const emoji = 'By ⚓🐘🎺🐘🌳🚂⌛🎂';
    const shortened = 'By f06e8643399c…1e69373e';
    await expect(by).toHaveText('By jlxip');
    await expect(page.locator('#post-reader .reader-dates')).toHaveText('By jlxip');
    await toggle.focus();
    await expect(page.getByRole('tooltip')).toHaveText('Show publisher emojis');
    await expect(toggle).toHaveAttribute('data-action', /^\["smile",/);
    await toggle.press('Enter');
    await expect(by).toHaveText(emoji);
    await expect(toggle).toHaveAttribute('data-action', /^\["key-round",/);
    await expect(toggle).toBeFocused();
    await toggle.press('Space');
    await expect(by).toHaveText(shortened);
    await expect(toggle).toHaveAttribute('data-action', /^\["user-round",/);
    await route(other);
    await expect(by).toHaveText(emoji);
    await toggle.click();
    await expect(by).toHaveText('By f06e8643399c…aaaaaaaa');
    await expect(toggle).toHaveAccessibleName('Show publisher emojis');
    await expect(toggle).toHaveAttribute('data-action', /^\["smile",/);
    await toggle.click();
    await expect(by).toHaveText(emoji);
    await route(same);
    await expect(by).toHaveText(shortened);
    await page.reload();
    await expect(by).toHaveText(shortened);
    await toggle.click();
    await expect(by).toHaveText('By jlxip');
    await label.click();
    await expect(page.locator('#publisher-key')).toHaveValue(key);
    await expect(page.locator('#publisher-key')).toHaveAttribute('readonly', '');
    await name.fill('<b>Local publisher</b>');
    await page.locator('#publisher-dialog [data-close]').click();
    await route(other);
    await expect(by).toHaveText(emoji);
    await label.click();
    await expect(name).toHaveValue('');
    await name.fill('Other draft');
    await page.mouse.click(1, 1);
    await expect(page.locator('#publisher-dialog')).toBeHidden();
    await route(same);
    await expect(by).toHaveText('By jlxip');
    await expect(page.locator('#post-title')).toHaveText('Post title');
    await toggle.click();
    await expect(by).toHaveText(emoji);
    await label.click();
    await expect(name).toHaveValue('<b>Local publisher</b>');
    await mkdir(blocked);
    try {
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.locator('#publisher-error')).toContainText('Cannot save transfer registry');
      await expect(name).toHaveValue('<b>Local publisher</b>');
      expect((await app.api()).publisher_names[key]).toBe('jlxip');
    } finally {
      await rmdir(blocked);
    }
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(by).toHaveText('By <b>Local publisher</b>');
    await expect(by.locator('b')).toHaveCount(0);
    await route(initial.id);
    await expect(by).toHaveText('By <b>Local publisher</b>');
    await route(other);
    await label.click();
    await expect(page.locator('#publisher-key')).toHaveValue(otherKey);
    await name.fill('Other publisher');
    await page.locator('#publisher-save').click();
    await expect(by).toHaveText('By Other publisher');
    await label.click();
    await name.fill('');
    await page.locator('#publisher-save').click();
    await expect(by).toHaveText(emoji);
    await app.deletePost('followed', same);
    await app.stop();
    app = await startApp(dir, [], { freshStart: true });
    const state = await app.api();
    expect(state.posts.some((p) => p.id === same)).toBe(false);
    expect(state.publisher_names[key]).toBe('<b>Local publisher</b>');
    await app.command({ type: 'set_publisher_name', key: key.toUpperCase(), name: '   ' });
    expect((await app.api()).publisher_names[key]).toBe('jlxip');
    expect(JSON.parse(await readFile(registry, 'utf8')).publisher_names).toEqual({});
  } finally {
    await cleanup(root, app);
  }
});
test('native initial navigation never replaces a later user choice, even after returning', async ({
  page,
}) => {
  const root = await temporary();
  let app: any,
    release: () => void = () => {};
  let requested = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    app = await startApp(join(root, 'app'), [], { freshStart: true });
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'take_initial_post') {
        requested = true;
        await gate;
      }
      await route.continue();
    });
    await page.goto(app.url);
    await expect.poll(() => requested).toBe(true);
    await page.evaluate(() => {
      location.hash = '#/library';
    });
    await expect(page).toHaveURL(/#\/library$/);
    await page.evaluate(() => {
      location.hash = '#/new';
    });
    release();
    await expect
      .poll(
        async () =>
          JSON.parse(await readFile(join(root, 'app', 'state', 'posts.json'), 'utf8'))
            .initial_post ?? null,
      )
      .toBeNull();
    await expect(page).toHaveURL(/#\/new$/);
  } finally {
    release();
    await cleanup(root, app);
  }
});
const web = test.extend<{
  installation: {
    base: string;
    storageRequests: Set<string>;
    launch(name: string): Promise<Page>;
  };
}>({
  installation: async ({ browserName }, use) => {
    const storageRequests = new Set<string>();
    const { base, root, localOnly, close } = await browserSite({
      respond(path: string, res: ServerResponse, req: IncomingMessage) {
        if (storageWorkerURL.test(path) || storageWasmURL.test(path)) storageRequests.add(req.url!);
        if (path === '/empty') {
          res.setHeader('Content-Type', 'text/html');
          res.end('<!doctype html><title>Storage fixture</title>');
        }
      },
    });
    let context: BrowserContext | undefined;
    try {
      await use({
        base,
        storageRequests,
        async launch(name) {
          await context?.close();
          context = await persistentContext(browserName, join(root, name));
          await localOnly(context);
          return context.pages()[0] || (await context.newPage());
        },
      });
    } finally {
      await close(context);
    }
  },
});

const snapshot = (p: Page) =>
  p.evaluate(() => window.feedtorrentServices!.execute<any>({ kind: 'snapshot' }));
const storedRow = (p: Page) =>
  p.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('feedtorrent-browser', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('state');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    try {
      return await new Promise<{ value: any } | undefined>((resolve, reject) => {
        const r = db.transaction('state').objectStore('state').openCursor('app');
        r.onsuccess = () => resolve(r.result ? { value: r.result.value } : undefined);
        r.onerror = () => reject(r.error);
      });
    } finally {
      db.close();
    }
  });
const row = async (page: Page) => (await storedRow(page))?.value;

web(
  'Web first run saves the initial post once and recovers from failed commits',
  async ({ installation }) => {
    const { base, storageRequests, launch } = installation;
    let page = await launch('fresh');
    await page.goto(base);
    await ready(page);
    const revision = createHash('sha256')
      .update(await readFile('dist/browser/browser/worker.js'))
      .update(await readFile('dist/browser/browser/feedtorrent.wasm'))
      .digest('hex');
    expect(storageRequests).toEqual(
      new Set(['/browser/worker.js?v=' + revision, '/browser/feedtorrent.wasm?v=' + revision]),
    );
    let state = await snapshot(page);
    expect(state.posts).toHaveLength(1);
    const id = state.posts[0].id;
    await expect(page).toHaveURL(new RegExp('#/posts/' + id + '$'));
    expect((await row(page)).initial_post).toBeNull();
    expect(state.posts[0].automatic_limit).toBe(8 * 1024 * 1024);
    expect(state.posts[0].mode).toBe('current_catalog');
    const publisher = page.locator('#post-reader .reader-publisher');
    const toggle = publisher.locator('.publisher-toggle'),
      label = publisher.locator('.publisher-label');
    const key = state.posts[0].magnet.match(/urn:btpk:([0-9a-f]{64})/)[1];
    await expect(publisher).toHaveText('By jlxip');
    await page.context().route(storageWorkerURL, async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(
        "case 'save':",
        "case 'save':if(v.state.application?.includes('Publisher write failure'))throw new DOMException('Injected publisher quota','QuotaExceededError');",
      );
      await route.fulfill({ response, body });
    });
    await page.reload();
    await ready(page);
    await label.click();
    await page.locator('#publisher-name').fill('Publisher write failure');
    await page.locator('#publisher-save').click();
    await expect(page.locator('#publisher-error')).toContainText('Not enough browser storage');
    await expect(page.locator('#publisher-name')).toHaveValue('Publisher write failure');
    expect((await snapshot(page)).publisher_names[key]).toBe('jlxip');
    expect(JSON.parse((await row(page)).application).publisher_names[key]).toBeUndefined();
    const longName = '界'.repeat(256);
    await page.setViewportSize({ width: 320, height: 740 });
    await page.locator('#publisher-name').fill(longName);
    await page.locator('#publisher-save').click();
    await expect(publisher).toHaveText('By ' + longName);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.reload();
    await ready(page);
    expect((await snapshot(page)).posts).toHaveLength(1);
    await expect(publisher).toHaveText('By ' + longName);
    await toggle.focus();
    await expect(page.getByRole('tooltip')).toHaveText('Show publisher emojis');
    await expect(toggle).toHaveAttribute('data-action', /^\["smile",/);
    await toggle.press('Enter');
    await expect(publisher).toHaveText('By ⚓🐘🎺🐘🌳🚂⌛🎂');
    await expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    ).toBe(true);
    await page.reload();
    await ready(page);
    await expect(publisher).toHaveText('By ⚓🐘🎺🐘🌳🚂⌛🎂');
    await expect(toggle).toHaveAttribute('data-action', /^\["key-round",/);
    await page.evaluate(() => {
      const { getItem, setItem } = Storage.prototype;
      Storage.prototype.getItem = function (key) {
        if (key === 'publisherViews') throw new DOMException('Unavailable', 'SecurityError');
        return getItem.call(this, key);
      };
      Storage.prototype.setItem = function (key, value) {
        if (key === 'publisherViews') throw new DOMException('Unavailable', 'SecurityError');
        setItem.call(this, key, value);
      };
    });
    // Force a redraw between losing storage access and the next keyboard action.
    await page.evaluate(() => window.dispatchEvent(new HashChangeEvent('hashchange')));
    expect(await publisher.textContent()).toBe('By ⚓🐘🎺🐘🌳🚂⌛🎂');
    await toggle.press('Enter');
    await expect(publisher).toHaveText('By f06e8643399c…1e69373e');
    await expect(toggle).toHaveAttribute('data-action', /^\["user-round",/);
    await expect(toggle).toBeFocused();
    await page.evaluate(() => {
      location.hash = '#/new';
    });
    await expect(publisher).toBeHidden();
    await page.evaluate((id: string) => {
      location.hash = '#/posts/' + id;
    }, id);
    await expect(publisher).toHaveText('By f06e8643399c…1e69373e');
    await label.click();
    await page.locator('#publisher-name').fill('');
    await page.locator('#publisher-save').click();
    await expect(publisher).toHaveText('By jlxip');
    await page.goto(base);
    await ready(page);
    await expect(page).toHaveURL(/#\/new$/);
    await page.evaluate(async (id: string) => {
      const s = window.feedtorrentServices!,
        target = { kind: 'post', post_kind: 'followed', id };
      const preview = await s.execute<any>({
        kind: 'command',
        command: { type: 'preview_removal', target },
      });
      await s.execute({
        kind: 'command',
        command: { type: 'delete_post', post_kind: 'followed', id, revision: preview.revision },
      });
    }, id);
    await page.reload();
    await ready(page);
    expect((await snapshot(page)).posts).toHaveLength(0);
    await expect(page).toHaveURL(/#\/new$/);
    // An initial commit failure leaves no app row; a reload can initialize normally.
    page = await launch('quota');
    await page.context().route(storageWorkerURL, async (route: any) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        body: (await response.text()).replace(
          "case 'save':",
          "case 'save':throw new DOMException('Injected quota','QuotaExceededError');",
        ),
      });
    });
    await page.goto(base);
    await expect(page.locator('#status')).toHaveText('Unavailable');
    expect(await storedRow(page)).toBeUndefined();
    await page.context().unroute(storageWorkerURL);
    await page.reload();
    await ready(page);
    await expect(page).toHaveURL(new RegExp('#/posts/' + id + '$'));
  },
);

// An existing falsy row, including a stored undefined, is not an absent installation.
for (const value of [null, undefined, 0, false, ''])
  web(
    `Web first run preserves a corrupt app row containing ${JSON.stringify(value)}`,
    async ({ installation }) => {
      const { base, launch } = installation;
      const page = await launch('corrupt');
      await page.goto(base + '/empty');
      await page.evaluate(async (value) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const r = indexedDB.open('feedtorrent-browser', 1);
          r.onupgradeneeded = () => r.result.createObjectStore('state');
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        try {
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction('state', 'readwrite');
            tx.objectStore('state').put(value, 'app');
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
          });
        } finally {
          db.close();
        }
      }, value);
      await page.goto(base);
      await expect(page.locator('#status')).toHaveText('Unavailable');
      const stored = await storedRow(page);
      expect(stored).toBeDefined();
      expect(stored?.value).toBe(value);
    },
  );

web('Web first run respects early navigation', async ({ installation }) => {
  const { base, launch } = installation;
  // Capture route intent before the browser adapter finishes its async startup.
  const page = await launch('navigation');
  let release: () => void = () => {},
    requested = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.context().route(storageWasmURL, async (route: any) => {
    requested = true;
    await gate;
    await route.continue();
  });
  try {
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => requested).toBe(true);
    await page.evaluate(() => (location.hash = '#/library'));
    await page.evaluate(() => (location.hash = '#/new'));
    release();
    await ready(page);
    await expect.poll(async () => (await row(page)).initial_post).toBeNull();
    await expect(page).toHaveURL(/#\/new$/);
  } finally {
    release();
  }
});

web('Web first run respects an explicit route', async ({ installation }) => {
  const { base, launch } = installation;
  const page = await launch('explicit');
  await page.goto(base + '/#/library');
  await ready(page);
  await expect.poll(async () => (await row(page)).initial_post).toBeNull();
  await expect(page).toHaveURL(/#\/library$/);
  await page.goto(base);
  await ready(page);
  await expect(page).toHaveURL(/#\/new$/);
});

test('a confirmed publisher rename closes its editor after a failed refresh', async ({ page }) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'fresh'), [], { freshStart: true });
    const post = (await app.api()).posts[0];
    const notify = await controlNotifications(page);
    await page.goto(app.url + '/#/posts/' + post.id);
    const label = page.locator('#post-reader .publisher-label');
    await label.click();
    const key = await page.locator('#publisher-key').inputValue();
    await page.locator('#publisher-name').fill('Edited here');
    await page.route('**/api/snapshot', (route) =>
      route.fulfill({ status: 503, json: { error: 'No publisher snapshot' } }),
    );
    await page.locator('#publisher-save').click();
    await expect(page.locator('#publisher-dialog')).toBeHidden();
    const current = await app.api();
    expect(current.publisher_names[key]).toBe('Edited here');
    await notify(current);
    await expect(label).toContainText('Edited here');
  } finally {
    await cleanup(root, app);
  }
});
