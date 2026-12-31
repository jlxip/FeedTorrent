import { evidencePath } from './runtime.mjs';
import bencode from 'bencode';
import { createHash } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { join } from 'node:path';
import { temporary, startApp, cleanup } from './helpers.mjs';

async function addPayload(page: Page) {
  const bytes = Buffer.from('abc');
  const meta = Buffer.from(
    bencode.encode({
      info: {
        name: Buffer.from('payload.txt'),
        length: 3,
        'piece length': 16384,
        pieces: createHash('sha1').update(bytes).digest(),
      },
    }),
  );
  await page.locator('#own-add-files-files').setInputFiles({
    name: 'payload.torrent',
    mimeType: 'application/x-bittorrent',
    buffer: meta,
  });
  await expect(page.locator('#own-draft-status')).toHaveText('Draft saved');
}

test('own publishing editor, durable drafts, safe Markdown, keys and 320px', async ({
  page,
  browser,
}, info) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    console.log(info.project.name, browser.version());
    await info.attach('browser-version', {
      body: browser.version(),
      contentType: 'text/plain',
    });
    const external: string[] = [];
    page.on('request', (r) => {
      if (!r.url().startsWith(app.url)) external.push(r.url());
    });
    await page.goto(app.url);
    const password = 'a test publishing passphrase';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const { id } = await app.api('/api/publishing', {
      action: 'create_post',
      title: 'Field notes',
    });
    await page.goto(app.url + '/#/own/' + id);
    await expect(page.locator('#own-title')).toHaveValue('Field notes');
    await expect(page.locator('#own-editor')).toBeVisible();
    await expect(page.locator('#own-toggle')).toHaveAttribute('aria-label', 'Public view');
    await expect(page.locator('#own-breadcrumb')).toBeHidden();
    await expect(page.locator('#transfers-nav')).toHaveAttribute('aria-current', 'false');
    await expect(page.locator('#post-tree a[data-kind=own]').first()).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.locator('#own-editor label').last()).not.toContainText('optional');
    await page.locator('#transfers-nav').click();
    await expect(page.locator('#transfers-nav')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('#post-tree a[data-kind=own]').first()).toHaveAttribute(
      'aria-current',
      'false',
    );
    await page.locator('#post-tree a[data-kind=own]').first().click();
    await expect(page.locator('#own-preview')).toBeVisible();
    await expect(page.locator('#own-editor')).toBeHidden();
    await expect(page.locator('#own-toggle')).toHaveAttribute('aria-label', 'Edit');
    await page.reload();
    await expect(page.locator('#own-preview')).toBeVisible();
    await page.locator('#own-toggle').click();
    await expect(page.locator('#transfers-nav')).toHaveAttribute('aria-current', 'false');
    await page
      .locator('#own-body')
      .fill(
        '# A page\n\n**Readable** text.\n\n<script>window.bad=true</script>\n\n![alt](https://example.invalid/image.svg)\n\n[Download](payload.torrent) [Missing](absent.torrent)',
      );
    await expect(page.locator('#own-draft-status')).toHaveText('Draft saved');
    await addPayload(page);
    expect((await app.api()).transfers).toHaveLength(0);
    const toggle = page.locator('#own-toggle'),
      link = page.locator('#own-preview a[href*="/torrent/"]').first();
    const pending = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    await page.route('**/api/publishing', async (route) => {
      if (route.request().postDataJSON().action !== 'get_post') return route.fallback();
      const response = await route.fetch();
      pending.resolve();
      await finish.promise;
      await route.fulfill({ response });
    });
    try {
      await toggle.click();
      await pending.promise;
      const reading = page.url();
      await page.locator('#transfers-nav').click();
      await expect(page.locator('#own-view')).toBeHidden();
      const metadata = page.waitForResponse(
        (r) =>
          r.url().endsWith('/api/publishing') && r.request().postDataJSON().action === 'get_post',
      );
      finish.resolve();
      await (await metadata).finished();
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await page.goto(reading);
      await expect(link).toBeVisible();
    } finally {
      finish.resolve();
    }
    const href = await link.getAttribute('href');
    await toggle.click();
    await page.locator('#own-new-page').click();
    await expect(page.locator('#own-breadcrumb')).toBeVisible();
    await page.locator('#own-title').fill('Harbour');
    await page.locator('#own-body').fill('A child page.');
    await expect(page.locator('#own-draft-status')).toHaveText('Draft saved');
    await page
      .locator('#own-breadcrumb')
      .getByRole('button', { name: 'Field notes', exact: true })
      .click();
    const entries = page.locator('#own-entries');
    await expect(entries.locator('.own-entry-name').last()).toHaveText('Harbour');
    await entries.getByRole('button', { name: 'Move Harbour up' }).click();
    await expect(entries.getByRole('button', { name: 'Move Harbour up' })).toBeDisabled();
    await page.locator('#own-new-page').click();
    await page.locator('#own-title').fill('Temporary');
    await page.locator('#own-new-page').click();
    await page.locator('#own-breadcrumb').getByRole('button', { name: 'Field notes' }).click();
    await entries.getByRole('button', { name: 'Remove Temporary' }).click();
    await expect(page.locator('#own-draft-status')).toHaveText('Draft saved');
    const { draft } = await app.api('/api/publishing', { action: 'get_post', id });
    expect(draft.pages.map((p: any) => p.title)).toEqual(['Field notes', 'Harbour']);
    // Reordering and pruning must keep attachment metadata before a reload can recover it.
    const release = Promise.withResolvers<void>();
    await page.route('**/api/publishing', async (route) => {
      if (route.request().postDataJSON().action === 'get_post') await release.promise;
      await route.continue();
    });
    try {
      await toggle.click();
      await expect(page.locator('#own-preview')).toBeVisible();
      await expect(page.locator('#own-preview .reader-row .entry-name')).toHaveText([
        'Harbour',
        'payload.torrent',
      ]);
      await expect(link).toHaveAttribute('href', href!);
      await link.click();
      await expect(page.locator('#own-preview h2')).toHaveText('payload.txt');
    } finally {
      release.resolve();
    }
    await page.goto(app.url + '/#/own/' + id);
    await page.reload();
    await expect(entries.locator('.own-entry-name').first()).toHaveText('Harbour');
    await expect(page.locator('#own-title')).toHaveValue('Field notes');
    await page.locator('#own-toggle').click();
    await expect(page.locator('#own-preview strong')).toHaveText('Readable');
    await expect(page.locator('#own-preview .reader-body a')).toHaveCount(1);
    await expect(page.locator('#own-preview')).toContainText('Missing');
    await expect(page.locator('#own-preview')).toContainText('<script>');
    await expect(page.locator('#own-preview img')).toHaveCount(0);
    await expect(page.locator('#own-preview script')).toHaveCount(0);
    expect(await page.evaluate(() => Reflect.get(window, 'bad'))).toBeUndefined();
    await page.locator('#own-toggle').click();
    await page.locator('#own-publish').click();
    await page.locator('#own-publish-password').fill('not retained');
    await page.locator('#own-publish-dialog [data-close]').click();
    await expect(page.locator('#own-publish-password')).toHaveValue('');
    await page.locator('#own-publish').click();
    await page.mouse.click(2, 2);
    await expect(page.locator('#own-publish-dialog')).toBeHidden();
    await page.locator('#settings-open').click();
    await page.locator('#publishing-keys-open').click();
    await expect(page.locator('#publishing-keys-dialog')).toBeVisible();
    await page.locator('#publishing-keys-dialog [data-close]').click();
    await page.locator('#settings-dialog [data-close]').click();
    await page.screenshot({
      path: evidencePath('publishing-editor-') + info.project.name + '.png',
      fullPage: true,
    });
    await page.setViewportSize({ width: 320, height: 900 });
    await expect(page.locator('#own-title')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
      false,
    );
    await page.locator('#own-title').fill('A'.repeat(240));
    await expect(page.locator('#own-draft-status')).toHaveText('Draft saved');
    await expect(page.locator('#own-heading')).toHaveText('A'.repeat(240));
    await page.locator('#own-toggle').click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
      false,
    );
    await page.locator('#own-toggle').click();
    await page.locator('#own-title').fill('Field notes');
    await expect(page.locator('#own-draft-status')).toHaveText('Draft saved');
    expect(external).toEqual([]);
    await page.locator('#own-toggle').click();
    await page.locator('#own-preview .reader-body a').click();
    await expect.poll(async () => (await app.api()).transfers.length).toBe(1);
    await expect(page.locator('#own-preview')).toBeVisible();
    const added = (await app.api()).transfers[0];
    await expect(page).toHaveURL(/#\/own\/.*\/read\/1$/);
    await page
      .locator('#own-preview')
      .getByRole('link', { name: /Movie|torrent/ })
      .click();
    await expect(page).toHaveURL(new RegExp('#/own/.*?/read/1/torrent/' + added.id + '$'));
    await expect(page.locator('#own-preview h2')).toHaveText('payload.txt');
  } finally {
    await cleanup(root, app);
  }
});

