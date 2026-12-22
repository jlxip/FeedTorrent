import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, startApp, temporary } from './helpers.mjs';
import { postFixture } from './post-fixtures.mjs';

test('native temporary reader verifies the catalog, opens pages, keeps manual downloads and reuses the catalog on Follow', async ({
  page,
}) => {
  const root = await temporary();
  let fixture, app;
  try {
    fixture = await postFixture(root);
    const child = await fixture.catalog('Details', [
      {
        path: ['metadata', 'body.md'],
        data: Buffer.from('Details for the replicated collection.'),
      },
    ]);
    const head = await fixture.catalog('Replicated models', [
      {
        path: ['metadata', 'body.md'],
        data: Buffer.from('Verified catalog of replicated models.'),
      },
      { path: ['model.torrent'], data: Buffer.from(fixture.content.bytes) },
      { path: ['details.torrent'], data: child.bytes },
      { path: ['readme.txt'], data: Buffer.from('Verified attachment') },
    ]);
    await fixture.publish(head);
    app = await startApp(join(root, 'application'), ['--dht-bootstrap', fixture.bootstrap], {
      freshStart: true,
    });
    const open = app.url + '/#/open?magnet=' + encodeURIComponent(fixture.postMagnet);
    const previews: string[] = [];
    page.on('request', (req) => {
      if (req.url().endsWith('/api/source-preview')) previews.push(req.url());
    });
    await page.goto(open);
    const reader = page.locator('#post-reading');
    await expect(reader).toContainText('Verified catalog of replicated models.');
    await expect(reader.getByRole('heading', { name: 'Replicated models' })).toBeVisible();
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    expect((await app.api()).posts.some((p) => p.id === fixture.postId)).toBe(false);
    expect((await app.api()).transfers.some((t) => t.id === head.id)).toBe(false);
    expect(fixture.contentRequests).toBe(0);
    await page.setViewportSize({ width: 320, height: 740 });
    expect(await reader.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const downloaded = page.waitForEvent('download');
    await reader
      .getByText('readme.txt', { exact: true })
      .locator('xpath=../..')
      .getByRole('button', { name: 'Download file' })
      .click();
    expect(await readFile(await (await downloaded).path(), 'utf8')).toBe('Verified attachment');
    await reader.getByRole('link', { name: 'Details', exact: true }).click();
    await expect(reader).toContainText('Details for the replicated collection.');
    const follow = reader.getByRole('button', { name: 'Follow', exact: true });
    await follow.click();
    expect(await page.locator('#post-preview').textContent()).toBe('Replicated models');
    await page.keyboard.press('Escape');
    await page.goBack();
    await expect(reader).toContainText('Verified catalog of replicated models.');
    const requests = head.requests;
    await page.reload();
    await expect(reader).toContainText('Verified catalog of replicated models.');
    expect(head.requests).toBe(requests);
    await reader
      .locator('.reader-row')
      .filter({ hasText: 'source' })
      .getByRole('button', { name: 'Download', exact: true })
      .click();
    await expect
      .poll(async () => (await app.api()).transfers.some((t) => t.pinned && t.id !== head.id))
      .toBe(true);
    await reader.getByRole('button', { name: 'Follow', exact: true }).click();
    expect(await page.locator('#post-preview').textContent()).toBe('Replicated models');
    await page.locator('#post-name').fill('Models');
    await page.locator('#post-dialog [data-close]').click();
    await expect(reader.getByRole('heading', { name: 'Replicated models' })).toBeVisible();
    expect((await app.api()).posts.some((p) => p.id === fixture.postId)).toBe(false);
    await reader.getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(page.locator('#post-name')).toHaveValue('Models');
    expect(previews).toEqual([]);
    await page.locator('#post-submit').click();
    await expect(page).toHaveURL(new RegExp('#/posts/' + fixture.postId + '$'));
    await expect(page.locator('#post-reader')).toContainText(
      'Verified catalog of replicated models.',
    );
    expect(head.requests).toBe(requests);
  } finally {
    await cleanup(root, app, fixture);
  }
});

test('native reader asks for Download once before requesting an oversized catalog', async ({
  page,
}, info) => {
  const root = await temporary();
  let fixture, app;
  try {
    fixture = await postFixture(root);
    const head = await fixture.catalog('Large catalog', [
      { path: ['metadata', 'body.md'], data: Buffer.from('Oversized post body') },
      { path: ['model.bin'], data: Buffer.alloc(8 * 1024 * 1024 + 1, 19) },
    ]);
    await fixture.publish(head);
    app = await startApp(join(root, 'application'), ['--dht-bootstrap', fixture.bootstrap]);
    await page.goto(app.url + '/#/open?magnet=' + encodeURIComponent(fixture.postMagnet));
    const reader = page.locator('#post-reading');
    const banner = reader.locator('.post-approval[role=alert]');
    const once = banner.getByRole('button', { name: 'Download once', exact: true });
    await expect(reader.getByRole('heading', { name: 'Large catalog' })).toBeVisible();
    await expect(banner).toContainText('Download requires approval');
    await expect(banner).toContainText('8,404,992 bytes');
    await expect(banner).toContainText('8.0 MiB');
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 740 });
      await expect(banner).toBeInViewport({ ratio: 1 });
      expect(await banner.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({
        animations: 'disabled',
        path: info.outputPath('approval-' + width + '.png'),
      });
      await expect(once).toBeVisible();
      await once.click({ trial: true });
    }
    await expect(once).toBeEnabled();
    expect(head.requests).toBe(0);
    await fixture.publish(fixture.head);
    await page.reload();
    await expect(reader.getByRole('heading', { name: 'Large catalog' })).toBeVisible();
    await expect(once).toBeEnabled();
    expect(head.requests).toBe(0);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/post-read', async (route) => {
      if (route.request().postDataJSON().approved) await gate;
      await route.continue();
    });
    try {
      await once.press('Enter');
      await expect(reader.locator('.content-totals [role=status]')).toHaveText(
        'Downloading · 0 B / 8.0 MiB',
      );
    } finally {
      release();
    }
    await expect(reader).toContainText('Oversized post body');
    await expect(banner).toBeHidden();
    expect(head.requests).toBeGreaterThan(0);
    expect((await app.api()).transfers).toHaveLength(0);
    expect((await app.api()).posts).toHaveLength(0);
  } finally {
    await cleanup(root, app, fixture);
  }
});
