import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, rename } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import bencode from 'bencode';
import { cleanup, startApp, temporary, wait } from './helpers.mjs';

const sha = (data: Uint8Array | string) => createHash('sha1').update(data).digest();
function torrent(
  name: string,
  files: { path: string[]; data: Buffer; padding?: boolean }[],
  catalog = false,
  fields = {},
) {
  const all = Buffer.concat(files.map((f) => f.data)),
    pieces: Buffer[] = [];
  for (let at = 0; at < all.length; at += 16384) pieces.push(sha(all.subarray(at, at + 16384)));
  const info = {
    name,
    files: files.map((f) => ({
      path: f.path,
      length: f.data.length,
      ...(f.padding ? { attr: 'p' } : catalog ? { sha1: sha(f.data) } : {}),
    })),
    'piece length': 16384,
    pieces: Buffer.concat(pieces),
    ...(catalog ? { bep49: fields } : {}),
  };
  return {
    id: sha(bencode.encode(info)).toString('hex'),
    name,
    bytes: Buffer.from(bencode.encode({ info })),
    files,
  };
}
async function preload(root: string, app, t) {
  for (const f of t.files) {
    if (f.padding) continue;
    const path = join(root, 'app', 'downloads', t.id, t.name, ...f.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, f.data);
  }
  await app.command({ type: 'add_torrent', data: Array.from(t.bytes) });
  await wait(async () => {
    const t0 = (await app.api()).transfers.find((x) => x.id === t.id);
    return t0?.progress === 1 && t0.files.every((f) => f.ready);
  }, 'preloaded pieces verified');
}

test('an item and a history pointer to the same torrent remain distinct on reload', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const child = torrent('Old catalog', [{ path: ['a.txt'], data: Buffer.from('content') }], true);
    const files = torrent('Files', [{ path: ['data.txt'], data: Buffer.from('data') }]),
      other = Buffer.from(bencode.encode({ ...bencode.decode(files.bytes), comment: 'second' }));
    const uri = 'magnet:?xt=urn:btih:' + child.id;
    const parent = torrent(
      'Current catalog',
      [
        { path: ['metadata', 'body.md'], data: Buffer.from('See below') },
        { path: ['old.torrent'], data: child.bytes },
        { path: ['a.torrent'], data: files.bytes },
        { path: ['b.torrent'], data: other },
      ],
      true,
      { prev: uri },
    );
    await preload(root, app, parent);
    const preview = async (open: () => Promise<unknown>) => {
      const response = page.waitForResponse((r) => {
        if (!r.url().endsWith('/api/commands')) return false;
        const c = r.request().postDataJSON();
        return c.type === 'read_content' && c.parent === parent.id;
      });
      await open();
      return (await response).json();
    };
    await page.goto(app.url + '/#/library/' + parent.id);
    const row = page.getByRole('link', { name: 'Old catalog', exact: true });
    await expect(
      app.command({
        type: 'read_content',
        parent: parent.id,
        id: files.id,
        pointer: 'previous',
        offset: 0,
      }),
    ).rejects.toThrow('not available from this catalog');
    expect(await preview(() => row.click())).toMatchObject({
      source_index: 1,
      name: 'Old catalog',
    });
    expect(await preview(() => page.reload())).toMatchObject({
      source_index: 1,
      name: 'Old catalog',
    });
    await page.goBack();
    await expect(row).toBeVisible();
    await page.locator('#library-reader summary').click();
    const previous = page.getByRole('link', { name: 'Previous version', exact: true });
    expect(await preview(() => previous.click())).toMatchObject({ source_uri: uri });
    expect(await preview(() => page.reload())).toMatchObject({ source_uri: uri });
    const rows = page.getByRole('link', { name: 'Files', exact: true });
    for (const [i, source] of [files.bytes, other].entries()) {
      await page.goBack();
      await expect(rows).toHaveCount(2);
      const expected = { source_index: i + 2, source: Array.from(source) };
      expect(await preview(() => rows.nth(i).click())).toMatchObject(expected);
      expect(await preview(() => page.reload())).toMatchObject(expected);
    }
    expect((await app.api()).transfers).toHaveLength(1);
  } finally {
    await cleanup(root, app);
  }
});