test('new pages have distinct readable IDs even after removing a published page', async ({
  page,
}) => {
  const root = await temporary(),
    password = 'page history test';
  let app;
  try {
    app = await startApp(root);
    const api = (command: object) => app.api('/api/publishing', command);
    await api({ action: 'create_key', password, confirmation: password });
    const { id } = await api({ action: 'create_post', title: 'Root' });
    const { revision, draft } = await api({ action: 'get_post', id });
    draft.pages[0].entries.push({ kind: 'page', page: 2 });
    draft.pages.push({ id: 2, title: 'Old', body: 'Published page', entries: [] });
    await api({ action: 'save_draft', id, revision, draft });
    await page.route('**/api/publishing', async (route) => {
      if (route.request().postDataJSON().action !== 'get_post') return route.fallback();
      const value = await (await route.fetch()).json();
      const dates = { created_at: 1794009600, updated_at: 1794009601 };
      const published_dates: Record<number, typeof dates | null> = { 2: dates, 3: null };
      // Only the metadata refresh after saving Fresh supplies dates for the root.
      if (value.draft.pages.some((p: { title: string }) => p.title === 'Fresh'))
        published_dates[value.draft.root] = dates;
      await route.fulfill({
        json: { ...value, published_dates, reserved_page_ids: [4], draft_differs: true },
      });
    });
    const title = page.locator('#own-title'),
      saved = page.locator('#own-draft-status');
    await page.goto(app.url + '/#/own/' + id);
    await page.locator('#own-entries').getByRole('button', { name: 'Remove Old' }).click();
    await expect(saved).toHaveText('Draft saved');
    await page.reload();
    const add = async () => {
      await page.locator('#own-new-page').click();
      await title.fill('Fresh');
      await page.locator('#own-body').fill('New content');
      await expect(saved).toHaveText('Draft saved');
      const { draft } = await api({ action: 'get_post', id });
      const child = draft.pages.find((p: { title: string }) => p.title === 'Fresh');
      expect(Number.isSafeInteger(child.id)).toBe(true);
      expect([draft.root, 2, 3, 4]).not.toContain(child.id);
      await page.locator('#own-toggle').click();
      const preview = page.locator('#own-preview'),
        dates = preview.locator('.reader-dates time');
      await expect(preview).toContainText('New content');
      await expect(dates).toHaveCount(0);
      await preview.locator('.reader-breadcrumb a').click();
      await expect(dates).toHaveCount(2);
      await preview.getByRole('link', { name: 'Fresh', exact: true }).click();
      await expect(preview).toContainText('New content');
      await expect(dates).toHaveCount(0);
    };
    await add();
    const edited = await api({ action: 'get_post', id });
    const rootId = Number.MAX_SAFE_INTEGER;
    await api({
      action: 'save_draft',
      id,
      revision: edited.revision,
      draft: { root: rootId, pages: [{ id: rootId, title: 'High', body: '', entries: [] }] },
    });
    await page.goto(app.url + '/#/own/' + id);
    await expect(title).toHaveValue('High');
    await add();
  } finally {
    await cleanup(root, app);
  }
});

