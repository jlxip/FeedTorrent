import { test, expect } from '@playwright/test';
import bencode from 'bencode';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { cleanup, startApp, temporary } from './helpers.mjs';
import { decryptVault } from './key-vault-fixture.mjs';

test('Manage keys is visible, preserves passwords only during submission, and changes the same identity once', async ({
  page,
}, info) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'UI original key password',
      next = 'UI replacement key password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const file = join(root, 'app/state/author.json'),
      before = await readFile(file),
      original = JSON.parse(before.toString()),
      seed = decryptVault(original.vault, password);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(app.url);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const manage = page.getByRole('button', { name: 'Manage keys', exact: true });
    await expect(manage).toHaveAttribute('data-variant', 'outline');
    await expect
      .poll(async () => (await manage.boundingBox())?.height || 0)
      .toBeGreaterThanOrEqual(44);
    const box = (await manage.boundingBox())!;
    const parent = (await page.locator('#settings-form').boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(parent.width - 1);
    await manage.click();
    await expect(page.getByRole('heading', { name: 'Manage keys', exact: true })).toBeVisible();
    const old = page.locator('#own-old-password'),
      fresh = page.locator('#own-new-password'),
      confirm = page.locator('#own-confirm-password'),
      submit = page.locator('#own-password-form button');
    await old.fill('incorrect');
    await fresh.fill(next);
    await confirm.fill(next);
    await submit.click();
    await expect(page.locator('#own-password-error')).toContainText('Incorrect password');
    expect(await readFile(file)).toEqual(before);
    for (const field of [old, fresh, confirm]) await expect(field).toHaveValue('');
    await old.fill(password);
    await fresh.fill(next);
    await confirm.fill('mismatch');
    await submit.click();
    await expect(page.locator('#own-password-error')).toContainText('match');
    await expect(confirm).toHaveAttribute('aria-invalid', 'true');
    expect(await readFile(file)).toEqual(before);
    let requests = 0;
    await page.route('**/api/publishing', async (route) => {
      if (route.request().postDataJSON().action === 'change_password') {
        requests++;
        await new Promise((r) => setTimeout(r, 500));
      }
      await route.continue();
    });
    await old.fill(password);
    await fresh.fill(next);
    await confirm.fill(next);
    await submit.click();
    await expect(submit).toBeDisabled();
    await page.locator('#own-password-form').evaluate((f: HTMLFormElement) => f.requestSubmit());
    await expect(page.locator('#own-keys-status')).toHaveText('Password changed');
    expect(requests).toBe(1);
    await expect(submit).toBeEnabled();
    for (const field of [old, fresh, confirm]) await expect(field).toHaveValue('');
    await expect(confirm).not.toHaveAttribute('aria-invalid', 'true');
    const changed = JSON.parse((await readFile(file)).toString());
    expect(changed.vault.public_key).toBe(original.vault.public_key);
    expect(decryptVault(changed.vault, next)).toEqual(seed);
    expect(() => decryptVault(changed.vault, password)).toThrow();
    seed.fill(0);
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
          path: info.outputPath(`keys-${width}-${theme}.png`),
          animations: 'disabled',
        });
      }
    await old.fill(next);
    await fresh.fill('discard');
    await confirm.fill('discard');
    await page.locator('#publishing-keys-dialog [data-close]').click();
    await expect(page.locator('#publishing-keys-dialog')).toBeHidden();
    for (const field of [old, fresh, confirm]) await expect(field).toHaveValue('');
    await manage.click();
    await old.fill(next);
    await page.mouse.click(2, 2);
    await expect(page.locator('#publishing-keys-dialog')).toBeHidden();
    await expect(old).toHaveValue('');
    expect(errors).toEqual([]);
    expect(app.logs).not.toContain(password);
    expect(app.logs).not.toContain(next);
  } finally {
    await cleanup(root, app);
  }
});

