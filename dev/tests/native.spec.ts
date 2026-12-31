import { test, expect } from '@playwright/test';
import { controlNotifications, holdConfirmation } from './snapshot-fixture.js';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import bencode from 'bencode';
import {
  temporary,
  startApp,
  seed,
  tracker,
  complete,
  exact,
  reverse,
  cleanup,
  wait,
  retainForRemoval,
} from './helpers.mjs';
async function magnet(page, uri) {
  await page.locator('#open-button').click();
  await page.locator('#magnet').fill(uri);
  await page.locator('#magnet-form button[type=submit]').click();
  await expect(page.locator('#open-dialog')).not.toBeVisible();
}
async function remove(page, id, files = false) {
  if (!page.url().endsWith('/' + id))
    await page.locator(`[data-id="${id}"] .transfer-name`).click();
  await page.locator('#torrent-remove').click();
  await expect(page.locator('#delete-files')).not.toBeChecked();
  if (files) await page.locator('#delete-files').check();
  await page.locator('#remove-form button[type=submit]').click();
  await expect(page.locator(`[data-id="${id}"]`)).toHaveCount(0);
}
test('native torrent, exact files, reverse seeding, reload and multi-tab control', async ({
  page,
  context,
  browser,
}, info) => {
  const root = await temporary(),
    tr = await tracker();
  let app, ref;
  try {
    ref = await seed(join(root, 'seed'), [17001, 49101, 0], {
      tracker: true,
      announce: [tr.http],
    });
    app = await startApp(root);
    console.log(info.project.name, browser.version());
    await info.attach('browser-version', {
      body: browser.version(),
      contentType: 'text/plain',
    });
    const external = [];
    page.on('request', (r) => {
      if (!r.url().startsWith(app.url)) external.push(r.url());
    });
    await page.goto(app.url + '/#/new');
    await expect(page.locator('#news-view')).toBeVisible();
    await expect(page.locator('#settings-open')).toBeEnabled();
    await page.locator('#open-button').click();
    await page.getByRole('tab', { name: 'Torrent file', exact: true }).click();
    const chooserEvent = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Choose file', exact: true }).click();
    const chooser = await chooserEvent;
    await chooser.setFiles({
      name: 'fixture.torrent',
      mimeType: 'application/x-bittorrent',
      buffer: Buffer.from(ref.bytes),
    });
    await expect(page.locator('#torrent-name')).toHaveText('fixture.torrent');
    await page.locator('#torrent-form button[type=submit]').click();
    await expect(page).toHaveURL(/#\/library$/);
    await expect(page.locator('.state:visible')).toHaveText('Seeding');
    const t = await exact(app, ref);
    expect(t.files).toHaveLength(3);
    await page.locator('.transfer-name').click();
    await expect(page.locator('#library-reader .reader-row button').first()).toBeEnabled();
    await page.reload();
    await expect(page.locator('.state:visible')).toHaveText('Seeding');
    const second = await context.newPage();
    await second.goto(app.url + '/#/library');
    await expect(second.locator('.state:visible')).toHaveText('Seeding');
    await second.locator('.transfer-name').click();
    await second.locator('#torrent-toggle').click();
    await expect(page.locator('.state:visible')).toHaveText('Paused');
    await second.close();
    await page.locator('#torrent-toggle').click();
    await expect(page.locator('.state:visible')).toHaveText('Seeding');
    await ref.stop();
    ref.stop = async () => {};
    await reverse(app, ref, root);
    await expect.poll(async () => (await app.api()).transfers[0].warning).not.toMatch(/^Peer:/);
    await page.close();
    expect((await app.api()).transfers[0].state).toBe('Seeding');
    const last = await context.newPage();
    await last.goto(app.url + '/#/library');
    await expect(last.locator('.state:visible')).toHaveText('Seeding');
    await retainForRemoval(app, ref.id, ref.bytes);
    await remove(last, ref.id);
    expect(await readFile(join(t.save_path, t.files[0].name))).toHaveLength(
      ref.originals[0].length,
    );
    await app.command({ type: 'add_torrent', data: ref.bytes });
    await complete(app, ref.id);
    await last.reload();
    await retainForRemoval(app, ref.id, ref.bytes);
    await remove(last, ref.id, true);
    await expect
      .poll(async () => {
        try {
          await readFile(join(t.save_path, t.files[0].name));
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
    expect(external).toEqual([]);
  } finally {
    await cleanup(root, tr, ref, app);
  }
});
test('magnet metadata, unlimited activity, errors, settings and compact layout', async ({
  page,
}) => {
  const root = await temporary(),
    tr = await tracker();
  let app, ref;
  try {
    ref = await seed(join(root, 'seed'), [33333], {
      tracker: true,
      announce: [tr.udp],
    });
    app = await startApp(root);
    await page.goto(app.url + '/#/library');
    await expect(page.locator('#settings-open')).toBeEnabled();
    await magnet(page, ref.magnet);
    await expect(page.locator('.state:visible')).toHaveText('Seeding');
    await exact(app, ref);
    await page.locator('#open-button').click();
    await page.locator('#magnet').fill(ref.magnet);
    await page.locator('#magnet-form button[type=submit]').click();
    await expect(page.locator('#open-dialog')).toBeHidden();
    expect((await app.api()).transfers).toHaveLength(1);
    expect((await app.api()).transfers[0].pinned).toBe(true);
    for (let i = 1; i <= 5; i++)
      await app.command({
        type: 'add_magnet',
        uri: 'magnet:?xt=urn:btih:' + i.toString(16).padStart(40, '0'),
      });
    await expect(page.locator('.transfer')).toHaveCount(6);
    expect((await app.api()).transfers.filter((t) => t.active)).toHaveLength(6);
    await expect(page.locator('#status')).toHaveText('6 active');
    await page.locator('.transfer').last().locator('.transfer-name').click();
    const last = page.locator('#library-detail');
    await last.getByRole('button', { name: 'Pause', exact: true }).click();
    await expect(last.locator('.state:visible')).toContainText('Paused');
    await last.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect(last.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    expect((await app.api()).transfers.filter((t) => t.active)).toHaveLength(6);
    await app.command({ type: 'pause', id: '1'.padStart(40, '0') });
    await page.setViewportSize({ width: 320, height: 740 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );
    await page.locator('#settings-open').click();
    await expect(page.locator('#settings-form [title]')).toHaveCount(0);
    const folderHelp = page.getByRole('button', { name: 'About torrent folder', exact: true });
    const folderTooltip = page.locator('#download-dir-help');
    await expect(folderHelp).toBeVisible();
    await expect(folderTooltip).toBeHidden();
    await folderHelp.hover();
    await expect(folderTooltip).toHaveText("Relative to server's working directory");
    await expect(folderTooltip).toBeVisible();
    const bounds = await folderTooltip.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);
    await page.locator('#download-dir').hover();
    await expect(folderTooltip).toBeHidden();
    await folderHelp.hover();
    await expect(folderTooltip).toBeVisible();
    await page.locator('#download-dir').hover();
    await expect(folderTooltip).toBeHidden();
    await expect(page.locator('#settings-dialog')).toBeVisible();
    await folderHelp.click();
    await expect(folderTooltip).toBeVisible();
    await page.locator('#download-dir').click();
    await expect(folderTooltip).toBeHidden();
    const portHelp = page.getByRole('button', { name: 'About listening port', exact: true });
    await portHelp.hover();
    await expect(page.locator('#peer-port-help')).toHaveText('Requires a server restart');
    await expect(page.locator('#peer-port-help')).toBeVisible();
    await page.locator('#peer-port').hover();
    await expect(page.locator('#peer-port-help')).toBeHidden();
    await expect(page.locator('#settings-save-status')).toBeHidden();
    await expect(page.locator('#seed-by-default')).toBeChecked();
    await page.locator('#seed-by-default').uncheck();
    const paths = (await app.api()).transfers.map((t) => t.save_path).sort();
    await page.locator('#download-dir').fill(join(root, 'changed'));
    await page.locator('#settings-title').click();
    const move = page.locator('#storage-move-dialog');
    await expect(move).toBeVisible();
    await expect(move).toContainText(join(root, 'changed'));
    await move.getByRole('button', { name: 'Keep in place' }).click();
    await expect
      .poll(async () => (await app.api()).settings.download_dir)
      .toBe(join(root, 'changed'));
    await expect(page.locator('#settings-dialog')).toBeVisible();
    await page.locator('#settings-dialog [data-close]').click();
    await expect(page.locator('#settings-dialog')).not.toBeVisible();
    expect((await app.api()).settings.download_dir).toBe(join(root, 'changed'));
    expect((await app.api()).transfers.map((t) => t.save_path).sort()).toEqual(paths);
    expect((await app.api()).settings.seed_by_default).toBe(false);
    // Disabling the default leaves an existing seed active.
    expect((await app.api()).transfers.find((t) => t.id === ref.id).active).toBe(true);
    await app.command({ type: 'pause', id: ref.id });
    const state = await app.api();
    await app.stop();
    app = await startApp(root);
    expect((await app.api()).transfers.find((t) => t.id === ref.id).active).toBe(false);
    expect((await app.api()).settings.seed_by_default).toBe(false);
    await page.goto(app.url + '/#/library');
    await expect(page.locator(`[data-id="${ref.id}"] .state`)).toContainText('Paused');
    expect(state.transfers.filter((t) => t.active)).toHaveLength(4);
    const restored = (await app.api()).transfers;
    expect(restored).toHaveLength(6);
    expect(restored.filter((t) => t.active)).toHaveLength(4);
    expect(restored.find((t) => t.id === '1'.padStart(40, '0')).active).toBe(false);
  } finally {
    await cleanup(root, tr, ref, app);
  }
});

test('Open tabs, drafts, explicit file confirmation, inline errors', async ({ page }) => {
  const root = await temporary(),
    tr = await tracker();
  let app, ref;
  try {
    ref = await seed(join(root, 'open'), [32001], {
      tracker: true,
      announce: [tr.http],
    });
    app = await startApp(root);
    await page.goto(app.url + '/#/library');
    await expect(page.getByRole('button', { name: 'Open', exact: true })).toHaveCount(1);
    await page.locator('#open-button').click();
    const dialog = page.getByRole('dialog', { name: 'Open', exact: true });
    await expect(page.locator('#magnet-tab')).toHaveAttribute('aria-selected', 'true');

    const surface = dialog.locator(':scope > .dialog-surface');
    const box = await surface.boundingBox();
    expect(box!.x).toBeGreaterThan(0);
    expect(box!.y).toBeGreaterThan(0);
    await expect(page.locator('#magnet-form button[type=submit]')).toBeDisabled();
    await page.locator('#magnet').fill('not a hash');
    await page.locator('#magnet-form button[type=submit]').click();
    await expect(page.locator('#magnet-error')).toContainText('v1 infohash');
    await expect(page.locator('#magnet')).toHaveValue('not a hash');
    await page.locator('#torrent-tab').click();
    await page.locator('#torrent-file').setInputFiles({
      name: 'fixture.torrent',
      mimeType: 'application/x-bittorrent',
      buffer: Buffer.from(ref.bytes),
    });
    expect((await app.api()).transfers).toHaveLength(0);
    await page.locator('#magnet-tab').click();
    await expect(page.locator('#magnet')).toHaveValue('not a hash');
    await page.locator('#torrent-tab').click();
    expect(
      await page.locator('#torrent-file').evaluate((e: HTMLInputElement) => e.files?.[0]?.name),
    ).toBe('fixture.torrent');
    // Padding is inside the modal; a drag ending outside is not a backdrop click.
    const bounds = await surface.boundingBox();
    await page.mouse.click(bounds!.x + 5, bounds!.y + 5);
    await expect(dialog).toBeVisible();
    const title = await page.locator('#open-title').boundingBox();
    await page.mouse.move(title!.x + 2, title!.y + 2);
    await page.mouse.down();
    await page.mouse.move(2, 2);
    await page.mouse.up();
    await expect(dialog).toBeVisible();
    await page.mouse.click(2, 2);
    await expect(dialog).toBeHidden();
    await page.locator('#open-button').click();
    await expect(page.locator('#magnet')).toHaveValue('not a hash');
    expect(
      await page.locator('#torrent-file').evaluate((e: HTMLInputElement) => e.files?.[0]?.name),
    ).toBe('fixture.torrent');
    await expect(page.locator('#magnet-tab')).toHaveAttribute('aria-selected', 'true');
    await page.locator('#torrent-tab').click();
    await page.setViewportSize({ width: 320, height: 740 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );
    await page.locator('#torrent-form button[type=submit]').click();
    await expect(dialog).not.toBeVisible();
    await complete(app, ref.id);
    await page.locator('#open-button').click();
    await expect(page.locator('#magnet')).toHaveValue('');
    await page.locator('#torrent-tab').click();
    expect(
      await page.locator('#torrent-file').evaluate((e: HTMLInputElement) => e.files?.length),
    ).toBe(0);
    await page.locator('#torrent-file').setInputFiles({
      name: 'bad.torrent',
      mimeType: 'application/x-bittorrent',
      buffer: Buffer.from('invalid'),
    });
    await page.locator('#torrent-form button[type=submit]').click();
    await expect(page.locator('#open-torrent-error')).not.toBeEmpty();
    await expect(dialog).toBeVisible();
    await page.locator('#torrent-file').setInputFiles({
      name: 'large.torrent',
      mimeType: 'application/x-bittorrent',
      buffer: Buffer.alloc(8 * 1024 * 1024 + 1),
    });
    await expect(page.locator('#open-torrent-error')).toContainText('8 MiB');
    await expect(page.locator('#torrent-file')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#torrent-form button[type=submit]')).toBeDisabled();
    await page.locator('#magnet-tab').click();
    await page.locator('#magnet').fill(ref.id.toUpperCase());
    await page.locator('#magnet-form button[type=submit]').click();
    await expect(page.locator('#open-dialog')).toBeHidden();
    expect((await app.api()).transfers).toHaveLength(1);
    await page.locator('#open-button').click();
    await page.locator('#magnet').fill(ref.id);
    await app.stop();
    await expect(page.locator('#magnet-form button[type=submit]')).toBeDisabled();
  } finally {
    await cleanup(root, tr, ref, app);
  }
});

test('no-seed downloads stay enabled as Completed across pause and restart', async ({ page }) => {
  const root = await temporary(),
    tr = await tracker();
  let app, ref;
  try {
    ref = await seed(join(root, 'no-seed'), [37001], { tracker: true, announce: [tr.http] });
    app = await startApp(root);
    await page.goto(app.url + '/#/library');
    await expect(page.locator('#settings-open')).toBeEnabled();
    await page.locator('#settings-open').click();
    await expect(page.locator('#seed-by-default')).toBeChecked();
    await page.locator('#seed-by-default').uncheck();
    await expect.poll(async () => (await app.api()).settings.seed_by_default).toBe(false);
    await page.locator('#settings-dialog [data-close]').click();
    await expect(page.locator('#settings-dialog')).not.toBeVisible();
    await magnet(page, ref.magnet);
    await page.locator(`[data-id="${ref.id}"] .transfer-name`).click();
    const row = page.locator('#library-detail');
    await expect(row.locator('.state')).toHaveText('Completed');
    await expect(row.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    expect((await app.api()).transfers[0].active).toBe(true);
    await row.getByRole('button', { name: 'Pause', exact: true }).click();
    await expect(row.locator('.state')).toHaveText('Paused');
    const { id, bytes } = ref;
    const checkDownload = async () => {
      const download = page.waitForEvent('download');
      await page.locator('#creation-download').click();
      const file = await download;
      expect(file.suggestedFilename()).toBe('torrent.torrent');
      const saved = bencode.decode(await readFile(await file.path()));
      expect(saved.info).toEqual(bencode.decode(Buffer.from(bytes)).info);
    };
    await checkDownload();
    await expect(row.locator('.state')).toHaveText('Paused');
    await row.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect(row.locator('.state')).toHaveText('Completed');
    await app.stop();
    await ref.stop();
    ref = undefined;
    app = await startApp(root);
    await page.goto(app.url + '/#/library/' + id);
    await expect(row.locator('.state')).toHaveText('Completed');
    expect((await app.api()).transfers[0].active).toBe(true);
    await checkDownload();
    expect((await app.api()).transfers[0].active).toBe(true);
    await page.locator('#settings-open').click();
    await expect(page.locator('#seed-by-default')).not.toBeChecked();
  } finally {
    await cleanup(root, tr, ref, app);
  }
});

test('Settings autosave, invalid edits, ordered writes, retry and close', async ({ page }) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    const original = (await app.api()).settings;
    const configurations = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/api/commands')) {
        const body = request.postDataJSON();
        if (body.type === 'configure') configurations.push(body.settings);
      }
    });
    await page.goto(app.url + '/#/library');
    await page.locator('#settings-open').click();
    const dialog = page.locator('#settings-dialog');
    const folder = page.locator('#download-dir');
    const port = page.locator('#peer-port');
    const checkbox = page.locator('#seed-by-default');
    const close = dialog.getByRole('button', { name: 'Close', exact: true });

    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
    await close.click();
    await expect(dialog).toBeHidden();
    expect(configurations).toHaveLength(0);
    await page.locator('#settings-open').click();
    await checkbox.uncheck();
    await expect.poll(async () => (await app.api()).settings.seed_by_default).toBe(false);
    await expect(dialog).toBeVisible();
    const surface = await dialog.locator(':scope > .dialog-surface').boundingBox();
    await page.mouse.click(surface!.x + 5, surface!.y + 5);
    await expect(dialog).toBeVisible();

    const changed = join(root, 'automatic');
    const count = configurations.length;
    await folder.fill(changed);
    expect(configurations.length).toBe(count);
    await page.locator('#settings-title').click();
    await expect.poll(async () => (await app.api()).settings.download_dir).toBe(changed);
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');

    await port.fill('65536');
    await page.locator('#settings-title').click();
    await expect(page.locator('#settings-error')).toContainText('between 0 and 65535');
    await expect(port).toHaveAttribute('aria-invalid', 'true');
    await expect(port).toHaveAttribute('aria-describedby', /settings-error/);
    expect((await app.api()).settings.peer_port).toBe(original.peer_port);
    await close.click();
    await expect(dialog).toBeVisible();
    await port.fill('51888');
    await page.locator('#settings-title').click();
    await expect.poll(async () => (await app.api()).settings.peer_port).toBe(51888);
    await expect(page.locator('#notice')).toContainText('Restart FeedTorrent');
    await port.fill(String(original.peer_port));
    await page.locator('#settings-title').click();
    await expect.poll(async () => (await app.api()).settings.peer_port).toBe(original.peer_port);

    const blocker = join(root, 'not-a-folder');
    await writeFile(blocker, 'file');
    await folder.fill(blocker);
    await page.locator('#settings-title').click();
    await expect(page.locator('#settings-error')).toContainText('Destination is not a directory');
    await expect(dialog).toBeVisible();
    expect((await app.api()).settings.download_dir).toBe(changed);
    await folder.fill(changed);
    await page.locator('#settings-title').click();
    await expect(page.locator('#settings-error')).toBeEmpty();

    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON()?.type === 'configure')
        await new Promise((resolve) => setTimeout(resolve, 150));
      await route.continue();
    });
    const queued = configurations.length;
    await checkbox.check();
    await checkbox.uncheck();
    await checkbox.check();
    await expect.poll(() => configurations.length).toBe(queued + 3);
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');
    expect((await app.api()).settings.seed_by_default).toBe(true);
    await page.unroute('**/api/commands');

    const closing = join(root, 'closed-with-cross');
    await folder.fill(closing);
    await close.click();
    await expect(dialog).toBeHidden();
    expect((await app.api()).settings.download_dir).toBe(closing);
    await page.locator('#settings-open').click();
    await expect(folder).toHaveValue(closing);
    const outside = join(root, 'closed-with-backdrop');
    await folder.fill(outside);
    await page.mouse.click(2, 2);
    await expect(dialog).toBeHidden();
    expect((await app.api()).settings.download_dir).toBe(outside);
    await page.locator('#settings-open').click();
    await expect(folder).toHaveValue(outside);

    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON()?.type === 'configure') await route.abort();
      else await route.continue();
    });
    const retry = join(root, 'retry');
    await folder.fill(retry);
    await page.locator('#settings-title').click();
    await expect(page.locator('#settings-error')).not.toBeEmpty();
    await expect(folder).toHaveValue(retry);
    await expect(dialog).toBeVisible();
    expect((await app.api()).settings.download_dir).toBe(outside);
    await page.mouse.click(2, 2);
    await expect(page.locator('#settings-save-status')).toBeHidden();
    await expect(page.locator('#settings-error')).not.toBeEmpty();
    await expect(dialog).toBeVisible();
    await page.unroute('**/api/commands');
    await close.click({ timeout: 5000 });
    await expect(dialog).toBeHidden();
    expect((await app.api()).settings.download_dir).toBe(retry);
    await app.stop();
    app = await startApp(root, [], { defaultDownloads: true });
    expect((await app.api()).settings.download_dir).toBe(retry);
    expect((await app.api()).settings.seed_by_default).toBe(true);
    await page.goto(app.url + '/#/library');
    await page.setViewportSize({ width: 320, height: 740 });
    await page.locator('#settings-open').click();
    await expect(folder).toHaveValue(retry);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );
  } finally {
    await cleanup(root, app);
  }
});

