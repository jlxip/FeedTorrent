import { controlNotifications } from './snapshot-fixture';
import { test, expect } from '@playwright/test';
import bencode from 'bencode';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, complete, startApp, temporary } from './helpers.mjs';

async function localTorrent(folder: string, name: string) {
  const payload = Buffer.from('Local torrent ' + name);
  const info = {
    name,
    length: payload.length,
    'piece length': 16384,
    pieces: createHash('sha1').update(payload).digest(),
  };
  const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
  const bytes = Buffer.from(bencode.encode({ info }));
  const path = join(folder, id, name);
  await mkdir(join(folder, id), { recursive: true });
  await writeFile(path, payload);
  return { id, path, payload, bytes };
}

test('Storage reviews orphaned torrents, confirms removal and recovers a mixed selection', async ({
  page,
}, testInfo) => {
  const root = await temporary();
  const folder = join(root, 'downloads');
  let app;
  try {
    app = await startApp(join(root, 'source'), ['--download-dir', folder]);
    const ready = await localTorrent(folder, 'ready.bin');
    const remove = await localTorrent(folder, 'remove.bin');
    for (const torrent of [ready, remove]) {
      await app.command({ type: 'add_torrent', data: Array.from(torrent.bytes) });
      await complete(app, torrent.id);
    }
    await app.stop();
    const missing = await localTorrent(folder, 'missing.bin');
    app = await startApp(join(root, 'new-profile'), ['--download-dir', folder]);
    await page.goto(app.url);
    await page.locator('#settings-open').click();
    const storage = page.locator('#storage-settings');
    await expect(storage.getByRole('heading', { name: 'Storage' })).toBeVisible();
    await storage.getByRole('button', { name: 'Orphaned torrents', exact: true }).click();
    const dialog = page.locator('#storage-dialog');
    const rows = dialog.locator('#storage-list li');
    await expect(rows).toHaveCount(3);
    const readyRow = rows.filter({ hasText: ready.id });
    const missingRow = rows.filter({ hasText: missing.id });
    const removeRow = rows.filter({ hasText: remove.id });
    await expect(readyRow).toContainText('ready.bin');
    await expect(readyRow).toContainText('Ready');
    await expect(missingRow).toContainText('Missing metadata');
    await expect(missingRow.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();
    expect((await app.api()).transfers).toEqual([]);

    await page.setViewportSize({ width: 320, height: 740 });
    const surface = dialog.locator('.dialog-surface');
    expect(await surface.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('orphaned-mobile.png') });
    await page.setViewportSize({ width: 1280, height: 840 });
    await page.screenshot({ path: testInfo.outputPath('orphaned-desktop.png') });
    await dialog.getByLabel('Select all').check();
    await expect(readyRow.getByRole('checkbox')).toBeChecked();
    await dialog.getByLabel('Select all').uncheck();
    await expect(readyRow.getByRole('checkbox')).not.toBeChecked();
    let opened = '';
    await page.route('**/api/commands', async (route) => {
      const command = route.request().postDataJSON();
      if (command.type === 'storage_open') {
        opened = command.id;
        await route.fulfill({ json: { ok: true } });
      } else await route.continue();
    });
    await readyRow.getByRole('button', { name: 'Open folder' }).click();
    await expect.poll(() => opened).toBe(ready.id);
    const removeButton = removeRow.getByRole('button', { name: 'Delete', exact: true });
    await removeButton.click();
    const confirm = page.locator('#storage-delete-dialog');
    await expect(confirm).toContainText(remove.id);
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    expect(await readFile(remove.path)).toEqual(remove.payload);
    await removeButton.click();
    await confirm.getByRole('button', { name: 'Delete files' }).click();
    await expect(rows).toHaveCount(2);
    await expect(readFile(remove.path)).rejects.toThrow(/ENOENT/);

    await dialog.getByLabel('Select all').check();
    await dialog.getByRole('button', { name: 'Recover selected' }).click();
    await expect(dialog.locator('#storage-status')).toContainText('Recovered 1 of 2');
    await expect(dialog.locator('#storage-status')).toContainText('Missing metadata');
    await expect(rows).toHaveCount(1);
    await complete(app, ready.id);
    expect(await readFile(ready.path)).toEqual(ready.payload);
    const supply = async (buffer: Buffer) => {
      const file = page.waitForEvent('filechooser');
      await missingRow.getByRole('button', { name: 'Recover', exact: true }).click();
      await (
        await file
      ).setFiles({ name: 'original.torrent', mimeType: 'application/x-bittorrent', buffer });
    };
    await supply(ready.bytes);
    await expect(dialog.locator('#storage-error')).not.toBeEmpty();
    await expect(missingRow).toBeVisible();
    expect((await app.api()).transfers.map((t) => t.id)).toEqual([ready.id]);
    await supply(missing.bytes);
    await expect(rows).toHaveCount(0);
    await complete(app, missing.id);
    expect(await readFile(missing.path)).toEqual(missing.payload);
    expect((await app.api()).publishing.has_key).toBe(false);
  } finally {
    await cleanup(root, app);
  }
});

