import { expect, test } from '@playwright/test';
import bencode from 'bencode';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, startApp, temporary } from './helpers.mjs';
import { postFixture } from './post-fixtures.mjs';

test('temporary subcatalog links and Markdown preserve the selected torrent file', async ({
  page,
}) => {
  const root = await temporary();
  let fixture, app;
  try {
    fixture = await postFixture(root);
    const child = await fixture.catalog('My child', [
      { path: ['payload.txt'], data: Buffer.alloc(8 * 1024 * 1024 + 1, 21) },
    ]);
    const file = (label: string) =>
      Buffer.from(bencode.encode({ ...bencode.decode(child.bytes), comment: label }));
    const first = file('first'),
      second = file('second');
    const parent = await fixture.catalog('Parent', [
      { path: ['metadata', 'body.md'], data: Buffer.from('[From text](a.torrent)') },
      { path: ['a.torrent'], data: first },
      { path: ['b.torrent'], data: second },
    ]);
    await fixture.publish(parent);
    app = await startApp(join(root, 'application'), ['--dht-bootstrap', fixture.bootstrap]);
    await page.goto(app.url + '/#/open?magnet=' + encodeURIComponent(fixture.postMagnet));
    const reader = page.locator('#post-reading');
    const links = reader.getByRole('link', { name: 'My child', exact: true });
    await expect(links).toHaveCount(2);
    const childLink = async (link: ReturnType<typeof links.nth>) => {
      const load = page.waitForRequest(
        (r) => r.url().endsWith('/api/post-read') && r.postDataJSON().source?.kind === 'entry',
      );
      await link.click();
      return (await load).postDataJSON().source;
    };
    const firstLink = await links.first().getAttribute('href');
    const secondLink = await links.last().getAttribute('href');
    expect(firstLink).not.toEqual(secondLink);
    const fromText = reader.getByRole('link', { name: 'From text', exact: true });
    expect(await childLink(fromText)).toEqual({
      kind: 'entry',
      parent: parent.id,
      id: child.id,
      index: 1,
    });
    const approval = reader.getByRole('button', { name: 'Download once', exact: true });
    await expect(approval).toBeVisible();
    expect(new URL(page.url()).hash).toBe(firstLink);
    const other = await page.context().newPage();
    await other.goto(app.url + '/' + firstLink);
    const otherReader = other.locator('#post-reading');
    const waiting = otherReader.getByRole('button', { name: 'Download once', exact: true });
    await expect(waiting).toBeVisible();
    const secondRequest = page.waitForRequest(
      (r) => r.url().endsWith('/api/post-read') && r.postDataJSON().source?.kind === 'entry',
    );
    const response = page.waitForResponse(
      (r) => r.url().endsWith('/api/post-read') && r.request().postDataJSON().source?.index === 2,
    );
    await page.goto(app.url + '/' + secondLink);
    expect((await secondRequest).postDataJSON().source).toEqual({
      kind: 'entry',
      parent: parent.id,
      id: child.id,
      index: 2,
    });
    expect((await (await response).json()).phase).toBe('approval');
    expect(child.requests).toBe(0);
    await approval.click();
    await expect(reader).toContainText('payload.txt');
    await child.stop();
    const again = await app.api('/api/post-read', {
      type: 'load',
      token: 'a5'.repeat(16),
      source: { kind: 'entry', parent: parent.id, id: child.id, index: 1 },
      refresh: false,
    });
    expect(again.phase).toBe('ready');
    await waiting.click();
    await expect(otherReader).toContainText('payload.txt');
    await other.close();
    // A later post revision can point directly at the page we just opened.
    // The limit governs new downloads, including when a cached page becomes the root.
    const requests = child.requests;
    await fixture.publish(child);
    for (const refresh of [true, false]) {
      const root = await app.api('/api/post-read', {
        type: 'load',
        token: refresh ? 'a6'.repeat(16) : 'a7'.repeat(16),
        source: { kind: 'post', uri: fixture.postMagnet },
        refresh,
      });
      expect(root).toEqual(again);
    }
    expect(child.requests).toBe(requests);
  } finally {
    await cleanup(root, app, fixture);
  }
});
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
      { path: ['.pad', 'real.dat'], data: Buffer.from('Real catalog data') },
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
    const transfer = (await app.api()).transfers.find((t) => t.id === head.id);
    expect(
      await readFile(join(transfer.save_path, head.info.name, '.pad', 'real.dat'), 'utf8'),
    ).toBe('Real catalog data');
    expect(head.requests).toBe(requests);
  } finally {
    await cleanup(root, app, fixture);
  }
});