test('the linked torrent button stays in place when attachment metadata arrives', async ({
  page,
}) => {
  const root = await temporary(),
    password = 'reader metadata test';
  let app;
  const release = Promise.withResolvers<void>();
  try {
    app = await startApp(root);
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const { id } = await app.api('/api/publishing', { action: 'create_post', title: 'Root' });
    await page.goto(app.url + '/#/own/' + id);
    await expect(page.locator('#own-title')).toHaveValue('Root');
    await addPayload(page);
    await page.route('**/api/publishing', async (route) => {
      if (route.request().postDataJSON().action === 'get_post') await release.promise;
      await route.continue();
    });
    await page.locator('#own-toggle').click();
    const preview = page.locator('#own-preview'),
      help = preview.getByRole('button', { name: 'Linked torrent', exact: true }),
      link = preview.getByRole('link', { name: 'payload.torrent' });
    await help.hover();
    await expect(page.locator('#action-tooltip')).toHaveText('Linked torrent');
    const original = await help.elementHandle();
    await expect(link).toHaveCount(0);
    release.resolve();
    await expect(link).toBeVisible();
    expect(await original!.evaluate((element) => element.isConnected)).toBe(true);
  } finally {
    release.resolve();
    await cleanup(root, app);
  }
});

test('reordering a post while a link is pressed cannot open a different page', async ({ page }) => {
  const root = await temporary(),
    password = 'reader reorder test';
  let app;
  try {
    app = await startApp(root);
    const api = (command: object) => app.api('/api/publishing', command);
    await api({ action: 'create_key', password, confirmation: password });
    const { id } = await api({ action: 'create_post', title: 'Root' });
    const { revision, draft } = await api({ action: 'get_post', id });
    for (const child of [2, 3]) {
      draft.pages[0].entries.push({ kind: 'page', page: child });
      draft.pages.push({ id: child, title: 'Child ' + child, body: '', entries: [] });
    }
    await api({ action: 'save_draft', id, revision, draft });
    const url = app.url + '/#/own/' + id + '/read/1';
    await page.goto(url);
    const first = page.locator('#own-preview .reader-row a.entry-name').first();
    await expect(first).toHaveText('Child 2');
    await first.hover();
    await page.mouse.down();
    const update = await api({ action: 'get_post', id });
    update.draft.pages[0].entries.reverse();
    await api({ action: 'save_draft', id, revision: update.revision, draft: update.draft });
    await expect(first).toHaveText('Child 3');
    await expect(first).toBeVisible();
    await page.mouse.up();
    await expect(page).toHaveURL(url);
    await first.click();
    await expect(page).toHaveURL(app.url + '/#/own/' + id + '/read/3');
  } finally {
    await cleanup(root, app);
  }
});