for (const area of ['library', 'own', 'followed'])
  test(
    'Archive and Previous version keep separate magnets on reload in ' + area,
    async ({ page }) => {
      const root = await temporary();
      let app;
      try {
        app = await startApp(join(root, 'app'));
        const child = torrent(
          'Ordinary asset',
          [{ path: ['child.txt'], data: Buffer.from('content') }],
          true,
        );
        const previous = 'magnet:?xt=urn:btih:' + child.id + '&dn=Previous',
          archive = 'magnet:?xt=urn:btih:' + child.id + '&dn=Archive';
        const parent = torrent(
          'Catalog',
          [
            { path: ['metadata', 'body.md'], data: Buffer.from('Opening') },
            { path: ['child.torrent'], data: child.bytes },
          ],
          true,
          { 'archive next': archive, prev: previous },
        );
        await preload(root, app, parent);
        let initial = app.url + '/#/library/' + parent.id;
        if (area === 'followed') initial += '?post=' + 'ab'.repeat(20);
        if (area === 'own') {
          const password = 'reader test password';
          await app.api('/api/publishing', {
            action: 'create_key',
            password,
            confirmation: password,
          });
          const { id } = await app.api('/api/publishing', { action: 'create_post', title: 'Own' });
          await app.api('/api/publishing', {
            action: 'save_draft',
            id,
            revision: 1,
            draft: {
              root: 1,
              pages: [
                {
                  id: 1,
                  title: 'Own',
                  body: '',
                  entries: [
                    { kind: 'torrent', name: 'page.torrent', data: Array.from(parent.bytes) },
                  ],
                },
              ],
            },
          });
          initial = app.url + '/#/own/' + id + '/read/1/torrent/' + parent.id;
        }
        const reader = page.locator(area === 'own' ? '#own-preview' : '#library-reader');
        const openHistory = async () => {
          await expect(reader.locator('.reader-body')).toContainText('Opening');
          await expect(
            reader.getByRole('link', { name: 'Ordinary asset', exact: true }),
          ).toBeVisible();
          await reader.locator('summary:visible').click();
        };
        const preview = async (navigate: () => Promise<unknown>) => {
          const response = page.waitForResponse((response) => {
            if (!response.url().endsWith('/api/commands')) return false;
            const c = response.request().postDataJSON();
            return c.type === 'read_content' && c.id === child.id;
          });
          await navigate();
          return (await response).json();
        };
        await page.goto(initial);
        await openHistory();
        const history = (name: string) => reader.getByRole('link', { name, exact: true });
        expect(await preview(() => history('Archive').click())).toMatchObject({
          source_uri: archive,
        });
        expect(await preview(() => page.reload())).toMatchObject({ source_uri: archive });
        if (area === 'followed') {
          const sent = page.waitForRequest(
            (r) => r.url().endsWith('/api/commands') && r.postDataJSON().type === 'add_magnet',
          );
          await page.route('**/api/commands', async (route) => {
            const c = route.request().postDataJSON();
            if (c.type !== 'add_magnet') return route.continue();
            await route.fulfill({ status: 400, json: { error: 'No network in this test' } });
          });
          await page.locator('#torrent-toggle').click();
          expect((await sent).postDataJSON()).toMatchObject({
            uri: archive,
            origin: { kind: 'catalog', parent: parent.id },
          });
        }
        await page.goBack();
        await openHistory();
        expect(await preview(() => history('Previous version').click())).toMatchObject({
          source_uri: previous,
        });
        expect(await preview(() => page.reload())).toMatchObject({ source_uri: previous });
        expect((await app.api()).transfers).toHaveLength(1);
      } finally {
        await cleanup(root, app);
      }
    },
  );

test('registering a magnet preserves the kind established by the parent catalog', async () => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const files = [{ path: ['a.txt'], data: Buffer.from('test') }];
    const catalog = torrent('Nested', files, true),
      ordinary = torrent('Ordinary', files);
    const parent = torrent(
      'Parent',
      [
        { path: ['nested.torrent'], data: catalog.bytes },
        { path: ['file.torrent'], data: ordinary.bytes },
      ],
      true,
    );
    await preload(root, app, parent);
    for (const [id, kind] of [
      [catalog.id, 'catalog'],
      [ordinary.id, 'torrent'],
    ]) {
      await app.command({ type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + id });
      const data = await app.command({ type: 'read_content', id, parent: parent.id, offset: 0 });
      expect(data).toMatchObject({ kind, body_state: 'metadata' });
    }
  } finally {
    await cleanup(root, app);
  }
});