test('a late Settings save cannot close a newer edit or hide its error', async ({ page }) => {
  const root = await temporary();
  let app,
    release = () => {};
  try {
    app = await startApp(root);
    await page.goto(app.url + '/#/library');
    await page.locator('#settings-open').click();
    const dialog = page.locator('#settings-dialog'),
      close = dialog.locator('[data-close]'),
      port = page.locator('#peer-port'),
      title = page.locator('#settings-title');
    const held = new Promise<void>((resolve) => (release = resolve));
    let writes = 0;
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'configure') {
        if (++writes === 1) await held;
        else if (writes === 2)
          return route.fulfill({ status: 400, json: { error: 'Rejected port' } });
      }
      await route.continue();
    });
    await port.fill('51888');
    await title.click();
    await expect.poll(() => writes).toBe(1);
    await close.click();
    await port.fill('51889');
    await title.click();
    release();
    await expect(page.locator('#settings-error')).toContainText('Rejected port');
    await expect(dialog).toHaveJSProperty('open', true);
    await expect(port).toHaveValue('51889');
    expect((await app.api()).settings.peer_port).toBe(51888);
    await close.click();
    await expect(dialog).toBeHidden();
    expect((await app.api()).settings.peer_port).toBe(51889);
  } finally {
    release();
    await cleanup(root, app);
  }
});

