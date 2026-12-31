import { draftBackup } from './creation-fixture.js';
import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { snapshotAuthor } from './author-fixture.mjs';
import { createHash } from 'node:crypto';
import bencode from 'bencode';
import { cleanup, startApp, temporary } from './helpers.mjs';

const hash = (n: number) => n.toString(16).padStart(40, '0');
async function followed(page) {
  const root = await temporary(),
    app = await startApp(join(root, 'app')),
    snapshot = await app.api();
  const catalog = (n: number, name: string, count = 1) => ({
    id: hash(n),
    name,
    total: 100,
    ready: true,
    state: 'Seeding',
    error: '',
    previous: n === 1 ? hash(9) : null,
    archive: n === 1 ? hash(8) : null,
    foreign_post: null,
    count,
    indexed: count,
  });
  const f = {
    id: hash(100),
    name: 'Field notes',
    local_name: 'Field notes',
    magnet: 'magnet:?xs=urn:btpk:' + 'b'.repeat(64),
    mode: 'current_catalog',
    automatic_limit: 8388608,
    sequence: '42',
    head: hash(1),
    available: hash(1),
    state: 'Following',
    error: '',
    update_peers: 12,
    last_checked_ms: 0,
    mirror_status: '',
    catalogs: [
      catalog(1, 'Home', 105),
      catalog(2, 'Updated'),
      catalog(3, 'Wiring notes'),
      catalog(8, 'Archive'),
      catalog(9, 'Previous'),
    ],
  };
  snapshot.posts = [f];
  snapshot.transfers = [
    {
      id: hash(3),
      name: 'Wiring notes',
      state: 'Seeding',
      active: true,
      progress: 1,
      verified: 12,
      total: 12,
      down: 0,
      up: 0,
      peers: 0,
      held: false,
      approval_size: null,
      files: [],
      save_path: '/Downloads',
      kind: 'catalog',
      post: f.id,
      error: '',
      warning: '',
    },
  ];
  const entries = Array.from({ length: 105 }, (_, index) => ({
    index,
    source_name: `file-${index}.txt`,
    name: `file-${index}.txt`,
    length: 12,
    kind: 'file',
    infohash: null,
    total: null,
    state: 'Available',
    error: '',
    post_magnet: null,
    files: [],
  }));
  Object.assign(entries[0], {
    source_name: 'wiring.torrent',
    name: 'Wiring notes',
    kind: 'catalog',
    infohash: hash(3),
  });
  Object.assign(entries[1], {
    source_name: 'models.torrent',
    name: 'Readable model name',
    kind: 'torrent',
    infohash: hash(4),
    total: 4096,
  });
  const text = (s: string) => ({
    kind: 'document',
    children: [{ kind: 'p', children: [{ kind: 'text', text: s, children: [] }] }],
  });
  const body = {
    kind: 'document',
    children: [
      { kind: 'h1', children: [{ kind: 'text', text: 'Workshop notes', children: [] }] },
      {
        kind: 'p',
        children: [
          {
            kind: 'link',
            target: 'models.torrent',
            children: [{ kind: 'text', text: 'Get models', children: [] }],
          },
          { kind: 'text', text: ' · ', children: [] },
          {
            kind: 'link',
            target: 'file-104.txt',
            children: [{ kind: 'text', text: 'Last file', children: [] }],
          },
        ],
      },
    ],
  };
  const commands: any[] = [];
  await page.addInitScript(() => {
    class Events extends EventTarget {
      onerror: any = null;
      constructor() {
        super();
        (window as any).__readerEvents = this;
      }
    }
    (window as any).EventSource = Events;
  });
  // Both SSE and GET assign a new serial when they capture the view.
  let serial = snapshot.snapshot_serial;
  const observe = () => ({ ...snapshot, snapshot_serial: ++serial });
  await page.route('**/api/snapshot', (r) => r.fulfill({ json: observe() }));
  await page.route('**/api/commands', async (route) => {
    const c = route.request().postDataJSON();
    if (c.type === 'read_peers') {
      await route.fulfill({ json: { id: c.id, peers: [] } });
      return;
    }
    commands.push(c);
    if (c.type === 'read_content') {
      await route.fulfill({
        json: {
          id: c.id,
          name: c.id === hash(3) ? 'Wiring notes' : 'Readable model name',
          total: 4096,
          source_index: c.id === hash(4) ? 1 : 0,
          kind: c.id === hash(3) ? 'catalog' : 'torrent',
          files: [],
          entries:
            c.id === hash(3)
              ? [{ ...entries[2], index: 0, name: 'child.txt', source_name: 'child.txt' }]
              : [],
          count: c.id === hash(3) ? 1 : 0,
          offset: 0,
          body: c.id === hash(3) ? text('Child page') : null,
          body_state: c.id === hash(3) ? 'ready' : 'absent',
          body_error: '',
          error: '',
        },
      });
    } else if (c.type === 'catalog_page') {
      const data =
        c.catalog === hash(1)
          ? entries
          : [
              {
                ...entries[2],
                index: 0,
                name: c.catalog === hash(2) ? 'new.txt' : 'child.txt',
                source_name: 'child.txt',
              },
            ];
      await route.fulfill({
        json: {
          catalog: f.catalogs.find((x) => x.id === c.catalog),
          entries: data.slice(c.offset, c.offset + 100),
          offset: c.offset,
          total: data.length,
        },
      });
    } else if (c.type === 'read_catalog_body')
      await route.fulfill({
        json: {
          body:
            c.catalog === hash(1) ? body : text(c.catalog === hash(3) ? 'Child page' : 'New text'),
        },
      });
    else {
      if (c.type === 'download_entry')
        snapshot.transfers.push({
          id: hash(4),
          name: 'Readable model name',
          state: 'Downloading',
          active: true,
          progress: 0.2,
          verified: 0,
          total: 4096,
          down: 0,
          up: 0,
          peers: 0,
          held: false,
          approval_size: null,
          files: [],
          save_path: '/Downloads',
          kind: '',
          post: null,
          error: '',
          warning: '',
        });
      await route.fulfill({ json: { ok: true } });
    }
  });
  return {
    root,
    app,
    snapshot,
    observe,
    f,
    entries,
    commands,
    publish: () =>
      page.evaluate(
        (s) =>
          (window as any).__readerEvents.dispatchEvent(
            new MessageEvent('snapshot', { data: JSON.stringify(s) }),
          ),
        observe(),
      ),
  };
}

