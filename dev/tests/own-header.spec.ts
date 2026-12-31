import { test, expect } from '@playwright/test';
import bencode from 'bencode';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { temporary, startApp, wait, cleanup } from './helpers.mjs';

test('own draft uses the common reader layout and preserves author controls across refreshes', async ({
  page,
  context,
}, info) => {
  const root = await temporary();
  let app: any;
  try {
    app = await startApp(join(root, 'app'));
    const pub = (body: any) => app.api('/api/publishing', body),
      password = 'header fixture password';
    await pub({ action: 'create_key', password, confirmation: password });
    const { id } = await pub({ action: 'create_post', title: 'Notes' });
    const torrentInfo = {
      name: 'payload.txt',
      length: 3,
      'piece length': 16384,
      pieces: createHash('sha1').update('abc').digest(),
    };
    const bytes = Buffer.from(bencode.encode({ info: torrentInfo })),
      hash = createHash('sha1').update(bencode.encode(torrentInfo)).digest('hex');
    const longTitle = 'Long page title ' + 'unbroken'.repeat(25);
    await pub({
      action: 'save_draft',
      id,
      revision: 1,
      draft: {
        root: 7,
        pages: [
          { id: 7, title: 'Notes', body: 'Root body', entries: [{ kind: 'page', page: 8 }] },
          {
            id: 8,
            title: longTitle,
            body: 'Nested body',
            entries: [{ kind: 'torrent', name: 'Payload', data: [...bytes] }],
          },
        ],
      },
    });
    const state: any = await wait(async () => {
      const s = await app.api();
      return s.publishing.posts.some((p) => p.id === id) && s;
    }, 'header snapshot');
    const own = state.publishing.posts.find((p: any) => p.id === id);
    Object.assign(own, {
      state: 'Published',
      phase: 'Published',
      sequence: '0',
      published_sequence: '0',
      published_revision: own.revision,
    });
    const key = own.magnet.match(/urn:btpk:([0-9a-f]{64})/)[1];
    const shortened = key.slice(0, 12) + '…' + key.slice(-8);
    const publisher = page.locator('#own-preview .reader-publisher');
    const calls: any[] = [];
    const save = Promise.withResolvers<void>(),
      refreshing = Promise.withResolvers<void>(),
      metadata = Promise.withResolvers<void>();
    await context.addInitScript(() => {
      (window as any).sources = [];
      (window as any).EventSource = class extends EventTarget {
        close() {}
        constructor() {
          super();
          (window as any).sources.push(this);
        }
      };
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (value: string) => {
            (window as any).copied = value;
          },
        },
      });
    });
    await context.route('**/api/snapshot', (r) => r.fulfill({ json: state }));
    await context.route('**/api/publishing', async (r) => {
      const body = r.request().postDataJSON();
      calls.push(body);
      if (body.action === 'save_draft') await save.promise;
      if (body.action === 'retry_publication' || body.action === 'cancel_publication')
        await r.fulfill({ json: {} });
      else if (body.action === 'get_post') {
        const response = await r.fetch(),
          value = await response.json();
        if (value.revision !== own.published_revision) {
          refreshing.resolve();
          await metadata.promise;
        }
        await r.fulfill({
          json: {
            ...value,
            published_dates: {
              7: { created_at: 1794009600, updated_at: 1794009601 },
              8: { created_at: 1794009600, updated_at: 1794009601 },
            },
            draft_differs: value.revision !== own.published_revision,
          },
        });
      } else await r.continue();
    });
    async function emit() {
      await page.evaluate((s) => {
        for (const source of (window as any).sources)
          source.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(s) }));
      }, state);
    }
    const actions = page.locator('#own-top-actions'),
      identity = page.locator('#own-preview .content-identity'),
      heading = page.locator('#own-heading'),
      toggle = page.locator('#own-toggle');
    async function layout(label: string, pending = false) {
      for (const width of [1280, 900, 320]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(page.locator('#own-preview .reader-actions #own-top-actions')).toBeVisible();
        const title = await heading.boundingBox(),
          group = await actions.boundingBox();
        expect(group!.y + group!.height).toBeLessThanOrEqual(title!.y);
        expect(await heading.evaluate((e) => getComputedStyle(e).fontSize)).toBe(
          width < 768 ? '16px' : '18px',
        );
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        const boxes = await actions.locator('button:visible').evaluateAll((nodes) =>
          nodes.map((n) => {
            const b = n.getBoundingClientRect();
            return {
              x: b.x,
              y: b.y,
              r: b.right,
              b: b.bottom,
              sw: n.scrollWidth,
              cw: n.clientWidth,
            };
          }),
        );
        for (let i = 0; i < boxes.length; i++) {
          const a = boxes[i];
          expect(a.x).toBeGreaterThanOrEqual(0);
          expect(a.r).toBeLessThanOrEqual(width);
          expect(a.sw).toBeLessThanOrEqual(a.cw);
          for (const b of boxes.slice(i + 1))
            expect(a.r <= b.x + 1 || b.r <= a.x + 1 || a.b <= b.y + 1 || b.b <= a.y + 1).toBe(true);
        }
        const dates = page.locator('#own-preview .reader-dates');
        if (await dates.isVisible())
          expect((await dates.boundingBox())!.y).toBeGreaterThanOrEqual(title!.y + title!.height);
        await expect(page.locator('#own-view>.list-heading').first()).toBeHidden();
        await expect(page.locator('#own-publish')).toHaveAttribute(
          'aria-label',
          pending ? 'Cancel' : 'Publish',
        );
        if (pending)
          for (const name of ['Retry', 'Cancel'])
            await expect(actions.getByRole('button', { name, exact: true })).toBeVisible();
        await page.screenshot({
          path: info.outputPath(`${label}-${width}.png`),
          animations: 'disabled',
        });
      }
    }
    await page.goto(app.url + '/#/own/' + id + '/read/7');
    await expect(heading).toHaveText('Notes');
    await expect(page.locator('#own-preview .reader-dates time')).toHaveCount(2);
    const publisherToggle = publisher.locator('.publisher-toggle');
    await expect(publisherToggle).toHaveAccessibleName('Show abbreviated public key');
    await publisherToggle.focus();
    await publisherToggle.press('Enter');
    await expect(publisher).toHaveText('By ' + shortened);
    await emit();
    await expect(publisherToggle).toBeFocused();
    await expect(publisher).toHaveText('By ' + shortened);
    state.publisher_names[key] = 'Local publisher';
    await emit();
    await expect(publisherToggle).toHaveAccessibleName('Show publisher name');
    await publisherToggle.press('Enter');
    await expect(publisher).toHaveText('By Local publisher');
    await layout('root');
    await page.evaluate(() => {
      const w = window as any;
      w.controls = [
        'own-copy',
        'own-toggle',
        'own-retry',
        'own-publish',
        'own-indicator',
        'own-info',
        'own-settings',
      ].map((id) => document.getElementById(id));
      w.moves = 0;
      new MutationObserver((records) => {
        for (const r of records)
          for (const n of r.removedNodes)
            if (w.controls.some((c: Node) => c && (n === c || n.contains(c)))) w.moves++;
      }).observe(document.getElementById('own-view')!, { subtree: true, childList: true });
    });
    await page.locator('#own-preview .reader-action-icons #own-copy').click();
    await expect.poll(() => page.evaluate(() => (window as any).copied)).toBe(own.magnet);
    await emit();
    expect(await page.evaluate(() => (window as any).moves)).toBe(0);
    await toggle.click();
    await expect(page.locator('#own-editor')).toBeVisible();
    await expect(page.locator('#own-view>.list-heading #own-top-actions')).toBeVisible();
    await toggle.click();
    await expect(page.locator('#own-preview .reader-actions #own-toggle')).toBeVisible();
    await page.locator('#own-indicator').hover();
    await expect(page.locator('#own-publication-help')).toContainText('Published Version 0');
    await heading.click();
    await expect(page.locator('#own-publication-help')).toBeHidden();
    await page.locator('#own-info').hover();
    await expect(page.locator('#own-post-help')).toBeVisible();
    await heading.click();
    await expect(page.locator('#own-post-help')).toBeHidden();
    await page.locator('#own-preview').getByRole('link', { name: longTitle, exact: true }).click();
    await expect(heading).toHaveText(longTitle);
    await expect(publisher).toHaveText('By Local publisher');
    await layout('nested-long');
    Object.assign(own, {
      state: 'Publication pending',
      phase: 'Retrying',
      operation: 42,
      pending_revision: own.revision,
      pending_sequence: '1',
      next_retry_at: 1794009600,
    });
    await emit();
    await expect(actions.locator('#own-retry')).toBeVisible();
    await layout('pending-long', true);
    await actions.locator('#own-retry').click();
    expect(calls.some((c) => c.action === 'retry_publication' && c.operation === 42)).toBe(true);
    await emit();
    await expect(actions.locator('#own-retry')).toBeEnabled();
    await emit();
    await expect(actions.locator('#own-retry')).toBeEnabled();
    await page.locator('#own-publish').click();
    expect(calls.some((c) => c.action === 'cancel_publication' && c.operation === 42)).toBe(true);
    await toggle.click();
    await expect(page.locator('#own-editor-actions #own-retry')).toBeVisible();
    await expect(page.locator('#own-editor-actions #own-publish')).toBeVisible();
    await expect(page.locator('#own-title')).toHaveValue(longTitle);
    await page.locator('#own-body').fill('Current draft body');
    await toggle.click();
    await expect(page.locator('#own-preview .reader-body')).toHaveText('Current draft body');
    // A save during the press must not move the attachment by hiding the date badge.
    const dates = page.locator('#own-preview .reader-dates');
    try {
      await expect(dates).toContainText('Last published version');
      await page
        .locator('#own-preview')
        .getByRole('link', { name: 'Payload', exact: true })
        .hover();
      await page.mouse.down();
      save.resolve();
      await refreshing.promise;
      expect(await dates.textContent()).toContain('Last published version');
      await page.mouse.up();
    } finally {
      save.resolve();
      metadata.resolve();
    }
    await expect(page).toHaveURL(new RegExp('/read/8/torrent/' + hash + '$'));
    await expect(heading).toHaveText('payload.txt');
    await expect(publisher).toHaveCount(0);
    await layout('nested-torrent', true);
    const activity = page.locator('#own-preview .content-sharing');
    await expect(activity).toBeVisible();
    await expect(activity.locator('.content-totals [role=status]')).toHaveText('Not downloaded');
    for (const width of [1280, 900, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const { a, i } = await page.locator('#own-preview').evaluate((e) => {
        const box = (selector: string) => {
          const r = e.querySelector(selector)!.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        };
        return { a: box('.content-sharing'), i: box('.content-identity') };
      });
      if (width >= 1100) {
        expect(a!.x).toBeGreaterThanOrEqual(i!.x + i!.width);
        expect(Math.abs(a!.y - i!.y)).toBeLessThan(1);
      } else expect(a!.y).toBeGreaterThanOrEqual(i!.y + i!.height);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    }
    const transfer = {
      id: hash,
      name: 'payload.txt',
      state: 'Seeding',
      active: true,
      progress: 1,
      verified: 3,
      total: 3,
      down: 0,
      up: 0,
      peers: 0,
      held: false,
      approval_size: null,
      files: [{ index: 0, name: 'payload.txt', length: 3, verified: 3, ready: true }],
      save_path: '/Downloads',
      kind: 'content',
      post: null,
      error: '',
      warning: '',
      pinned: false,
      protected_by: [],
    };
    state.transfers = [transfer];
    await context.route('**/api/commands', async (r) => {
      const c = r.request().postDataJSON();
      if (c.type === 'read_content')
        return r.fulfill({
          json: {
            id: hash,
            name: 'payload.txt',
            total: 3,
            kind: 'torrent',
            files: transfer.files,
            entries: [],
            count: 0,
            offset: 0,
            body: null,
            body_state: 'absent',
            body_error: '',
            error: '',
          },
        });
      if (c.type === 'read_peers') return r.fulfill({ json: { id: hash, peers: [] } });
      return r.fulfill({ json: { ok: true } });
    });
    await emit();
    for (const width of [1280, 900, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(
        (route) => {
          location.hash = route;
        },
        '#/own/' + id + '/read/8/torrent/' + hash,
      );
      await expect(page.locator('#own-preview .reader-row')).toHaveCount(1);
      await expect(page.locator('#own-preview .peer-status')).toHaveText('No known peers');
      await expect(page.locator('#own-preview .content-totals [role=status]')).toHaveText(
        'Seeding',
      );
      const toolbar = page.locator('#own-preview .reader-action-icons');
      await expect(toolbar.locator('.btn:visible')).toHaveCount(4);
      for (const action of ['Show in Folder', 'Pin', 'Remove'])
        await expect(toolbar.getByRole('button', { name: action, exact: true })).toBeVisible();
      await expect
        .poll(() =>
          toolbar.locator('.btn:visible').evaluateAll((buttons) => {
            const tops = buttons.map((b) => b.getBoundingClientRect().top);
            return Math.max(...tops) - Math.min(...tops);
          }),
        )
        .toBeLessThan(1);
      const geometry = async (root: string) =>
        page.locator(root).evaluate(async (e) => {
          await Promise.all(
            e
              .querySelector('.content-sharing')!
              .getAnimations({ subtree: true })
              .map((a) => a.finished),
          );
          const box = (selector: string) => {
            const r = e.querySelector(selector)!.getBoundingClientRect();
            return { x: r.x, width: r.width, height: r.height };
          };
          const activity = box('.content-sharing'),
            title = box('.content-identity'),
            row = box('.reader-row');
          return {
            activity,
            title,
            row,
            font: getComputedStyle(e.querySelector('h2')!).fontSize,
            controls: [...e.querySelectorAll('.content-sharing button:not([hidden])')]
              .filter((n) => n.getClientRects().length)
              .map((n) => n.getAttribute('aria-label') || n.textContent),
          };
        });
      const ownGeometry = await geometry('#own-preview');
      await page.evaluate((route) => {
        location.hash = route;
      }, '#/library/' + hash);
      await expect(page.locator('#library-reader .reader-row')).toBeVisible();
      await expect(page.locator('#library-reader .peer-status')).toHaveText('No known peers');
      const commonGeometry = await geometry('#library-reader');
      await writeFile(
        info.outputPath(`geometry-${width}.json`),
        JSON.stringify({ ownGeometry, commonGeometry }, null, 2),
      );
      expect(ownGeometry).toEqual(commonGeometry);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    }
    await page.evaluate(
      (route) => {
        location.hash = route;
      },
      '#/own/' + id + '/read/8/torrent/' + hash,
    );
    await expect(heading).toHaveText('payload.txt');
    expect(
      await page.evaluate(() =>
        (window as any).controls.every((c: HTMLElement) => c === document.getElementById(c.id)),
      ),
    ).toBe(true);
    expect((await app.api()).transfers).toHaveLength(0);
  } finally {
    await cleanup(root, app);
  }
});