test('Storage previews cross-volume conflicts before access and moves a verified torrent only on confirmation', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    const folder = join(root, 'downloads');
    const torrent = await localTorrent(folder, 'move.bin');
    await app.command({ type: 'add_torrent', data: Array.from(torrent.bytes) });
    await complete(app, torrent.id);
    await page.goto(app.url);
    await page.locator('#settings-open').click();
    const destination = join(root, 'new-folder');
    const field = page.locator('#download-dir');
    const preview = page.locator('#storage-move-dialog');
    const submit = preview.getByRole('button', { name: 'Move torrents', exact: true });
    await page.route('**/api/commands', async (route) => {
      const command = route.request().postDataJSON();
      if (command.type === 'storage_plan')
        await route.fulfill({
          json: {
            bytes: torrent.payload.length,
            count: 1,
            cross_volume: true,
            conflicts: ['Destination contains another copy'],
          },
        });
      else await route.continue();
    });
    await field.fill(destination);
    await page.locator('#settings-title').click();
    await expect(preview).toContainText('Destination contains another copy');
    await expect(preview.locator('#storage-copy')).toBeVisible();
    await expect(submit).toBeDisabled();
    await preview.locator('[data-close]').click();
    await expect(field).toHaveValue(folder);
    await page.unroute('**/api/commands');
    await field.fill(destination);
    await page.locator('#settings-title').click();
    await expect(preview).toContainText(destination);
    await expect(preview).toContainText('1 torrent');
    expect(await readFile(torrent.path)).toEqual(torrent.payload);
    const { settings } = await app.api();
    expect(settings.download_dir).toBe(folder);
    // Keep an unrelated setting changed by another tab while the user is deciding.
    await app.command({
      type: 'configure',
      settings: { ...settings, seed_by_default: !settings.seed_by_default },
    });
    let release = () => {};
    const moving = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().move_existing) await moving;
      await route.continue();
    });
    try {
      await submit.click();
      await expect(page.locator('#storage-progress')).toHaveText('Moving torrents…');
    } finally {
      release();
    }
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');
    expect((await app.api()).settings.seed_by_default).toBe(!settings.seed_by_default);
    const active = await complete(app, torrent.id);
    expect(active.save_path).toBe(join(destination, torrent.id));
    expect(await readFile(join(active.save_path, 'move.bin'))).toEqual(torrent.payload);
    await expect(readFile(torrent.path)).rejects.toThrow(/ENOENT/);

    // A second tab picks the same destination but explicitly leaves the file where it is.
    // The reviewed source changed. Moving now requires a new plan.
    await page.unroute('**/api/commands');
    await field.fill(folder);
    await page.locator('#settings-title').click();
    await expect(preview).toContainText(folder);
    await expect(preview).toContainText('1 torrent');
    await app.command({
      type: 'configure',
      settings: { ...(await app.api()).settings, download_dir: folder },
      move_existing: false,
    });
    await submit.click();
    await expect(preview).toBeHidden();
    await expect(page.locator('#settings-save-status')).not.toHaveText('Saving…');
    expect((await complete(app, torrent.id)).save_path).toBe(active.save_path);
    expect(await readFile(join(active.save_path, 'move.bin'))).toEqual(torrent.payload);
    await expect(page.locator('#settings-error')).toContainText('The download folder changed');
  } finally {
    await cleanup(root, app);
  }
});