test('Library reads verified Markdown and ordinary files through the common view', async ({
  page,
}, info) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const withBody = torrent('Field notes', [
      {
        path: ['metadata', 'body.md'],
        data: Buffer.from(
          '# Workshop\n\nA **verified** page.\n\n<script>window.remoteRan=true</script>',
        ),
      },
      { path: ['notes.txt'], data: Buffer.from('abc') },
    ]);
    const plain = torrent('Ordinary files', [{ path: ['notes.txt'], data: Buffer.from('xyz') }]);
    await preload(root, app, withBody);
    await preload(root, app, plain);
    const before = await readFile(join(root, 'app', 'state', 'transfers.json')).catch(() => null);
    const data = await app.command({ type: 'read_content', id: withBody.id, offset: 0 });
    expect(data.body_state).toBe('ready');
    expect(data.body.kind).toBe('document');
    expect(data).not.toHaveProperty('body_path');
    if (before)
      expect(await readFile(join(root, 'app', 'state', 'transfers.json'))).toEqual(before);
    await page.goto(app.url + '/#/library/' + withBody.id);
    await expect(page.locator('#library-reader .reader-body')).toContainText('A verified page.');
    expect(await page.evaluate(() => (window as any).remoteRan)).toBeUndefined();
    await expect(page.locator('#library-reader .reader-row')).toHaveCount(1);
    await expect(page.locator('#torrent-heading')).toHaveText('Field notes');
    await expect(page.locator('.content-identity .content-totals')).toHaveCount(0);
    await expect(page.locator('#library-reader .content-sharing .progress')).toBeHidden();
    await page.screenshot({
      path: info.outputPath('common-body-1280-light.png'),
      animations: 'disabled',
    });
    await page.setViewportSize({ width: 320, height: 740 });
    await page.screenshot({
      path: info.outputPath('common-body-320-light.png'),
      animations: 'disabled',
    });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect
      .poll(() => page.locator('html').evaluate((e) => e.classList.contains('dark')))
      .toBe(true);
    await page.screenshot({
      path: info.outputPath('common-body-320-dark.png'),
      animations: 'disabled',
    });
    await page.emulateMedia({ colorScheme: 'light' });
    await expect
      .poll(() => page.locator('html').evaluate((e) => e.classList.contains('dark')))
      .toBe(false);
    await page.setViewportSize({ width: 1280, height: 740 });
    await expect(page.locator('#torrent-folder')).toBeVisible();
    await page.locator('body > header h1').click();
    await page.locator('#torrent-toggle').click();
    await expect(page.locator('#torrent-toggle')).toHaveAttribute('aria-label', 'Resume');
    const path = join(root, 'app', 'downloads', withBody.id, withBody.name, 'metadata', 'body.md');
    await rename(path, path + '.offline');
    try {
      const missing = await app.command({ type: 'read_content', id: withBody.id, offset: 0 });
      expect(missing.body_state).toBe('error');
      expect(missing.body_error).toBeTruthy();
      expect(missing.body).toBeNull();
      expect(missing).not.toHaveProperty('body_path');
      expect(missing.files).toEqual(data.files);
      await page.reload();
      const remaining = page.locator('#library-reader .reader-row');
      await expect(remaining).toBeVisible();
      await expect(remaining).toContainText('notes.txt');
      await expect(page.locator('#library-reader .reader-body')).toBeHidden();
      const warning = page.locator('#library-reader .content-sharing .alert[role=status]');
      await expect(warning).toBeVisible();
      await expect(warning).toContainText(missing.body_error);
    } finally {
      await rename(path + '.offline', path);
    }
    await page.reload();
    await expect(page.locator('#library-reader .reader-body')).toContainText('A verified page.');
    await expect(page.locator('#torrent-toggle')).toHaveAttribute('aria-label', 'Resume');
    const sent = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type !== 'reveal') return route.continue();
      sent.resolve();
      await release.promise;
      await route.fulfill({ status: 400, json: { error: 'Could not reveal notes' } });
    });
    const row = page.locator('#library-reader .reader-row'),
      reveal = row.getByRole('button', { name: 'Show in Folder', exact: true });
    const rejected = page.waitForResponse(
      (response) => response.url().endsWith('/api/commands') && response.status() === 400,
    );
    try {
      await reveal.click();
      await sent.promise;
      await page.locator('#library-back').click();
      await page.locator('#library-open-' + plain.id).click();
      await expect(page.locator('#library-reader .reader-body')).toBeHidden();
      await expect(row).toHaveCount(1);
      await expect(reveal).toBeEnabled();
    } finally {
      release.resolve();
    }
    await (await rejected).finished();
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    await expect(page.locator('#torrent-error')).toBeHidden();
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
          path: info.outputPath(`common-${width}-${theme}.png`),
          animations: 'disabled',
        });
      }
    await reveal.click();
    await expect(page.locator('#torrent-error')).toContainText('Could not reveal notes');
    expect((await app.api()).transfers).toHaveLength(2);
    expect(errors).toEqual([]);
  } finally {
    await cleanup(root, app);
  }
});

