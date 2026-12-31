import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { browserSite } from './browser-site.mjs';
import { persistentContext } from './browser-profile.mjs';
import { temporary, startApp, cleanup } from './helpers.mjs';
const id = '9'.repeat(40),
  other = '8'.repeat(40);
const magnet =
  'magnet:?xt=urn:btih:' +
  id +
  '&dn=Wrong+name&tr=https%3A%2F%2Ftracker.invalid%2Fa%3Fx%3D1%26y%3D2';
const post =
  'magnet:?xs=urn:btpk:f06e8643399cde68d059352ac559afbe7804d60957160386f2a7f1071e69373e&s=0102';
async function fixture(page: any, freshStart = false) {
  const root = await temporary(),
    app = await startApp(join(root, 'app'), [], { freshStart });
  const snapshot = await app.api();
  const mutations: any[] = [],
    previews: string[] = [],
    cancels: string[] = [];
  let title = 'Real <b> title & +',
    gate: Promise<void> | null = null;
  await page.addInitScript(() => {
    class Events extends EventTarget {
      onerror: any = null;
    }
    (window as any).EventSource = Events;
  });
  await page.route('**/api/snapshot', (r) => r.fulfill({ json: snapshot }));
  await page.route('**/api/source-preview*', async (r) => {
    if (r.request().method() === 'DELETE') {
      cancels.push(r.request().url());
      await r.fulfill({ status: 204 });
      return;
    }
    previews.push(r.request().postDataJSON().uri);
    if (gate) await gate;
    try {
      await r.fulfill({ json: { title } });
    } catch {}
  });
  await page.route('**/api/source-preview/*', async (r) => {
    cancels.push(r.request().url());
    await r.fulfill({ status: 204 });
  });
  await page.route('**/api/commands', async (r) => {
    const c = r.request().postDataJSON();
    if (
      ['add_magnet', 'follow_post', 'configure_post', 'set_pin', 'resume', 'pause'].includes(c.type)
    ) {
      mutations.push(c);
      await r.fulfill({ json: { ok: true } });
    } else await r.continue();
  });
  return {
    root,
    app,
    snapshot,
    mutations,
    previews,
    cancels,
    setTitle: (s: string) => (title = s),
    gate: (p: Promise<void> | null) => (gate = p),
    ready: () => expect(page.locator('#open-button')).toBeEnabled(),
  };
}
test('URL preserves the magnet, previews text safely, reloads and cancels without adding', async ({
  page,
}, info) => {
  const x = await fixture(page);
  try {
    const url = x.app.url + '/#/open?magnet=' + encodeURIComponent(magnet);
    await page.goto(url);
    await expect(page.locator('#open-dialog')).toBeVisible();
    await expect(page.locator('#magnet')).toHaveValue(magnet);
    await expect(page.locator('#magnet-preview')).toHaveText('Real <b> title & +');
    await expect(page.locator('#magnet-preview b')).toHaveCount(0);
    expect(x.mutations).toEqual([]);
    await page.reload();
    await expect(page.locator('#open-dialog')).toBeVisible();
    await expect(page.locator('#magnet-preview')).toHaveText('Real <b> title & +');
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 760 });
      expect(
        await page.locator('#open-dialog').evaluate((e) => e.scrollWidth <= e.clientWidth),
      ).toBe(true);
      await page.screenshot({ path: info.outputPath('preview-' + width + '.png') });
    }
    await page.locator('#open-dialog [data-close]').click();
    await expect(page).toHaveURL(/#\/new$/);
    expect(x.mutations).toEqual([]);
    expect(x.previews.every((u) => u === magnet)).toBe(true);
  } finally {
    await cleanup(x.root, x.app);
  }
});
test('new URL confirms once and replaces history; existing destinations do not add', async ({
  page,
}) => {
  const x = await fixture(page);
  try {
    await page.goto(x.app.url + '/#/library');
    await x.ready();
    await page.goto(x.app.url + '/#/open?magnet=' + encodeURIComponent(magnet));
    await expect(page.locator('#open-dialog')).toBeVisible();
    await page.locator('#magnet-form button[type=submit]').click();
    await expect(page).toHaveURL(new RegExp('#/library/' + id + '$'));
    expect(x.mutations).toEqual([{ type: 'add_magnet', uri: magnet }]);
    await page.goBack();
    await expect(page).toHaveURL(/#\/library$/);
    x.snapshot.transfers.push({
      id,
      name: 'Existing',
      state: 'Paused',
      active: false,
      progress: 0,
      total: 1,
      verified: 0,
      files: [],
      pinned: false,
      error: '',
      warning: '',
      down: 0,
      up: 0,
      peers: 0,
      kind: 'torrent',
      post: null,
      held: false,
      approval_size: null,
      save_path: '',
      protected_by: [],
      used_by: [],
    });
    const before = JSON.stringify(x.snapshot.transfers);
    await page.goto(x.app.url + '/#/open?magnet=' + encodeURIComponent(magnet));
    await expect(page).toHaveURL(new RegExp('#/library/' + id + '$'));
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    expect(JSON.stringify(x.snapshot.transfers)).toBe(before);
    expect(x.mutations).toHaveLength(1);
  } finally {
    await cleanup(x.root, x.app);
  }
});
for (const action of ['Next', 'Download once']) {
  test('reader keeps the original target of a press on ' + action, async ({ page }) => {
    const x = await fixture(page);
    try {
      const targets: string[] = [];
      let current = id;
      await page.route('**/api/post-read', async (route) => {
        const c = route.request().postDataJSON();
        if (c.refresh) current = other;
        if (c.approved) targets.push(c.approved);
        if (c.type === 'load')
          return route.fulfill({
            json: {
              phase: action === 'Next' ? 'ready' : 'approval',
              id: current,
              name: current === id ? 'First' : 'Second',
              total: 999,
              limit: 10,
            },
          });
        const { offset } = c.query;
        if (offset) targets.push(c.id);
        const entries = Array.from({ length: offset ? 1 : 100 }, (_, i) => ({
          kind: 'file',
          name: 'row-' + (i + offset),
          index: i + offset,
          length: 3,
        }));
        return route.fulfill({ json: { id: c.id, kind: 'catalog', offset, count: 101, entries } });
      });
      await page.goto(x.app.url + '/#/read?magnet=' + encodeURIComponent(post));
      const reader = page.locator('#post-reading-view');
      const control = reader.getByRole('button', { name: action, exact: true });
      await control.hover();
      await page.mouse.down();
      await reader.getByRole('button', { name: 'Refresh', exact: true }).dispatchEvent('click');
      await expect(page.locator('#post-reading-heading')).toHaveText('Second');
      await expect(control).toBeEnabled();
      await control.hover();
      await page.mouse.up();
      await expect(reader.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled();
      expect(targets).toEqual([]);
      await control.click();
      await expect.poll(() => targets).toEqual([other]);
    } finally {
      await cleanup(x.root, x.app);
    }
  });
}

test('a failed child load cannot repeat a consumed parent approval', async ({ page }) => {
  const x = await fixture(page);
  try {
    let approvals = 0,
      children = 0;
    await page.route('**/api/post-read', async (route) => {
      const c = route.request().postDataJSON();
      if (c.approved) approvals++;
      if (c.source.kind === 'entry') {
        children++;
        return route.fulfill({ status: 503, json: { error: 'Child unavailable' } });
      }
      return route.fulfill({
        json: {
          phase: approvals ? 'ready' : 'approval',
          id,
          name: 'Parent',
          total: 999,
          limit: 10,
        },
      });
    });
    await page.goto(x.app.url + '/#/read?magnet=' + encodeURIComponent(post) + '&page=' + other);
    const reader = page.locator('#post-reading');
    const once = reader.getByRole('button', { name: 'Download once', exact: true });
    await once.click();
    await expect(reader).toContainText('Child unavailable');
    await expect(once).toBeHidden();
    await reader.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(reader).toContainText('Child unavailable');
    expect(children).toBe(2);
    expect(approvals).toBe(1);
  } finally {
    await cleanup(x.root, x.app);
  }
});

test('post URL opens the reader and Follow still requires explicit confirmation', async ({
  page,
}) => {
  const x = await fixture(page);
  let release = () => {};
  try {
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let loads = 0;
    await page.route('**/api/post-read', async (route) => {
      loads++;
      await blocked;
      await route
        .fulfill({
          json: { phase: 'approval', id, name: 'Real <b> title & +', total: 100, limit: 10 },
        })
        .catch(() => {});
    });
    const url = x.app.url + '/#/open?magnet=' + encodeURIComponent(post);
    await page.goto(url);
    await expect(page.locator('#post-reading')).toBeVisible();
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    expect(x.mutations).toEqual([]);
    const follow = page
      .locator('#post-reading')
      .getByRole('button', { name: 'Follow', exact: true });
    await expect.poll(() => loads).toBe(1);
    await follow.click();
    await expect(page.locator('#post-preview')).toHaveText('Loading title…');
    expect(x.previews).toEqual([]);
    release();
    await expect(page.locator('#post-preview')).toHaveText('Real <b> title & +');
    expect(x.previews).toEqual([]);
    expect(loads).toBe(1);
    await expect(page.locator('#post-name')).toHaveValue('');
    await page.locator('#post-name').fill('Local name');
    await page.locator('#post-dialog [data-close]').click();
    await expect(page).toHaveURL(/#\/read\?magnet=/);
    expect(x.mutations).toEqual([]);
    await follow.click();
    await expect(page.locator('#post-name')).toHaveValue('Local name');
    await page.locator('#post-submit').click();
    await expect(page).toHaveURL(/#\/posts\/[a-f0-9]{40}$/);
    expect(x.mutations).toHaveLength(1);
    expect(x.mutations[0]).toMatchObject({ type: 'follow_post', config: { name: 'Local name' } });
  } finally {
    release();
    await cleanup(x.root, x.app);
  }
});
test('leaving the temporary reader cancels resolution and discards a late catalog', async ({
  page,
}) => {
  const x = await fixture(page);
  let release = () => {};
  try {
    let started = () => {};
    const seen = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let queries = 0;
    await page.route('**/api/post-read', async (route) => {
      const request = route.request().postDataJSON();
      if (request.type === 'load') {
        started();
        await blocked;
      } else queries++;
      await route
        .fulfill({ json: { phase: 'ready', id, name: 'Late catalog', total: 10 } })
        .catch(() => {});
    });
    await page.goto(x.app.url + '/#/open?magnet=' + encodeURIComponent(post));
    await seen;
    const heading = page.locator('#post-reading-heading');
    await expect(heading).toHaveText('Resolving post…');
    await expect(heading).toHaveCSS('font-style', 'italic');
    await page.locator('#transfers-nav').click();
    await expect(page).toHaveURL(/#\/library$/);
    await expect.poll(() => x.cancels.length).toBe(1);
    release();
    await expect(page.locator('#post-reading')).toBeHidden();
    expect(x.mutations).toEqual([]);
    expect(queries).toBe(0);
  } finally {
    release();
    await cleanup(x.root, x.app);
  }
});
test('manual editing cancels stale previews; confirmation never waits for a title', async ({
  page,
}) => {
  const x = await fixture(page);
  let release = () => {};
  try {
    await page.goto(x.app.url);
    await x.ready();
    await page.locator('#open-button').click();
    await page.locator('#magnet').fill(magnet);
    await expect(page.locator('#magnet-preview')).toHaveText('Real <b> title & +');
    x.gate(new Promise<void>((r) => (release = r)));
    await page.locator('#magnet').fill('magnet:?xt=urn:btih:' + other);
    await expect(page.locator('#magnet-preview')).toHaveText('Loading title…');
    await page.locator('#magnet').fill(magnet);
    x.gate(null);
    x.setTitle('Newest title');
    await expect(page.locator('#magnet-preview')).toHaveText('Newest title');
    release();
    await expect(page.locator('#magnet-preview')).toHaveText('Newest title');
    expect(x.cancels.length).toBeGreaterThan(0);
    x.gate(new Promise<void>((r) => (release = r)));
    await page.locator('#magnet').fill('magnet:?xt=urn:btih:' + other);
    await expect(page.locator('#magnet-preview')).toHaveText('Loading title…');
    await page.locator('#magnet-form button[type=submit]').click();
    await expect(page.locator('#open-dialog')).toBeHidden();
    expect(x.mutations).toHaveLength(1);
    release();
  } finally {
    release();
    await cleanup(x.root, x.app);
  }
});
test('invalid URLs and navigation during inspection never add or reopen a dialog', async ({
  page,
}) => {
  const x = await fixture(page);
  let release = () => {};
  try {
    await page.goto(x.app.url + '/#/open?magnet=bad');
    await expect(page.locator('#notice')).toContainText('Invalid magnet URL');
    await expect(page).toHaveURL(/#\/new$/);
    expect(x.mutations).toEqual([]);
    const gate = new Promise<void>((r) => (release = r));
    await page.route('**/api/commands', async (r) => {
      if (r.request().postDataJSON().type === 'inspect_source') await gate;
      await r.continue();
    });
    await page.goto(x.app.url + '/#/open?magnet=' + encodeURIComponent(magnet));
    await x.ready();
    await page.evaluate(() => (location.hash = '#/library'));
    release();
    await expect(page).toHaveURL(/#\/library$/);
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    expect(x.mutations).toEqual([]);
  } finally {
    release();
    await cleanup(x.root, x.app);
  }
});

test('native magnet URL takes priority over the first-run destination', async ({ page }) => {
  const x = await fixture(page, true);
  try {
    await page.goto(x.app.url + '/#/open?magnet=' + encodeURIComponent(magnet));
    await expect(page.locator('#open-dialog')).toBeVisible();
    await expect(page.locator('#magnet-preview')).toHaveText('Real <b> title & +');
    await expect(page).toHaveURL(new RegExp('#/open\\?magnet='));
    expect(x.mutations).toEqual([]);
    await page.locator('#open-dialog [data-close]').click();
    await expect(page).toHaveURL(/#\/new$/);
  } finally {
    await cleanup(x.root, x.app);
  }
});
test('Web magnet URL under a subdirectory respects first run and leaves the new source unadded', async ({
  browserName,
}, info) => {
  const { base, root, localOnly, close } = await browserSite({ prefix: '/sub/' });
  let context: any;
  try {
    context = await persistentContext(browserName, join(root, 'profile'));
    await localOnly(context);
    // Network metadata resolution is covered separately against real peers in browser.mjs.
    await context.addInitScript((expected: string) => {
      Object.defineProperty(window, 'feedtorrentServices', {
        configurable: true,
        set(services) {
          const execute = services.execute.bind(services);
          services.execute = async (operation: any, signal?: AbortSignal) => {
            if (operation.kind !== 'source_preview') return execute(operation, signal);
            signal?.throwIfAborted();
            return { title: operation.uri === expected ? 'Web title & +' : null };
          };
          Object.defineProperty(window, 'feedtorrentServices', {
            value: services,
            writable: true,
            configurable: true,
          });
        },
      });
    }, magnet);
    const page = context.pages()[0];
    await page.goto(base + '/sub/#/open?magnet=' + encodeURIComponent(magnet));
    await expect(page.locator('#open-dialog')).toBeVisible();
    await expect(page.locator('#magnet')).toHaveValue(magnet);
    await expect(page.locator('#magnet-preview')).toHaveText('Web title & +');
    const snapshot = () =>
      page.evaluate(() => window.feedtorrentServices!.execute<any>({ kind: 'snapshot' }));
    const before = await snapshot();
    expect(before.posts).toHaveLength(1);
    expect(before.transfers).toHaveLength(0);
    await page.setViewportSize({ width: 320, height: 760 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(page.locator('#sidebar')).toHaveAttribute('aria-hidden', 'true');
    await page.screenshot({
      path: info.outputPath('web-preview-dark-320.png'),
      animations: 'disabled',
    });
    await page.locator('#open-dialog [data-close]').click();
    await expect(page).toHaveURL(/\/sub\/#\/new$/);
    const after = await snapshot();
    expect(after.posts.map((p: any) => p.id)).toEqual(before.posts.map((p: any) => p.id));
    expect(after.transfers).toHaveLength(0);
    await page.reload();
    await expect(page.locator('#open-button')).toBeEnabled();
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await expect(page).toHaveURL(/#\/new$/);
  } finally {
    await close(context);
  }
});
