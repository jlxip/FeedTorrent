import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { cleanup, startApp, temporary, seed, tracker, wait } from './helpers.mjs';
test.use({ hasTouch: true });
test('Pin help, cancellation, shared Unpin and revised Delete post confirmation', async ({
  page,
  browserName,
}, info) => {
  const root = await temporary();
  let app, ref, tr;
  try {
    tr = await tracker();
    ref = await seed(join(root, 'source'), [4097], { tracker: true, announce: [tr.http] });
    app = await startApp(join(root, 'app'));
    const password = 'pin browser test password',
      pub = (c) => app.api('/api/publishing', c);
    await pub({ action: 'create_key', password, confirmation: password });
    const a = await pub({ action: 'create_post', title: 'Owned download' }),
      p = await pub({ action: 'get_post', id: a.id });
    p.draft.pages[0].entries.push({ kind: 'torrent', name: 'fixture.torrent', data: ref.bytes });
    await pub({ action: 'save_draft', id: a.id, revision: p.revision, draft: p.draft });
    await app.command({ type: 'add_torrent', data: ref.bytes, origin: { kind: 'own', id: a.id } });
    await wait(async () => (await app.api()).transfers[0]?.progress === 1, 'download');
    await page.goto(app.url + '/#/library/' + ref.id);
    const pin = page.getByRole('button', { name: 'Pin', exact: true }),
      tip = page.locator('#action-tooltip');
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await expect(pin.locator('svg')).toHaveCSS('fill', 'none');
    await pin.hover();
    await expect(tip).toHaveText('Keep in Library even if the original post is deleted.');
    await page.keyboard.press('Escape');
    await expect(tip).toBeHidden();
    await page.locator('#torrent-folder').focus();
    await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
    await expect(pin).toBeFocused({ timeout: 2000 });
    await expect(tip).toBeVisible();
    await expect(pin).toHaveAccessibleDescription(
      'Keep in Library even if the original post is deleted.',
    );
    await pin.press('Space');
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await app.api()).transfers[0].pinned).toBe(true);
    await expect(pin.locator('svg')).not.toHaveCSS('fill', 'none');
    await expect(page.locator('#torrent-remove')).toBeDisabled();
    await page.locator('#torrent-pin').click();
    await expect.poll(async () => (await app.api()).transfers[0].pinned).toBe(false);
    await expect(page.locator('#remove-dialog')).toBeHidden();
    // A snapshot can change Pin into Unpin while the pointer is down.
    const commands: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/api/commands')) commands.push(request.postDataJSON().type);
    });
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await pin.hover();
    await page.mouse.down();
    try {
      await app.command({ type: 'set_pin', id: ref.id, pinned: true });
      await expect(pin).toHaveAttribute('aria-pressed', 'true');
    } finally {
      await page.mouse.up();
    }
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    expect(commands).not.toContain('preview_removal');
    expect(commands).not.toContain('set_pin');
    const renewPin = async () => {
      const { revision, deleting } = await app.command({
        type: 'preview_removal',
        target: { kind: 'unpin', id: ref.id },
      });
      expect(deleting).toEqual([]);
      await app.command({ type: 'set_pin', id: ref.id, pinned: false, revision });
      await expect(pin).toHaveAttribute('aria-pressed', 'false');
      await app.command({ type: 'set_pin', id: ref.id, pinned: true });
      await expect(pin).toHaveAttribute('aria-pressed', 'true');
    };
    // Another tab can remove and restore the same Pin during a single keypress.
    await pin.focus();
    await page.keyboard.down('Space');
    try {
      await renewPin();
    } finally {
      await page.keyboard.up('Space');
    }
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    expect(commands).not.toContain('preview_removal');
    expect(commands).not.toContain('set_pin');
    // A delayed request can receive a valid revision for the replacement Pin.
    const checking = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'preview_removal') {
        checking.resolve();
        await release.promise;
      }
      await route.continue();
    });
    try {
      await pin.click();
      await checking.promise;
      await renewPin();
    } finally {
      release.resolve();
    }
    await expect(pin).toBeEnabled();
    await page.unroute('**/api/commands');
    expect(commands).not.toContain('set_pin');
    expect((await app.api()).transfers[0].pinned).toBe(true);
    await pin.click();
    await expect.poll(async () => (await app.api()).transfers[0].pinned).toBe(false);
    const open = async () => {
      await page
        .locator(`.post-row[data-key="own:${a.id}"]`)
        .getByRole('button', { name: /Actions for/ })
        .click();
      await page.getByRole('menuitem', { name: 'Delete post…', exact: true }).click();
      await expect(page.locator('#post-remove-submit')).toBeEnabled();
    };
    await open();
    await expect(page.locator('#post-remove-description')).toContainText('1 downloaded torrents');
    await app.command({ type: 'set_pin', id: ref.id, pinned: true });
    await page.locator('#post-remove-submit').click();
    await expect(page.locator('#post-remove-error')).toContainText('References changed');
    await expect(page.locator('#post-remove-description')).toContainText('1 protected by Pin');
    await page.locator('#post-remove-submit').click();
    await expect(page).toHaveURL(new RegExp('#/library/' + ref.id + '$'));
    expect((await app.api()).transfers).toHaveLength(1);
    for (const theme of ['light', 'dark']) {
      await page.setViewportSize({ width: 320, height: 740 });
      await page.emulateMedia({ colorScheme: theme as 'light' | 'dark' });
      await page.locator('#torrent-pin').tap();
      await expect(page.locator('#remove-dialog')).toHaveCSS('opacity', '1');
      await expect(page.locator('#remove-title')).toHaveText('Unpin and delete?');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await page.screenshot({ path: info.outputPath('unpin-' + theme + '.png') });
      await page.locator('#remove-dialog [data-close]').click();
      expect((await app.api()).transfers[0].pinned).toBe(true);
    }
    await page.locator('#torrent-pin').click();
    await page.locator('#remove-form button[type=submit]').click();
    await expect(page).toHaveURL(/#\/library$/);
    await expect.poll(async () => (await app.api()).transfers.length).toBe(0);
  } finally {
    await cleanup(root, app, ref, tr);
  }
});