test('autosave status cannot move Settings controls between pointerdown and pointerup', async ({
  page,
}, info) => {
  const root = await temporary();
  let app,
    release = () => {};
  try {
    app = await startApp(root);
    await page.goto(app.url + '/#/library');
    await page.locator('#settings-open').click();
    const checkbox = page.locator('#seed-by-default'),
      status = page.locator('#settings-save-status');
    const held = new Promise<void>((r) => (release = r));
    let saw = () => {};
    const first = new Promise<void>((r) => (saw = r));
    const writes: boolean[] = [];
    await page.route('**/api/commands', async (route) => {
      const command = route.request().postDataJSON();
      if (command.type === 'configure') {
        writes.push(command.settings.seed_by_default);
        if (writes.length === 1) {
          saw();
          await held;
        }
      }
      await route.continue();
    });
    await checkbox.uncheck();
    await first;
    await expect(status).toHaveText('Saving…');
    await checkbox.check();
    await expect(status).toBeHidden();
    await checkbox.click({ trial: true });
    const before = (await checkbox.boundingBox())!;
    await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
    await page.mouse.down();
    release();
    await expect(status).toBeVisible();
    await page.mouse.up();
    expect(await checkbox.isChecked()).toBe(false);
    const after = (await checkbox.boundingBox())!;
    expect(after.y).toBeCloseTo(before.y, 1);
    await expect.poll(() => writes.length).toBe(3);
    await expect(status).toHaveText('Saved');
    expect(writes).toEqual([false, true, false]);
    expect((await app.api()).settings.seed_by_default).toBe(false);
    await page.screenshot({ path: info.outputPath('settings-stable.png') });
  } finally {
    release();
    await cleanup(root, app);
  }
});

