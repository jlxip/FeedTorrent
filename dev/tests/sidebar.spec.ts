import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { cleanup, startApp, temporary } from './helpers.mjs';

test('Sidebar navigation, mobile overlay and breakpoint resize', async ({
  page,
  browser,
}, info) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    console.log(info.project.name, browser.version());
    const errors: string[] = [],
      external: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (r) => {
      if (!r.url().startsWith(app.url)) external.push(r.url());
    });
    const key = generateKeyPairSync('ed25519')
      .publicKey.export({ type: 'spki', format: 'der' })
      .subarray(-32)
      .toString('hex');
    await app.command({
      type: 'follow_post',
      uri: 'magnet:?xs=urn:btpk:' + key,
      config: { name: 'Reading list', mode: 'current_catalog', automatic_limit: 8388608 },
    });
    const password = 'isolated UI test password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    await app.api('/api/publishing', { action: 'create_post', title: 'Field notes' });
    await page.setViewportSize({ width: 1024, height: 740 });
    await page.goto(app.url);
    const sidebar = page.locator('#sidebar'),
      toggle = page.locator('#sections-button');
    const nav = sidebar.locator('nav'),
      selected = sidebar.locator('a[aria-current="page"]');
    const closeButton = sidebar.getByRole('button', { name: 'Close sections' });
    await expect(page.locator('#post-tree a[data-kind=own]')).toHaveText('Field notes');
    await expect(sidebar).toHaveAttribute('data-sidebar-initialized', 'true');
    await expect(sidebar).toHaveAttribute('aria-hidden', 'false');
    await expect(toggle).toBeHidden();
    await expect(closeButton).toBeHidden();
    await expect
      .poll(async () => {
        const panel = (await nav.boundingBox())!,
          main = (await page.locator('.workspace > main').boundingBox())!;
        return main.x >= panel.x + panel.width - 0.5;
      })
      .toBe(true);
    await expect
      .poll(() =>
        page.locator('#status').evaluate((e) => {
          const r = e.getBoundingClientRect();
          return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }),
      )
      .toBe(true);
    await expect(sidebar.locator('#new-nav, #transfers-nav, .post-link')).toHaveCount(4);
    for (const link of [
      '#new-nav',
      '#post-tree a[data-kind=followed]',
      '#post-tree a[data-kind=own]',
      '#transfers-nav',
    ]) {
      await page.locator(link).click();
      await expect(selected).toHaveCount(1);
      await expect(page.locator(link)).toHaveAttribute('aria-current', 'page');
    }
    await page.setViewportSize({ width: 768, height: 740 });
    await expect(toggle).toBeHidden();
    await expect(sidebar).toHaveAttribute('aria-hidden', 'false');
    await page.setViewportSize({ width: 767, height: 740 });

    await expect(toggle).toBeVisible();
    await expect(sidebar).toHaveAttribute('aria-hidden', 'true');
    await expect(sidebar).toHaveAttribute('inert', '');
    for (const width of [767, 390, 320]) {
      await page.setViewportSize({ width, height: 740 });
      for (const close of ['outside', 'cross', 'toggle', 'escape', 'same route']) {
        await toggle.click();
        await expect(sidebar).toHaveAttribute('aria-hidden', 'false');
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await expect(page.locator('.workspace > main')).toHaveAttribute('inert', '');

        const box = (await nav.boundingBox())!;
        expect(box.width).toBeLessThanOrEqual(width - 32 + 0.5);
        const route = page.url();
        if (close === 'outside') await page.mouse.click(width - 4, box.y + 100);
        else if (close === 'cross') await closeButton.click();
        else if (close === 'toggle') await toggle.click();
        else if (close === 'escape') await page.keyboard.press('Escape');
        else await page.locator('#transfers-nav').click();
        await expect(sidebar).toHaveAttribute('aria-hidden', 'true');
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        if (close !== 'same route') {
          await expect(page).toHaveURL(route);
          await expect(toggle).toBeFocused();
        }

        await expect(page.locator('.workspace > main')).not.toHaveAttribute('inert', '');
      }
      // Native navigation closes for both followed and owned posts.
      for (const link of [
        '#new-nav',
        '#post-tree a[data-kind=followed]',
        '#post-tree a[data-kind=own]',
        '#transfers-nav',
      ]) {
        await toggle.click();
        await page.locator(link).click();
        await expect(sidebar).toHaveAttribute('aria-hidden', 'true');

        await expect(selected).toHaveCount(1);
        await expect(page.locator(link)).toHaveAttribute('aria-current', 'page');
      }
      // Create opens a durable editor and dismisses the mobile overlay.
      await toggle.click();
      await page.locator('#post-add').click();
      await expect(sidebar).toHaveAttribute('aria-hidden', 'true');
      await expect(page.locator('#creation-view')).toBeVisible();
      await page.locator('#creation-delete').click();
      await expect(page.locator('#creation-view')).toBeHidden();

      await page.locator('#settings-open').click();
      await expect(page.locator('#settings-dialog')).toBeVisible();
      await page.locator('#settings-dialog [data-close]').click();

      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await page.setViewportSize({ width: 1024, height: 740 });
      await expect(sidebar).toHaveAttribute('aria-hidden', 'false');
      await expect(page.locator('.workspace > main')).not.toHaveAttribute('inert', '');
      await expect(toggle).toBeHidden();
      await page.setViewportSize({ width, height: 740 });
      await expect(sidebar).toHaveAttribute('aria-hidden', 'true');
    }
    const asset = await page.request.get(app.url + '/basecoat-sidebar.js');
    expect(asset.status()).toBe(200);
    expect(asset.headers()['content-type']).toContain('text/javascript');
    // Navigation and dismissal remain usable when application actions lose their connection.
    await app.stop();
    await expect(page.locator('#open-button')).toBeDisabled();
    await expect(toggle).toBeEnabled();
    await toggle.click();
    await expect(page.locator('#post-add')).toBeDisabled();
    await page.locator('#transfers-nav').click();
    await expect(sidebar).toHaveAttribute('aria-hidden', 'true');

    await toggle.click();
    await toggle.click();

    expect(errors).toEqual([]);
    expect(external).toEqual([]);
  } finally {
    await cleanup(root, app);
  }
});

