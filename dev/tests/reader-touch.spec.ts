import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { cleanup, startApp, temporary } from './helpers.mjs';

test('reader info, nested pages and file actions work with touch', async ({
  browser,
  browserName,
}, info) => {
  const root = await temporary();
  let app, context;
  try {
    app = await startApp(join(root, 'app'));
    const snapshot = await app.api(),
      id = 'd'.repeat(40),
      home = '1'.repeat(40),
      child = '2'.repeat(40),
      commands: any[] = [];
    const catalog = (id: string, name: string) => ({
      id,
      name,
      total: 12,
      state: 'Seeding',
      error: '',
      ready: true,
      previous: null,
      archive: null,
      foreign_post: null,
      count: 2,
      indexed: 2,
    });
    snapshot.posts = [
      {
        id,
        name: 'Notebook',
        local_name: 'Notebook',
        magnet: 'magnet:?xs=urn:btpk:' + 'a'.repeat(64),
        mode: 'current_catalog',
        automatic_limit: 8388608,
        sequence: '1',
        head: home,
        available: home,
        state: 'Following',
        error: '',
        update_peers: 3,
        last_checked_ms: 0,
        mirror_status: '',
        catalogs: [catalog(home, 'Home'), catalog(child, 'Child')],
      },
    ];
    snapshot.transfers = [
      {
        id: child,
        name: 'Child',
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
        post: id,
        error: '',
        warning: '',
        pinned: false,
        protected_by: [],
      },
    ];
    snapshot.transfers.push({ ...snapshot.transfers[0], id: home, name: 'Home' });
    snapshot.library_posts = [
      { post_kind: 'followed', id, name: 'Notebook', catalog_ids: [home], representative: home },
    ];
    snapshot.editable_posts = [id];
    context = await browser.newContext({ viewport: { width: 320, height: 740 }, hasTouch: true });
    const page = await context.newPage();
    await page.addInitScript(() => {
      class Events extends EventTarget {}
      (window as any).EventSource = Events;
    });
    await page.route('**/api/snapshot', (r) => r.fulfill({ json: snapshot }));
    await page.route('**/api/commands', (r) => {
      const c = r.request().postDataJSON();
      commands.push(c);
      if (c.type === 'set_pin') {
        const t = snapshot.transfers.find((t) => t.id === c.id);
        t.pinned = c.pinned;
        t.protected_by = [t.id];
      }
      if (c.type === 'read_content')
        return r.fulfill({
          json: {
            id: child,
            name: 'Child',
            total: 12,
            kind: 'catalog',
            files: [],
            entries: [],
            count: 0,
            offset: 0,
            body: {
              kind: 'document',
              children: [
                { kind: 'p', children: [{ kind: 'text', text: 'Child text', children: [] }] },
              ],
            },
            body_state: 'ready',
            body_error: '',
            error: '',
          },
        });
      if (c.type === 'catalog_page')
        return r.fulfill({
          json: {
            catalog: snapshot.posts[0].catalogs.find((p) => p.id === c.catalog),
            offset: 0,
            total: 2,
            entries: [
              {
                index: 0,
                name: 'Child',
                source_name: 'child.torrent',
                length: 100,
                total: null,
                kind: 'catalog',
                infohash: child,
                state: 'Available',
                error: '',
                post_magnet: null,
                files: [],
              },
              {
                index: 1,
                name: 'notes.txt',
                source_name: 'notes.txt',
                length: 12,
                total: null,
                kind: 'file',
                infohash: null,
                state: 'Available',
                error: '',
                post_magnet: null,
                files: [],
              },
            ],
          },
        });
      if (c.type === 'read_catalog_body')
        return r.fulfill({
          json: {
            body: {
              kind: 'document',
              children: [
                {
                  kind: 'p',
                  children: [
                    {
                      kind: 'text',
                      text: c.catalog === home ? 'Home text' : 'Child text',
                      children: [],
                    },
                  ],
                },
              ],
            },
          },
        });
      return r.fulfill({ json: { ok: true } });
    });
    await page.goto(app.url + '/#/posts/' + id);
    await expect(page.locator('#post-reader .reader-body')).toContainText('Home text');
    // Firefox protocol quads lose precision at fractional positions; DOM sizes retain the 44px boundary.
    const infoButton = page.locator('#post-info');
    const box = await infoButton.evaluate((el) => {
      const { width, height } = el.getBoundingClientRect();
      return { width, height };
    });
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await infoButton.tap();
    await expect(page.locator('#post-help')).toBeVisible();
    await page.locator('#post-title').tap();
    await expect(page.locator('#post-help')).toBeHidden();
    const linked = page
        .locator('#post-reader')
        .getByRole('button', { name: 'Linked torrent', exact: true }),
      tooltip = page.locator('#action-tooltip');
    const linkedBox = await linked.evaluate((el) => {
      const { width, height } = el.getBoundingClientRect();
      return { width, height };
    });
    expect(linkedBox.width).toBeGreaterThanOrEqual(44);
    expect(linkedBox.height).toBeGreaterThanOrEqual(44);
    const route = page.url();
    await linked.tap();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveText('Linked torrent');
    expect(page.url()).toBe(route);
    await page.locator('#post-title').tap();
    await expect(tooltip).toBeHidden();
    await linked.tap();
    await expect(tooltip).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(tooltip).toBeHidden();
    await linked.tap();
    await expect(tooltip).toBeVisible();
    await page.locator('#post-reader .reader-name a').first().tap();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Child text');
    await expect(tooltip).toBeHidden();
    await expect(page.locator('#post-reader .content-totals [role=status]')).toHaveText('Seeding');
    await expect(page.locator('#post-reader .content-status')).toBeHidden();
    const toolbar = page.locator('#post-reader .reader-action-icons');
    await toolbar.getByRole('button', { name: 'Show in Folder', exact: true }).tap();
    await expect
      .poll(() => commands.filter((c) => c.type === 'reveal'))
      .toEqual([{ type: 'reveal', id: child, file: null }]);
    await page.locator('#post-reader .reader-breadcrumb a').first().tap();
    await expect(page.locator('#post-reader .reader-body')).toContainText('Home text');
    await page
      .locator('#post-reader .reader-row')
      .getByRole('button', { name: 'Show in Folder', exact: true })
      .tap();
    await expect
      .poll(() => commands.some((c) => c.type === 'reveal_entry' && c.index === 1))
      .toBe(true);
    const pin = toolbar.getByRole('button', { name: 'Pin', exact: true });
    const edit = page.locator('#post-edit');
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await expect
        .poll(() => page.locator('html').evaluate((e) => e.classList.contains('dark')))
        .toBe(theme === 'dark');
      const icons = await toolbar.locator('.btn:visible').evaluateAll((nodes) =>
        nodes.map((e) => {
          const r = e.getBoundingClientRect();
          return {
            label: e.getAttribute('aria-label'),
            x: r.x,
            y: r.y,
            right: r.right,
            width: r.width,
            height: r.height,
            text: e.textContent,
          };
        }),
      );
      expect(icons.map((b) => b.label)).toEqual([
        'Copy post magnet',
        'History',
        'Refresh',
        'Show in Folder',
        'Pin',
        'Remove',
      ]);
      for (const box of icons) {
        expect(box.width).toBe(44);
        expect(box.height).toBe(44);
        expect(box.y).toBe(icons[0].y);
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(320);
        expect(box.text).toBe('');
      }
      expect((await edit.boundingBox())!.y).toBeGreaterThan(icons[0].y);
      await page.screenshot({ path: info.outputPath('actions-' + theme + '.png') });
    }
    const cdp = browserName === 'chromium' ? await context.newCDPSession(page) : null;
    for (const dismissal of ['outside', 'Escape']) {
      await pin.scrollIntoViewIfNeeded();
      const pinBox = (await pin.boundingBox())!;
      const point = { x: pinBox.x + pinBox.width / 2, y: pinBox.y + pinBox.height / 2 };
      if (cdp)
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      else
        await pin.dispatchEvent('pointerdown', {
          pointerId: 6,
          pointerType: 'touch',
          isPrimary: true,
          clientX: point.x,
          clientY: point.y,
        });
      await expect(tooltip).toBeVisible();
      await expect(tooltip).toHaveText('Keep in Library even if the original post is deleted.');
      if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      else {
        await pin.dispatchEvent('pointerup', {
          pointerId: 6,
          pointerType: 'touch',
          isPrimary: true,
        });
        await pin.dispatchEvent('click');
      }
      await expect(tooltip).toBeVisible();
      expect(commands.some((c) => c.type === 'set_pin')).toBe(false);
      if (dismissal === 'Escape') await page.keyboard.press('Escape');
      else await page.locator('#post-title').tap();
      await expect(tooltip).toBeHidden();
    }
    await pin.tap();
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await expect(toolbar.getByRole('button', { name: 'Remove', exact: true })).toBeDisabled();
    expect(commands.filter((c) => c.type === 'set_pin')).toEqual([
      { type: 'set_pin', id: home, pinned: true },
    ]);
    await expect(page).toHaveURL(new RegExp('#/posts/' + id + '$'));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  } finally {
    await context?.close();
    await cleanup(root, app);
  }
});