test('a late Settings request preserves other fields, including those in the same gateway', async ({
  page,
  context,
}) => {
  const root = await temporary(),
    other = await context.newPage();
  const held = Promise.withResolvers<void>();
  let app;
  try {
    app = await startApp(root);
    // This tab learns the backend capabilities from the first notification.
    let missed = 0;
    await page.route(
      '**/api/snapshot',
      (route) => {
        ++missed;
        return route.fulfill({ status: 503, json: { error: 'No initial snapshot' } });
      },
      { times: 2 },
    );
    for (const tab of [page, other]) {
      await tab.goto(app.url + '/#/library');
      await tab.locator('#settings-open').click();
    }
    let writes = 0;
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'configure') {
        writes++;
        await held.promise;
      }
      await route.continue();
    });
    expect(missed).toBe(2);
    const address = '127.0.0.1:49174';
    await page.locator('#dht-gateway-listen').fill(address);
    await page.locator('#settings-title').click();
    await expect.poll(() => writes).toBe(1);

    await other.locator('#seed-by-default').uncheck();
    await expect(other.locator('#settings-save-status')).toHaveText('Saved');
    await other.locator('#dht-gateway-publish').check();
    await expect(other.locator('#settings-save-status')).toHaveText('Saved');
    const saved = (await app.api()).settings;
    expect(saved).toMatchObject({ seed_by_default: false, dht_gateway: { allow_publish: true } });
    held.resolve();
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');
    expect((await app.api()).settings).toEqual({
      ...saved,
      dht_gateway: { ...saved.dht_gateway, listen: address },
    });
    expect(writes).toBe(1);
  } finally {
    held.resolve();
    await other.close();
    await cleanup(root, app);
  }
});

