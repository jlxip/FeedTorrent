import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { cleanup, startApp, temporary } from './helpers.mjs';
const hash = (n: number) => n.toString(16).padStart(40, '0');
async function fixture(page) {
  const root = await temporary(),
    app = await startApp(join(root, 'app')),
    state = await app.api(),
    context = page.context();
  const catalog = (n: number) => ({
    id: hash(n),
    name: 'Page ' + n,
    total: 12,
    state: 'Seeding',
    error: '',
    ready: true,
    previous: null,
    archive: null,
    foreign_post: null,
    count: 1,
    indexed: 1,
  });
  const post = {
    id: hash(100),
    name: 'Notebook',
    local_name: 'Notebook',
    magnet: 'magnet:?xs=urn:btpk:' + 'b'.repeat(64),
    mode: 'current_catalog',
    automatic_limit: null,
    sequence: '0',
    head: hash(1),
    available: hash(1),
    state: 'Following',
    error: '',
    update_peers: 0,
    last_checked_ms: 0,
    mirror_status: '',
    catalogs: [catalog(1), catalog(2), catalog(3)],
  };
  state.posts = [post];
  state.library_posts = [
    {
      post_kind: 'followed',
      id: post.id,
      name: post.name,
      representative: hash(1),
      catalog_ids: [hash(1), hash(2)],
      state: 'Ready',
      error: '',
    },
  ];
  state.transfers = [1, 2, 3].map((n) => ({
    id: hash(n),
    name: 'Page ' + n,
    total: 12,
    verified: 12,
    state: 'Seeding',
    active: true,
    progress: 1,
    down: 0,
    up: 0,
    peers: 0,
    held: false,
    approval_size: null,
    files: [{ name: 'metadata/body.md', length: 12, verified: 12, ready: true }],
    save_path: '/Downloads',
    kind: 'catalog',
    post: post.id,
    error: '',
    warning: '',
    pinned: false,
    protected_by: [],
    used_by: [],
  }));
  const records = [
      { catalog: hash(1), sequence: '0' },
      { catalog: hash(2), sequence: '9007199254740993' },
    ],
    commands: any[] = [];
  let fail = false,
    gate: (() => void) | null = null,
    release: (() => void) | null = null;
  await context.addInitScript(() => {
    class Events extends EventTarget {
      onerror: any = null;
      constructor() {
        super();
        (window as any).__versionEvents = this;
      }
    }
    (window as any).EventSource = Events;
  });
  await context.route('**/api/snapshot', (r) => r.fulfill({ json: state }));
  const body = (id: string) => ({
    kind: 'document',
    children: [
      {
        kind: 'p',
        children: [
          { kind: 'text', text: id === hash(3) ? 'Child text' : 'Root text', children: [] },
        ],
      },
    ],
  });
  const dates = (id: string) => ({
    created_at: 1794009600,
    updated_at: id === hash(2) ? 1794009601 : 1794009600,
  });
  const entries = (id: string) =>
    id === hash(3)
      ? []
      : [
          {
            index: 0,
            source_name: 'child.torrent',
            name: 'Child',
            length: 100,
            kind: 'catalog',
            infohash: hash(3),
            total: 12,
            state: 'Available',
            error: '',
            post_magnet: null,
            files: [],
          },
        ];
  await context.route('**/api/commands', async (r) => {
    const c = r.request().postDataJSON();
    commands.push(c);
    if (c.type === 'read_post_version') {
      const matches = records.filter(
          (v) => v.catalog === c.catalog && (c.sequence == null || v.sequence === c.sequence),
        ),
        value = { sequence: matches.length === 1 ? matches[0].sequence : null };
      if (gate) {
        const notify = gate;
        gate = null;
        await new Promise<void>((resolve) => {
          release = resolve;
          notify();
        });
      }
      return fail
        ? r.fulfill({ status: 503, json: { error: 'Unavailable' } })
        : r.fulfill({ json: value });
    }
    if (c.type === 'read_post_history')
      return r.fulfill({
        json: {
          post_kind: 'followed',
          id: post.id,
          versions: [1, 2].map((n) => ({ ...catalog(n), ...dates(hash(n)), pinned: false })),
        },
      });
    if (c.type === 'read_peers') return r.fulfill({ json: { id: c.id, peers: [] } });
    if (c.type === 'catalog_page')
      return r.fulfill({
        json: {
          catalog: post.catalogs.find((v) => v.id === c.catalog),
          ...dates(c.catalog),
          entries: entries(c.catalog),
          offset: 0,
          total: entries(c.catalog).length,
        },
      });
    if (c.type === 'read_catalog_body') return r.fulfill({ json: { body: body(c.catalog) } });
    if (c.type === 'read_content')
      return r.fulfill({
        json: {
          id: c.id,
          name: c.id === hash(3) ? 'Child' : 'Notebook',
          total: 12,
          kind: 'catalog',
          ...dates(c.id),
          previous: c.id === hash(2) ? hash(1) : null,
          files: [],
          entries: entries(c.id),
          count: entries(c.id).length,
          offset: 0,
          body: body(c.id),
          body_state: 'ready',
          body_error: '',
          error: '',
        },
      });
    return r.fulfill({ json: { ok: true } });
  });
  return {
    root,
    app,
    post,
    state,
    records,
    commands,
    publish: () =>
      page.evaluate(
        (s) =>
          (window as any).__versionEvents.dispatchEvent(
            new MessageEvent('snapshot', { data: JSON.stringify(s) }),
          ),
        state,
      ),
    fail: (v: boolean) => (fail = v),
    hold: () =>
      new Promise<void>((resolve) => {
        gate = resolve;
      }),
    release: () => release?.(),
  };
}