test('linked torrents and nested catalogs are distinct from included and unidentified files', async ({
  page,
}, info) => {
  const x = await followed(page);
  try {
    x.f.catalogs[0].total = 80 * 1024;
    Object.assign(x.entries[1], { name: 'disk.my98', total: 1024 ** 3 });
    Object.assign(x.entries[3], { name: 'ordinary.torrent', source_name: 'ordinary.torrent' });
    Object.assign(x.entries[4], {
      name: 'unknown.torrent',
      source_name: 'unknown.torrent',
      kind: 'pending',
    });
    Object.assign(x.entries[5], {
      name: 'Other post',
      kind: 'external_post',
      post_magnet: 'magnet:?xs=urn:btpk:' + 'c'.repeat(64),
    });
    await page.goto(x.app.url + '/#/posts/' + x.f.id);
    const reader = page.locator('#post-reader'),
      row = (index: number) => reader.locator(`[data-entry="${index}"]`),
      help = row(1).getByRole('button', { name: 'Linked torrent', exact: true }),
      tip = page.locator('#action-tooltip');
    await expect(reader.getByRole('button', { name: 'Linked torrent', exact: true })).toHaveCount(
      2,
    );
    await expect(row(1)).toContainText('1.0 GiB');
    await expect(help).toHaveText('');
    for (const i of [2, 3, 4, 5])
      await expect(row(i).getByRole('button', { name: 'Linked torrent', exact: true })).toHaveCount(
        0,
      );
    await expect(row(5).getByRole('link', { name: 'Other post', exact: true })).toBeVisible();
    await help.hover();
    await expect(tip).toBeVisible();
    await expect(tip).toHaveText('Linked torrent');
    await help.focus();
    await expect(help).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(tip).toBeHidden();
    await expect(help).toBeFocused();
    const before = x.commands.filter((c) =>
      ['download_entry', 'add_torrent', 'reveal_entry'].includes(c.type),
    );
    await help.click();
    await expect(tip).toBeVisible();
    await expect(page).toHaveURL(new RegExp('#/posts/' + x.f.id + '$'));
    // WebKit does not focus buttons on mouse click; establish keyboard focus before the snapshot.
    await help.focus();
    await expect(help).toBeFocused();
    await page.evaluate(() => {
      (window as any).__linkedIcon = document.getElementById('post-linked-1');
    });
    await x.publish();
    expect(await help.evaluate((e) => e === (window as any).__linkedIcon)).toBe(true);
    await expect(help).toBeFocused();
    await expect(tip).toBeVisible();
    expect(
      x.commands.filter((c) => ['download_entry', 'add_torrent', 'reveal_entry'].includes(c.type)),
    ).toEqual(before);
    await page.locator('#post-title').click();
    await expect(tip).toBeHidden();
    for (const width of [1280, 320])
      for (const theme of ['light', 'dark'] as const) {
        await page.setViewportSize({ width, height: 740 });
        await page.emulateMedia({ colorScheme: theme });
        await expect
          .poll(() => page.locator('html').evaluate((e) => e.classList.contains('dark')))
          .toBe(theme === 'dark');
        await help.click();
        await expect(tip).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        const boxes = await row(1)
          .locator('.reader-icon>button,.reader-name,.reader-size,.reader-action')
          .evaluateAll((nodes) =>
            nodes.map((e) => {
              const r = e.getBoundingClientRect();
              return { x: r.x, y: r.y, right: r.right, bottom: r.bottom };
            }),
          );
        for (let i = 0; i < boxes.length; i++) {
          const a = boxes[i];
          expect(a.x).toBeGreaterThanOrEqual(0);
          expect(a.right).toBeLessThanOrEqual(width);
          for (const b of boxes.slice(i + 1))
            expect(a.right <= b.x || b.right <= a.x || a.bottom <= b.y || b.bottom <= a.y).toBe(
              true,
            );
        }
        await page.screenshot({
          path: info.outputPath(`linked-torrent-${width}-${theme}.png`),
          animations: 'disabled',
        });
      }
    await row(0).getByRole('link', { name: 'Wiring notes', exact: true }).click();
    await expect(reader.locator('.reader-body')).toContainText('Child page');
    await expect(tip).toBeHidden();
    await expect(reader.getByRole('button', { name: 'Linked torrent', exact: true })).toHaveCount(
      0,
    );
    await page.goBack();
    await expect(reader.getByRole('button', { name: 'Linked torrent', exact: true })).toHaveCount(
      2,
    );
    x.f.catalogs.find((c) => c.id === hash(9))!.state = 'Not downloaded';
    await x.publish();
    await page.evaluate(
      (route) => {
        location.hash = route;
      },
      '#/posts/' + x.f.id + '/' + hash(9),
    );
    await expect(reader.locator('.reader-body')).toContainText('New text');
    await expect(reader.getByRole('button', { name: 'Linked torrent', exact: true })).toHaveCount(
      0,
    );
    await expect(reader.locator('.content-totals [role=status]')).toHaveText('Not downloaded');
    await expect(page.locator('#post-approve')).toBeHidden();
  } finally {
    await cleanup(x.root, x.app);
  }
});

async function postClipboard(page) {
  await page.addInitScript(() => {
    const state: any = { values: [], mode: 'ok' };
    (window as any).__postClipboard = state;
    state.clipboard = {
      writeText: async (value: string) => {
        state.values.push(value);
        if (state.mode === 'reject') throw Error('Permission denied');
        if (state.mode === 'pending')
          await new Promise<void>((resolve, reject) => {
            state.resolve = resolve;
            state.reject = reject;
          });
      },
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: state.clipboard });
  });
}

test('followed post magnet stays exact across pages, history, nested content and offline reading', async ({
  page,
  context,
}, info) => {
  const x = await followed(page);
  await postClipboard(page);
  try {
    x.f.magnet += '&dn=Field%20notes';
    const second = {
      ...x.f,
      id: hash(101),
      name: 'Resolving post',
      magnet: 'magnet:?xs=urn:btpk:' + 'c'.repeat(64),
      available: null,
      head: null,
      catalogs: [],
    };
    x.snapshot.posts.push(second);
    await page.goto(x.app.url + '/#/posts/' + x.f.id);
    const copy = page.locator('#post-copy'),
      status = page.locator('#post-copy-status');
    let count = 0;
    const copied = async (magnet = x.f.magnet) => {
      await copy.click();
      await expect
        .poll(() => page.evaluate(() => (window as any).__postClipboard.values))
        .toHaveLength(++count);
      expect(await page.evaluate(() => (window as any).__postClipboard.values.at(-1))).toBe(magnet);
      await expect(status).toHaveText('Post magnet copied');
    };
    await expect(copy).toHaveAccessibleName('Copy post magnet');
    await expect(copy).toHaveText('');
    await expect(copy.locator('svg')).toHaveCount(1);
    expect(await copy.evaluate((e) => e.nextElementSibling?.id)).toBe('post-history');
    await page.locator('#post-settings').click();
    await expect(page.locator('#reader-post-magnet')).toHaveValue(x.f.magnet);
    await expect(page.locator('#reader-post-magnet')).toHaveAttribute('readonly', '');
    await page.locator('#reader-settings-dialog [data-close]').click();
    await copy.hover();
    await expect(page.locator('#action-tooltip')).toHaveText('Copy post magnet');
    await copied();
    await page.evaluate(() => {
      (window as any).__copyNode = document.getElementById('post-copy');
      (window as any).__copyIcon = document.querySelector('#post-copy svg');
    });
    await x.publish();
    await expect(status).toHaveText('Post magnet copied');
    expect(
      await page.evaluate(
        () =>
          (window as any).__copyNode === document.getElementById('post-copy') &&
          (window as any).__copyIcon === document.querySelector('#post-copy svg'),
      ),
    ).toBe(true);
    await page.locator('#catalog-next').click();
    await expect(page.locator('#catalog-range')).toHaveText('101–105 / 105');
    await copied();
    await page.locator('#catalog-previous').click();
    await page
      .locator('#post-reader')
      .getByRole('link', { name: 'Wiring notes', exact: true })
      .click();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Child page');
    await copied();
    await page.evaluate(
      (route) => {
        location.hash = route;
      },
      '#/posts/' + x.f.id + '/' + hash(9),
    );
    await expect(page.locator('#post-reader .reader-body')).toContainText('New text');
    await copied();
    x.f.name = 'Long title ' + 'unbroken'.repeat(30);
    await x.publish();
    for (const width of [1280, 320])
      for (const theme of ['light', 'dark'] as const) {
        await page.setViewportSize({ width, height: 740 });
        await page.emulateMedia({ colorScheme: theme });
        await expect
          .poll(() => page.locator('html').evaluate((e) => e.classList.contains('dark')))
          .toBe(theme === 'dark');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        const icons = page.locator('#post-reader .reader-action-icons .btn:visible');
        await expect
          .poll(() =>
            icons.evaluateAll((nodes) =>
              nodes.every((e) => {
                const { width: w, height: h } = e.getBoundingClientRect();
                const expected = innerWidth === 320 ? 44 : 36;
                return w === expected && h === expected;
              }),
            ),
          )
          .toBe(true);
        const boxes = await icons.evaluateAll((nodes) =>
          nodes.map((e) => {
            const r = e.getBoundingClientRect();
            return { x: r.x, y: r.y, right: r.right, bottom: r.bottom };
          }),
        );
        expect(boxes.length).toBeGreaterThan(0);
        for (let i = 0; i < boxes.length; i++) {
          const a = boxes[i];
          expect(a.y).toBe(boxes[0].y);
          expect(a.x).toBeGreaterThanOrEqual(0);
          expect(a.right).toBeLessThanOrEqual(width);
          for (const b of boxes.slice(i + 1))
            expect(a.right <= b.x || b.right <= a.x || a.bottom <= b.y || b.bottom <= a.y).toBe(
              true,
            );
        }
        await page.screenshot({
          path: info.outputPath(`post-copy-${width}-${theme}.png`),
          animations: 'disabled',
        });
      }
    await page.evaluate((route) => {
      location.hash = route;
    }, '#/posts/' + second.id);
    await expect(page.locator('#post-reader .content-totals [role=status]')).toHaveText(
      'Resolving post…',
    );
    await copied(second.magnet);
    await context.setOffline(true);
    await page.evaluate(() => (window as any).__readerEvents.onerror());
    await expect(page.locator('#post-refresh')).toBeDisabled();
    await expect(copy).toBeEnabled();
    await copied(second.magnet);
  } finally {
    await context.setOffline(false);
    await cleanup(x.root, x.app);
  }
});