test('a competing port edit is rejected until the user edits it again', async ({ page }) => {
  const root = await temporary(),
    held = Promise.withResolvers<void>();
  let app;
  try {
    app = await startApp(root);
    await controlNotifications(page);
    await page.goto(app.url + '/#/library');
    await page.locator('#settings-open').click();
    let writes = 0;
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'configure') {
        writes++;
        await held.promise;
      }
      await route.continue();
    });
    const port = page.locator('#peer-port'),
      title = page.locator('#settings-title');
    await port.fill('51887');
    await title.click();
    await expect.poll(() => writes).toBe(1);
    const old = (await app.api()).settings;
    await app.command({ type: 'configure', settings: { ...old, peer_port: 51888 } });
    const receipt = page.waitForResponse(
      (r) => r.url().endsWith('/api/commands') && r.request().postDataJSON().type === 'configure',
    );
    held.resolve();
    expect((await receipt).status()).toBe(409);
    await expect(page.locator('#settings-error')).toContainText('changed');
    await expect(port).toHaveValue('51887');
    await page.locator('#seed-by-default').uncheck();
    await expect(page.locator('#settings-error')).toContainText('changed');
    expect((await app.api()).settings.peer_port).toBe(51888);
    // Returning to the stale local value is still an edit of the conflicting port.
    await port.fill(String(old.peer_port));
    await title.click();
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');
    expect((await app.api()).settings).toMatchObject({
      peer_port: old.peer_port,
      seed_by_default: false,
    });
    await port.fill('51889');
    await title.click();
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');
    expect((await app.api()).settings.peer_port).toBe(51889);
  } finally {
    held.resolve();
    await cleanup(root, app);
  }
});

