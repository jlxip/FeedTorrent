import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { cleanup, startApp, temporary } from './helpers.mjs';
const hash = (n: number) => n.toString(16).padStart(40, '0');
async function fixture(page, samePointers = false) {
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
          previous: c.id === hash(2) || (samePointers && c.id === hash(3)) ? hash(1) : null,
          archive: samePointers && c.id !== hash(1) ? hash(1) : null,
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

test('an unversioned opening stays bounded if the catalog returns before its snapshot', async ({
  page,
}) => {
  const f = await fixture(page);
  try {
    const first = hash(1),
      other = hash(2),
      through = '9007199254740993',
      latest = '9007199254740994';
    Object.assign(f.post, { head: other, available: other, sequence: through });
    // The engine has already observed the next change, but the reader has not.
    f.records.push({ catalog: first, sequence: latest });
    const marks = () =>
      f.commands
        .filter((c) => c.type === 'mark_catalog_read' && c.catalog === first)
        .map(({ sequence, through }) => ({ sequence, through }));
    let fail = true;
    await page.route('**/api/commands', (route) => {
      const c = route.request().postDataJSON();
      if (fail && c.type === 'mark_catalog_read' && c.catalog === first)
        return route.fulfill({ status: 503, json: { error: 'First mark failed' } });
      return route.fallback();
    });
    await page.goto(f.app.url + '/#/posts/' + f.post.id + '/' + first);
    await expect(page.locator('#post-error')).toContainText('First mark failed');
    Object.assign(f.post, { head: first, available: first, sequence: latest });
    fail = false;
    await f.publish();
    await expect.poll(marks).toHaveLength(1);
    await page.reload();
    await expect.poll(marks).toHaveLength(2);
    expect(marks()).toEqual([
      { sequence: null, through },
      { sequence: null, through },
    ]);
    await expect(page.locator('#post-help')).toContainText('Version unknown');
  } finally {
    f.release();
    await cleanup(f.root, f.app);
  }
});

test('a child catalog keeps its own reading bound from opening through reload', async ({
  page,
}) => {
  const f = await fixture(page),
    response = Promise.withResolvers<void>();
  try {
    const parent = hash(1),
      child = hash(3),
      through = '9007199254740994',
      later = '9007199254740996';
    const marks = () =>
      f.commands
        .filter((c) => c.type === 'mark_catalog_read' && c.catalog === child)
        .map(({ sequence, through }) => ({ sequence, through }));
    await page.goto(f.app.url + '/#/posts/' + f.post.id + '/' + parent + '/0');
    await expect(page.locator('#post-help')).toContainText('Version 0');
    Object.assign(f.post, { head: child, available: child, sequence: through });
    f.records.push({ catalog: child, sequence: through });
    await f.publish();
    await page.route('**/api/commands', async (route) => {
      const c = route.request().postDataJSON();
      if (c.type === 'read_content' && c.id === child) await response.promise;
      return route.fallback();
    });
    await page.locator('#post-reader').getByRole('link', { name: 'Child', exact: true }).click();
    await expect.poll(marks).toHaveLength(1);
    response.resolve();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Child text');
    f.records.push(
      { catalog: hash(2), sequence: '9007199254740995' },
      { catalog: child, sequence: later },
    );
    f.post.sequence = later;
    await f.publish();
    await page.reload();
    await expect.poll(marks).toHaveLength(2);
    expect(marks()).toEqual([
      { sequence: null, through },
      { sequence: null, through },
    ]);
    await expect(page.locator('#post-help')).toContainText('Version 0');
  } finally {
    response.resolve();
    f.release();
    await cleanup(f.root, f.app);
  }
});

test('a breadcrumb inferred from a pasted URL must confirm its catalog reference', async ({
  page,
}) => {
  const f = await fixture(page);
  try {
    const parent = hash(1),
      mid = hash(2),
      child = hash(3);
    Object.assign(f.post, { head: mid, available: parent, sequence: '9007199254740993' });
    await page.route('**/api/commands', (route) => {
      const c = route.request().postDataJSON();
      if (c.type === 'read_content' && c.id === mid)
        return route.fulfill({ status: 503, json: { error: 'Bad intermediate link' } });
      return route.fallback();
    });
    await page.goto(
      f.app.url +
        '/#/posts/' +
        f.post.id +
        '/' +
        parent +
        '/0/torrent/' +
        mid +
        '/torrent/' +
        child,
    );
    const reader = page.locator('#post-reader');
    await expect(reader.locator('.reader-body')).toContainText('Child text');
    await reader.locator('.reader-breadcrumb a').last().click();
    await expect(page.locator('#post-view')).toContainText('Bad intermediate link');
    expect(
      f.commands.filter((c) => c.type === 'mark_catalog_read' && c.catalog === mid),
    ).toHaveLength(0);
  } finally {
    f.release();
    await cleanup(f.root, f.app);
  }
});

test('a resolved version on a nested link keeps its original parent in browser history', async ({
  page,
}) => {
  const f = await fixture(page);
  try {
    const root = f.app.url + '/#/posts/' + f.post.id + '/' + hash(1),
      parent = root + '/torrent/' + hash(2),
      reader = page.locator('#post-reader'),
      crumbs = reader.locator('.reader-breadcrumb a');
    await page.goto(parent);
    await expect(page.locator('#post-help')).toContainText('Version 0');
    const pending = f.hold();
    await reader.getByRole('link', { name: 'Child', exact: true }).click();
    await pending;
    await expect(reader.locator('.reader-body')).toContainText('Child text');
    const child = page.url();
    await expect(crumbs).toHaveCount(2);
    await expect(crumbs.last()).toHaveText('Notebook');
    await crumbs.last().click();
    await expect(page).toHaveURL(parent);
    f.release();
    await page.goForward();
    await expect(page).toHaveURL(child);
    await expect(reader.locator('.reader-body')).toContainText('Child text');

    f.post.sequence = '9007199254740994';
    f.records.push({ catalog: hash(1), sequence: f.post.sequence });
    await f.publish();
    await crumbs.first().click();
    await expect(page).toHaveURL(root + '/0');
    await expect(page.locator('#post-help')).toContainText('Version 0');
    expect(
      f.commands.filter((c) => c.type === 'mark_catalog_read' && c.catalog === hash(1)).at(-1)
        ?.sequence,
    ).toBe('0');
  } finally {
    f.release();
    await cleanup(f.root, f.app);
  }
});

test('an ordinary row sharing a history pointer keeps its index in a new tab', async ({
  page,
  context,
}) => {
  const f = await fixture(page);
  try {
    const child = hash(3),
      parent = f.post.catalogs[0];
    Object.assign(parent, { previous: child });
    Object.assign(f.post, { head: child, sequence: '9007199254740994' });
    f.records.push({ catalog: child, sequence: f.post.sequence });
    const reads: any[] = [];
    await context.route('**/api/commands', async (route) => {
      const c = route.request().postDataJSON();
      if (c.type === 'catalog_page') {
        const entry = {
          index: 0,
          source_name: 'file.torrent',
          name: 'File',
          length: 100,
          kind: 'torrent',
          infohash: child,
          total: 12,
          state: 'Available',
          error: '',
          post_magnet: null,
          files: [],
        };
        return route.fulfill({ json: { catalog: parent, entries: [entry], total: 1, offset: 0 } });
      }
      if (c.type === 'read_content' && c.id === child) {
        reads.push(c);
        const kind = c.index === 0 ? 'torrent' : 'catalog';
        return route.fulfill({
          json: {
            id: child,
            name: 'File preview',
            kind,
            files: [],
            entries: [],
            count: 0,
            offset: 0,
            body: null,
            body_state: 'metadata',
            body_error: '',
            error: '',
          },
        });
      }
      return route.fallback();
    });
    await page.goto(f.app.url + '/#/posts/' + f.post.id + '/' + parent.id + '/0');
    const link = page.locator('#post-reader').getByRole('link', { name: 'File', exact: true });
    const href = await link.evaluate((a: HTMLAnchorElement) => a.href);
    const other = await context.newPage();
    try {
      await other.goto(href);
      await expect(other.locator('#post-view')).toContainText('File preview');
      expect(reads[0]).toMatchObject({ parent: parent.id, index: 0 });
      expect(
        f.commands.filter((c) => c.type === 'mark_catalog_read' && c.catalog === child),
      ).toHaveLength(0);
    } finally {
      await other.close();
    }
  } finally {
    f.release();
    await cleanup(f.root, f.app);
  }
});

test('reading a saved version on Back and reload does not mark a later return to that catalog', async ({
  page,
}) => {
  const f = await fixture(page);
  try {
    const first = hash(1),
      other = hash(2);
    const help = page.locator('#post-help');
    const marked = () =>
      f.commands
        .filter((c) => c.type === 'mark_catalog_read' && c.catalog === first)
        .map((c) => c.sequence);
    await page.goto(f.app.url + '/#/posts/' + f.post.id + '/' + first);
    await expect(help).toContainText('Version 0');
    await expect.poll(marked).toHaveLength(1);
    Object.assign(f.post, { head: other, available: other, sequence: '9007199254740993' });
    await f.publish();
    await page.locator('#post-open-latest').click();
    await expect(help).toContainText('Version 9007199254740993');
    f.records.push({ catalog: first, sequence: '9007199254740994' });
    Object.assign(f.post, { head: first, available: first, sequence: '9007199254740994' });
    await f.publish();
    await page.goBack();
    await expect(help).toContainText('Version 0');
    await expect.poll(marked).toHaveLength(2);
    await page.reload();
    await expect(help).toContainText('Version 0');
    await expect.poll(marked).toHaveLength(3);
    expect(marked().slice(1)).toEqual(['0', '0']);
    await page.goto(f.app.url + '/#/posts/' + f.post.id + '/' + first + '/9007199254740994');
    await expect(help).toContainText('Version 9007199254740994');
    await expect.poll(marked).toHaveLength(4);
    expect(marked()[3]).toBe('9007199254740994');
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
    const pending = f.hold();
    await other.goto(f.app.url + '/' + href);
    await pending;
    const child = other
      .locator('#library-reader')
      .getByRole('link', { name: 'Child', exact: true });
    const original = await child.elementHandle();
    f.release();
    await expect(other.locator('#torrent-help')).toContainText('Version 9007199254740993');
    expect(await original!.evaluate((element) => element.isConnected)).toBe(true);
    const copy = other.locator('#creation-copy-magnet'),
      download = other.locator('#creation-download');
    await expect(copy).toBeVisible();
    await expect(download).toHaveAttribute('href', './api/torrent?id=' + hash(2));
    await other.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text: string) => {
            (window as any).copied = text;
            throw Error('Clipboard access denied');
          },
        },
      });
    });
    await copy.click();
    await expect(other.locator('#torrent-error')).toContainText('Clipboard access denied');
    expect(await other.evaluate(() => (window as any).copied)).toBe(
      'magnet:?xt=urn:btih:' + hash(2),
    );
    await expect(other.locator('#creation-error')).toBeEmpty();
    const row = other.locator('#library-reader .reader-dates');
    await expect(row.locator('time')).toHaveCount(2);
    await expect(row.locator('.reader-publisher')).toHaveText('By 🔒🔔🔒🔔🔒🔔🔒🔔');
    await expect(child).toHaveAttribute(
      'href',
      `#/library/${hash(2)}/torrent/${hash(3)}?post=${f.post.id}&seq=9007199254740993`,
    );
    await child.click();
    await expect(other.locator('#library-reader .reader-body')).toContainText('Child text');
    await expect(download).toHaveAttribute('href', './api/torrent?id=' + hash(3));
    await expect(other.locator('#torrent-error')).toBeHidden();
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