test('post magnet copy errors survive snapshots, allow retry and handle unavailable magnets or clipboard', async ({
  page,
}) => {
  const x = await followed(page);
  await postClipboard(page);
  try {
    await page.goto(x.app.url + '/#/posts/' + x.f.id);
    const copy = page.locator('#post-copy'),
      error = page.locator('#post-copy-error'),
      status = page.locator('#post-copy-status');
    await page.evaluate(() => ((window as any).__postClipboard.mode = 'reject'));
    await copy.click();
    await expect(error).toContainText('Permission denied');
    await expect(error).toBeVisible();
    await expect(copy).toBeEnabled();
    await expect(status).toBeEmpty();
    await x.publish();
    await expect(error).toBeVisible();
    await expect(error).toContainText('Permission denied');
    await page.evaluate(() => ((window as any).__postClipboard.mode = 'ok'));
    await copy.click();
    await expect(error).toBeHidden();
    await expect(status).toHaveText('Post magnet copied');
    await page.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }),
    );
    await copy.click();
    await expect(error).toContainText('Clipboard is not available');
    await expect(copy).toBeEnabled();
    x.f.magnet = '';
    await x.publish();
    await expect(copy).toBeDisabled();
    await expect(error).toBeHidden();
    await expect(status).toBeEmpty();
    x.f.magnet = 'magnet:?xs=urn:btpk:' + 'b'.repeat(64);
    await x.publish();
    await expect(copy).toBeEnabled();
    await page.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: (window as any).__postClipboard.clipboard,
      }),
    );
    await copy.click();
    await expect(status).toHaveText('Post magnet copied');
    await page.evaluate(() => {
      location.hash = '#/posts/missing';
    });
    await expect(copy).toBeDisabled();
    await expect(status).toBeEmpty();
    await expect(error).toBeHidden();
  } finally {
    await cleanup(x.root, x.app);
  }
});

test('late clipboard success and failure cannot affect another route or a return to the original post', async ({
  page,
}) => {
  const x = await followed(page);
  await postClipboard(page);
  try {
    const second = {
      ...x.f,
      id: hash(101),
      name: 'Second post',
      magnet: 'magnet:?xs=urn:btpk:' + 'c'.repeat(64),
    };
    x.snapshot.posts.push(second);
    await page.goto(x.app.url + '/#/posts/' + x.f.id);
    const copy = page.locator('#post-copy'),
      status = page.locator('#post-copy-status'),
      error = page.locator('#post-copy-error');
    for (const outcome of ['resolve', 'reject']) {
      await page.evaluate(() => ((window as any).__postClipboard.mode = 'pending'));
      await copy.click();
      await expect(copy).toBeDisabled();
      await x.publish();
      await expect(copy).toBeDisabled();
      await page.evaluate((route) => {
        location.hash = route;
      }, '#/posts/' + second.id);
      await expect(page.locator('#post-title')).toHaveText(second.name);
      await expect(copy).toBeEnabled();
      await page.evaluate(
        (method) => (window as any).__postClipboard[method](Error('Late clipboard failure')),
        outcome,
      );
      await expect(status).toBeEmpty();
      await expect(error).toBeHidden();
      await page.evaluate((route) => {
        location.hash = route;
      }, '#/posts/' + x.f.id);
      await expect(page.locator('#post-title')).toHaveText(x.f.name);
      await copy.click();
      await expect(copy).toBeDisabled();
      await page.evaluate(
        (route) => {
          location.hash = route;
        },
        '#/posts/' + x.f.id + '/' + hash(9),
      );
      await expect(page.locator('#post-reader .reader-body')).toContainText('New text');
      await expect(copy).toBeEnabled();
      await page.evaluate((route) => {
        location.hash = route;
      }, '#/posts/' + x.f.id);
      await expect(page.locator('#post-reader .reader-body')).toContainText('Workshop notes');
      await page.evaluate(
        (method) => (window as any).__postClipboard[method](Error('Late clipboard failure')),
        outcome,
      );
      await expect(status).toBeEmpty();
      await expect(error).toBeHidden();
      await expect(copy).toBeEnabled();
    }
    await page.evaluate(() => ((window as any).__postClipboard.mode = 'ok'));
    await copy.click();
    await expect(status).toHaveText('Post magnet copied');
  } finally {
    await cleanup(x.root, x.app);
  }
});

test('a late read receipt cannot replace the next catalog error', async ({ page }) => {
  const x = await followed(page);
  const started = Promise.withResolvers<void>(),
    gate = Promise.withResolvers<void>();
  try {
    let first = true;
    await page.route('**/api/commands', async (route) => {
      const c = route.request().postDataJSON();
      if (c.type === 'read_catalog_body' && c.catalog === hash(2))
        return route.fulfill({ status: 503, json: { error: 'Body unavailable' } });
      if (!first || c.type !== 'mark_catalog_read' || c.catalog !== hash(1))
        return route.fallback();
      first = false;
      started.resolve();
      await gate.promise;
      return route.fulfill({ status: 503, json: { error: 'Receipt unavailable' } });
    });
    const url = x.app.url + '/#/posts/' + x.f.id;
    await page.goto(url);
    await started.promise;
    await page.goto(url + '/' + hash(2));
    const error = page.locator('#post-error');
    await expect(error).toContainText('Body unavailable');
    const reply = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/commands') &&
        r.request().postDataJSON().catalog === hash(1) &&
        r.status() === 503,
    );
    gate.resolve();
    await (await reply).finished();
    await expect
      .poll(async () => {
        await x.publish();
        return x.commands.some((c) => c.type === 'mark_catalog_read' && c.catalog === hash(1));
      })
      .toBe(true);
    await expect(error).toContainText('Body unavailable');
    await expect(error).not.toContainText('Receipt unavailable');
  } finally {
    gate.resolve();
    await cleanup(x.root, x.app);
  }
});

test('nested content refreshes when a download finishes during its first read', async ({
  page,
}) => {
  const x = await followed(page);
  const started = Promise.withResolvers<void>(),
    gate = Promise.withResolvers<void>();
  try {
    const row = x.snapshot.transfers[0];
    row.state = 'Downloading';
    let calls = 0;
    await page.route('**/api/commands', async (route) => {
      const c = route.request().postDataJSON();
      if (c.type !== 'read_content' || c.id !== row.id || ++calls !== 1) return route.fallback();
      started.resolve();
      await gate.promise;
      return route.fulfill({ status: 503, json: { error: 'First read pending' } });
    });
    await page.goto(x.app.url + '/#/posts/' + x.f.id + '/' + hash(1) + '/torrent/' + row.id);
    await started.promise;
    row.state = 'Checking';
    await x.publish();
    row.state = 'Seeding';
    await x.publish();
    expect(calls).toBe(1);
    gate.resolve();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Child page');
    await expect(page.locator('#post-error')).toBeHidden();
    expect(calls).toBe(2);
  } finally {
    gate.resolve();
    await cleanup(x.root, x.app);
  }
});

test('a late Markdown lookup checks the latest availability of the followed catalog', async ({
  page,
}) => {
  const x = await followed(page);
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  try {
    await page.goto(x.app.url + '/#/posts/' + x.f.id);
    const link = page.getByRole('link', { name: 'Get models', exact: true });
    await expect(link).toBeVisible();
    await page.route('**/api/commands', async (route) => {
      const c = route.request().postDataJSON();
      if (c.type !== 'catalog_page') return route.fallback();
      const catalog = { ...x.f.catalogs[0] };
      if (c.offset === 100) {
        started.resolve();
        await gate.promise;
        return route.fulfill({
          json: { entries: x.entries.slice(100), offset: 100, total: 105, catalog },
        });
      }
      if (!catalog.ready)
        return route.fulfill({ json: { entries: [], offset: 0, total: 0, catalog } });
      await route.fallback();
    });
    await link.click();
    await started.promise;
    x.f.catalogs[0].ready = false;
    await x.publish();
    await expect(page.locator('#catalog-range')).toHaveText('', { timeout: 3000 });
    gate.resolve();
    await expect(page.locator('#post-error')).toContainText('Link unavailable', { timeout: 3000 });
    expect(x.commands.filter((c) => c.type === 'download_entry')).toHaveLength(0);
  } finally {
    gate.resolve();
    await cleanup(x.root, x.app);
  }
});

test('a failed download stays visible in the selected followed catalog', async ({ page }) => {
  const x = await followed(page);
  try {
    await page.route('**/api/commands', (route) => {
      if (route.request().postDataJSON().type !== 'download_entry') return route.fallback();
      return route.fulfill({ status: 503, json: { error: 'First download stopped' } });
    });
    await page.goto(x.app.url + '/#/posts/' + x.f.id);
    await page.getByRole('link', { name: 'Get models', exact: true }).click();
    const notice = page.locator('#post-error');
    await expect(notice).toContainText('First download stopped', { timeout: 3000 });
    await x.publish();
    await expect(notice).toBeVisible({ timeout: 2000 });
  } finally {
    await cleanup(x.root, x.app);
  }
});