test('temporary Markdown rejects duplicate paths before downloading', async ({ page }) => {
  const root = await temporary();
  let fixture, app;
  try {
    fixture = await postFixture(root);
    const file = (name: string) => ({ path: [name], data: Buffer.from(name) });
    const head = await fixture.catalog('Ambiguous links', [
      {
        path: ['metadata', 'body.md'],
        data: Buffer.from('[Repeated](file.txt) [Unique](unique.txt)'),
      },
      file('file.txt'),
      ...Array.from({ length: 99 }, (_, i) => file('f' + i + '.txt')),
      file('file.txt'),
      file('unique.txt'),
    ]);
    await fixture.publish(head);
    app = await startApp(join(root, 'application'), ['--dht-bootstrap', fixture.bootstrap], {
      freshStart: true,
    });
    await page.goto(app.url + '/#/open?magnet=' + encodeURIComponent(fixture.postMagnet));
    const reader = page.locator('#post-reading');
    const downloads: string[] = [];
    page.on('download', (file) => downloads.push(file.suggestedFilename()));
    const link = (name: string) => reader.getByRole('link', { name, exact: true });
    await link('Repeated').click();
    await expect(reader).toContainText('Ambiguous catalog link', { timeout: 3000 });
    expect(downloads).toEqual([]);
    const downloaded = page.waitForEvent('download');
    await link('Unique').click();
    const fileOut = await downloaded;
    expect(fileOut.suggestedFilename()).toBe('unique.txt');
    expect(await readFile(await fileOut.path(), 'utf8')).toBe('unique.txt');
    expect(downloads).toEqual(['unique.txt']);
  } finally {
    await cleanup(root, app, fixture);
  }
});

test('a failed reader refresh keeps downloads on the displayed edition', async ({ page }) => {
  const root = await temporary();
  let fixture, app;
  try {
    fixture = await postFixture(root);
    const edition = (name: string) =>
      fixture.catalog('Edition ' + name, [
        { path: [name + '.txt'], data: Buffer.from('Bytes from ' + name) },
        {
          path: ['model.torrent'],
          data: Buffer.from(
            bencode.encode({ ...bencode.decode(fixture.content.bytes), comment: name }),
          ),
        },
      ]);
    await fixture.publish(await edition('first'));
    app = await startApp(join(root, 'application'), ['--dht-bootstrap', fixture.bootstrap]);
    await page.goto(app.url + '/#/open?magnet=' + encodeURIComponent(fixture.postMagnet));
    const reader = page.locator('#post-reading');
    await expect(reader.getByText('first.txt', { exact: true })).toBeVisible();

    const next = await edition('second');
    await fixture.publish(next);
    const requested = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let fail = true;
    await page.route('**/api/post-read', async (route) => {
      const request = route.request().postDataJSON();
      if (request.id === next.id && request.query?.type === 'page') {
        if (fail) return route.fulfill({ status: 503, json: { error: 'Page unavailable' } });
        requested.resolve();
        await gate.promise;
      }
      await route.continue();
    });
    await reader.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(reader).toContainText('Page unavailable');
    const downloads: string[] = [];
    page.on('download', (file) => downloads.push(file.suggestedFilename()));
    const check = async (name: string) => {
      await expect(reader.getByText(name + '.txt', { exact: true })).toBeVisible();
      const downloaded = page.waitForEvent('download');
      await reader.getByRole('button', { name: 'Download file', exact: true }).click();
      const file = await downloaded;
      expect(file.suggestedFilename()).toBe(name + '.txt');
      expect(await readFile(await file.path(), 'utf8')).toBe('Bytes from ' + name);
      await expect(reader.getByRole('heading', { name: 'Edition ' + name })).toBeVisible();
    };
    await check('first');
    // Follow uses the latest resolved root even when its page could not be displayed.
    await reader.getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(page.locator('#post-preview')).toHaveText('Edition second');
    await page.locator('#post-dialog [data-close]').click();
    fail = false;
    await reader.getByRole('button', { name: 'Refresh', exact: true }).click();
    const button = reader.getByRole('button', { name: 'Download file', exact: true });
    try {
      await requested.promise;
      // The torrent keeps its infohash, but its wrapper changed with the edition.
      const torrent = await reader
        .getByRole('button', { name: 'Download', exact: true })
        .elementHandle();
      await button.hover({ timeout: 5000 });
      await page.mouse.down();
      const pressed = await button.elementHandle();
      gate.resolve();
      await expect(reader.getByText('second.txt', { exact: true })).toBeVisible();
      expect(await pressed!.evaluate((el) => el.isConnected)).toBe(false);
      expect(await torrent!.evaluate((el) => el.isConnected)).toBe(false);
    } finally {
      gate.resolve();
      await page.mouse.up();
    }
    await check('second');
    expect(downloads).toEqual(['first.txt', 'second.txt']);
  } finally {
    await cleanup(root, app, fixture);
  }
});