test('reading chooses the latest usable catalog sequence under an incompatible update', async ({
  page,
}) => {
  const f = await fixture(page);
  try {
    Object.assign(f.post, { sequence: '9', head_sequence: '0' });
    await page.goto(f.app.url + '/#/posts/' + f.post.id);
    const help = page.locator('#post-help');
    await expect(help).toContainText('Version 0');
    Object.assign(f.post, {
      head: hash(2),
      available: hash(2),
      sequence: '9007199254740994',
      head_sequence: '9007199254740993',
    });
    await f.publish();
    await expect(help).toContainText('Version 0');
    await page.locator('#post-open-latest').click();
    await expect(help).toContainText('Version 9007199254740993');
    expect(f.commands.filter((c) => c.type === 'read_post_version').map((c) => c.sequence)).toEqual(
      ['0', '9007199254740993'],
    );
  } finally {
    await cleanup(f.root, f.app);
  }
});

for (const area of ['library', 'nested'])
  test('shared history magnets resolve the target version from ' + area, async ({ page }) => {
    const f = await fixture(page, true);
    try {
      const nested = area === 'nested',
        parent = nested ? hash(3) : hash(2);
      const start = nested
        ? '#/posts/' + f.post.id + '/' + hash(2) + '/9007199254740993/torrent/' + hash(3)
        : '#/library/' + hash(2) + '?post=' + f.post.id;
      await page.goto(f.app.url + '/' + start);
      const summary = page.locator(
        (nested ? '#post-reader' : '#library-reader') + ' .reader-history:not([hidden]) summary',
      );
      await summary.click();
      const previous = page.getByRole('link', { name: 'Previous version', exact: true });
      const archive = page.getByRole('link', { name: 'Archive', exact: true });
      expect(await archive.getAttribute('href')).not.toBe(await previous.getAttribute('href'));
      await archive.click();
      await expect(page.locator('#torrent-help')).toContainText('Version 0');
      const last = () =>
        f.commands.filter((c) => c.type === 'read_content' && c.id === hash(1)).at(-1);
      await expect.poll(last).toMatchObject({ parent, pointer: 'archive' });
      f.commands.length = 0;
      await page.reload();
      await expect(page.locator('#torrent-help')).toContainText('Version 0');
      await expect.poll(last).toMatchObject({ parent, pointer: 'archive' });
      await page.goBack();
      await expect(page.locator(nested ? '#post-help' : '#torrent-help')).toContainText(
        'Version 9007199254740993',
      );
      await summary.click();
      await previous.click();
      await expect.poll(last).toMatchObject({ parent, pointer: 'previous' });
      const referrer = f.state.transfers.find((t: any) => t.id === parent);
      referrer.files = [];
      f.commands.length = 0;
      await page.reload();
      await expect(page.locator('#torrent-help')).toContainText('Version 0');
      await expect.poll(last).toBeTruthy();
      expect(last().parent).toBeUndefined();
      expect(last().pointer).toBeUndefined();
    } finally {
      await cleanup(f.root, f.app);
    }
  });