test('Markdown rejects ambiguous catalog names even when only one match is on the page', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const first = torrent('First catalog', [{ path: ['a'], data: Buffer.from('one') }], true);
    const second = torrent('Second catalog', [{ path: ['b'], data: Buffer.from('two') }], true);
    const parent = torrent(
      'Same names',
      [
        {
          path: ['metadata', 'body.md'],
          data: Buffer.from('[Inline](one.torrent) [Split](two.torrent) [Unique](unique.torrent)'),
        },
        { path: ['one.torrent'], data: first.bytes },
        { path: ['one.torrent'], data: second.bytes },
        { path: ['two.torrent'], data: first.bytes },
        ...Array.from({ length: 97 }, (_, i) => ({
          path: [`file-${i}.txt`],
          data: Buffer.from('text'),
        })),
        { path: ['two.torrent'], data: second.bytes },
        { path: ['unique.torrent'], data: second.bytes },
      ],
      true,
    );
    // libtorrent disambiguates the second file in each pair on disk.
    await preload(root, app, {
      ...parent,
      files: parent.files.map((file, i) =>
        i === 2 || i === 101
          ? { ...file, path: [file.path[0].replace('.torrent', '.1.torrent')] }
          : file,
      ),
    });
    const url = app.url + '/#/library/' + parent.id;
    const reader = page.locator('#library-reader');
    const link = (name: string) => reader.getByRole('link', { name, exact: true });
    for (const [label, path] of [
      ['Inline', 'one.torrent'],
      ['Split', 'two.torrent'],
    ]) {
      await assert.rejects(
        app.command({ type: 'read_catalog_entry', id: parent.id, path }),
        /Ambiguous catalog link/,
      );
      await page.goto(url);
      await page.reload();
      await link(label).click();
      await expect(reader.getByRole('alert')).toContainText('Ambiguous catalog link', {
        timeout: 3000,
      });
      await expect(page).toHaveURL(url);
    }
    await link('Unique').click();
    await expect(page).toHaveURL(new RegExp(second.id));
  } finally {
    await cleanup(root, app);
  }
});

test('Library colors Markdown and Contents links from verified catalog entries', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const child = torrent('Model files', [{ path: ['model.txt'], data: Buffer.from('payload') }]);
    const nested = torrent(
      'Nested catalog',
      [{ path: ['readme.txt'], data: Buffer.from('Nested page') }],
      true,
    );
    const parent = torrent(
      'Catalog',
      [
        {
          path: ['metadata', 'body.md'],
          data: Buffer.from(
            '[Model](model%20files.torrent) · [Nested](nested.torrent) · [File](file-0.txt) · ' +
              '[Unknown](missing.torrent) · [Website](https://example.invalid)',
          ),
        },
        ...Array.from({ length: 100 }, (_, i) => ({
          path: [`file-${i}.txt`],
          data: Buffer.from('text'),
        })),
        { path: ['model files.torrent'], data: child.bytes },
        { path: ['nested.torrent'], data: nested.bytes },
      ],
      true,
    );
    await preload(root, app, parent);

    const reader = page.locator('#library-reader');
    const link = (name: string) => reader.getByRole('link', { name, exact: true });
    await page.goto(app.url + '/#/library/' + parent.id);
    await expect(link('Model')).toHaveAccessibleDescription('Not in Library');
    await expect(link('Nested')).toHaveAccessibleDescription('Not in Library');
    for (const name of ['File', 'Unknown', 'Website']) {
      await expect(link(name)).not.toHaveAttribute('data-library-status', /.+/);
    }

    // The target is beyond the first Contents page.
    await expect(link('Model files')).toHaveCount(0);
    await reader.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(link('Model files')).toHaveAccessibleDescription('Not in Library');
    await expect(link('Nested catalog')).toHaveAccessibleDescription('Not in Library');

    await link('Model').focus();
    const model = await link('Model').elementHandle();
    await app.command({ type: 'add_torrent', data: Array.from(child.bytes) });
    await app.command({ type: 'pause', id: child.id });
    await expect(link('Model')).toHaveAccessibleDescription('In Library');
    await expect(link('Model files')).toHaveAccessibleDescription('In Library');
    await expect(link('Model')).toBeFocused();
    expect(await model!.evaluate((e) => e.isConnected)).toBe(true);
    for (const [width, theme, present, absent] of [
      [1280, 'light', 'rgb(128, 53, 176)', 'rgb(20, 90, 199)'],
      [320, 'dark', 'rgb(216, 164, 255)', 'rgb(121, 186, 255)'],
    ] as const) {
      await page.setViewportSize({ width, height: 740 });
      await page.emulateMedia({ colorScheme: theme });
      for (const name of ['Model', 'Model files'])
        await expect(link(name)).toHaveCSS('color', present);
      for (const name of ['Nested', 'Nested catalog'])
        await expect(link(name)).toHaveCSS('color', absent);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    }
    await link('Nested catalog').click();
    await expect(page).toHaveURL(new RegExp(`/torrent/${nested.id}$`));
  } finally {
    await cleanup(root, app);
  }
});