test('a failed reader refresh keeps child links relative to the displayed parent', async ({
  page,
}) => {
  const root = await temporary();
  let fixture, app;
  try {
    fixture = await postFixture(root);
    const child = await fixture.catalog('My child', [
      { path: ['payload.txt'], data: Buffer.from('child') },
    ]);
    const old = await fixture.catalog('Old parent', [
      {
        path: ['metadata', 'body.md'],
        data: Buffer.from('[Open child](child.torrent) [Download text](first.txt)'),
      },
      { path: ['child.torrent'], data: child.bytes },
      { path: ['first.txt'], data: Buffer.from('original') },
    ]);
    await fixture.publish(old);
    app = await startApp(join(root, 'application'), ['--dht-bootstrap', fixture.bootstrap]);
    await page.goto(app.url + '/#/open?magnet=' + encodeURIComponent(fixture.postMagnet));
    const reader = page.locator('#post-reading');
    await expect(reader.getByText('first.txt', { exact: true })).toBeVisible();
    const next = await fixture.catalog('New parent', [
      { path: ['second.txt'], data: Buffer.from('other') },
    ]);
    await fixture.publish(next);
    await page.route('**/api/post-read', async (route) => {
      const c = route.request().postDataJSON();
      if (c.id === next.id && c.query?.type === 'page')
        return route.fulfill({ status: 503, json: { error: 'No page' } });
      return route.continue();
    });
    await reader.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(reader).toContainText('No page');
    const download = page.waitForEvent('download');
    await reader.getByRole('link', { name: 'Download text' }).click();
    expect(await readFile(await (await download).path(), 'utf8')).toBe('original');
    const load = page.waitForRequest(
      (r) => r.url().endsWith('/api/post-read') && r.postDataJSON().source?.kind === 'entry',
    );
    await reader.getByRole('link', { name: 'Open child', exact: true }).click();
    const request = (await load).postDataJSON();
    expect(request.source).toEqual({ kind: 'entry', parent: old.id, id: child.id });
    await expect(reader.getByText('payload.txt', { exact: true })).toBeVisible();
    await expect(reader.getByRole('link', { name: 'Old parent' })).toBeVisible();
  } finally {
    await cleanup(root, app, fixture);
  }
});
test('temporary reader shows the Markdown error and keeps the remaining files accessible', async ({
  page,
}) => {
  const root = await temporary();
  let fixture, app;
  try {
    fixture = await postFixture(root);
    const child = await fixture.catalog('Broken text', [
      { path: ['metadata', 'body.md'], data: Buffer.from([255, 254, 253]) },
      { path: ['notes.txt'], data: Buffer.from('Verified attachment') },
    ]);
    const head = await fixture.catalog('Notes', [
      { path: ['metadata', 'body.md'], data: Buffer.from('Readable page') },
      { path: ['child.torrent'], data: child.bytes },
    ]);
    await fixture.publish(head);
    app = await startApp(join(root, 'application'), ['--dht-bootstrap', fixture.bootstrap]);
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto(app.url + '/#/open?magnet=' + encodeURIComponent(fixture.postMagnet));
    const reader = page.locator('#post-reading');
    await reader.getByRole('link', { name: 'Broken text', exact: true }).click();
    await expect(reader.getByText('notes.txt', { exact: true })).toBeVisible();
    const warning = reader.getByText(/Markdown must be UTF-8/);
    await expect(warning).toBeVisible();
    await expect(reader.locator('.content-rates')).toBeHidden();
    expect(await reader.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const downloaded = page.waitForEvent('download');
    await reader.getByRole('button', { name: 'Download file', exact: true }).click();
    expect(await readFile(await (await downloaded).path(), 'utf8')).toBe('Verified attachment');
    await page.goBack();
    await expect(reader.locator('.reader-body')).toContainText('Readable page');
    await expect(warning).toBeHidden();
    expect((await app.api()).transfers).toHaveLength(0);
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