test('Settings keeps a pending storage move separate from unrelated changes', async ({ page }) => {
  const held = Promise.withResolvers<void>(),
    queued = Promise.withResolvers<void>();
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    const location = (await app.api()).settings.download_dir;
    const choices: boolean[] = [];
    await page.route('**/api/commands', async (route) => {
      const command = route.request().postDataJSON();
      if (command.type === 'storage_list')
        return route.fulfill({
          json: {
            locations: [location, '/offline'],
            unavailable: ['/offline'],
            orphans: [],
            pending_move: !choices.length,
          },
        });
      if (command.type === 'storage_plan')
        return route.fulfill({
          json: { bytes: 512, count: 1, cross_volume: true, conflicts: [] },
        });
      if (command.type === 'configure' && 'move_existing' in command) {
        choices.push(command.move_existing);
        if (choices.length === 3) await held.promise;
        if (choices.length === 4) await queued.promise;
      }
      await route.continue();
    });
    await page.goto(app.url);
    await page.locator('#settings-open').click();
    await expect(page.locator('#storage-pending')).toBeVisible();
    await expect(page.locator('#storage-unavailable')).toContainText('/offline');
    await page.locator('#seed-by-default').uncheck();
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');
    expect(choices).toEqual([]);
    await page.locator('#storage-review').click();
    const dialog = page.locator('#storage-move-dialog');
    await expect(dialog.locator('#storage-copy')).toBeVisible();
    await expect(dialog.locator('#storage-move-path')).toHaveText(location);
    expect(choices).toEqual([]);
    await dialog.getByRole('button', { name: 'Keep in place' }).click();
    await expect(page.locator('#storage-pending')).toBeHidden();
    expect(choices).toEqual([false]);
    const { settings } = await app.api();
    expect(settings.download_dir).toBe(location);

    const latest = join(root, 'new-folder');
    await app.command({ type: 'configure', settings: { ...settings, download_dir: latest } });
    await page.locator('#storage-review').click();
    await expect(dialog.locator('#storage-move-path')).toHaveText(latest);
    const changed = join(root, 'changed-during-review');
    await app.command({ type: 'configure', settings: { ...settings, download_dir: changed } });
    await dialog.getByRole('button', { name: 'Keep in place' }).click();
    await expect(page.locator('#settings-error')).toContainText('The download folder changed');
    expect(choices).toEqual([false]);
    await expect(page.locator('#download-dir')).toHaveValue(changed);
    // The path shown by the failed review is not an edit from this tab.
    await app.command({ type: 'configure', settings });
    await page.locator('#storage-review').click();
    await expect(dialog.locator('#storage-move-path')).toHaveText(location);
    await dialog.getByRole('button', { name: 'Keep in place' }).click();
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');
    expect(choices).toEqual([false, false]);
    expect((await app.api()).settings.download_dir).toBe(location);

    // Dismiss a review after another tab changes both the folder and image preference.
    await app.command({ type: 'configure', settings: { ...settings, download_dir: latest } });
    await page.locator('#storage-review').click();
    await expect(dialog.locator('#storage-move-path')).toHaveText(latest);
    await app.command({ type: 'configure', settings: { ...settings, download_dir: changed } });
    const images = page.locator('#external-images-automatic');
    const automatic = !(await images.isChecked());
    await app.command({ type: 'set_image_preferences', update: { scope: 'global', automatic } });
    await expect(images).toBeChecked({ checked: automatic });
    await dialog.locator('[data-close]').click();
    await expect(page.locator('#download-dir')).toHaveValue(changed);
    await page.locator('#settings-dialog [data-close]').click();
    await expect(page.locator('#settings-dialog')).toBeHidden();
    expect(choices).toEqual([false, false]);
    expect((await app.api()).settings.download_dir).toBe(changed);

    // Even after the last read, the request can wait in transit before reaching the actor.
    await page.locator('#settings-open').click();
    await page.locator('#storage-review').click();
    await expect(dialog.locator('#storage-move-path')).toHaveText(changed);
    await dialog.getByRole('button', { name: 'Keep in place' }).click();
    await expect.poll(() => choices.length).toBe(3);
    await app.command({ type: 'configure', settings: { ...settings, download_dir: latest } });
    const reply = page.waitForResponse(
      (r) => r.url().endsWith('/api/commands') && r.request().postDataJSON().type === 'configure',
    );
    held.resolve();
    expect((await reply).status()).toBe(409);
    await expect(page.locator('#settings-error')).toContainText('changed');
    await expect(page.locator('#download-dir')).toHaveValue(latest);
    expect((await app.api()).settings.download_dir).toBe(latest);

    // An edit queued during a review must not send its obsolete path back as a new choice.
    await controlNotifications(page);
    await page.reload();
    await page.locator('#settings-open').click();
    await page.locator('#storage-review').click();
    await expect(dialog.locator('#storage-move-path')).toHaveText(latest);
    await dialog.getByRole('button', { name: 'Keep in place' }).click();
    await expect.poll(() => choices.length).toBe(4);
    await page.locator('#seed-by-default').check();
    await app.command({ type: 'configure', settings: { ...settings, download_dir: changed } });
    queued.resolve();
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');
    await expect(page.locator('#download-dir')).toHaveValue(changed);
    expect((await app.api()).settings).toMatchObject({
      download_dir: changed,
      seed_by_default: true,
    });
    expect(choices).toEqual([false, false, false, false]);
  } finally {
    held.resolve();
    queued.resolve();
    await cleanup(root, app);
  }
});