test('a remote draft change invalidates Publish confirmation and a held press', async ({
  page,
}) => {
  const root = await temporary(),
    password = 'a test publishing passphrase';
  let app;
  try {
    app = await startApp(root);
    const api = (command: object) => app.api('/api/publishing', command);
    await api({ action: 'create_key', password, confirmation: password });
    const { id } = await api({ action: 'create_post', title: 'Original' });
    await page.goto(app.url + '/#/own/' + id);
    const title = page.locator('#own-title'),
      dialog = page.locator('#own-publish-dialog'),
      field = page.locator('#own-publish-password');
    await expect(title).toHaveValue('Original');
    await page.locator('#own-publish').click();
    await field.fill(password);
    const { revision, draft } = await api({ action: 'get_post', id });
    draft.pages[0].title = 'Changed remotely';
    await api({ action: 'save_draft', id, revision, draft });
    await expect(title).toHaveValue('Changed remotely');
    await expect(dialog).toBeHidden();
    await expect(field).toHaveValue('');

    const button = page.locator('#own-publish'),
      next = await api({ action: 'get_post', id });
    await button.hover();
    await page.mouse.down();
    next.draft.pages[0].title = 'Replaced during press';
    await api({ action: 'save_draft', id, revision: next.revision, draft: next.draft });
    await expect(title).toHaveValue('Replaced during press');
    await expect(button).toBeEnabled();
    await button.hover();
    await page.mouse.up();
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
    await expect(dialog).toBeHidden();
    await button.click();
    await expect(dialog).toBeVisible();
    await expect(field).toHaveValue('');
  } finally {
    await cleanup(root, app);
  }
});

test('a post load error remains visible until the automatic retry succeeds', async ({ page }) => {
  const root = await temporary(),
    retry = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let app;
  try {
    app = await startApp(root);
    const password = 'publishing test phrase';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const create = (title: string) => app.api('/api/publishing', { action: 'create_post', title });
    const { id } = await create('Original');
    let first = true;
    await page.route('**/api/publishing', async (route) => {
      const command = route.request().postDataJSON();
      if (command.action === 'get_post' && command.id === id) {
        if (first) {
          first = false;
          return route.fulfill({ status: 404, json: { error: 'Post not found' } });
        }
        retry.resolve();
        await release.promise;
      }
      await route.continue();
    });
    const failed = page.waitForResponse(
      (r) => r.url().endsWith('/api/publishing') && r.status() === 404,
    );
    await page.goto(app.url + '/#/own/' + id);
    await (await failed).finished();
    await create('Refresh the snapshot');
    await retry.promise;
    const message = page.locator('#own-error');
    expect(await message.isVisible()).toBe(true);
    await expect(message).toContainText('Post not found');
    release.resolve();
    await expect(page.locator('#own-title')).toHaveValue('Original');
    await expect(message).toBeHidden();
  } finally {
    release.resolve();
    await cleanup(root, app);
  }
});