test('reading version zero survives updates, nested pages, reload and Back until another version opens', async ({
  page,
}, info) => {
  const f = await fixture(page);
  try {
    await page.goto(f.app.url + '/#/posts/' + f.post.id);
    const help = page.locator('#post-help'),
      row = page.locator('#post-reader .reader-dates');
    await expect(row.locator('time')).toHaveCount(1);
    await expect(row).not.toContainText('Updated');
    await expect(help).toContainText('Version 0');
    await page.locator('#post-info').focus();
    await expect(help).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();
    f.records.push({ catalog: hash(1), sequence: '1' });
    f.post.sequence = '1';
    await f.publish();
    await expect(help).toContainText('Version 0');
    const child = page.locator('#post-reader').getByRole('link', { name: 'Child', exact: true });
    await expect(child).toHaveAttribute(
      'href',
      `#/posts/${f.post.id}/${hash(1)}/0/torrent/${hash(3)}`,
    );
    await child.click();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Child text');
    await expect(row.locator('.reader-publisher')).toHaveText('By 🔒🔔🔒🔔🔒🔔🔒🔔');
    await expect(help).toContainText('Version 0');
    await page.reload();
    await expect(help).toContainText('Version 0');
    await page.goBack();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Root text');
    await expect(help).toContainText('Version 0');
    f.post.head = hash(2);
    f.post.available = hash(2);
    f.post.sequence = '9007199254740993';
    await f.publish();
    await expect(help).toContainText('Version 0');
    await page.locator('#post-open-latest').click();
    await expect(help).toContainText('Version 9007199254740993');
    await expect(row.locator('time')).toHaveCount(2);
    await expect(row).toContainText('Updated');
    for (const width of [1280, 320])
      for (const theme of ['light', 'dark'] as const) {
        await page.setViewportSize({ width, height: 740 });
        await page.emulateMedia({ colorScheme: theme });
        await expect
          .poll(() => page.locator('html').evaluate((e) => e.classList.contains('dark')))
          .toBe(theme === 'dark');
        await page.locator('#post-info').click();
        await expect(help).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        await page.screenshot({
          path: info.outputPath(`reading-version-${width}-${theme}.png`),
          animations: 'disabled',
        });
      }
  } finally {
    f.release();
    await cleanup(f.root, f.app);
  }
});