test('Mobile sidebar close shares New posts row without crowding its count', async ({
  browser,
}, info) => {
  const root = await temporary();
  let app, context;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'isolated sidebar layout password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    for (let n = 0; n < 24; n++)
      await app.api('/api/publishing', { action: 'create_post', title: `Layout post ${n + 1}` });
    context = await browser.newContext({ hasTouch: true, viewport: { width: 320, height: 740 } });
    const page = await context.newPage();
    await page.goto(app.url + '/#/library');
    const sidebar = page.locator('#sidebar'),
      nav = sidebar.locator('nav');
    const toggle = page.locator('#sections-button'),
      close = sidebar.getByRole('button', { name: 'Close sections' });
    await expect(page.locator('#post-tree a[data-kind=own]')).toHaveCount(24);
    for (const width of [320, 390, 767]) {
      await page.setViewportSize({ width, height: 740 });
      await toggle.tap();
      await expect(sidebar).toHaveAttribute('aria-hidden', 'false');
      await expect(close).toBeInViewport();
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        const layouts = await page.evaluate(() => {
          const count = document.querySelector<HTMLElement>('#new-count')!;
          const previous = { text: count.textContent, hidden: count.hidden };
          try {
            return [null, '1', '999999999'].map((value) => {
              count.hidden = value === null;
              count.textContent = value;
              const link = document.querySelector<HTMLElement>('#new-nav')!;
              const close = document.querySelector<HTMLElement>('[aria-label="Close sections"]')!;
              const nav = document.querySelector<HTMLElement>('#sidebar nav')!;
              const a = link.getBoundingClientRect(),
                b = close.getBoundingClientRect(),
                c = count.getBoundingClientRect();
              return {
                top: a.top - nav.getBoundingClientRect().top,
                centerDelta: Math.abs(a.top + a.height / 2 - b.top - b.height / 2),
                linkRight: a.right,
                closeLeft: b.left,
                width: b.width,
                height: b.height,
                countFits:
                  value === null || (count.scrollWidth <= count.clientWidth && c.right <= a.right),
                linkFits: link.scrollWidth <= link.clientWidth,
                noOverflow: document.documentElement.scrollWidth <= innerWidth,
              };
            });
          } finally {
            count.textContent = previous.text;
            count.hidden = previous.hidden;
          }
        });
        for (const layout of layouts) {
          expect(layout.top).toBeLessThan(16);
          expect(layout.centerDelta).toBeLessThan(1);
          expect(layout.linkRight).toBeLessThanOrEqual(layout.closeLeft);
          expect(layout.width).toBeCloseTo(44, 3);
          expect(layout.height).toBeCloseTo(44, 3);
          expect(layout.countFits).toBe(true);
          expect(layout.linkFits).toBe(true);
          expect(layout.noOverflow).toBe(true);
        }
        await page.screenshot({
          path: info.outputPath(`sidebar-${width}-${colorScheme}.png`),
          animations: 'disabled',
        });
      }
      await close.tap();
      await expect(sidebar).toHaveAttribute('aria-hidden', 'true');
      await expect(page).toHaveURL(app.url + '/#/library');
      await expect(toggle).toBeFocused();
    }
    await page.setViewportSize({ width: 320, height: 360 });
    await toggle.tap();
    const scroller = nav.locator(':scope > section');
    await scroller.evaluate((e) => {
      e.scrollTop = e.scrollHeight;
    });
    await expect.poll(() => scroller.evaluate((e) => e.scrollTop)).toBeGreaterThan(0);
    await expect(close).not.toBeInViewport();
    await expect(toggle).toBeInViewport();
    await toggle.tap();
    await expect(sidebar).toHaveAttribute('aria-hidden', 'true');
    // The existing focus loop discovers the relocated button in DOM order.
    await scroller.evaluate((e) => {
      e.scrollTop = 0;
    });
    await toggle.tap();
    await expect(page.locator('#new-nav')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(sidebar).toHaveAttribute('aria-hidden', 'true');
    await expect(toggle).toBeFocused();
    await expect(page).toHaveURL(app.url + '/#/library');
    for (const width of [768, 1024]) {
      await page.setViewportSize({ width, height: 740 });
      await expect(sidebar).toHaveAttribute('aria-hidden', 'false');
      await expect(close).toBeHidden();
      const boxes = await page.locator('#new-nav').evaluate((e) => ({
        link: e.getBoundingClientRect().width,
        row: e.parentElement!.getBoundingClientRect().width,
      }));
      expect(boxes.link).toBeCloseTo(boxes.row, 1);
    }
  } finally {
    await context?.close();
    await cleanup(root, app);
  }
});