test('reopening a post ignores an older response for the same draft', async ({ page }) => {
  const root = await temporary(),
    started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let app;
  try {
    app = await startApp(root);
    const password = 'publishing test phrase';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const create = (title: string) => app.api('/api/publishing', { action: 'create_post', title });
    const { id } = await create('First'),
      other = await create('Other'),
      original = await create('Original');
    let waiting = true;
    await page.route('**/api/publishing', async (route) => {
      const command = route.request().postDataJSON();
      if (!waiting || command.action !== 'get_post' || command.id !== id) return route.continue();
      waiting = false;
      const response = await route.fetch();
      started.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    const open = (post: string) => page.goto(app.url + '/#/own/' + post);
    await open(original.id);
    await expect(page.locator('#own-title')).toHaveValue('Original');
    await page.locator('#own-new-page').click();
    await page.locator('#own-title').fill('Keep');
    await expect(page.locator('#own-draft-status')).toHaveText('Draft saved');
    await page.locator('#own-breadcrumb').getByRole('button', { name: 'Original' }).click();
    const remove = page.locator('#own-entries button[aria-label="Remove Keep"]');
    await expect(remove).toBeEnabled();
    await page.locator('#own-body').fill('Content of the original post');
    await expect(page.locator('#own-draft-status')).toHaveText('Draft saved');
    await open(id);
    await started.promise;
    await expect(remove).toBeDisabled();
    const toggle = page.locator('#own-toggle'),
      preview = page.locator('#own-preview');
    await expect(page.locator('#own-editor')).toBeHidden();
    await expect(toggle).toBeDisabled();
    await expect(page.locator('#own-publish')).toBeDisabled();
    await open(original.id + '/read');
    await expect(preview).toContainText('Content of the original post');
    await open(id + '/read');
    await expect(preview).toBeHidden();
    await expect(toggle).toBeDisabled();
    await open(other.id);
    await expect(page.locator('#own-title')).toHaveValue('Other');
    await open(id);
    await expect(page.locator('#own-title')).toHaveValue('First');
    await expect(toggle).toBeEnabled();
    await expect(page.locator('#own-publish')).toBeEnabled();
    const body = page.locator('#own-body');
    await body.fill('Keep this edit');
    const late = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/publishing') && r.request().postDataJSON().action === 'get_post',
    );
    release.resolve();
    await (await late).finished();
    await expect(page.locator('#own-draft-status')).toHaveText('Draft saved');
    await expect(body).toHaveValue('Keep this edit');
    const { draft } = await app.api('/api/publishing', { action: 'get_post', id });
    expect(draft.pages[0].body).toBe('Keep this edit');
  } finally {
    release.resolve();
    await cleanup(root, app);
  }
});

test('existing posts open Public view at their actual root without an extra history entry', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'public view test password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const { id } = await app.api('/api/publishing', {
      action: 'create_post',
      title: 'Existing notebook',
    });
    await app.api('/api/publishing', {
      action: 'save_draft',
      id,
      revision: 1,
      draft: {
        root: 7,
        pages: [{ id: 7, title: 'Existing notebook', body: 'Saved page', entries: [] }],
      },
    });
    await page.goto(app.url + '/#/library');
    const link = page.locator(`#post-tree a[data-post="${id}"]`);
    await expect(link).toHaveAttribute('href', `#/own/${id}/read`);
    await link.click();
    await expect(page).toHaveURL(new RegExp('#/own/' + id + '/read/7$'));
    await expect(page.locator('#own-preview')).toContainText('Saved page');
    await expect(page.locator('#own-editor')).toBeHidden();
    await page.goBack();
    await expect(page).toHaveURL(/#\/library$/);
    await page.goForward();
    await expect(page.locator('#own-preview')).toContainText('Saved page');
    await page.reload();
    await expect(page.locator('#own-preview')).toContainText('Saved page');
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(page.locator('#own-editor')).toBeVisible();
    await expect(page.locator('#own-title')).toHaveValue('Existing notebook');
    await page.setViewportSize({ width: 320, height: 740 });
    await page.getByRole('button', { name: 'Public view', exact: true }).click();
    await expect(page.locator('#own-preview')).toContainText('Saved page');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  } finally {
    await cleanup(root, app);
  }
});