test('a pending download only disables its own catalog row', async ({ page }) => {
  const x = await followed(page);
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  try {
    const url = x.app.url + '/#/posts/' + x.f.id;
    await page.goto(url);
    const button = page
      .locator('#post-reader .reader-entries')
      .getByRole('button', { name: 'Download', exact: true });
    await expect(button).toBeEnabled();
    await page.route('**/api/commands', async (route) => {
      const c = route.request().postDataJSON();
      if (c.type === 'download_entry' && c.catalog === hash(1)) {
        started.resolve();
        await gate.promise;
        return route.fulfill({ status: 503, json: { error: 'First download stopped' } });
      }
      if (c.type === 'catalog_page' && c.catalog === hash(2)) {
        const row = { ...x.entries[1], name: 'Another model', infohash: hash(75) };
        return route.fulfill({
          json: { entries: [row], offset: 0, total: 1, catalog: x.f.catalogs[1] },
        });
      }
      await route.fallback();
    });
    await button.click();
    await started.promise;
    await expect(button).toBeDisabled();
    await page.getByRole('link', { name: 'Readable model name', exact: true }).click();
    await expect(page.locator('#post-toggle')).toBeVisible();
    await expect(page.locator('#post-toggle')).toBeDisabled();
    await page.goto(url);
    await expect(button).toBeDisabled();
    await page.goto(url + '/' + hash(2));
    await expect(page.locator('#post-reader .reader-entries')).toContainText('Another model', {
      timeout: 3000,
    });
    await expect(button).toBeEnabled({ timeout: 3000 });
    gate.resolve();
  } finally {
    gate.resolve();
    await cleanup(x.root, x.app);
  }
});

test('a removed catalog cannot complete a partial Markdown lookup', async ({ page }) => {
  const x = await followed(page);
  try {
    x.entries[103].source_name = 'models.torrent';
    await page.route('**/api/commands', (route) => {
      const c = route.request().postDataJSON();
      if (c.type !== 'catalog_page' || c.offset !== 100) return route.fallback();
      return route.fulfill({
        json: { entries: [], offset: 100, total: 0, catalog: { ...x.f.catalogs[0], ready: false } },
      });
    });
    const url = x.app.url + '/#/posts/' + x.f.id;
    await page.goto(url);
    await page.getByRole('link', { name: 'Get models', exact: true }).click();
    await expect(page.locator('#post-error')).toContainText('Link unavailable', { timeout: 3000 });
    await expect(page).toHaveURL(url);
    expect(x.commands.filter((c) => c.type === 'download_entry')).toHaveLength(0);
  } finally {
    await cleanup(x.root, x.app);
  }
});

for (const leave of [true, false])
  test(
    leave
      ? 'a late Markdown lookup cannot download in a new visit to the same followed post'
      : 'independent Markdown lookups in the same visit can both finish',
    async ({ page }) => {
      const x = await followed(page);
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      try {
        const url = x.app.url + '/#/posts/' + x.f.id;
        const link = (name: string) => page.getByRole('link', { name, exact: true });
        await page.goto(url);
        await expect(link('Get models')).toBeVisible();
        const lookup = (r: { type: string; offset?: number }) =>
          r.type === 'catalog_page' && r.offset === 100;
        let first = true;
        await page.route('**/api/commands', async (route) => {
          if (first && lookup(route.request().postDataJSON())) {
            first = false;
            started.resolve();
            await gate.promise;
          }
          await route.fallback();
        });
        await link('Get models').click();
        await started.promise;
        const reveal = async () => {
          await link('Last file').click();
          await expect
            .poll(() => x.commands.some((c) => c.type === 'reveal_entry' && c.index === 104))
            .toBe(true);
        };
        if (leave) {
          await page.goto(x.app.url + '/#/library');
          await expect(page.locator('#post-view')).toBeHidden();
          await page.goto(url);
          await expect(link('Get models')).toBeVisible();
        } else await reveal();
        const reply = page.waitForResponse(
          (r) => r.url().endsWith('/api/commands') && lookup(r.request().postDataJSON()),
        );
        gate.resolve();
        await (await reply).finished();
        if (leave) await reveal();
        await expect
          .poll(() => x.commands.filter((c) => c.type === 'download_entry').length)
          .toBe(leave ? 0 : 1);
      } finally {
        gate.resolve();
        await cleanup(x.root, x.app);
      }
    },
  );

test('followed Markdown rejects a duplicate on a later page before taking action', async ({
  page,
}) => {
  const x = await followed(page);
  try {
    x.entries[103].source_name = 'models.torrent';
    x.entries[3].source_name = 'file-104.txt';
    const url = x.app.url + '/#/posts/' + x.f.id;
    for (const name of ['Get models', 'Last file']) {
      await page.goto(url);
      await page.reload();
      await page.getByRole('link', { name, exact: true }).click();
      await expect(page.locator('#post-error')).toContainText('Ambiguous catalog link', {
        timeout: 3000,
      });
      await x.publish();
      await expect(page.locator('#post-error')).toBeVisible({ timeout: 1500 });
      await expect(page.locator('#post-error')).toContainText('Ambiguous catalog link');
      await expect(page).toHaveURL(url);
    }
    expect(
      x.commands.filter((c) => ['download_entry', 'reveal_entry'].includes(c.type)),
    ).toHaveLength(0);
  } finally {
    await cleanup(x.root, x.app);
  }
});

test('followed reader keeps reading, resolves original names across pages and pins versions', async ({
  page,
}, info) => {
  const x = await followed(page),
    errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(x.app.url + '/#/posts/' + x.f.id);
    await expect(page.locator('#post-reader .reader-body')).toContainText('Workshop notes');
    await expect(page.locator('#entry-detail')).toHaveCount(0);
    await expect(page.locator('#catalog-range')).toHaveText('1–100 / 105');
    await page.getByRole('link', { name: 'Last file', exact: true }).click();
    await expect
      .poll(() => x.commands.some((c) => c.type === 'reveal_entry' && c.index === 104))
      .toBe(true);
    await page.getByRole('link', { name: 'Get models', exact: true }).click();
    await expect(
      page.locator('#post-reader').getByRole('link', { name: 'Readable model name', exact: true }),
    ).toBeVisible();
    await expect(
      page
        .locator('#post-reader .reader-entries')
        .getByRole('button', { name: 'Download', exact: true }),
    ).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp('#/posts/' + x.f.id + '$'));
    expect(x.commands.filter((c) => c.type === 'download_entry')).toHaveLength(1);
    await page.locator('#catalog-next').click();
    await expect(page.locator('#catalog-range')).toHaveText('101–105 / 105');
    await page.locator('#catalog-previous').click();
    const link = page.getByRole('link', { name: 'Wiring notes', exact: true });
    await link.click();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Child page');
    await expect(page.locator('#post-reader .reader-breadcrumb')).toContainText('Wiring notes');
    await page.goBack();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Workshop notes');
    await page.goForward();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Child page');
    await page.locator('#post-reader .reader-breadcrumb a').first().click();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Workshop notes');
    x.f.head = hash(2);
    x.f.available = hash(2);
    x.f.sequence = '43';
    await x.publish();
    await expect(page.locator('#post-new-version')).toContainText('New version available');
    await expect(page.locator('#post-reader .reader-body')).toContainText('Workshop notes');
    await page.locator('#post-refresh').click();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Workshop notes');
    await page.locator('#post-open-latest').click();
    await expect(page.locator('#post-reader .reader-body')).toContainText('New text');
    await page.goBack();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Workshop notes');
    for (const width of [1280, 320])
      for (const theme of ['light', 'dark'] as const) {
        await page.setViewportSize({ width, height: 740 });
        await page.emulateMedia({ colorScheme: theme });
        await expect
          .poll(() => page.locator('html').evaluate((e) => e.classList.contains('dark')))
          .toBe(theme === 'dark');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        await page.screenshot({
          path: info.outputPath(`reader-${width}-${theme}.png`),
          animations: 'disabled',
        });
      }
    const help = page.locator('#post-info');
    await help.hover();
    await expect(page.locator('#post-help')).toBeVisible();
    await page.locator('#post-title').click();
    await expect(page.locator('#post-help')).toBeHidden();
    await page.evaluate(() => (window as any).__readerEvents.onerror());
    await expect(page.locator('#post-reader .content-totals [role=status]')).toHaveText(
      'Server disconnected',
    );
    await expect(page.locator('#post-reader .reader-body')).toContainText('Workshop notes');
    expect(errors).toEqual([]);
  } finally {
    await cleanup(x.root, x.app);
  }
});