test('a catalog reference previews without registration, then Download stays in context', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const child = torrent('Model files', [{ path: ['model.txt'], data: Buffer.from('payload') }]);
    const parent = torrent(
      'Catalog',
      [
        { path: ['metadata', 'body.md'], data: Buffer.from('A catalog page.') },
        { path: ['model.torrent'], data: child.bytes },
      ],
      true,
    );
    await preload(root, app, parent);
    const before = (await app.api()).transfers.map((t) => ({ id: t.id, active: t.active }));
    const data = await app.command({
      type: 'read_content',
      id: child.id,
      parent: parent.id,
      offset: 0,
    });
    expect(data.name).toBe('Model files');
    expect(data.source_index).toBe(1);
    expect(data.files[0].length).toBe(7);
    expect((await app.api()).transfers.map((t) => ({ id: t.id, active: t.active }))).toEqual(
      before,
    );
    expect(
      await app.command({
        type: 'read_content',
        id: child.id,
        parent: parent.id,
        index: 1,
        offset: 0,
      }),
    ).toEqual(data);
    await expect(
      app.command({ type: 'read_content', id: child.id, parent: parent.id, index: 0, offset: 0 }),
    ).rejects.toThrow('not available from this catalog');
    expect(
      await app.command({ type: 'read_catalog_entry', id: parent.id, path: 'model.torrent' }),
    ).toMatchObject({ index: 1, infohash: child.id });
    await expect(
      app.command({ type: 'read_content', id: 'f'.repeat(40), parent: parent.id, offset: 0 }),
    ).rejects.toThrow('not available from this catalog');
    await page.goto(app.url + '/#/library/' + parent.id);
    await expect(page.locator('#library-reader .reader-body')).toContainText('A catalog page.');
    const linked = page
      .locator('#library-reader')
      .getByRole('button', { name: 'Linked torrent', exact: true });
    await expect(linked).toHaveCount(1);
    await linked.click();
    await expect(page.locator('#action-tooltip')).toBeVisible();
    await expect(page.locator('#action-tooltip')).toHaveText('Linked torrent');
    expect((await app.api()).transfers).toHaveLength(1);
    await page.getByRole('link', { name: 'Model files', exact: true }).click();
    await expect(page.locator('#action-tooltip')).toBeHidden();
    await expect(
      page.locator('#library-reader').getByRole('button', { name: 'Linked torrent', exact: true }),
    ).toHaveCount(0);
    await expect(page.locator('#torrent-heading')).toHaveText('Model files');
    await expect(page.locator('#torrent-toggle')).toHaveAccessibleName('Download');
    for (const id of ['folder', 'pin', 'remove'])
      await expect(page.locator('#torrent-' + id)).toBeHidden();
    await expect(page.locator('#creation-share')).toBeHidden();
    expect(
      await page.locator('#torrent-toggle').evaluate((e) => e.scrollWidth <= e.clientWidth),
    ).toBe(true);
    expect((await app.api()).transfers).toHaveLength(1);
    await page.reload();
    await expect(page.locator('#torrent-heading')).toHaveText('Model files');
    expect((await app.api()).transfers).toHaveLength(1);
    await page.locator('#torrent-toggle').click();
    await expect(page.locator('#torrent-toggle')).toHaveAccessibleName('Pause');
    await expect(page).toHaveURL(
      new RegExp('#/library/' + parent.id + '/torrent/' + child.id + '$'),
    );
    expect((await app.api()).transfers).toHaveLength(2);
    await expect(page.locator('#creation-download')).toHaveAttribute(
      'href',
      new RegExp('id=' + child.id + '$'),
    );
    await page.locator('#torrent-toggle').click();
    await expect(page.locator('#torrent-toggle')).toHaveAccessibleName('Resume');
    await page.goBack();
    await expect(page.locator('#library-reader .reader-body')).toContainText('A catalog page.');
    await page.goForward();
    await expect(page.locator('#torrent-toggle')).toHaveAccessibleName('Resume');
    expect((await app.api()).transfers.find((t) => t.id === child.id).active).toBe(false);
    const childState = (await app.api()).transfers.find((t) => t.id === child.id);
    expect(childState.pinned).toBe(false);
    expect(childState.protected_by).toEqual([parent.id]);
    await expect(page.locator('#torrent-remove')).toBeDisabled();
    await expect(page.locator('#torrent-pin')).toHaveAttribute('aria-pressed', 'false');
    await page.locator('#torrent-pin').hover();
    await expect(page.locator('#action-tooltip')).toContainText('Catalog');
    await page.locator('body > header h1').click();
    await page.goto(app.url + '/#/library/' + parent.id);
    await page.locator('#torrent-pin').click();
    await expect(page.locator('#remove-title')).toHaveText('Unpin and delete?');
    await expect(page.locator('#remove-preview')).toContainText('2 unreferenced torrents');
    await page.locator('#remove-dialog [data-close]').click();
    expect((await app.api()).transfers.find((t) => t.id === parent.id).pinned).toBe(true);
    await page.locator('#torrent-pin').click();
    await page.locator('#remove-form button[type=submit]').click();
    await expect(page).toHaveURL(/#\/library$/);
    await expect.poll(async () => (await app.api()).transfers.length).toBe(0);
  } finally {
    await cleanup(root, app);
  }
});