test('title snapshots cannot move Public view between pointerdown and pointerup', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const pub = (body: unknown) => app.api('/api/publishing', body);
    const password = 'stable title fixture password',
      longTitle = 'A'.repeat(240);
    await pub({ action: 'create_key', password, confirmation: password });
    const { id } = await pub({ action: 'create_post', title: longTitle });
    await expect
      .poll(async () => (await app.api()).publishing.posts.find((p) => p.id === id)?.title)
      .toBe(longTitle);
    const stale = await app.api();
    await page.addInitScript(() => {
      (window as any).sources = [];
      (window as any).EventSource = class extends EventTarget {
        close() {}
        constructor() {
          super();
          (window as any).sources.push(this);
        }
      };
    });
    await page.route('**/api/snapshot', (route) => route.fulfill({ json: stale }));
    const emit = async (state: unknown) =>
      page.evaluate((s) => {
        for (const source of (window as any).sources)
          source.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(s) }));
      }, state);
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto(app.url + '/#/own/' + id);
    await expect(page.locator('#own-title')).toHaveValue(longTitle);
    await page.locator('#own-title').fill('Field notes');
    await expect(page.locator('#own-draft-status')).toHaveText('Draft saved');
    await expect
      .poll(async () => (await app.api()).publishing.posts.find((p) => p.id === id)?.title)
      .toBe('Field notes');
    const latest = await app.api(),
      toggle = page.locator('#own-toggle');
    await toggle.click({ trial: true });
    const before = (await toggle.boundingBox())!;
    const point = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
    const underPointer = () =>
      page.evaluate(
        ({ x, y }) => document.elementFromPoint(x, y)?.closest('#own-toggle')?.id,
        point,
      );
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await emit(stale);
    expect(await underPointer()).toBe('own-toggle');
    await emit(latest);
    expect(await underPointer()).toBe('own-toggle');
    await page.mouse.up();
    await expect(page).toHaveURL(new RegExp('#/own/' + id + '/read/1$'));
    await expect(page.locator('#own-preview')).toBeVisible();
    await expect(page.locator('#own-heading')).toHaveText('Field notes');
  } finally {
    await cleanup(root, app);
  }
});

test('owned imports flush pending edits and lock entry mutations until commit', async ({
  page,
}) => {
  const root = await temporary();
  let app: any, release: (() => void) | undefined;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'owned import test password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const own = await app.api('/api/publishing', { action: 'create_post', title: 'Owned import' });
    const deletes: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'DELETE' && r.url().includes('/api/file-imports/')) deletes.push(r.url());
    });
    await page.goto(app.url + '/#/own/' + own.id);
    await expect(page.locator('#own-title')).toHaveValue('Owned import');
    await page.locator('#own-add-files-files').setInputFiles({
      name: 'existing.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('existing'),
    });
    await expect(page.locator('#own-entries')).toContainText('existing.txt');
    let ready: () => void;
    const waiting = new Promise<void>((resolve) => (ready = resolve));
    await page.route('**/api/file-imports/*/0', async (route) => {
      await new Promise<void>((resolve) => {
        release = resolve;
        ready();
      });
      await route.continue();
    });
    await page.locator('#own-title').fill('Pending title is retained');
    await page
      .locator('#own-add-files-files')
      .setInputFiles({ name: 'next.txt', mimeType: 'text/plain', buffer: Buffer.from('next') });
    await waiting;
    await page.locator('#transfers-nav').click();
    await page.evaluate((id) => {
      location.hash = '#/own/' + id;
    }, own.id);
    await expect(page.locator('#own-editor')).toBeVisible();
    await expect(page.locator('#own-title')).toBeDisabled();
    await expect(page.locator('#own-body')).toBeDisabled();
    const controls = page.locator('#own-entries button,#own-entries select');
    expect(await controls.count()).toBeGreaterThan(0);
    for (const control of await controls.all()) await expect(control).toBeDisabled();
    await expect(page.locator('#own-publish')).toHaveAttribute('aria-label', 'Cancel');
    release!();
    await expect(page.locator('#own-entries')).toContainText('next.txt');
    await expect(page.locator('#own-title')).toBeEnabled();
    const result = await app.api('/api/publishing', { action: 'get_post', id: own.id });
    expect(result.draft.pages[0].title).toBe('Pending title is retained');
    expect(result.draft.pages[0].entries.map((e: any) => e.name).sort()).toEqual([
      'existing.txt',
      'next.txt',
    ]);
    expect(deletes).toEqual([]);
  } finally {
    release?.();
    await cleanup(root, app);
  }
});