test('pending versions can be approved without replacing the page and late body failures stay in their origin', async ({
  page,
}) => {
  const x = await followed(page);
  try {
    await page.goto(x.app.url + '/#/posts/' + x.f.id);
    await expect(page.locator('#post-reader .reader-body')).toContainText('Workshop notes');
    x.f.head = hash(2);
    x.f.available = hash(1);
    x.f.catalogs[1].ready = false;
    x.f.catalogs[1].state = 'Awaiting approval';
    x.snapshot.transfers.push({
      ...x.snapshot.transfers[0],
      id: hash(2),
      held: true,
      active: false,
      state: 'Awaiting approval',
      files: [{ name: 'metadata/body.md', length: 100, verified: 0, ready: false }],
    });
    await x.publish();
    const reader = page.locator('#post-reader'),
      warning = reader.locator('.alert[role=status]');
    await expect(reader.locator('.content-totals [role=status]')).toHaveText('Seeding');
    await expect(page.locator('#post-new-version')).toContainText('New version pending');
    await expect(warning).toHaveText('Download approval required for the new version.');
    await expect(page.locator('#post-approve')).toBeHidden();
    await page.locator('#post-approve-other').click();
    expect(x.commands.at(-1)).toMatchObject({ type: 'approve_transfer', id: hash(2) });
    const newer = x.snapshot.transfers.at(-1);
    x.snapshot.transfers.push({ ...newer, id: hash(1) });
    await x.publish();
    await expect(reader.locator('.content-totals [role=status]')).toHaveText('Awaiting approval');
    await page.locator('#post-approve').click();
    expect(x.commands.at(-1)).toMatchObject({ type: 'approve_transfer', id: hash(1) });
    await expect(warning).toHaveText('Download approval required for the new version.');
    newer.state = 'Paused';
    await x.publish();
    await expect(page.locator('#post-approve-other')).toBeHidden();
    await expect(warning).toBeHidden();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Workshop notes');
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let waiting = false;
    await page.route('**/api/commands', async (r) => {
      const c = r.request().postDataJSON();
      if (c.type === 'read_catalog_body' && c.catalog === hash(9)) {
        waiting = true;
        await gate;
        await r.fulfill({ status: 503, json: { error: 'Late previous page error' } });
      } else await r.fallback();
    });
    await page.goto(x.app.url + '/#/posts/' + x.f.id + '/' + hash(9));
    await expect.poll(() => waiting).toBe(true);
    await page.locator('#post-tree a[data-kind=followed]').click();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Workshop notes');
    release();
    await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
    );
    await expect(page.locator('#post-error')).not.toContainText('Late previous page error');
    expect(x.commands.some((c) => c.type === 'mark_catalog_read' && c.catalog === hash(9))).toBe(
      true,
    );
  } finally {
    await cleanup(x.root, x.app);
  }
});

test('the primary reader state follows resolution, approval and the live transfer', async ({
  page,
}) => {
  const x = await followed(page);
  try {
    const catalog = x.f.catalogs[0];
    catalog.ready = false;
    catalog.state = 'Waiting for metadata';
    catalog.total = 0;
    const transfer = {
      ...x.snapshot.transfers[0],
      id: catalog.id,
      name: catalog.id,
      state: 'Waiting for metadata',
      held: true,
      verified: 0,
      total: 0,
      progress: 0,
      files: [],
      warning: 'Tracker unavailable',
    };
    x.f.available = x.f.head = null;
    x.f.name = x.f.id.slice(0, 12) + '…';
    x.f.local_name = '';
    await page.goto(x.app.url + '/#/posts/' + x.f.id);
    const reader = page.locator('#post-reader'),
      primary = reader.locator('.content-totals [role=status]');
    const warning = reader.locator('.alert[role=status]'),
      approve = page.locator('#post-approve');
    const title = page.locator('#post-title');
    await expect(title).toHaveText('Resolving post…');
    await expect(title).toHaveCSS('font-style', 'italic');
    await expect(approve).toBeHidden();

    x.f.head = catalog.id;
    // Finish the read receipt's GET before intercepting the approval refresh.
    await Promise.all([page.waitForResponse('**/api/snapshot'), x.publish()]);
    await expect(title).toHaveText('Resolving post…');
    x.f.name = catalog.name = 'Welcome!';
    await x.publish();
    await expect(title).toHaveText('Welcome!');
    await expect(title).toHaveCSS('font-style', 'normal');
    await expect(page.locator('#post-tree .post-link span')).toHaveText('Welcome!');
    await expect(primary).toHaveText('Waiting for metadata');
    x.snapshot.transfers.push(transfer);
    await x.publish();
    await expect(reader.getByText('Waiting for metadata', { exact: true })).toHaveCount(1);
    await expect(warning).toContainText('Tracker unavailable');
    await expect(warning).not.toContainText('Download approval required.');
    await expect(approve).toBeHidden();

    transfer.state = 'Checking';
    await x.publish();
    await expect(primary).toHaveText('Checking');
    await expect(approve).toBeHidden();
    catalog.state = 'Awaiting approval';
    catalog.total = 20 * 1048576;
    transfer.state = 'Awaiting approval';
    transfer.total = catalog.total;
    transfer.files = [
      { name: 'catalog.torrent', length: catalog.total, verified: 0, ready: false },
    ];
    await x.publish();
    await expect(primary).toHaveText('Awaiting approval');
    await expect(warning).toHaveText('Tracker unavailable');
    await expect(approve).toBeEnabled();
    // Deliver live progress while the approval refresh still holds the old snapshot.
    await page.route(
      '**/api/snapshot',
      async (route) => {
        const previous = structuredClone(x.observe());
        Object.assign(transfer, { state: 'Downloading', progress: 0.34, held: false });
        await x.publish();
        await route.fulfill({ json: previous });
      },
      { times: 1 },
    );
    await Promise.all([page.waitForResponse('**/api/snapshot'), approve.click()]);
    await expect(page.locator('#post-toggle')).toBeEnabled();
    expect(x.commands.filter((c) => c.type === 'approve_transfer')).toEqual([
      { type: 'approve_transfer', id: catalog.id },
    ]);

    await expect(primary).toHaveText('Downloading');
    await expect(reader.locator('.content-totals')).toContainText('34%');
    await expect(reader.getByRole('progressbar')).toBeVisible();
    await expect(approve).toBeHidden();
    await page.evaluate(() => (window as any).__readerEvents.onerror());
    await expect(primary).toHaveText('Server disconnected');
    transfer.state = 'Paused';
    transfer.active = false;
    await x.publish();
    await expect(primary).toHaveText('Paused');
    transfer.state = 'Error';
    transfer.error = 'Invalid catalog';
    await x.publish();
    await expect(primary).toHaveText('Error');
    await expect(page.locator('#post-error')).toContainText('Invalid catalog');
    transfer.state = 'Seeding';
    transfer.error = '';
    await x.publish();
    await expect(primary).toHaveText('Seeding');
    await expect(page.locator('#post-error')).toBeHidden();
  } finally {
    await cleanup(x.root, x.app);
  }
});

test('nested content reports its initial load and preserves the Markdown notice', async ({
  page,
}) => {
  const x = await followed(page),
    id = hash(4);
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  try {
    await page.route('**/api/commands', async (route) => {
      const c = route.request().postDataJSON();
      if (c.type !== 'read_content' || c.id !== id) return route.fallback();
      await gate;
      return route.fulfill({
        json: {
          id,
          name: 'Nested catalog',
          total: 4096,
          kind: 'catalog',
          files: [],
          entries: [],
          count: 0,
          offset: 0,
          body: null,
          body_state: 'pending',
          body_error: '',
          error: '',
        },
      });
    });
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto(x.app.url + '/#/posts/' + x.f.id + '/' + hash(1) + '/torrent/' + id);
    const reader = page.locator('#post-reader'),
      primary = reader.locator('.content-totals [role=status]'),
      markdown = reader.locator('.content-status');
    await expect(primary).toHaveText('Loading…');
    await expect(markdown).toBeHidden();
    release();
    await expect(primary).toHaveText('Not downloaded');
    await expect(markdown).toHaveText('Markdown is not downloaded and verified.');
    x.snapshot.transfers.push({
      ...x.snapshot.transfers[0],
      id,
      state: 'Downloading',
      progress: 0.5,
    });
    await x.publish();
    await expect(primary).toHaveText('Downloading');
    await expect(markdown).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  } finally {
    release();
    await cleanup(x.root, x.app);
  }
});