for (const field of ['bridge', 'publish'])
  test('Settings can revoke ' + field + ' after losing the activation reply', async ({ page }) => {
    const root = await temporary();
    let app;
    try {
      app = await startApp(root);
      const notify = await controlNotifications(page);
      await page.goto(app.url + '/#/library');
      await page.locator('#settings-open').click();
      const bridge = field === 'bridge';
      const control = page.locator(bridge ? '#dht-bridge' : '#dht-gateway-publish');
      const set = (on: boolean) =>
        bridge ? control.selectOption(on ? 'read_write' : 'disabled') : control.setChecked(on);
      const enabled = (s: { dht_bridge?: string; dht_gateway: { allow_publish: boolean } }) =>
        bridge ? s.dht_bridge === 'read_write' : s.dht_gateway.allow_publish;
      const writes: boolean[] = [];
      const error = page.locator('#settings-error');
      await page.route('**/api/commands', async (route) => {
        const cmd = route.request().postDataJSON();
        if (cmd.type !== 'configure') return route.continue();
        writes.push(enabled(cmd.settings));
        if (writes.length === 1) {
          const res = await route.fetch();
          expect(res.ok()).toBe(true);
          const current = await app.api();
          expect(enabled(current.settings)).toBe(true);
          await notify(current);
          return route.fulfill({ status: 503, json: { error: 'Activation reply lost' } });
        }
        if (writes.length === 2 && !bridge)
          return route.fulfill({ status: 503, json: { error: 'Revocation refused' } });
        return route.continue();
      });
      await set(true);
      await expect(error).toContainText('Activation reply lost');
      await set(false);
      if (!bridge) await expect(error).toContainText('Revocation refused');
      await page.locator('#settings-dialog [data-close]').click();
      await expect(page.locator('#settings-dialog')).toBeHidden();
      expect(enabled((await app.api()).settings)).toBe(false);
      expect(writes).toEqual(bridge ? [true, false] : [true, false, false]);
    } finally {
      await cleanup(root, app);
    }
  });