test('catalog History previews exact pointers and bodies distinguish pending and invalid text', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const previous = torrent(
      'Previous page',
      [{ path: ['readme.txt'], data: Buffer.from('older') }],
      true,
    );
    const uri = 'magnet:?xt=urn:btih:' + previous.id + '&dn=Previous';
    const parent = torrent(
      'Current page',
      [{ path: ['readme.txt'], data: Buffer.from('current') }],
      true,
      { prev: uri },
    );
    await preload(root, app, parent);
    const preview = await app.command({
      type: 'read_content',
      id: previous.id,
      parent: parent.id,
      offset: 0,
    });
    expect(preview.source_uri).toBe(uri);
    const command = { type: 'read_content', id: previous.id, parent: parent.id, offset: 0 };
    await expect(app.command({ ...command, pointer: 'archive' })).rejects.toThrow(
      'not available from this catalog',
    );
    await expect(app.command({ ...command, pointer: 'previous', index: 0 })).rejects.toThrow(
      'Invalid catalog pointer',
    );
    await expect(app.command({ ...command, pointer: 'previous', parent: null })).rejects.toThrow(
      'Invalid catalog pointer',
    );
    expect((await app.api()).transfers).toHaveLength(1);
    await page.goto(app.url + '/#/library/' + parent.id);
    await page.locator('#library-reader summary').click();
    await page.getByRole('link', { name: 'Previous version', exact: true }).click();
    await expect(page.locator('#torrent-toggle')).toHaveAccessibleName('Download');
    await page.reload();
    await expect(page.locator('#torrent-toggle')).toHaveAccessibleName('Download');
    expect((await app.api()).transfers).toHaveLength(1);
    await page.locator('#torrent-toggle').click();
    await expect(page.locator('#torrent-toggle')).toHaveAccessibleName('Pause');
    expect((await app.api()).transfers).toHaveLength(2);
    const pending = torrent('Pending Markdown', [
      { path: ['metadata', 'body.md'], data: Buffer.from('Not on disk') },
    ]);
    await app.command({ type: 'add_torrent', data: Array.from(pending.bytes) });
    expect(
      (await app.command({ type: 'read_content', id: pending.id, offset: 0 })).body_state,
    ).toBe('pending');
    const invalid = torrent('Invalid text', [
      { path: ['metadata', 'body.md'], data: Buffer.from([255, 254, 253]) },
    ]);
    await preload(root, app, invalid);
    const result = await app.command({ type: 'read_content', id: invalid.id, offset: 0 });
    expect(result.body_state).toBe('error');
    expect(result.body_error).toBeTruthy();
    expect(result.body).toBeNull();
  } finally {
    await cleanup(root, app);
  }
});

test('a simultaneous addition is reused without resuming the existing torrent', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const child = torrent('Shared model', [{ path: ['model.txt'], data: Buffer.from('payload') }]);
    const parent = torrent('Catalog', [{ path: ['model.torrent'], data: child.bytes }], true);
    await preload(root, app, parent);
    await page.addInitScript(() => {
      class Events extends EventTarget {}
      (window as any).EventSource = Events;
    });
    await page.goto(app.url + '/#/library/' + parent.id + '/torrent/' + child.id);
    await expect(page.locator('#torrent-toggle')).toHaveAccessibleName('Download');
    await app.command({ type: 'add_torrent', data: Array.from(child.bytes) });
    await app.command({ type: 'pause', id: child.id });
    await page.locator('#torrent-toggle').click();
    await expect(page.locator('#torrent-toggle')).toHaveAccessibleName('Resume');
    await expect(page.locator('#torrent-error')).toBeHidden();
    const snapshot = await app.api();
    expect(snapshot.transfers.filter((t) => t.id === child.id)).toHaveLength(1);
    expect(snapshot.transfers.find((t) => t.id === child.id).active).toBe(false);
  } finally {
    await cleanup(root, app);
  }
});