test('own reader keeps the selected torrent metadata across reload and download', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'reader test passphrase';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const { id } = await app.api('/api/publishing', { action: 'create_post', title: 'Variants' });
    const info = {
      name: 'payload.txt',
      length: 3,
      'piece length': 16384,
      pieces: createHash('sha1').update('abc').digest(),
    };
    const infohash = createHash('sha1').update(bencode.encode(info)).digest('hex');
    const entries = ['first', 'second'].map((name) => ({
      kind: 'torrent',
      name: name + '.torrent',
      data: Array.from(bencode.encode({ info, comment: name })),
    }));
    const { draft } = await app.api('/api/publishing', {
      action: 'save_draft',
      id,
      revision: 1,
      draft: { root: 1, pages: [{ id: 1, title: 'Variants', body: '', entries }] },
    });
    const [first, second] = draft.pages[0].entries.map((e) => e.data);
    expect([first.infohash, second.infohash]).toEqual([infohash, infohash]);
    expect(first.sha256).not.toBe(second.sha256);
    const read = app.url + '/#/own/' + id + '/read/1',
      preview = page.locator('#own-preview'),
      toggle = page.locator('#own-reader-toggle');
    const inspected = () =>
      page.waitForRequest(
        (r) => r.url().endsWith('/api/publishing') && r.postDataJSON()?.action === 'inspect_entry',
      );
    const reverse = async (title?: string) => {
      const update = await app.api('/api/publishing', { action: 'get_post', id });
      if (title) update.draft.pages[0].title = title;
      update.draft.pages[0].entries.reverse();
      await app.api('/api/publishing', {
        action: 'save_draft',
        id,
        revision: update.revision,
        draft: update.draft,
      });
    };
    const added: number[][] = [];
    page.on('request', (r) => {
      if (r.url().endsWith('/api/commands') && r.postDataJSON()?.type === 'add_torrent')
        added.push(r.postDataJSON().data);
    });
    const inspectDuringReload = async (change: 'restore' | 'replace' | 'reorder') => {
      const inspectedBytes = Promise.withResolvers<void>();
      const deliverBytes = Promise.withResolvers<void>();
      const loading = Promise.withResolvers<void>();
      const deliverDraft = Promise.withResolvers<void>();
      let pending = true;
      await page.route('**/api/publishing', async (route) => {
        const c = route.request().postDataJSON();
        if (c.action === 'inspect_entry' && pending) {
          pending = false;
          const response = await route.fetch();
          expect(response.ok()).toBe(true);
          inspectedBytes.resolve();
          await deliverBytes.promise;
          return route.fulfill({ response });
        }
        if (c.action === 'get_post' && !pending) {
          const response = await route.fetch();
          const value = await response.json();
          if (value.draft.pages[0].entries[0].data.sha256 === second.sha256) {
            loading.resolve();
            await deliverDraft.promise;
          }
          return route.fulfill({ response });
        }
        return route.fallback();
      });
      try {
        await toggle.click();
        await inspectedBytes.promise;
        await reverse();
        await loading.promise;
        await expect(preview).toBeHidden();
        if (change === 'replace') {
          // The selected variant disappears after get_post has read the draft,
          // without waiting for a notification of this second write.
          const saved = await app.api('/api/publishing', { action: 'get_post', id });
          saved.draft.pages[0].entries.shift();
          await app.api('/api/publishing', {
            action: 'save_draft',
            id,
            revision: saved.revision,
            draft: saved.draft,
          });
        } else if (change === 'restore') {
          await reverse('Order restored');
          await expect(page.locator('#own-heading')).toHaveText('Order restored');
        }
        const received = page.waitForResponse(
          (r) =>
            r.url().endsWith('/api/publishing') &&
            r.request().postDataJSON()?.action === 'inspect_entry',
        );
        deliverBytes.resolve();
        await (await received).finished();
        await page.evaluate(() => new Promise(requestAnimationFrame));
        expect(added).toEqual([]);
      } finally {
        deliverBytes.resolve();
        deliverDraft.resolve();
      }
      await page.unrouteAll({ behavior: 'wait' });
    };
    // Old links identify only the payload and open its first saved variant.
    const legacy = inspected();
    await page.goto(read + '/torrent/' + infohash);
    expect((await legacy).postDataJSON().sha256).toBe(first.sha256);
    await expect(preview.locator('h2')).toHaveText('payload.txt');
    await expect(toggle).toHaveAccessibleName('Download');
    await toggle.hover();
    await page.mouse.down();
    const changed = inspected();
    await reverse();
    expect((await changed).postDataJSON().sha256).toBe(second.sha256);
    await expect(toggle).toHaveAccessibleName('Download');
    await page.mouse.up();
    const restored = inspected();
    await reverse();
    expect((await restored).postDataJSON().sha256).toBe(first.sha256);
    await expect(toggle).toHaveAccessibleName('Download');
    expect((await app.api()).transfers).toHaveLength(0);
    // The old inspection succeeded, but its response arrives only after
    // the same unqualified URL has switched to the other .torrent file.
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route('**/api/publishing', async (route) => {
      const c = route.request().postDataJSON();
      if (c.action !== 'inspect_entry' || c.sha256 !== first.sha256) return route.fallback();
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      ready.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    try {
      await toggle.click();
      await ready.promise;
      const switched = inspected();
      await reverse();
      expect((await switched).postDataJSON().sha256).toBe(second.sha256);
      await expect(toggle).toHaveAccessibleName('Download');
      const next = page.waitForRequest(
        (r) =>
          (r.url().endsWith('/api/commands') && r.postDataJSON()?.type === 'add_torrent') ||
          (r.url().endsWith('/api/publishing') && r.postDataJSON()?.action === 'inspect_entry'),
      );
      release.resolve();
      await page.unrouteAll({ behavior: 'wait' });
      await reverse();
      expect((await next).postDataJSON()).toMatchObject({
        action: 'inspect_entry',
        sha256: first.sha256,
      });
    } finally {
      release.resolve();
    }
    await expect(toggle).toHaveAccessibleName('Download');
    expect((await app.api()).transfers).toHaveLength(0);
    // The old URL switches away from the first variant and back. Even if
    // both saves are announced before the first reload returns, the click ended.
    await inspectDuringReload('restore');
    await expect(preview).toBeVisible();
    await expect(toggle).toHaveAccessibleName('Download');
    await expect(toggle).toBeEnabled();
    expect(added).toEqual([]);
    await page.goto(read);
    // A concurrent save must not retarget a pressed link or button, even
    // when the new row has the same infohash as the previous one.
    const row = preview.locator('.reader-row').first();
    const title = row.locator('a.entry-name');
    await expect(title).toHaveText('first.torrent');
    for (const [control, next] of [
      [title, 'second.torrent'],
      [row.getByRole('button', { name: 'Download', exact: true }), 'first.torrent'],
    ] as const) {
      await control.hover();
      await page.mouse.down();
      await reverse();
      await expect(title).toHaveText(next);
      await expect(control).toBeVisible();
      await page.mouse.up();
      await expect(page).toHaveURL(read);
    }
    // Reordering preserves the attachment and the single pending request.
    const started = Promise.withResolvers<void>();
    const reject = Promise.withResolvers<void>();
    await page.route('**/api/publishing', async (route) => {
      const c = route.request().postDataJSON();
      if (c.action !== 'inspect_entry' || c.sha256 !== first.sha256) return route.fallback();
      started.resolve();
      await reject.promise;
      await route.fulfill({ status: 400, json: { error: 'First attachment unavailable' } });
    });
    const downloadFirst = preview
      .locator('.reader-row')
      .filter({ hasText: 'first.torrent' })
      .getByRole('button', { name: 'Download', exact: true });
    try {
      await downloadFirst.click();
      await started.promise;
      await expect(downloadFirst).toBeDisabled();
      await reverse();
      await expect(title).toHaveText('second.torrent');
      await expect(downloadFirst).toBeDisabled();
    } finally {
      reject.resolve();
    }
    await page.unrouteAll({ behavior: 'wait' });
    await expect(downloadFirst).toBeEnabled();
    // A snapshot must not dismiss the error and move the link under
    // the pointer. Reordering still displays the same attachment.
    const rowProblem = page.locator('#own-error');
    await expect(rowProblem).toContainText('First attachment unavailable');
    await reverse();
    await expect(title).toHaveText('first.torrent');
    await expect(rowProblem).toContainText('First attachment unavailable');
    const link = preview.getByRole('link', { name: 'second.torrent', exact: true });
    await expect(link).toBeVisible();
    const opened = inspected();
    await link.click();
    expect((await opened).postDataJSON().sha256).toBe(second.sha256);
    await expect(rowProblem).toBeHidden();
    await expect(preview.locator('h2')).toHaveText('payload.txt');
    const reloaded = inspected();
    await page.reload();
    expect((await reloaded).postDataJSON().sha256).toBe(second.sha256);
    await expect(toggle).toHaveAccessibleName('Download');
    // A user-initiated read failure belongs to the selected variant's header.
    await page.route('**/api/publishing', async (route) => {
      const request = route.request().postDataJSON();
      if (request.action !== 'inspect_entry' || request.sha256 !== second.sha256)
        return route.fallback();
      await route.fulfill({ status: 400, json: { error: 'Selected attachment unavailable' } });
    });
    await toggle.click();
    await expect(page.locator('#own-reader-error')).toContainText(
      'Selected attachment unavailable',
    );
    await expect(page.locator('#own-error')).toBeHidden();
    await page.unroute('**/api/publishing');
    // Going back to the same URL and digest starts a fresh visit.
    await page.evaluate(() => (location.hash = '#/library'));
    await expect(toggle).toBeHidden();
    const returned = inspected();
    await page.goBack();
    expect((await returned).postDataJSON().sha256).toBe(second.sha256);
    await expect(toggle).toHaveAccessibleName('Download');
    await expect(page.locator('#own-reader-error')).toBeHidden();
    expect((await app.api()).transfers).toHaveLength(0);
    // Finish inspection while the draft is hidden. The qualified link still
    // selects the same bytes after a reorder, so the click must survive it.
    await inspectDuringReload('replace');
    await expect(preview).toBeVisible();
    await expect(toggle).not.toHaveAccessibleName('Pause');
    expect(added).toEqual([]);
    const current = await app.api('/api/publishing', { action: 'get_post', id });
    current.draft.pages[0].entries = entries;
    await app.api('/api/publishing', {
      action: 'save_draft',
      id,
      revision: current.revision,
      draft: current.draft,
    });
    await expect(toggle).toHaveAccessibleName('Download');
    await expect(toggle).toBeEnabled();
    await inspectDuringReload('reorder');
    await expect.poll(() => added).toEqual([entries[1].data]);
    await expect(toggle).toHaveAccessibleName('Pause');
  } finally {
    await cleanup(root, app);
  }
});