test('Storage rejects a move if the files now live elsewhere under the same settings', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    const { settings } = await app.api();
    const torrent = await localTorrent(settings.download_dir, 'relocated.bin');
    await app.command({ type: 'add_torrent', data: Array.from(torrent.bytes) });
    await complete(app, torrent.id);
    await page.goto(app.url);
    await page.locator('#settings-open').click();
    const to = join(root, 'chosen'),
      via = join(root, 'elsewhere');
    const folder = page.locator('#download-dir'),
      title = page.locator('#settings-title');
    await folder.fill(to);
    await title.click();
    const plan = page.locator('#storage-move-dialog');
    await expect(plan).toContainText('1 torrent');
    await app.command({
      type: 'configure',
      settings: { ...settings, download_dir: via },
      move_existing: true,
    });
    await app.command({ type: 'configure', settings, move_existing: false });
    expect((await app.api()).settings).toEqual(settings);
    const kept = join(via, torrent.id);
    expect((await complete(app, torrent.id)).save_path).toBe(kept);
    await plan.locator('#storage-move').click();
    await expect(plan).toBeHidden();
    await expect(page.locator('#settings-save-status')).not.toHaveText('Saving…');
    expect((await complete(app, torrent.id)).save_path).toBe(kept);
    await expect(page.locator('#settings-error')).toContainText('Review the move again');
    expect(await readFile(join(kept, 'relocated.bin'))).toEqual(torrent.payload);
    expect((await app.api()).settings).toEqual(settings);
    // When the source is already different at preview time, require an explicit edit.
    await app.command({
      type: 'configure',
      settings: { ...settings, download_dir: via },
      move_existing: false,
    });
    await folder.fill(join(root, 'other'));
    await title.click();
    await expect(page.locator('#settings-error')).toContainText('The download folder changed');
    await expect(plan).toBeHidden();
    await folder.fill(to);
    await title.click();
    await expect(plan).toContainText('1 torrent');
    await plan.locator('#storage-move').click();
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');
    const moved = (await complete(app, torrent.id)).save_path;
    expect(moved).toBe(join(to, torrent.id));
    expect(await readFile(join(moved, 'relocated.bin'))).toEqual(torrent.payload);
  } finally {
    await cleanup(root, app);
  }
});