test('Read own post keeps nested catalog provenance and removal returns to preview', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const child = torrent('Nested model', [{ path: ['model.txt'], data: Buffer.from('payload') }]);
    const parent = torrent(
      'Draft catalog',
      [
        { path: ['metadata', 'body.md'], data: Buffer.from('Nested draft page') },
        { path: ['model.torrent'], data: child.bytes },
      ],
      true,
    );
    await preload(root, app, parent);
    const password = 'content test password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const { id } = await app.api('/api/publishing', {
      action: 'create_post',
      title: 'My notebook',
    });
    await app.api('/api/publishing', {
      action: 'save_draft',
      id,
      revision: 1,
      draft: {
        root: 1,
        pages: [
          {
            id: 1,
            title: 'My notebook',
            body: '',
            entries: [{ kind: 'torrent', name: 'page.torrent', data: Array.from(parent.bytes) }],
          },
        ],
      },
    });
    const unpin = await app.command({
      type: 'preview_removal',
      target: { kind: 'unpin', id: parent.id },
    });
    expect(unpin.deleting).toHaveLength(0);
    await app.command({ type: 'set_pin', id: parent.id, pinned: false, revision: unpin.revision });
    const before = await app.api('/api/publishing', { action: 'get_post', id });
    await page.goto(app.url + '/#/own/' + id + '/read/1/torrent/' + parent.id);
    await expect(page.locator('#own-preview .reader-body')).toContainText('Nested draft page');
    await page.getByRole('link', { name: 'Nested model', exact: true }).click();
    await expect(page.locator('#own-reader-toggle')).toHaveAccessibleName('Download');
    await page.reload();
    await expect(page.locator('#own-reader-toggle')).toHaveAccessibleName('Download');
    expect((await app.api()).transfers).toHaveLength(1);
    await page.locator('#own-reader-toggle').click();
    await expect(page.locator('#own-reader-toggle')).toHaveAccessibleName('Pause');
    await page.locator('#own-reader-remove').click();
    await page.locator('#remove-form button[type=submit]').click();
    await expect(page.locator('#own-reader-toggle')).toHaveAccessibleName('Download');
    await expect(page).toHaveURL(
      new RegExp('/torrent/' + parent.id + '/torrent/' + child.id + '$'),
    );
    expect((await app.api()).transfers).toHaveLength(1);
    expect(await app.api('/api/publishing', { action: 'get_post', id })).toEqual(before);
  } finally {
    await cleanup(root, app);
  }
});

test('Markdown resolves original file indices after padding, including a verified decoy', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    for (const catalog of [false, true])
      for (const decoy of [true, false]) {
        const label = `Actual Markdown ${catalog ? 'catalog' : 'torrent'} ${decoy ? 'decoy' : 'padding'}`;
        const body = Buffer.from(`# ${label}\n\nThe verified body, not another file.\n`);
        const child = torrent(`Child ${label}`, [
          { path: ['payload.txt'], data: Buffer.from('retained child payload') },
        ]);
        const files = [
          { path: ['child.torrent'], data: child.bytes },
          {
            path: ['.pad', 'first'],
            data: Buffer.alloc(16384 - child.bytes.length),
            padding: true,
          },
          ...(decoy
            ? [
                { path: ['decoy.txt'], data: Buffer.alloc(body.length, 120) },
                {
                  path: ['.pad', 'second'],
                  data: Buffer.alloc(16384 - body.length),
                  padding: true,
                },
              ]
            : []),
          { path: ['metadata', 'body.md'], data: body },
        ];
        const padded = torrent(`Padded ${label}`, files, catalog);
        if (catalog) await preload(root, app, child);
        await preload(root, app, padded);
        const result = await app.command({ type: 'read_content', id: padded.id, offset: 0 });
        expect(result.kind).toBe(catalog ? 'catalog' : 'torrent');
        expect(result.body_state).toBe('ready');
        expect(result.body).toMatchObject({
          kind: 'document',
          children: [
            { kind: 'h1', children: [{ kind: 'text', text: label }] },
            {
              kind: 'p',
              children: [{ kind: 'text', text: 'The verified body, not another file.' }],
            },
          ],
        });
        expect(result.files.map((f) => f.index)).toEqual(decoy ? [0, 1] : [0]);
        expect(result.files.map((f) => f.name)).toEqual([
          padded.name + '/child.torrent',
          ...(decoy ? [padded.name + '/decoy.txt'] : []),
        ]);
        await page.goto(app.url + '/#/library/' + padded.id);
        await expect(page.locator('#library-reader .reader-body')).toContainText(label);
        if (catalog) {
          const unpin = await app.command({
            type: 'preview_removal',
            target: { kind: 'unpin', id: child.id },
          });
          expect(unpin.deleting).not.toContain(child.id);
        }
      }
  } finally {
    await cleanup(root, app);
  }
});