test('Manage keys exports both ZIP archives and imports the encrypted identity with its password', async ({
  page,
}) => {
  const root = await temporary();
  let app, restored;
  try {
    app = await startApp(join(root, 'publisher'));
    const password = 'UI backup key password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    await page.goto(app.url);
    await page.locator('#settings-open').click();
    await page.getByRole('button', { name: 'Manage keys', exact: true }).click();
    let backup: Buffer | undefined;
    for (const id of ['own-export-keys', 'own-export-full']) {
      const download = page.waitForEvent('download');
      await page.locator('#' + id).click();
      const file = await download;
      expect(file.suggestedFilename()).toBe(
        id === 'own-export-full' ? 'feedtorrent-author.zip' : 'feedtorrent-keys.zip',
      );
      const bytes = await readFile((await file.path())!);
      expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 3, 4]));
      if (id === 'own-export-full') backup = bytes;
    }
    restored = await startApp(join(root, 'restored'));
    await page.goto(restored.url);
    await page.locator('#settings-open').click();
    await page.getByRole('button', { name: 'Manage keys', exact: true }).click();
    await page.locator('#own-import-file').setInputFiles({
      name: 'feedtorrent-author.zip',
      mimeType: 'application/zip',
      buffer: backup!,
    });
    await page.locator('#own-import-password').fill('incorrect');
    await page.locator('#own-import-form button').click();
    await expect(page.locator('#own-import-error')).toContainText('Incorrect password');
    expect((await restored.api()).publishing.has_key).toBe(false);
    await expect(page.locator('#own-import-password')).toHaveValue('');
    await page.locator('#own-import-password').fill(password);
    await page.locator('#own-import-form button').click();
    await expect(page.locator('#own-keys-status')).toContainText('Backup restored');
    await expect(page.locator('#own-import-password')).toHaveValue('');
    await expect
      .poll(async () => (await restored.api()).publishing.public_key)
      .toBe((await app.api()).publishing.public_key);
    const original = JSON.parse(
        (await readFile(join(root, 'publisher/state/author.json'))).toString(),
      ),
      copy = JSON.parse((await readFile(join(root, 'restored/state/author.json'))).toString());
    expect(decryptVault(copy.vault, password)).toEqual(decryptVault(original.vault, password));
  } finally {
    await cleanup(root, app, restored);
  }
});

test('Author backup restores a draft and binary attachments before the first identity', async ({
  page,
}) => {
  const root = await temporary();
  let app, restored;
  try {
    app = await startApp(join(root, 'author'));
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await page.locator('#creation-title').fill('Before publishing');
    const id = new URL(page.url()).hash.split('/')[2];
    const payload = Buffer.from('Files supplied by the author');
    const bytes = Buffer.from(
      bencode.encode({
        info: {
          name: 'example.bin',
          length: payload.length,
          'piece length': 16384,
          pieces: createHash('sha1').update(payload).digest(),
        },
      }),
    );
    await page.locator('#creation-add-files-files').setInputFiles([
      { name: 'example.torrent', mimeType: 'application/x-bittorrent', buffer: bytes },
      { name: 'note.txt', mimeType: 'text/plain', buffer: payload },
    ]);
    await expect(page.locator('#creation-entries')).toContainText('example.torrent');
    await expect(page.locator('#creation-entries')).toContainText('note.txt');
    await page.locator('#creation-body').fill('Latest edit');
    await page.locator('#settings-open').click();
    await page.locator('#publishing-keys-open').click();
    await expect(page.getByRole('button', { name: 'Keys only', exact: true })).toBeDisabled();
    await expect(page.locator('#own-password-form')).toBeHidden();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Author backup', exact: true }).click();
    const archive = await download;
    expect(archive.suggestedFilename()).toBe('feedtorrent-author.zip');
    const backup = await readFile((await archive.path())!);
    expect((await app.api()).publishing.has_key).toBe(false);

    restored = await startApp(join(root, 'fresh'));
    await page.goto(restored.url);
    await page.locator('#settings-open').click();
    await page.locator('#publishing-keys-open').click();
    const picker = page.locator('#own-import-file');
    await expect(picker).toHaveAttribute('accept', '.zip,.tar');
    await picker.setInputFiles({
      name: archive.suggestedFilename(),
      mimeType: 'application/zip',
      buffer: backup,
    });
    await page.locator('#own-import-form button').click();
    await expect(page.locator('#own-keys-status')).toContainText('Backup restored');
    expect((await restored.api()).publishing.has_key).toBe(false);
    const draft = await restored.api('/api/creation', { action: 'get_draft', id });
    const first = draft.draft.pages[0];
    expect(first.body).toBe('Latest edit');
    expect(first.title).toBe('Before publishing');
    const torrent = first.entries.find((e) => e.kind === 'stored_torrent');
    const attachment = first.entries.find((e) => e.kind === 'files').files[0];
    expect(torrent.data.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    const folder = join(root, 'fresh/state/posts/drafts', id);
    expect(await readFile(join(folder, 'files', torrent.data.sha256))).toEqual(bytes);
    const digest = createHash('sha256').update(payload).digest('hex');
    expect(attachment.source).toContain(digest);
    expect(await readFile(join(folder, 'files', digest))).toEqual(payload);
  } finally {
    await cleanup(root, app, restored);
  }
});