test('confirmed Settings can be reversed with notifications suspended and reads failing', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    const notify = await controlNotifications(page);
    await page.goto(app.url + '/#/library');
    await page.locator('#settings-open').click();
    const writes: boolean[] = [];
    const images: boolean[] = [];
    page.on('request', (req) => {
      if (!req.url().endsWith('/api/commands')) return;
      const c = req.postDataJSON();
      if (c.type === 'configure') writes.push(c.settings.seed_by_default);
      if (c.type === 'set_image_preferences') images.push(c.update.automatic);
    });
    let reads = 0;
    await page.route('**/api/snapshot', async (route) => {
      ++reads;
      await route.fulfill({ status: 503, json: { error: 'No settings snapshot' } });
    });
    const seed = page.locator('#seed-by-default'),
      automatic = page.locator('#external-images-automatic');
    for (const control of [seed, automatic]) {
      const initial = await control.isChecked();
      for (const checked of [!initial, initial]) {
        const before = reads;
        await control.setChecked(checked);
        await expect.poll(() => reads).toBeGreaterThan(before);
        await expect(page.locator('#settings-save-status')).toHaveText('Saved');
        await expect(page.locator('#settings-error')).toBeEmpty();
      }
    }
    await page.locator('#settings-dialog [data-close]').click();
    await expect(page.locator('#settings-dialog')).toBeHidden();
    expect(writes).toEqual([false, true]);
    expect(images).toEqual([true, false]);
    const current = await app.api();
    expect(current.settings.seed_by_default).toBe(true);
    expect(current.image_preferences.automatic).toBe(false);
    await expect(page.locator('#network-warning')).toContainText('No settings snapshot');
    await notify(current);
    await expect(page.locator('#network-warning')).not.toContainText('No settings snapshot');
  } finally {
    await cleanup(root, app);
  }
});

test('a saved folder keeps its path when only the confirmation read fails', async ({ page }) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    await controlNotifications(page);
    await page.goto(app.url + '/#/library');
    await page.locator('#settings-open').click();
    const path = join(root, 'new-folder');
    let writes = 0,
      failed = 0;
    page.on('request', (req) => {
      if (req.url().endsWith('/api/commands') && req.postDataJSON().type === 'configure') writes++;
    });
    await page.route('**/api/snapshot', async (route) => {
      if (!writes) return route.continue();
      failed++;
      await route.fulfill({ status: 503, json: { error: 'No folder snapshot' } });
    });
    const folder = page.locator('#download-dir');
    await folder.fill(path);
    await page.locator('#settings-title').click();
    await expect.poll(() => failed).toBeGreaterThan(0);
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');
    expect((await app.api()).settings.download_dir).toBe(path);
    await expect(folder).toHaveValue(path);
    await page.locator('#settings-dialog [data-close]').click();
    await expect(page.locator('#settings-dialog')).toBeHidden();
    expect(writes).toBe(1);
  } finally {
    await cleanup(root, app);
  }
});

test('opening a magnet succeeds even if the following snapshot is unavailable', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    const notify = await controlNotifications(page);
    await page.goto(app.url + '/#/library');
    await page.locator('#open-button').click();
    const id = '1234567890123456789012345678901234567890';
    await page.route('**/api/snapshot', (route) =>
      route.fulfill({ status: 503, json: { error: 'No magnet snapshot' } }),
    );
    await page.locator('#magnet').fill('magnet:?xt=urn:btih:' + id);
    await page.locator('#magnet-form button[type=submit]').click();
    await expect(page.locator('#open-dialog')).toBeHidden();
    await expect(page.locator('#network-warning')).toContainText('No magnet snapshot');
    const current = await app.api();
    expect(current.transfers.map((t) => t.id)).toEqual([id]);
    await notify(current);
    await expect(page.locator('[data-id="' + id + '"] .transfer-name')).toBeVisible();
    await expect(page.locator('#network-warning')).not.toContainText('No magnet snapshot');
  } finally {
    await cleanup(root, app);
  }
});

test('Settings order a confirmed form before a later edit and after a delayed notification', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    const notify = await controlNotifications(page);
    await page.goto(app.url + '/#/library');
    const open = page.locator('#settings-open'),
      dialog = page.locator('#settings-dialog');
    await open.click();
    const original = await app.api(),
      writes: number[] = [];
    page.on('request', (req) => {
      if (req.url().endsWith('/api/commands') && req.postDataJSON().type === 'configure')
        writes.push(req.postDataJSON().settings.peer_port);
    });
    await page.route('**/api/snapshot', (route) =>
      route.fulfill({ status: 503, json: { error: 'No settings snapshot' } }),
    );
    const port = page.locator('#peer-port'),
      seed = page.locator('#seed-by-default');
    await seed.uncheck();
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');
    await notify(original);
    await expect(page.locator('#network-warning')).toContainText('No settings snapshot');
    await dialog.locator('[data-close]').click();
    await expect(dialog).toBeHidden();
    await open.click();
    await expect(seed).not.toBeChecked();
    const saved = await app.api();
    expect(saved.settings.seed_by_default).toBe(false);
    await app.command({ type: 'configure', settings: original.settings });
    await notify(await app.api());
    for (const value of [51901, 51902]) {
      await port.fill(String(value));
      await page.locator('#settings-title').click();
      await expect(page.locator('#settings-save-status')).toHaveText('Saved');
      await expect(page.locator('#settings-error')).toBeEmpty();
      expect((await app.api()).settings).toMatchObject({ seed_by_default: true, peer_port: value });
    }
    await dialog.locator('[data-close]').click();
    await expect(dialog).toBeHidden();
    await open.click();
    await expect(seed).toBeChecked();
    await expect(port).toHaveValue('51902');
    expect(writes).toEqual([original.settings.peer_port, 51901, 51902]);
  } finally {
    await cleanup(root, app);
  }
});