test('own reader derives exact IDs without writes, supports deep pages and never adds an existing torrent', async ({
  page,
}, info) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'reader test passphrase';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const { id } = await app.api('/api/publishing', {
      action: 'create_post',
      title: 'My notebook',
    });
    const meta = Buffer.from(
      bencode.encode({
        info: {
          name: Buffer.from('payload.txt'),
          length: 3,
          'piece length': 16384,
          pieces: createHash('sha1').update('abc').digest(),
        },
      }),
    );
    const infohash = createHash('sha1')
      .update(bencode.encode(bencode.decode(meta).info))
      .digest('hex');
    await app.api('/api/publishing', {
      action: 'save_draft',
      id,
      revision: 1,
      draft: {
        root: 1,
        pages: [
          {
            id: 1,
            title: 'My notebook',
            body: '**Current draft**\n\n[Models](models.torrent)',
            entries: [
              { kind: 'page', page: 2 },
              { kind: 'torrent', name: 'models.torrent', data: Array.from(meta) },
            ],
          },
          { id: 2, title: 'Child', body: 'A nested page.', entries: [] },
        ],
      },
    });
    const state = join(root, 'app/state'),
      before = await snapshotAuthor(state, id),
      sha256 = createHash('sha256').update(meta).digest('hex');
    const value = await app.api('/api/publishing', { action: 'get_post', id });
    expect(value.torrent_ids).toEqual([{ page: 1, index: 1, infohash }]);
    expect(value.draft.pages[0].entries[1]).toEqual({
      kind: 'stored_torrent',
      name: 'models.torrent',
      data: { infohash, length: meta.length, sha256, source: 'sources/' + sha256 },
    });
    expect(await readFile(join(state, 'posts', id, 'draft/files', sha256))).toEqual(meta);
    const inspected = await app.api('/api/publishing', {
      action: 'inspect_entry',
      id,
      page: 1,
      infohash,
    });
    expect(inspected.id).toBe(infohash);
    expect(inspected.total).toBe(3);
    expect(Buffer.from(inspected.source)).toEqual(meta);
    await expect(
      app.api('/api/publishing', {
        action: 'inspect_entry',
        id,
        page: 1,
        infohash,
        sha256: '0'.repeat(64),
      }),
    ).rejects.toThrow();
    await expect(
      app.api('/api/publishing', { action: 'inspect_entry', id, page: 2, infohash }),
    ).rejects.toThrow();
    expect(await snapshotAuthor(state, id)).toEqual(before);
    expect((await app.api()).transfers).toHaveLength(0);
    let adds = 0;
    page.on('request', (r) => {
      if (r.url().endsWith('/api/commands') && r.postDataJSON()?.type === 'add_torrent') adds++;
    });
    await page.goto(app.url + '/#/own/' + id + '/read/2');
    await expect(page.locator('#own-preview')).toContainText('A nested page.');
    await page.locator('#own-preview .reader-breadcrumb a').click();
    await expect(page.locator('#own-preview strong')).toHaveText('Current draft');
    await expect(
      page.locator('#own-preview').getByRole('button', { name: 'Linked torrent', exact: true }),
    ).toHaveCount(2);
    await page
      .locator('#own-preview')
      .getByRole('button', { name: 'Linked torrent', exact: true })
      .first()
      .click();
    await expect(page.locator('#action-tooltip')).toHaveText('Linked torrent');
    await page
      .locator('#own-preview')
      .getByRole('button', { name: 'Download', exact: true })
      .click();
    await expect(
      page.locator('#own-preview').getByRole('link', { name: 'models.torrent', exact: true }),
    ).toBeVisible();
    await expect(
      page.locator('#own-preview').getByRole('button', { name: 'Download', exact: true }),
    ).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp('#/own/' + id + '/read/1$'));
    expect(adds).toBe(1);
    await app.command({ type: 'pause', id: infohash });
    await page.getByRole('link', { name: 'Models', exact: true }).click();
    await expect(page).toHaveURL(new RegExp('#/own/' + id + '/read/1/torrent/' + infohash + '$'));
    await expect(page.locator('#own-preview .content-totals [role=status]')).toHaveText('Paused');
    expect((await app.api()).transfers.find((t) => t.id === infohash).active).toBe(false);
    expect(adds).toBe(1);
    await page.locator('#own-reader-remove').click();
    await page.locator('#remove-form button[type=submit]').click();
    await expect(page).toHaveURL(new RegExp('#/own/' + id + '/read/1/torrent/' + infohash + '$'));
    await expect(page.locator('#own-reader-toggle')).toHaveAccessibleName('Download');
    await expect(page.locator('#own-preview .content-totals [role=status]')).toHaveText(
      'Not downloaded',
    );
    expect((await app.api()).transfers).toHaveLength(0);
    expect((await app.api('/api/publishing', { action: 'get_post', id })).revision).toBe(
      value.revision,
    );
    await page.goBack();
    await expect(page.locator('#own-preview strong')).toHaveText('Current draft');
    for (const width of [1280, 320])
      for (const theme of ['light', 'dark'] as const) {
        await page.setViewportSize({ width, height: 740 });
        await page.emulateMedia({ colorScheme: theme });
        await expect
          .poll(() => page.locator('html').evaluate((e) => e.classList.contains('dark')))
          .toBe(theme === 'dark');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        await page.screenshot({
          path: info.outputPath(`own-reader-${width}-${theme}.png`),
          animations: 'disabled',
        });
      }
    await page.locator('#own-toggle').click();
    await expect(page.locator('#own-editor')).toBeVisible();
    await expect(page.locator('#own-title')).toHaveValue('My notebook');
    await page.goto(app.url + '/#/own/' + id + '/read/999');
    await expect(page.locator('#own-preview')).toContainText('Page unavailable');
    await expect(page.locator('#own-preview .reader-row')).toHaveCount(0);
  } finally {
    await cleanup(root, app);
  }
});