test('private torrent information works directly and through a catalog reference', async ({
  page,
}, info) => {
  const root = await temporary();
  let app;
  function privateTorrent(name: string) {
    const t = torrent(name, [{ path: ['notes.txt'], data: Buffer.from('private fixture') }]);
    const m = bencode.decode(t.bytes);
    m.info.private = 1;
    m.announce = Buffer.from('http://127.0.0.1:9/announce?passkey=fixture');
    t.bytes = Buffer.from(bencode.encode(m));
    t.id = sha(bencode.encode(m.info)).toString('hex');
    return t;
  }
  try {
    app = await startApp(join(root, 'app'));
    const direct = privateTorrent('Private files'),
      child = privateTorrent('Private reference');
    const parent = torrent('Private links', [{ path: ['child.torrent'], data: child.bytes }], true);
    await preload(root, app, direct);
    await preload(root, app, parent);
    expect((await app.api()).transfers.find((t) => t.id === direct.id).is_private).toBe(true);
    const preview = await app.command({
      type: 'read_content',
      id: child.id,
      parent: parent.id,
      offset: 0,
    });
    expect(preview.is_private).toBe(true);
    expect(preview.error).toBe('');
    await page.goto(app.url + '/#/library/' + direct.id);
    const control = page.locator('#library-reader .content-identity .help-control'),
      help = page.locator(
        '#library-reader .content-identity .field-tooltip:not(.publication-tooltip)',
      );
    await expect(control).toBeVisible();
    await control.focus();
    await expect(help).toContainText('Private torrent');
    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();
    for (const width of [1280, 320])
      for (const theme of ['light', 'dark'] as const) {
        await page.setViewportSize({ width, height: 740 });
        await page.emulateMedia({ colorScheme: theme });
        await control.click();
        await expect(help).toBeVisible();
        await expect(help).toContainText('Private torrent');
        const box = await help.boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        await page.screenshot({
          path: info.outputPath(`private-${width}-${theme}.png`),
          animations: 'disabled',
        });
        await page.keyboard.press('Escape');
      }
    await page.goto(app.url + '/#/library/' + parent.id);
    await expect(page.getByRole('link', { name: child.name, exact: true })).toBeVisible();
    await page.getByRole('link', { name: child.name, exact: true }).click();
    await expect(page.locator('#torrent-toggle')).toHaveAccessibleName('Download');
    await control.hover();
    await expect(help).toContainText('Private torrent');
    await page.locator('#torrent-heading').click();
    expect((await app.api()).transfers.some((t) => t.id === child.id)).toBe(false);
    await page.locator('#torrent-toggle').click();
    await expect(page.locator('#torrent-toggle')).toHaveAccessibleName('Pause');
    expect((await app.api()).transfers.find((t) => t.id === child.id).is_private).toBe(true);
    await page.reload();
    await expect(page.locator('#torrent-heading')).toHaveText(child.name);
    await control.hover();
    await expect(help).toContainText('Private torrent');
    await page.goto(app.url + '/#/library/' + parent.id);
    await control.hover();
    await expect(help).not.toContainText('Private torrent');
  } finally {
    await cleanup(root, app);
  }
});

test('a saved link to a local followed version survives removal of its parent', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const local = torrent(
      'Older post',
      [{ path: ['metadata', 'body.md'], data: Buffer.from('Saved page') }],
      true,
    );
    await preload(root, app, local);
    const query = new URLSearchParams({
      post: 'aa'.repeat(20),
      pointer: 'archive',
      parent: 'bb'.repeat(20),
    });
    const url = app.url + '/#/library/' + local.id + '?' + query;
    const read = async (navigate: () => Promise<unknown>) => {
      const response = page.waitForResponse(
        (r) =>
          r.url().endsWith('/api/commands') && r.request().postDataJSON().type === 'read_content',
      );
      await navigate();
      const actual = await response;
      const value = await actual.json();
      expect(value.id).toBe(local.id);
      expect(value.source_uri).toBeUndefined();
      await expect(page.locator('#library-reader .reader-body')).toContainText('Saved page');
    };
    await read(() => page.goto(url));
    await read(() => page.reload());
    expect((await app.api()).transfers).toHaveLength(1);
  } finally {
    await cleanup(root, app);
  }
});

test('an open history preview loses Download when another client removes the parent', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const id = 'bc'.repeat(20),
      base = 'magnet:?xt=urn:btih:' + id;
    const parent = torrent(
      'Main',
      [{ path: ['metadata', 'body.md'], data: Buffer.from('New page') }],
      true,
      { prev: base + '&dn=Prev', 'archive next': base + '&dn=Archive' },
    );
    await preload(root, app, parent);
    await page.goto(app.url + '/#/library/' + parent.id + '?post=' + 'ab'.repeat(20));
    await page.locator('#library-reader .reader-history:not([hidden]) summary').click();
    await page.getByRole('link', { name: 'Archive', exact: true }).click();
    const download = page.locator('#torrent-toggle');
    await expect(download).toBeVisible();
    await expect(download).toHaveAccessibleName('Download');
    const again = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/commands') &&
        r.request().postDataJSON().type === 'read_content' &&
        r.request().postDataJSON().id === id &&
        !r.ok(),
    );
    const { revision } = await app.command({
      type: 'preview_removal',
      target: { kind: 'unpin', id: parent.id },
    });
    await app.command({ type: 'set_pin', id: parent.id, pinned: false, revision });
    await expect
      .poll(async () => (await app!.api()).transfers.some((t: any) => t.id === parent.id))
      .toBe(false);
    const error = (await (await again).json()).error;
    expect(error).toBeTruthy();
    await expect(page.locator('#torrent-error')).toContainText(error);
    await expect(download).toBeHidden();
  } finally {
    await cleanup(root, app);
  }
});