for (const source of ['magnet', 'reopened magnet', 'torrent'])
  test('an accepted ' + source + ' leaves a later draft intact', async ({ page }) => {
    const root = await temporary(),
      file = source === 'torrent',
      reopen = source === 'reopened magnet';
    const save = await holdConfirmation(page, file ? 'add_torrent' : 'add_magnet', reopen);
    let app, ref;
    try {
      app = await startApp(root);
      await page.goto(app.url + '/#/library');
      const dialog = page.locator('#open-dialog'),
        field = page.locator('#magnet'),
        open = page.locator('#open-button');
      const torrent = page.locator('#torrent-file'),
        draft = 'magnet:?xt=urn:btih:' + '7'.repeat(40);
      let id = '0123456789012345678901234567890123456789';
      await open.click();
      if (file) {
        ref = await seed(join(root, 'open'), [32001]);
        id = ref.id;
        await page.locator('#torrent-tab').click();
        await torrent.setInputFiles({
          name: 'first.torrent',
          mimeType: 'application/x-bittorrent',
          buffer: Buffer.from(ref.bytes),
        });
      } else await field.fill('magnet:?xt=urn:btih:' + id);
      const submit = page.locator(
        (file ? '#torrent-form' : '#magnet-form') + ' button[type=submit]',
      );
      await submit.click();
      await save.refreshing;
      if (reopen) {
        await dialog.locator('[data-close]').click();
        await open.click();
      }
      if (file)
        await torrent.setInputFiles({
          name: 'next.torrent',
          mimeType: 'application/x-bittorrent',
          buffer: Buffer.from('next'),
        });
      else await field.fill(draft);
      save.release();
      await page.waitForFunction(
        (id) =>
          !document.querySelector<HTMLDialogElement>('#open-dialog')?.open ||
          !document.querySelector<HTMLButtonElement>(id + ' button[type=submit]')?.disabled,
        file ? '#torrent-form' : '#magnet-form',
      );
      if (file)
        expect(await torrent.evaluate((input: HTMLInputElement) => input.files?.[0]?.name)).toBe(
          'next.torrent',
        );
      else expect(await field.inputValue()).toBe(draft);
      await expect(dialog).toHaveJSProperty('open', true);
      expect(save.count()).toBe(1);
      expect((await app.api()).transfers.map((t) => t.id)).toEqual([id]);
    } finally {
      save.release();
      await cleanup(root, ref, app);
    }
  });

test('a late command error stays off the next magnet', async ({ page }) => {
  const root = await temporary(),
    sent = Promise.withResolvers<void>(),
    ready = Promise.withResolvers<void>();
  let app;
  try {
    app = await startApp(root);
    await page.goto(app.url + '/#/library');
    await page.locator('#open-button').click();
    const field = page.locator('#magnet'),
      submit = page.locator('#magnet-form button[type=submit]');
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type !== 'add_magnet') return route.continue();
      sent.resolve();
      await ready.promise;
      await route.fulfill({ status: 400, json: { error: 'First magnet rejected' } });
    });
    await field.fill('1'.repeat(40));
    await submit.click();
    await sent.promise;
    await field.fill('2'.repeat(40));
    ready.resolve();
    await expect(submit).toBeEnabled();
    expect(await page.locator('#magnet-error').textContent()).toBe('');
    await expect(field).not.toHaveAttribute('aria-invalid', 'true');
    await expect(field).toHaveValue('2'.repeat(40));
  } finally {
    ready.resolve();
    await cleanup(root, app);
  }
});

test('an accepted removal cannot dismiss the next review', async ({ page }) => {
  const root = await temporary(),
    save = await holdConfirmation(page, 'set_pin', true);
  let app, ref;
  try {
    app = await startApp(root);
    const first = '1'.repeat(40);
    ref = await seed(join(root, 'other'), [13217]);
    const next = ref.id;
    await app.command({ type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + first });
    await app.command({ type: 'add_torrent', data: Array.from(ref.bytes) });
    await retainForRemoval(app, next, ref.bytes);
    await page.goto(app.url + '/#/library/' + first);
    const remove = page.locator('#torrent-remove'),
      dialog = page.locator('#remove-dialog'),
      submit = page.locator('#remove-form button[type=submit]');
    await page.locator('#torrent-pin').click();
    await submit.click();
    await save.refreshing;
    await dialog.locator('[data-close]').click();
    await page.locator('#library-back').click();
    await page.locator('[data-id="' + next + '"] .transfer-name').click();
    await remove.click();
    await page.locator('#delete-files').check();
    await expect(page.locator('#remove-preview')).toContainText('Downloaded files will be deleted');
    await expect(submit).toBeDisabled();
    save.release();
    await page.waitForFunction(
      () =>
        !document.querySelector<HTMLDialogElement>('#remove-dialog')?.open ||
        !document.querySelector<HTMLButtonElement>('#remove-form button[type=submit]')?.disabled,
    );
    expect(await dialog.evaluate((el: HTMLDialogElement) => el.open)).toBe(true);
    await expect(page.locator('#delete-files')).toBeChecked();
    await expect(page.locator('#remove-error')).toBeEmpty();
    await expect(page).toHaveURL(new RegExp('#/library/' + next + '$'));
    expect(save.count()).toBe(1);
    expect((await app.api()).transfers.map((t) => t.id)).toEqual([next]);
  } finally {
    save.release();
    await cleanup(root, ref, app);
  }
});