test('followed History preserves Library context through new tabs, nested routes and breadcrumbs', async ({
  page,
  context,
}) => {
  const f = await fixture(page);
  let other;
  try {
    await page.goto(f.app.url + '/#/posts/' + f.post.id);
    await expect(page.locator('#post-help')).toContainText('Version 0');
    await page.locator('#post-history summary').click();
    const link = page.locator(`#post-history a[href^="#/library/${hash(2)}?post="]`);
    await expect(link).toBeVisible();
    const href = await link.getAttribute('href');
    other = await context.newPage();
    await other.goto(f.app.url + '/' + href);
    await expect(other.locator('#torrent-help')).toContainText('Version 9007199254740993');
    const row = other.locator('#library-reader .reader-dates');
    await expect(row.locator('time')).toHaveCount(2);
    await expect(row.locator('.reader-publisher')).toHaveText('By 🔒🔔🔒🔔🔒🔔🔒🔔');
    const child = other
      .locator('#library-reader')
      .getByRole('link', { name: 'Child', exact: true });
    await expect(child).toHaveAttribute(
      'href',
      `#/library/${hash(2)}/torrent/${hash(3)}?post=${f.post.id}&seq=9007199254740993`,
    );
    await child.click();
    await expect(other.locator('#library-reader .reader-body')).toContainText('Child text');
    await expect(other.locator('#torrent-help')).toContainText('Version 9007199254740993');
    await expect(row.locator('time')).toHaveCount(1);
    await expect(row.locator('.reader-publisher')).toHaveCount(0);
    await expect(row).not.toContainText('Updated');
    await other.reload();
    await expect(other.locator('#torrent-help')).toContainText('Version 9007199254740993');
    await other.locator('#library-reader .reader-breadcrumb a').last().click();
    await expect(other.locator('#library-reader .reader-body')).toContainText('Root text');
    await expect(other).toHaveURL(f.app.url + `/#/library/${hash(2)}?post=${f.post.id}`);
    await expect(other.locator('#torrent-help')).toContainText('Version 9007199254740993');
    await expect(row.locator('time')).toHaveCount(2);
    await expect(row).toContainText('Updated');
    await other.locator('#library-reader .reader-history summary').click();
    await other.getByRole('link', { name: 'Previous version', exact: true }).click();
    await expect(other.locator('#torrent-help')).toContainText('Version 0');
    await expect(row.locator('time')).toHaveCount(1);
    await expect(row).not.toContainText('Updated');
    await other.goBack();
    await expect(other.locator('#torrent-help')).toContainText('Version 9007199254740993');
    await expect(row.locator('time')).toHaveCount(2);
    expect(
      f.commands
        .filter((c) => c.type === 'read_content')
        .every((c) => !c.id.includes('?') && !c.parent?.includes('?')),
    ).toBe(true);
    await other.goto(f.app.url + '/#/library/' + hash(1));
    await expect(other.locator('#library-reader .reader-body')).toContainText('Root text');
    await expect(other.locator('#torrent-help')).not.toContainText('Version');
    await other.goto(f.app.url + '/#/library/' + hash(1) + '?post=' + hash(200));
    await expect(row.locator('time')).toHaveCount(1);
    await expect(row.locator('.reader-publisher')).toHaveCount(0);
    await link.click();
    await expect(page.locator('#torrent-help')).toContainText('Version 9007199254740993');
    await page.goBack();
    await expect(page.locator('#post-help')).toContainText('Version 0');
  } finally {
    await other?.close();
    f.release();
    await cleanup(f.root, f.app);
  }
});

test('ambiguous, invalid and failed selections stay unknown and late version replies cannot replace another reading', async ({
  page,
}) => {
  const f = await fixture(page);
  try {
    f.records.push({ catalog: hash(1), sequence: '1' });
    f.post.head = hash(2);
    f.post.available = hash(2);
    f.post.sequence = '9007199254740993';
    await page.goto(f.app.url + `/#/posts/${f.post.id}/${hash(1)}`);
    await expect(page.locator('#post-help')).toContainText('Version unknown');
    await page.goto(f.app.url + `/#/posts/${f.post.id}/${hash(1)}/999`);
    await expect(page.locator('#post-help')).toContainText('Version unknown');
    await expect(page.locator('#post-help')).not.toContainText('Version 999');
    const pending = f.hold();
    await page.goto(f.app.url + `/#/posts/${f.post.id}/${hash(2)}`);
    await pending;
    await page.evaluate(
      (h) => {
        location.hash = h;
      },
      `#/posts/${f.post.id}/${hash(1)}/0`,
    );
    await expect(page.locator('#post-help')).toContainText('Version 0');
    f.release();
    await expect(page.locator('#post-help')).not.toContainText('Version 9007199254740993');
    await page.evaluate(() => (window as any).__versionEvents.onerror());
    await expect(page.locator('#post-help')).toContainText('Version 0');
    await f.publish(); // A fragment navigation does not reconnect the deliberately disconnected document.
    f.fail(true);
    await page.goto(f.app.url + `/#/posts/${f.post.id}/${hash(1)}/1`);
    await expect(page.locator('#post-reader .reader-body')).toContainText('Root text');
    await expect(page.locator('#post-help')).toContainText('Version unknown');
    f.fail(false);
    await page.evaluate(() => (window as any).__versionEvents.onerror());
    await f.publish();
    await expect(page.locator('#post-help')).toContainText('Version 1');
    await expect(page.locator('#post-reader .reader-dates time')).toHaveCount(1);
    await expect(page.locator('#post-reader .reader-dates')).not.toContainText('Updated');
  } finally {
    f.release();
    await cleanup(f.root, f.app);
  }
});