test('automatic first reading switches past a superseded pending catalog and pins the first readable version', async ({
  page,
}) => {
  const x = await followed(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const [first, second] = x.f.catalogs;
    for (const catalog of [first, second]) {
      catalog.ready = false;
      catalog.state = 'Waiting for metadata';
    }
    x.snapshot.initial_post = x.f.id;
    x.f.available = null;
    let waiting = false;
    let refreshed: Promise<unknown>;
    await page.route('**/api/commands', async (route) => {
      const c = route.request().postDataJSON();
      if (c.type === 'news_page')
        return route.fulfill({ json: { entries: [], offset: 0, total: 0, anchor: '0' } });
      if (c.type === 'take_initial_post') {
        x.snapshot.initial_post = null;
        return route.fulfill({ json: { id: x.f.id } });
      }
      if (c.type === 'catalog_page' && c.catalog === first.id) {
        waiting = true;
        await gate;
        return route.fulfill({ status: 503, json: { error: 'Superseded catalog' } });
      }
      if (c.type === 'catalog_page' && c.catalog === second.id && !second.ready) {
        const pending = { ...second };
        // Finish the mark-as-read refresh before the last live update overtakes this page.
        await refreshed;
        second.ready = true;
        second.state = 'Seeding';
        x.f.available = second.id;
        await x.publish();
        return route.fulfill({ json: { catalog: pending, entries: [], offset: 0, total: 0 } });
      }
      await route.fallback();
    });
    await page.goto(x.app.url);
    await expect(page).toHaveURL(x.app.url + '/#/posts/' + x.f.id);
    await expect.poll(() => waiting).toBe(true);
    x.f.head = second.id;
    x.f.sequence = '43';
    refreshed = page.waitForResponse(
      async (r) => r.url().endsWith('/api/snapshot') && (await r.json()).posts[0].sequence === '43',
    );
    await x.publish();
    const body = page.locator('#post-reader .reader-body');
    await expect(body).toContainText('New text', { timeout: 5000 });
    release();
    first.ready = true;
    first.state = 'Seeding';
    x.f.head = x.f.available = first.id;
    x.f.sequence = '44';
    await x.publish();
    await expect(page.locator('#post-new-version')).toContainText('New version available');
    await expect(body).toContainText('New text');
    await expect(page.locator('#post-error')).not.toContainText('Superseded catalog');
    expect(x.commands.filter((c) => c.type === 'read_catalog_body').map((c) => c.catalog)).toEqual([
      second.id,
    ]);
  } finally {
    release();
    await cleanup(x.root, x.app);
  }
});

test('a late download from a removed owner cannot connect to another copy', async ({ page }) => {
  const root = await temporary(),
    hold = Promise.withResolvers<void>();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'reader test passphrase';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const { id } = await app.api('/api/publishing', { action: 'create_post', title: 'Variants' });
    const info = {
      name: 'payload.txt',
      length: 3,
      'piece length': 16384,
      pieces: createHash('sha1').update('abc').digest(),
    };
    const infohash = createHash('sha1').update(bencode.encode(info)).digest('hex');
    const entries = ['first', 'second'].map((name) => ({
      kind: 'torrent',
      name: name + '.torrent',
      data: Array.from(bencode.encode({ info, comment: name })),
    }));
    const { draft } = await app.api('/api/publishing', {
      action: 'save_draft',
      id,
      revision: 1,
      draft: { root: 1, pages: [{ id: 1, title: 'Variants', body: '', entries }] },
    });
    const [first, second] = draft.pages[0].entries.map((e) => e.data);
    expect([first.infohash, second.infohash]).toEqual([infohash, infohash]);
    expect(first.sha256).not.toBe(second.sha256);
    const read = app.url + '/#/own/' + id + '/read/1',
      preview = page.locator('#own-preview'),
      toggle = page.locator('#own-reader-toggle');

    const current = async () =>
      (await app!.api()).publishing.posts.find((p: { id: string }) => p.id === id);
    await expect.poll(async () => (await current())?.revision).toBe(2);
    const restore = await draftBackup(app, password);
    await page.goto(read + '/torrent/' + infohash);
    await expect(toggle).toHaveAccessibleName('Download');
    const matches = (r: import('@playwright/test').Request) =>
      r.url().endsWith('/api/commands') && r.postDataJSON().type === 'add_torrent';
    await page.route('**/api/commands', async (route) => {
      if (matches(route.request())) await hold.promise;
      await route.continue();
    });
    const requested = page.waitForRequest(matches);
    await toggle.click();
    const req = await requested;
    await app.deletePost('own', id);
    await expect.poll(current).toBeFalsy();
    await restore();
    await expect.poll(async () => (await current())?.revision).toBe(2);
    expect((await app.api()).transfers).toHaveLength(0);
    const answered = page.waitForResponse((r) => r.request() === req);
    hold.resolve();
    const answer = await answered;
    expect(answer.status()).toBe(400);
    expect((await answer.json()).error).toMatch(/post changed/i);
    expect((await app.api()).transfers).toHaveLength(0);
    const fresh = await current();
    await app.command({
      ...req.postDataJSON(),
      origin: { kind: 'own', id, instance: fresh.instance },
    });
    await expect
      .poll(async () => (await app!.api()).transfers.map((t) => t.id))
      .toEqual([infohash]);
  } finally {
    hold.resolve();
    await cleanup(root, app);
  }
});

for (const mode of ['press', 'menu', 'failure', 'edit'])
  test('stale reader control ' + mode, async ({ page }) => {
    const root = await temporary(),
      hold = Promise.withResolvers<void>();
    let app;
    try {
      app = await startApp(join(root, 'app'));
      const password = 'reader test passphrase';
      await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
      const { id } = await app.api('/api/publishing', { action: 'create_post', title: 'Variants' });
      const info = {
        name: 'payload.txt',
        length: 3,
        'piece length': 16384,
        pieces: createHash('sha1').update('abc').digest(),
      };
      const infohash = createHash('sha1').update(bencode.encode(info)).digest('hex');
      const entries = ['first', 'second'].map((name) => ({
        kind: 'torrent',
        name: name + '.torrent',
        data: Array.from(bencode.encode({ info, comment: name })),
      }));
      const { draft } = await app.api('/api/publishing', {
        action: 'save_draft',
        id,
        revision: 1,
        draft: { root: 1, pages: [{ id: 1, title: 'Variants', body: '', entries }] },
      });
      const [first, second] = draft.pages[0].entries.map((e) => e.data);
      expect([first.infohash, second.infohash]).toEqual([infohash, infohash]);
      expect(first.sha256).not.toBe(second.sha256);
      const read = app.url + '/#/own/' + id + '/read/1',
        preview = page.locator('#own-preview'),
        toggle = page.locator('#own-reader-toggle');

      const current = async () =>
        (await app!.api()).publishing.posts.find((p: { id: string }) => p.id === id);
      await expect.poll(async () => (await current())?.revision).toBe(2);
      const restore = await draftBackup(app, password);
      await page.addInitScript(() => {
        (window as any).EventSource = class extends EventTarget {
          constructor() {
            super();
            (window as any).events = this;
          }
          close() {}
        };
      });
      const dispatch = async () =>
        page.evaluate(
          (s) =>
            (window as any).events.dispatchEvent(
              new MessageEvent('snapshot', { data: JSON.stringify(s) }),
            ),
          await app!.api(),
        );
      const menu = page
        .locator('.post-row[data-key="own:' + id + '"]')
        .getByRole('button', { name: /Actions for/ });
      const seen: string[] = [];
      const edit = mode === 'edit';
      await page.route('**/api/commands', async (route) => {
        const c = route.request().postDataJSON();
        if (c.type === 'add_torrent') {
          seen.push(c.type);
          return route.fulfill({ status: 400, json: { error: 'First copy failed' } });
        }
        if (c.type === 'prepare_post_edit' && edit) await hold.promise;
        await route.continue();
      });
      await page.goto(read + (edit ? '' : '/torrent/' + infohash));
      const error = page.locator('#own-reader-error');
      let pending;
      if (edit) {
        pending = page.waitForResponse(
          (r) =>
            r.url().endsWith('/api/commands') &&
            r.request().postDataJSON().type === 'prepare_post_edit',
        );
        const sent = page.waitForRequest(
          (r) => r.url().endsWith('/api/commands') && r.postDataJSON().type === 'prepare_post_edit',
        );
        await page.locator('#own-toggle').click();
        await sent;
      } else {
        await expect(toggle).toHaveAccessibleName('Download');
        if (mode === 'press') {
          await toggle.hover();
          await page.mouse.down();
        }
        if (mode === 'menu') {
          await menu.click();
          await expect(menu).toHaveAttribute('aria-expanded', 'true');
        }
        if (mode === 'failure') {
          await toggle.click();
          await expect(error).toContainText('First copy failed');
        }
      }
      await app.deletePost('own', id);
      await expect.poll(current).toBeFalsy();
      await restore();
      await expect.poll(async () => (await current())?.revision).toBe(2);

      const latest = await current();
      if (edit) {
        hold.resolve();
        const answer = await pending!;
        expect(answer.status()).toBe(400);
        return;
      }
      const reload = page.waitForResponse(
        (r) =>
          r.url().endsWith('/api/publishing') &&
          r.request().postDataJSON().action === 'inspect_entry' &&
          r.request().postDataJSON().instance === latest.instance,
      );
      await dispatch();
      await reload;
      await expect(toggle).toHaveAccessibleName('Download');
      if (mode === 'press') await page.mouse.up();
      await page.evaluate(
        () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
      );
      if (mode === 'press') await page.waitForTimeout(300);
      if (mode === 'press') expect(seen).toEqual([]);
      if (mode === 'menu') expect(await menu.getAttribute('aria-expanded')).not.toBe('true');
      if (mode === 'failure') expect(await error.isVisible()).toBe(false);
    } finally {
      hold.resolve();
      await cleanup(root, app);
    }
  });
