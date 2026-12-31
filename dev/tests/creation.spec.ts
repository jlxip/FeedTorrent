import bencode from 'bencode';
import { verify, createPublicKey, createHash } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary, startApp, cleanup, dhtNetwork, wait } from './helpers.mjs';
import { cleanupRoutes, holdCreationResponse, duringList } from './creation-fixture.js';
import { evidencePath } from './runtime.mjs';
import { managedPath } from './author-fixture.mjs';
const verifyMutable = (signature, message, key) => {
  try {
    return verify(
      null,
      Buffer.from(message),
      createPublicKey({
        key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(key)]),
        type: 'spki',
        format: 'der',
      }),
      Buffer.from(signature),
    );
  } catch {
    return false;
  }
};
function cleanupResults(page: Page) {
  const results: string[] = [];
  page.on('request', (request) => {
    if (!request.url().endsWith('/api/creation')) return;
    const command = request.postDataJSON();
    if (command.action === 'delete_draft') results.push(command.expected_result);
  });
  return results;
}
test('direct keyless editor, retained mode fields, native picker, durable imports and conventional torrent', async ({
  page,
}, info) => {
  const root = await temporary();
  let app: any;
  try {
    const sources = join(root, 'sources');
    await mkdir(sources, { recursive: true });
    await writeFile(join(sources, 'payload.txt'), 'bytes from the server');
    app = await startApp(join(root, 'app'));
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await expect(page.locator('#creation-view')).toBeVisible();
    await expect(page.locator('#creation-post')).toBeChecked();
    expect((await app.api()).publishing.has_key).toBe(false);
    await page.locator('#creation-title').fill('Shared files');
    await page.locator('#creation-body').fill('A body kept only in post mode');
    await page.locator('#creation-regular').check();
    await expect(page.locator('#creation-body-field')).toBeHidden();
    await expect(page.locator('#creation-excluded')).toBeVisible();
    await page.locator('#creation-submit').click();
    await expect(page.locator('#creation-error')).toContainText(
      'Add files before creating a torrent',
    );
    await page.locator('#creation-add-files').click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: 'Files…', exact: true }).click();
    await (await chooser).setFiles(join(sources, 'payload.txt'));
    await expect(page.locator('#creation-entries')).toContainText('payload.txt');
    await expect(page.locator('#creation-error')).toBeEmpty();
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    const route = new URL(page.url()).hash,
      id = route.split('/')[2];
    await page.locator('#transfers-nav').click();
    await expect(page.locator('#creation-library')).toContainText('Shared files');
    await page.locator('#creation-library a').click();
    await expect(page.locator('#creation-regular')).toBeChecked();
    await page.reload();
    await expect(page.locator('#creation-title')).toHaveValue('Shared files');
    await expect(page.locator('#creation-regular')).toBeChecked();
    await page.locator('#creation-post').check();
    await expect(page.locator('#creation-body')).toHaveValue('A body kept only in post mode');
    await page.locator('#creation-regular').check();
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const width of [320, 1280]) {
        await page.setViewportSize({ width, height: 850 });
        await expect(page.locator('#sidebar')).toHaveAttribute(
          'aria-hidden',
          width === 320 ? 'true' : 'false',
        );
        await expect(page.locator('.workspace > main')).not.toHaveAttribute('inert', '');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        await page.screenshot({
          path: evidencePath('creation-' + info.project.name + '-' + scheme + '-' + width + '.png'),
          animations: 'disabled',
        });
      }
    }
    const cleanups = cleanupResults(page);
    const previous = await holdCreationResponse(page, 'list');
    await previous.started;
    const current = await holdCreationResponse(page, 'list');
    try {
      const accepted = page.waitForResponse(
        (r) =>
          r.url().endsWith('/api/creation') &&
          r.request().postDataJSON().action === 'create_torrent',
      );
      await page.locator('#creation-submit').click();
      await (await accepted).finished();
      await page.evaluate(() => new Promise(requestAnimationFrame));
      expect(await page.locator('#creation-title').isDisabled()).toBe(true);
      previous.release();
      await current.started;
      expect(await page.locator('#creation-title').isDisabled()).toBe(true);
    } finally {
      previous.release();
      current.release();
    }
    await expect(page).toHaveURL(/#\/library\/[0-9a-f]{40}$/);
    await expect(page.locator('#creation-share')).toBeVisible();
    await expect(page.locator('#creation-download')).toHaveAttribute('href', /api\/torrent\?id=/);
    const hash = new URL(page.url()).hash.split('/')[2];
    expect(cleanups).toEqual([hash]);
    await wait(
      async () => (await app.api()).transfers.some((t) => t.id === hash && t.state === 'Seeding'),
      'new torrent seeding',
    );
    expect((await app.api()).publishing.has_key).toBe(false);
    expect(errors).toEqual([]);
    await expect
      .poll(async () => {
        try {
          await app.api('/api/creation', { action: 'get_draft', id });
          return false;
        } catch {
          return true;
        }
      })
      .toBe(true);
  } finally {
    await cleanup(root, app);
  }
});
test('a rejected save keeps the current draft and its edits until corrected', async ({ page }) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    const title = page.locator('#creation-title'),
      body = page.locator('#creation-body'),
      saved = page.locator('#creation-status');
    const create = async (name: string) => {
      await page.locator('#post-add').click();
      await expect(title).toHaveValue('Untitled');
      await title.fill(name);
      await expect(saved).toHaveText('Draft saved');
      return page.url();
    };
    const other = await create('Other'),
      current = await create('Current');
    await title.fill('Invalid/title');
    await body.fill('Unsaved text');
    await expect(page.locator('#creation-error')).toContainText('safe path component');
    const link = page.locator('#creation-post-drafts a').filter({ hasText: 'Other' });
    await link.click();
    await expect(page).toHaveURL(current);
    await expect(title).toHaveValue('Invalid/title');
    await expect(saved).toHaveText('Not saved');
    await expect(body).toHaveValue('Unsaved text');
    await title.fill('Corrected');
    await expect(saved).toHaveText('Draft saved');
    await link.click();
    await expect(page).toHaveURL(other);
    await expect(title).toHaveValue('Other');
    await page.goto(current);
    await expect(title).toHaveValue('Corrected');
    await expect(body).toHaveValue('Unsaved text');
  } finally {
    await cleanup(root, app);
  }
});

test('late draft lists cannot undo a rename, creation, type change or deletion', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    const add = page.locator('#post-add'),
      title = page.locator('#creation-title'),
      posts = page.locator('#creation-post-drafts a'),
      regular = page.locator('#creation-library a');
    await add.click();
    await expect(title).toHaveValue('Untitled');
    await duringList(page, async () => {
      await title.fill('First');
      await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    });
    expect(await posts.allTextContents()).toEqual(['First · Draft']);
    await duringList(page, async () => {
      await add.click();
      await expect(title).toHaveValue('Untitled');
    });
    expect(await posts.count()).toBe(2);
    await duringList(page, async () => {
      await page.locator('#creation-regular').check();
      await expect(title).toBeEnabled();
    });
    expect(await posts.allTextContents()).toEqual(['First · Draft']);
    expect(await regular.count()).toBe(1);
    await duringList(page, async () => {
      await page.locator('#creation-delete').click();
      await expect(page).toHaveURL(/#\/library$/);
    });
    expect(await regular.count()).toBe(0);
    expect(await posts.allTextContents()).toEqual(['First · Draft']);
  } finally {
    await cleanup(root, app);
  }
});

test('a remote deletion closes only the saved draft being polled', async ({ page }) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    const create = () => app.api('/api/creation', { action: 'create_draft' });
    const remove = ({ id, revision }: { id: string; revision: number }) =>
      app.api('/api/creation', { action: 'delete_draft', id, revision });
    const first = await create(),
      second = await create();
    const title = page.locator('#creation-title');
    const links = page.locator('#creation-post-drafts a');
    await page.goto(app.url + '/#/create/' + first.id);
    await expect(title).toBeEnabled();
    await expect(links).toHaveCount(2);
    await remove(first);
    await expect(page).toHaveURL(/#\/library$/);
    await expect(title).toBeHidden();
    await links.click();
    await expect(title).toHaveValue('Untitled');
    await title.fill('Invalid/title');
    await expect(page.locator('#creation-status')).toHaveText('Not saved');
    await remove(second);
    await expect(links).toHaveCount(0);
    await expect(title).toHaveValue('Invalid/title');
    await expect(page.locator('#creation-status')).toHaveText('Not saved');
    await title.fill('Local edits');
    await expect(page.locator('#creation-error')).toContainText('Draft unavailable');
    await page.locator('#creation-delete').click();
    await expect(page).toHaveURL(/#\/library$/);
    await page.locator('#post-add').click();
    await title.fill('Next draft');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
  } finally {
    await cleanup(root, app);
  }
});

test('a late file selection cannot attach to a different creation draft', async ({ page }) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    const create = () => app.api('/api/creation', { action: 'create_draft' });
    const first = await create(),
      second = await create();
    const title = page.locator('#creation-title'),
      entries = page.locator('#creation-entries');
    await page.goto(app.url + '/#/create/' + first.id);
    await page.locator('#creation-add-files').click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: 'Files…', exact: true }).click();
    const picker = await chooser;
    const loaded = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/creation') &&
        response.request().postDataJSON().action === 'get_draft' &&
        response.request().postDataJSON().id === second.id,
    );
    await page.goto(app.url + '/#/create/' + second.id);
    await loaded;
    await expect(title).toBeEnabled();
    const file = { name: 'late.txt', mimeType: 'text/plain', buffer: Buffer.from('data') };
    await picker.setFiles(file);
    await title.fill('Second');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    await expect(entries).not.toContainText(file.name);
    await page.locator('#creation-add-files-files').setInputFiles(file);
    await expect(entries).toContainText(file.name);
  } finally {
    await cleanup(root, app);
  }
});

test('creating a draft blocks late edits to the previous draft', async ({ page }) => {
  const root = await temporary();
  let app, pending;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    const add = page.locator('#post-add'),
      body = page.locator('#creation-body');
    await add.click();
    await body.fill('Saved before switching');
    const original = new URL(page.url()).hash.split('/')[2];
    pending = await holdCreationResponse(page, 'create_draft');
    await add.click();
    await pending.started;
    await expect(body).toBeDisabled();
    pending.release();
    await expect(body).toHaveValue('');
    await expect(body).toBeEnabled();
    const { draft } = await app.api('/api/creation', { action: 'get_draft', id: original });
    expect(draft.pages[0].body).toBe('Saved before switching');
  } finally {
    pending?.release();
    await cleanup(root, app);
  }
});

test('an older list cannot reset the displayed torrent operation', async ({ page }) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    const api = (command: object) => app.api('/api/creation', command);
    const { id, revision, draft } = await api({ action: 'create_draft' });
    draft.pages[0].title = 'In progress';
    const saved = await api({
      action: 'save_draft',
      id,
      revision,
      draft,
      post: false,
      copy_files: true,
    });
    await page.goto(app.url);
    const title = page.locator('#creation-title');
    await page.locator('#post-add').click();
    await expect(title).toHaveValue('Untitled');
    await page.route('**/api/creation', async (route) => {
      const command = route.request().postDataJSON();
      if (command.action !== 'get_draft' || command.id !== id) return route.fallback();
      await route.fulfill({
        json: { ...saved, phase: 'Preparing', operation: saved.operation + 1 },
      });
    });
    await duringList(page, async () => {
      await page.goto(app.url + '/#/create/' + id);
      await expect(title).toHaveValue('In progress');
      await expect(title).toBeDisabled();
    });
    expect(await title.isEditable()).toBe(false);
    expect(await page.locator('#creation-status').textContent()).toContain('Preparing');
  } finally {
    await cleanup(root, app);
  }
});

test('an old draft read cannot unlock an accepted torrent after switching away and back', async ({
  page,
}) => {
  const root = await temporary(),
    requested = Promise.withResolvers<void>(),
    send = Promise.withResolvers<void>();
  let app, detail;
  try {
    app = await startApp(root);
    const other = await app.api('/api/creation', { action: 'create_draft' });
    await page.goto(app.url);
    const title = page.locator('#creation-title');
    await page.locator('#post-add').click();
    await title.fill('First');
    await page.locator('#creation-regular').check();
    await expect(title).toBeEnabled();
    await page
      .locator('#creation-add-files-files')
      .setInputFiles({ name: 'payload.txt', mimeType: 'text/plain', buffer: Buffer.from('abc') });
    await expect(page.locator('#creation-entries')).toContainText('payload.txt');
    const editor = page.url(),
      id = new URL(editor).hash.split('/')[2];
    await page.route('**/api/creation', async (route) => {
      if (route.request().postDataJSON().action === 'create_torrent') {
        requested.resolve();
        await send.promise;
      }
      await route.fallback();
    });
    await page.locator('#creation-submit').click();
    await requested.promise;
    await page.goto(app.url + '/#/create/' + other.id);
    await expect(title).toHaveValue('Untitled');
    detail = await holdCreationResponse(page, 'get_draft');
    await page.goto(editor);
    await detail.started;
    const listed = page.waitForResponse(
      async (r) =>
        r.url().endsWith('/api/creation') &&
        r.request().postDataJSON().action === 'list' &&
        (await r.json()).drafts.some(
          (d: { id: string; phase: string }) => d.id === id && d.phase !== 'Draft',
        ),
    );
    send.resolve();
    await listed;
    await page.evaluate(() => new Promise(requestAnimationFrame));
    detail.release();
    await expect(title).toHaveValue('First');
    expect(await title.isEditable()).toBe(false);
    await expect(page).toHaveURL(/#\/library\/[0-9a-f]{40}$/);
  } finally {
    send.resolve();
    detail?.release();
    await cleanup(root, app);
  }
});

test('finishing a draft operation respects later navigation', async ({ page }) => {
  const root = await temporary();
  let app, pending;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    const add = page.locator('#post-add'),
      title = page.locator('#creation-title'),
      entries = page.locator('#creation-post-drafts a');
    const create = async (name: string) => {
      await add.click();
      await expect(title).toHaveValue('Untitled');
      await title.fill(name);
      await expect(page.locator('#creation-status')).toHaveText('Draft saved');
      return page.url();
    };
    const first = await create('First'),
      second = await create('Second');
    pending = await holdCreationResponse(page, 'create_draft');
    await add.click();
    await pending.started;
    await page.goto(first);
    await expect(title).toHaveValue('First');
    pending.release();
    await expect(title).toBeEnabled();
    expect(page.url()).toBe(first);
    await expect(entries).toHaveCount(3);
    pending = await holdCreationResponse(page, 'delete_draft');
    await page.locator('#creation-delete').click();
    await pending.started;
    await page.goto(second);
    await expect(title).toHaveValue('Second');
    pending.release();
    await expect(title).toBeEnabled();
    expect(page.url()).toBe(second);
    await expect(entries).toHaveCount(2);
    await expect(entries.filter({ hasText: 'First' })).toHaveCount(0);
  } finally {
    pending?.release();
    await cleanup(root, app);
  }
});

test('a late save error clears when the newer edit is saved', async ({ page }) => {
  const root = await temporary(),
    pending = await holdCreationResponse(page, 'save_draft');
  let app;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    await page.locator('#post-add').click();
    const title = page.locator('#creation-title');
    await title.fill('Invalid/title');
    await pending.started;
    await title.fill('Corrected');
    pending.release();
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    await expect(page.locator('#creation-error')).toBeEmpty();
  } finally {
    pending.release();
    await cleanup(root, app);
  }
});

test('a failed draft read restores the visible route and allows retry without writing', async ({
  page,
}) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    const title = page.locator('#creation-title');
    for (const name of ['Other', 'Current']) {
      await page.locator('#post-add').click();
      await expect(title).toHaveValue('Untitled');
      await title.fill(name);
      await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    }
    const current = page.url(),
      link = page.locator('#creation-post-drafts a').filter({ hasText: 'Other' });
    let fail = true,
      writes = 0;
    await page.route('**/api/creation', async (route) => {
      const { action } = route.request().postDataJSON();
      if (action === 'save_draft') writes++;
      if (fail && action === 'get_draft')
        return route.fulfill({ status: 404, json: { error: 'No such draft' } });
      return route.continue();
    });
    await page.goto(app.url + '/#/library');
    await link.click();
    await expect(page.locator('#creation-error')).toContainText('No such draft');
    await expect(page).toHaveURL(current);
    await expect(title).toHaveValue('Current');
    fail = false;
    await link.click();
    await expect(title).toHaveValue('Other');
    await expect(page.locator('#creation-error')).toBeEmpty();
    const other = page.url();
    await page.goto(app.url + '/#/create/');
    await expect(title).toBeHidden();
    await expect(title).toBeDisabled();
    await page.goto(current + '/');
    await expect(page).toHaveURL(current);
    await expect(title).toHaveValue('Current');
    await page.goto(other);
    await expect(title).toHaveValue('Other');
    await page.locator('#creation-delete').click();
    await expect(page).toHaveURL(/#\/library$/);
    fail = true;
    await page.goto(current);
    await expect(page.locator('#creation-error')).toContainText('No such draft');
    await expect(title).toBeHidden();
    await expect(page.locator('#creation-heading')).not.toHaveText('Other');
    for (const id of ['body', 'pages', 'entries', 'status', 'delete', 'submit'])
      await expect(page.locator('#creation-' + id)).toBeHidden();
    fail = false;
    await page.reload();
    await expect(title).toBeVisible();
    await expect(title).toHaveValue('Current');
    await expect(page.locator('#creation-heading')).toHaveText('Current');
    expect(writes).toBe(0);
  } finally {
    await cleanup(root, app);
  }
});

test('a late response cannot replace edits after reopening the same draft', async ({ page }) => {
  const root = await temporary();
  let app, pending;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    const title = page.locator('#creation-title'),
      body = page.locator('#creation-body'),
      saved = page.locator('#creation-status'),
      open = (name: string) =>
        page.locator('#creation-post-drafts a').filter({ hasText: name }).click();
    for (const name of ['Other', 'Current']) {
      await page.locator('#post-add').click();
      await expect(title).toHaveValue('Untitled');
      await title.fill(name);
      await expect(saved).toHaveText('Draft saved');
    }
    const id = new URL(page.url()).hash.split('/')[2];
    pending = await holdCreationResponse(page, 'get_draft');
    await page.reload();
    await pending.started;
    await expect(body).toBeDisabled();
    await expect(body).toBeHidden();
    await expect(page.locator('#creation-heading')).toHaveText('Loading…');
    await open('Other');
    await expect(title).toHaveValue('Other');
    await open('Current');
    await expect(title).toHaveValue('Current');
    await body.fill('Keep this edit');
    const late = page.waitForResponse(
      (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'get_draft',
    );
    pending.release();
    await (await late).finished();
    await expect(saved).toHaveText('Draft saved');
    await expect(body).toHaveValue('Keep this edit');
    const { draft } = await app.api('/api/creation', { action: 'get_draft', id });
    expect(draft.pages[0].body).toBe('Keep this edit');
  } finally {
    pending?.release();
    await cleanup(root, app);
  }
});

test('changing to a regular torrent returns to the root even when polling finishes first', async ({
  page,
}) => {
  const root = await temporary();
  let app, change;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await page.locator('#creation-new-page').click();
    const title = page.locator('#creation-title');
    await title.fill('Hidden child');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    change = await holdCreationResponse(page, 'save_draft');
    await page.locator('#creation-regular').check();
    await change.started;
    await expect(page.locator('#creation-pages')).toBeHidden();
    change.release();
    await expect(title).toBeEnabled();
    await expect(title).toHaveValue('Untitled');
  } finally {
    change?.release();
    await cleanup(root, app);
  }
});

test('a late refresh error stays out of the next draft', async ({ page }) => {
  const root = await temporary();
  let app, refresh;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    const title = page.locator('#creation-title');
    for (const name of ['First', 'Second']) {
      await page.locator('#post-add').click();
      await expect(title).toHaveValue('Untitled');
      await title.fill(name);
      await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    }
    const id = new URL(page.url()).hash.split('/')[2];
    const d = await app.api('/api/creation', { action: 'get_draft', id });
    refresh = await holdCreationResponse(page, 'get_draft', 'Cannot load Second');
    await app.api('/api/creation', {
      action: 'save_draft',
      id,
      revision: d.revision,
      post: d.post,
      copy_files: d.copy_files,
      draft: d.draft,
    });
    await refresh.started;
    await page.locator('#creation-post-drafts a').filter({ hasText: 'First' }).click();
    await expect(title).toHaveValue('First');
    const late = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/creation') &&
        r.request().postDataJSON().action === 'get_draft' &&
        r.request().postDataJSON().id === id,
    );
    refresh.release();
    await (await late).finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(await page.locator('#creation-error').textContent()).toBe('');
  } finally {
    refresh?.release();
    await cleanup(root, app);
  }
});

test('an older background refresh cannot undo a later save', async ({ page }) => {
  const root = await temporary();
  let app, change, refresh;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    await page.locator('#post-add').click();
    const title = page.locator('#creation-title');
    await expect(title).toHaveValue('Untitled');
    change = await holdCreationResponse(page, 'save_draft');
    refresh = await holdCreationResponse(page, 'get_draft');
    await page.locator('#creation-regular').check();
    await change.started;
    await refresh.started;
    change.release();
    await title.fill('Newest');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    const late = page.waitForResponse(
      (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'get_draft',
    );
    refresh.release();
    await (await late).finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(await title.inputValue()).toBe('Newest');
  } finally {
    change?.release();
    refresh?.release();
    await cleanup(root, app);
  }
});

test('moving an entry respects the first row and saves the new order', async ({ page }) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await page.locator('#creation-regular').check();
    const rows = page.locator('#creation-entries .own-entry-name'),
      up = page.locator('#creation-entries button[aria-label^="Move "]');
    for (const name of ['one.txt', 'two.txt']) {
      await expect(page.locator('#creation-add-files')).toBeEnabled();
      await page.locator('#creation-add-files-files').setInputFiles({
        name,
        mimeType: 'text/plain',
        buffer: Buffer.from(name),
      });
      await expect(rows.last()).toHaveText(name);
      await expect(page.locator('#creation-status')).toHaveText('Draft saved');
      await expect(up.first()).toBeDisabled();
    }
    await up.nth(1).click();
    await expect(rows).toHaveText(['two.txt', 'one.txt']);
    await expect(up.first()).toBeDisabled();
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    await page.reload();
    await expect(rows).toHaveText(['two.txt', 'one.txt']);
    await expect(up.first()).toBeDisabled();
    await expect(up.nth(1)).toBeEnabled();
  } finally {
    await cleanup(root, app);
  }
});

test('moving files in a regular torrent preserves hidden page links', async ({ page }) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    await page.locator('#post-add').click();
    const title = page.locator('#creation-title'),
      saved = page.locator('#creation-status'),
      entries = page.locator('#creation-entries');
    await title.fill('Root');
    await expect(saved).toHaveText('Draft saved');
    const id = new URL(page.url()).hash.split('/')[2];
    for (const name of ['First', 'Second']) {
      await page.locator('#creation-new-page').click();
      await title.fill(name);
      await expect(saved).toHaveText('Draft saved');
      await expect(page.locator('#creation-heading')).toHaveText('Root');
      await expect(page.locator('#creation-pages [aria-current="true"]')).toHaveText(name);
      if (name === 'First') {
        await page.locator('#creation-new-page').click();
        await title.fill('Grandchild');
        await expect(saved).toHaveText('Draft saved');
        await page.locator('#creation-add-files-files').setInputFiles({
          name: 'nested.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('nested'),
        });
        await expect(entries.locator('.own-entry-name')).toHaveText('nested.txt');
      }
      await page.locator('#creation-pages').getByRole('button', { name: 'Root' }).click();
      await page.locator('#creation-add-files-files').setInputFiles({
        name: name + '.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from(name),
      });
      await expect(entries.locator('.own-entry-name').last()).toHaveText(name + '.txt');
    }
    await page.locator('#creation-regular').check();
    await expect(page.locator('#creation-post')).toBeEnabled();
    await expect(entries.getByRole('button', { name: 'Move First.txt up' })).toBeDisabled();
    await entries.getByRole('button', { name: 'Move Second.txt up' }).click();
    await expect(entries.getByRole('button', { name: 'Move nested.txt up' })).toBeDisabled();
    await expect(entries.locator('.own-entry-name')).toHaveText([
      'Second.txt',
      'First.txt',
      'nested.txt',
    ]);
    await expect(saved).toHaveText('Draft saved');
    const { draft } = await app.api('/api/creation', { action: 'get_draft', id });
    expect(draft.pages[0].entries.map((e: any) => e.page ?? e.name)).toEqual([
      draft.pages[1].id,
      'Second.txt',
      draft.pages[3].id,
      'First.txt',
    ]);
    await page.locator('#creation-post').check();
    await entries.getByRole('button', { name: 'Remove First', exact: true }).click();
    await expect(saved).toHaveText('Draft saved');
    const after = await app.api('/api/creation', { action: 'get_draft', id });
    expect(after.draft.pages.map((p: any) => p.title)).toEqual(['Root', 'Second']);
  } finally {
    await cleanup(root, app);
  }
});

test('post file inclusion, linked option and key creation deferred to Publish', async ({
  page,
}) => {
  const root = await temporary();
  let app: any, network: any;
  try {
    const sources = join(root, 'sources');
    await mkdir(sources, { recursive: true });
    await writeFile(join(sources, 'included.txt'), 'embedded data');
    network = await dhtNetwork({ verify: verifyMutable });
    app = await startApp(join(root, 'app'), [
      '--dht-bootstrap',
      network.bootstrap.map((n) => n.host + ':' + n.port).join(','),
    ]);
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await expect(page.locator('#creation-view')).toBeVisible();
    await page.locator('#creation-title').fill('Post files');
    await page.locator('#creation-body').fill('Post body');
    await page.locator('#creation-add-files-files').setInputFiles(join(sources, 'included.txt'));
    await expect(page.locator('#creation-entries')).toContainText('included.txt');
    const select = page.getByRole('combobox', { name: 'Include included.txt', exact: true });
    await expect(select).toHaveValue('include');
    await select.selectOption('link');
    await page.waitForTimeout(1700);
    await select.selectOption('include');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    await page.locator('#creation-submit').click();
    await expect(page.locator('#creation-password-dialog')).toBeVisible();
    expect((await app.api()).publishing.has_key).toBe(false);
    const password = 'creation browser password';
    await page.locator('#creation-password').fill(password);
    await page.locator('#creation-confirm').fill('wrong confirmation');
    await page.locator('#creation-password-submit').click();
    await expect(page.locator('#creation-password-error')).toContainText('Passwords do not match');
    await expect(page.locator('#creation-password')).toHaveValue('');
    expect((await app.api()).publishing.has_key).toBe(false);
    await page.locator('#creation-password').fill(password);
    await page.locator('#creation-confirm').fill(password);
    const drafts = page.locator('#creation-post-drafts a');
    const cleanups = cleanupResults(page);
    await expect(drafts).toHaveCount(1);
    await duringList(page, async () => {
      await page.locator('#creation-password-submit').click();
      await expect(page).toHaveURL(/#\/own\/[0-9a-f]{40}\/read/);
      expect(await drafts.count()).toBe(0);
    });
    expect(cleanups).toEqual([new URL(page.url()).hash.split('/')[2]]);
    expect(await drafts.count()).toBe(0);
    await expect(page.locator('#own-preview')).toContainText('Post body');
    await expect(page.locator('#own-preview')).toContainText('included.txt');
    await page.locator('#own-toggle').click();
    await expect(page.locator('#own-copy-files')).toHaveCount(0);
    await expect(page.locator('#own-draft-status')).toContainText('Draft saved');
  } finally {
    await cleanup(root, app);
    if (network) await network.stop();
  }
});

test('binding waits for publication acceptance and respects later navigation', async ({ page }) => {
  const root = await temporary(),
    pending = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  let app;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await page.locator('#creation-body').fill('Content to publish');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    const editor = page.url(),
      submit = page.locator('#creation-password-submit');
    await page.route('**/api/publishing', async (route) => {
      if (route.request().postDataJSON().action !== 'publish') return route.fallback();
      pending.resolve();
      await finish.promise;
      await route.fulfill({ json: { operation: 11 } });
    });
    await page.locator('#creation-submit').click();
    await page.locator('#creation-password').fill('creation browser password');
    await page.locator('#creation-confirm').fill('creation browser password');
    await submit.click();
    await pending.promise;
    const list = await page.waitForResponse(
      (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'list',
    );
    await list.finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(page.url()).toBe(editor);
    const library = app.url + '/#/library';
    await page.goto(library);
    await expect(page.locator('#creation-password-dialog')).toBeHidden();
    finish.resolve();
    await expect(submit).toBeEnabled();
    expect(page.url()).toBe(library);
  } finally {
    finish.resolve();
    await cleanup(root, app);
  }
});

for (const removed of [false, true]) {
  const suffix = removed ? ' after remote draft deletion' : '';
  test(
    'publication rejected after binding keeps the error until the bound post is opened' + suffix,
    async ({ page }) => {
      const root = await temporary();
      let app;
      try {
        app = await startApp(root);
        await page.goto(app.url);
        await page.locator('#post-add').click();
        await page.locator('#creation-body').fill('Content to publish');
        await expect(page.locator('#creation-status')).toHaveText('Draft saved');
        const editor = page.url(),
          dialog = page.locator('#creation-password-dialog'),
          submit = page.locator('#creation-password-submit'),
          error = page.locator('#creation-password-error');
        await page.route('**/api/publishing', async (route) => {
          const { action, id } = route.request().postDataJSON();
          if (action !== 'publish') return route.fallback();
          const { revision, draft } = await app.api('/api/publishing', { action: 'get_post', id });
          draft.pages[0].body = 'Saved in the other tab';
          await app.api('/api/publishing', { action: 'save_draft', id, revision, draft });
          await route.continue();
        });
        await page.locator('#creation-submit').click();
        await page.locator('#creation-password').fill('creation browser password');
        await page.locator('#creation-confirm').fill('creation browser password');
        await submit.click();
        await expect(error).toContainText('Draft changed');
        if (removed) {
          const id = new URL(editor).hash.split('/')[2];
          const { revision, result } = await app.api('/api/creation', { action: 'get_draft', id });
          expect(result).toBeTruthy();
          await app.api('/api/creation', { action: 'delete_draft', id, revision });
        }
        const list = await page.waitForResponse(
          (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'list',
        );
        await list.finished();
        await page.evaluate(() => new Promise(requestAnimationFrame));
        expect(page.url()).toBe(editor);
        await expect(error).toBeVisible();
        await expect(submit).toBeDisabled();
        await dialog.locator('[data-close]').click();
        await expect(page.locator('#own-body')).toHaveValue('Saved in the other tab');
        await page.locator('#own-publish').click();
        await expect(page.locator('#own-publish-submit')).toBeEnabled();
      } finally {
        await cleanup(root, app);
      }
    },
  );
}

test('an OK press survives saving the displayed draft but not its replacement', async ({
  page,
}) => {
  const root = await temporary(),
    save = await holdCreationResponse(page, 'save_draft');
  let app;
  try {
    app = await startApp(join(root, 'app'));
    await page.goto(app.url);
    await page.locator('#post-add').click();
    const title = page.locator('#creation-title'),
      button = page.locator('#creation-submit'),
      dialog = page.locator('#creation-password-dialog');
    await expect(title).toHaveValue('Untitled');
    await title.fill('Already visible');
    await save.started;
    await button.hover();
    await page.mouse.down();
    save.release();
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    await page.mouse.up();
    await expect(dialog).toBeVisible();
    await dialog.locator('[data-close]').click();
    await expect(dialog).toBeHidden();

    const id = new URL(page.url()).hash.split('/')[2],
      { revision, draft } = await app.api('/api/creation', { action: 'get_draft', id });
    const changeDuringPress = async (change: () => Promise<void>) => {
      await button.hover();
      await page.mouse.down();
      await change();
      await button.hover();
      await page.mouse.up();
      await page.waitForResponse(
        (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'list',
      );
      await expect(dialog).toBeHidden();
    };
    await changeDuringPress(async () => {
      draft.pages[0].title = 'Another revision';
      await app.api('/api/creation', {
        action: 'save_draft',
        id,
        revision,
        post: true,
        copy_files: true,
        draft,
      });
      await expect(title).toHaveValue('Another revision');
    });
    await changeDuringPress(async () => {
      await title.fill('Edited locally');
      await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    });
    await button.click();
    await expect(dialog).toBeVisible();
  } finally {
    save.release();
    await cleanup(root, app);
  }
});

test('a Cancel press cannot abort the next import in the same editor', async ({ page }) => {
  const root = await temporary();
  let app;
  const uploads = [0, 1].map(() => ({
    ready: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  }));
  try {
    app = await startApp(join(root, 'app'));
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await expect(page.locator('#creation-title')).toHaveValue('Untitled');
    const files = page.locator('#creation-add-files-files'),
      button = page.locator('#creation-submit'),
      entries = page.locator('#creation-entries');
    let next = 0;
    await page.route('**/api/file-imports/*/0', async (route) => {
      const upload = uploads[next++];
      upload.ready.resolve();
      await upload.release.promise;
      await route.continue();
    });
    const add = async (i: number) => {
      await files.setInputFiles({
        name: `part${i}.txt`,
        mimeType: 'text/plain',
        buffer: Buffer.from('data ' + i),
      });
      await uploads[i].ready.promise;
      await expect(button).toHaveAttribute('aria-label', 'Cancel');
    };
    await add(0);
    await button.hover();
    await page.mouse.down();
    uploads[0].release.resolve();
    await expect(entries).toContainText('part0.txt');
    await expect(page.locator('#creation-title')).toBeEnabled();
    await add(1);
    await button.hover();
    await page.mouse.up();
    uploads[1].release.resolve();
    await expect(entries).toContainText('part1.txt');
  } finally {
    for (const upload of uploads) upload.release.resolve();
    await cleanup(root, app);
  }
});

for (const notice of ['poll', 'pending save', 'late poll', 'unchanged poll'])
  test(
    'OK applies to the preparation known at the start of the press, ' + notice,
    async ({ page }) => {
      const root = await temporary();
      let app;
      const saved = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>(),
        polled = Promise.withResolvers<void>(),
        finishPoll = Promise.withResolvers<void>();
      try {
        app = await startApp(join(root, 'app'));
        await page.goto(app.url);
        await page.locator('#post-add').click();
        await expect(page.locator('#creation-title')).toHaveValue('Untitled');
        await page.locator('#creation-regular').check();
        const button = page.locator('#creation-submit');
        await expect(button).toBeEnabled();
        let attempts = 0,
          canceled = false;
        await page.route('**/api/creation', async (route) => {
          const { action } = route.request().postDataJSON();
          if (action === 'create_torrent') {
            attempts++;
            return route.fulfill({ status: 409, json: { error: 'Attempt recorded' } });
          }
          if (action === 'save_draft') {
            const data = await (await route.fetch()).json();
            if (notice === 'pending save') data.operation++;
            saved.resolve();
            await release.promise;
            return route.fulfill({ json: data });
          }
          if (action !== 'list' || !canceled) return route.continue();
          const list = await (await route.fetch()).json();
          // A preparation can start and stop between two polls of the same revision.
          if (notice !== 'unchanged poll')
            for (const draft of list.drafts) {
              draft.operation++;
              draft.error = 'Preparation canceled';
            }
          if (notice !== 'poll') {
            canceled = false;
            polled.resolve();
            await finishPoll.promise;
          }
          await route.fulfill({ json: list });
        });
        if (notice === 'poll') {
          await button.hover();
          await page.mouse.down();
          canceled = true;
          await expect(page.locator('#creation-error')).toContainText('Preparation canceled');
          await button.hover();
          await page.mouse.up();
        } else {
          await page.locator('#creation-title').fill('Saving');
          await saved.promise;
          if (notice === 'pending save') {
            await button.click();
            await expect(button).toBeDisabled();
            release.resolve();
            await expect(button).toBeEnabled();
          } else {
            await button.hover();
            await page.mouse.down();
            canceled = true;
            await polled.promise;
            release.resolve();
            await expect(page.locator('#creation-status')).toHaveText('Draft saved');
            // Polls run one at a time. The next request confirms the late reply was handled.
            const next = page.waitForRequest(
              (r) => r.url().endsWith('/api/creation') && r.postDataJSON().action === 'list',
            );
            finishPoll.resolve();
            await next;
            await button.hover();
            await page.mouse.up();
          }
        }
        await page.waitForResponse(
          (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'list',
        );
        if (notice !== 'unchanged poll') {
          expect(attempts).toBe(0);
          await button.click();
        }
        await expect.poll(() => attempts).toBe(1);
      } finally {
        finishPoll.resolve();
        release.resolve();
        await cleanupRoutes(page, root, app);
      }
    },
  );

test('a later poll confirming the attempt seen through My profile keeps a fresh OK press', async ({
  page,
}) => {
  const root = await temporary();
  let app, poll, save;
  try {
    app = await startApp(join(root, 'app'));
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await expect(page.locator('#creation-title')).toHaveValue('Untitled');
    poll = await holdCreationResponse(page, 'list');
    await poll.started;
    save = await holdCreationResponse(page, 'save_draft');
    await page.locator('#creation-regular').check();
    await save.started;
    let attempts = 0;
    await page.route('**/api/creation', async (route) => {
      const { action } = route.request().postDataJSON();
      if (action === 'create_torrent') {
        attempts++;
        return route.fulfill({ status: 409, json: { error: 'Attempt recorded' } });
      }
      if (action !== 'list') return route.continue();
      const list = await (await route.fetch()).json();
      for (const draft of list.drafts) {
        draft.operation++;
        draft.error = 'Preparation canceled';
      }
      await route.fulfill({ json: list });
    });
    // The profile lookup gets a newer summary than the outstanding type change.
    await page.locator('#my-profile-open').click();
    await expect(page.locator('#my-profile-create')).toBeVisible();
    await page.locator('#my-profile-dialog [data-close]').click();
    save.release();
    const button = page.locator('#creation-submit');
    await expect(button).toBeEnabled();
    await button.hover();
    await page.mouse.down();
    poll.release();
    await expect(page.locator('#creation-error')).toContainText('Preparation canceled');
    await button.hover();
    await page.mouse.up();
    await expect.poll(() => attempts).toBe(1);
  } finally {
    poll?.release();
    save?.release();
    await cleanupRoutes(page, root, app);
  }
});

test('publish confirmation belongs to the displayed draft and revision', async ({ page }) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    const title = page.locator('#creation-title'),
      dialog = page.locator('#creation-password-dialog'),
      password = page.locator('#creation-password'),
      confirm = page.locator('#creation-confirm');
    for (const name of ['First', 'Second']) {
      await page.locator('#post-add').click();
      await expect(title).toHaveValue('Untitled');
      await title.fill(name);
      await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    }
    const prompt = async () => {
      await page.locator('#creation-submit').click();
      await expect(dialog).toBeVisible();
      await password.fill('fixture password');
      await confirm.fill('fixture password');
    };
    const closed = async () => {
      await expect(dialog).toBeHidden();
      await expect(password).toHaveValue('');
      await expect(confirm).toHaveValue('');
    };
    await prompt();
    await page.goBack();
    await expect(title).toHaveValue('First');
    await closed();
    await prompt();
    const id = new URL(page.url()).hash.split('/')[2];
    const d = await app.api('/api/creation', { action: 'get_draft', id });
    d.draft.pages[0].title = 'Later revision';
    await app.api('/api/creation', {
      action: 'save_draft',
      id,
      revision: d.revision,
      post: true,
      copy_files: true,
      draft: d.draft,
    });
    await expect(title).toHaveValue('Later revision');
    await closed();
    await prompt();
    await page.goto(app.url + '/#/library');
    await closed();
    expect((await app.api()).publishing.has_key).toBe(false);
  } finally {
    await cleanup(root, app);
  }
});

test('background draft refresh preserves Publish between pointerdown and pointerup', async ({
  page,
}) => {
  const root = await temporary();
  let app: any, release: (() => void) | undefined;
  try {
    app = await startApp(join(root, 'app'));
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await page.locator('#creation-title').fill('Stable Publish');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    let hold = true,
      ready: () => void;
    const waiting = new Promise<void>((resolve) => (ready = resolve));
    await page.route('**/api/creation', async (route) => {
      if (route.request().postDataJSON().action !== 'list' || !hold) {
        await route.continue();
        return;
      }
      hold = false;
      const response = await route.fetch();
      await new Promise<void>((resolve) => {
        release = resolve;
        ready();
      });
      await route.fulfill({ response });
    });
    await waiting;
    const button = page.locator('#creation-submit'),
      box = await button.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    const response = page.waitForResponse(
      (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'list',
    );
    release!();
    await response;
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await page.mouse.up();
    await expect(page.locator('#creation-password-dialog')).toBeVisible();
  } finally {
    release?.();
    await cleanup(root, app);
  }
});

test('a Cancel press cannot publish after an operation finishes during the press', async ({
  page,
}) => {
  const root = await temporary();
  let app: any;
  try {
    app = await startApp(join(root, 'app'));
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await expect(page.locator('#creation-view')).toBeVisible();
    let working = true;
    const calls: string[] = [];
    await page.route('**/api/creation', async (route) => {
      const c = route.request().postDataJSON();
      calls.push(c.action);
      if (c.action === 'list') {
        const r = await route.fetch(),
          v = await r.json();
        for (const d of v.drafts) {
          d.phase = working ? 'Hashing' : 'Draft';
          d.operation = 7;
        }
        await route.fulfill({ json: v });
      } else if (c.action === 'cancel') await route.fulfill({ json: { ok: true } });
      else await route.continue();
    });
    const button = page.locator('#creation-submit');
    await expect(button).toHaveAttribute('aria-label', 'Cancel');
    const box = await button.boundingBox();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    working = false;
    await expect(button).toHaveAttribute('aria-label', 'OK');
    await page.mouse.up();
    const dialog = page.locator('#creation-password-dialog');
    await expect(dialog).not.toBeVisible();
    // Space activates a focused button on keyup, after a possible refresh.
    working = true;
    await expect(button).toHaveAttribute('aria-label', 'Cancel');
    await button.focus();
    await page.keyboard.down('Space');
    working = false;
    await expect(button).toHaveAttribute('aria-label', 'OK');
    await page.keyboard.up('Space');
    await expect(dialog).not.toBeVisible();

    // Holding Enter to cancel must not submit when the button changes.
    working = true;
    await expect(button).toHaveAttribute('aria-label', 'Cancel');
    await button.focus();
    await page.keyboard.down('Enter');
    await expect.poll(() => calls.filter((action) => action === 'cancel')).toHaveLength(1);
    working = false;
    await expect(button).toHaveAttribute('aria-label', 'OK');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect(dialog).not.toBeVisible();

    // Releasing elsewhere cancels the mouse gesture. The next Enter is new.
    working = true;
    await expect(button).toHaveAttribute('aria-label', 'Cancel');
    await button.hover();
    await page.mouse.down();
    await page.mouse.move(4, 4);
    await page.mouse.up();
    working = false;
    await expect(button).toHaveAttribute('aria-label', 'OK');
    await expect(dialog).not.toBeVisible();
    await button.press('Enter');
    await expect(dialog).toBeVisible();
    expect(calls).not.toContain('create_torrent');
    expect(calls).not.toContain('bind_post');
  } finally {
    await cleanupRoutes(page, root, app);
  }
});

test('native Folder selection retains nested metainfo originals and rejects invalid type changes', async ({
  page,
}) => {
  const root = await temporary();
  let app: any;
  try {
    const folder = join(root, 'bundle');
    await mkdir(join(folder, 'nested'), { recursive: true });
    const bytes = Buffer.from('abc'),
      meta = Buffer.from(
        bencode.encode({
          info: {
            name: 'payload.txt',
            length: 3,
            'piece length': 16384,
            pieces: createHash('sha1').update(bytes).digest(),
          },
        }),
      );
    await writeFile(join(folder, 'nested', 'VALID.TORRENT'), meta);
    await writeFile(join(folder, 'note.txt'), bytes);
    app = await startApp(join(root, 'app'));
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await page.locator('#creation-add-files').click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: 'Folder…', exact: true }).click();
    const picker = await chooser;
    expect(await picker.element().getAttribute('id')).toBe('creation-add-files-folder');
    await Promise.all([
      picker.setFiles(folder),
      (async () => {
        await expect(page.locator('#creation-entries')).toContainText('VALID.TORRENT');
        await expect(page.locator('#creation-status')).toHaveText('Draft saved');
        await page.reload();
      })(),
    ]);
    await expect(page.locator('#creation-entries')).toContainText('VALID.TORRENT');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    const id = new URL(page.url()).hash.split('/')[2],
      get = () => app.api('/api/creation', { action: 'get_draft', id });
    let d = await get();
    const torrent = d.draft.pages[0].entries.find((e: any) => e.kind === 'stored_torrent');
    expect(torrent).toBeDefined();
    expect(torrent.original.path).toEqual(['bundle', 'nested', 'VALID.TORRENT']);
    expect(torrent.original.source).toBe(
      'sources/' + createHash('sha256').update(meta).digest('hex'),
    );
    const draftDir = join(root, 'app/state/posts/drafts', id);
    expect(await readFile(managedPath(draftDir, torrent.original.source))).toEqual(meta);
    await page.locator('#creation-regular').check();
    await expect(page.locator('#creation-add-files')).toBeEnabled();
    await page.locator('#creation-add-files-files').setInputFiles({
      name: 'bad.torrent',
      mimeType: 'application/x-bittorrent',
      buffer: Buffer.from('bad'),
    });
    await expect(page.locator('#creation-entries')).toContainText('bad.torrent');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    d = await get();
    await page.locator('#creation-post').click();
    await expect(page.locator('#creation-error')).toContainText('Invalid .torrent');
    await expect(page.locator('#creation-regular')).toBeChecked();
    expect(await get()).toEqual(d);
  } finally {
    await cleanup(root, app);
  }
});

test('file selection locks the draft before its pending save finishes', async ({ page }) => {
  const root = await temporary(),
    save = await holdCreationResponse(page, 'save_draft');
  let app;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    await page.locator('#post-add').click();
    const body = page.locator('#creation-body');
    await body.fill('Before import');
    await page.locator('#creation-add-files-files').setInputFiles({
      name: 'file.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('file'),
    });
    await save.started;
    await expect(body).toBeDisabled();
    await expect(page.locator('#creation-submit')).toBeDisabled();
    save.release();
    await expect(page.locator('#creation-entries')).toContainText('file.txt');
    await expect(body).toBeEnabled();
    await page.reload();
    await expect(body).toHaveValue('Before import');
    await expect(page.locator('#creation-entries')).toContainText('file.txt');
  } finally {
    save.release();
    await cleanup(root, app);
  }
});

test('file import completes on its original draft after internal navigation', async ({ page }) => {
  const root = await temporary();
  let app: any, release: (() => void) | undefined;
  try {
    app = await startApp(join(root, 'app'));
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await expect(page.locator('#creation-view')).toBeVisible();
    const original = new URL(page.url()).hash.split('/')[2];
    let ready: () => void;
    const waiting = new Promise<void>((resolve) => (ready = resolve));
    await page.route('**/api/file-imports/*/0', async (route) => {
      await new Promise<void>((resolve) => {
        release = resolve;
        ready();
      });
      await route.continue();
    });
    await page.locator('#creation-add-files-files').setInputFiles({
      name: 'background.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('background'),
    });
    await waiting;
    await expect(page.locator('#creation-submit')).toHaveAttribute('aria-label', 'Cancel');
    await page.locator('#post-add').click();
    await expect.poll(() => new URL(page.url()).hash.split('/')[2]).not.toBe(original);
    const newer = new URL(page.url()).hash.split('/')[2];
    release!();
    await expect
      .poll(
        async () =>
          (await app.api('/api/creation', { action: 'get_draft', id: original })).draft.pages[0]
            .entries.length,
      )
      .toBe(1);
    expect(
      (await app.api('/api/creation', { action: 'get_draft', id: newer })).draft.pages[0].entries,
    ).toEqual([]);
    await expect(page.locator('#creation-entries')).toContainText('No items');
  } finally {
    release?.();
    await cleanup(root, app);
  }
});

async function holdFileUpload(page: Page) {
  const part = '**/api/file-imports/*/0',
    resume = Promise.withResolvers<void>();
  await page.route(part, async (route) => {
    await resume.promise;
    await route.continue();
  });
  try {
    await Promise.all([
      page.waitForRequest(part),
      page.locator('#creation-add-files-files').setInputFiles({
        name: 'background.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('file'),
      }),
    ]);
    return { release: resume.resolve };
  } catch (error) {
    resume.resolve();
    throw error;
  }
}

test('reopened drafts keep independent file imports', async ({ page }) => {
  const root = await temporary();
  let app, upload: Awaited<ReturnType<typeof holdFileUpload>> | undefined;
  try {
    app = await startApp(root);
    const api = (command: object) => app.api('/api/creation', command);
    const create = async (title: string) => {
      const { id, draft, revision, post, copy_files } = await api({ action: 'create_draft' });
      draft.pages[0].title = title;
      await api({ action: 'save_draft', id, revision, post, copy_files, draft });
      return id;
    };
    const first = await create('First draft'),
      second = await create('Second draft');
    await app.stop();
    app = await startApp(root);
    const entries = async (id: string) =>
      (await api({ action: 'get_draft', id })).draft.pages[0].entries;
    await page.goto(app.url + '/#/create/' + first);
    const title = page.locator('#creation-title');
    await expect(title).toHaveValue('First draft');
    upload = await holdFileUpload(page);
    await expect(page.locator('#creation-status')).toContainText('Importing');
    await page.evaluate((id) => (location.hash = '#/create/' + id), second);
    await expect(title).toHaveValue('Second draft');
    await expect(title).toBeEnabled();
    await expect(page.locator('#creation-submit')).not.toHaveAttribute('aria-label', 'Cancel');
    upload.release();
    await expect.poll(() => entries(first)).toHaveLength(1);
    expect(await entries(second)).toEqual([]);
  } finally {
    upload?.release();
    await cleanup(root, app);
  }
});

test('a late refresh during file import keeps the uploaded files and revision', async ({
  page,
}) => {
  const root = await temporary();
  let app, change, refresh, poll, upload;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    await page.locator('#post-add').click();
    const title = page.locator('#creation-title');
    await expect(title).toHaveValue('Untitled');
    change = await holdCreationResponse(page, 'save_draft');
    refresh = await holdCreationResponse(page, 'get_draft');
    await page.locator('#creation-regular').check();
    await change.started;
    await refresh.started;
    change.release();
    await expect(title).toBeEnabled();
    upload = await holdFileUpload(page);
    poll = await holdCreationResponse(page, 'list');
    const late = page.waitForResponse(
      (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'get_draft',
    );
    refresh.release();
    await (await late).finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    upload.release();
    await expect(title).toBeEnabled();
    await expect(page.locator('#creation-entries')).toContainText('background.txt');
    await title.fill('After import');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    const id = new URL(page.url()).hash.split('/')[2];
    const { draft } = await app.api('/api/creation', { action: 'get_draft', id });
    expect(draft.pages[0].title).toBe('After import');
    expect(draft.pages[0].entries).toHaveLength(1);
  } finally {
    change?.release();
    refresh?.release();
    upload?.release();
    poll?.release();
    await cleanupRoutes(page, root, app);
  }
});

test('returning during an import uses the committed revision before the next poll', async ({
  page,
}) => {
  const root = await temporary();
  let app, poll, upload;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    const add = page.locator('#post-add'),
      title = page.locator('#creation-title'),
      body = page.locator('#creation-body'),
      saved = page.locator('#creation-status');
    await add.click();
    await title.fill('Original');
    await expect(saved).toHaveText('Draft saved');
    const original = page.url();
    upload = await holdFileUpload(page);
    await add.click();
    await expect(title).toHaveValue('Untitled');
    await page.goto(original);
    await expect(title).toHaveValue('Original');
    await expect(page.locator('#creation-submit')).toHaveAttribute('aria-label', 'Cancel');
    poll = await holdCreationResponse(page, 'list');
    upload.release();
    await expect(body).toBeEnabled();
    await expect(page.locator('#creation-entries')).toContainText('background.txt');
    await body.fill('After import');
    await expect(saved).toHaveText('Draft saved');
    const id = new URL(original).hash.split('/')[2];
    const { draft } = await app.api('/api/creation', { action: 'get_draft', id });
    expect(draft.pages[0].body).toBe('After import');
    expect(draft.pages[0].entries).toHaveLength(1);
  } finally {
    upload?.release();
    poll?.release();
    await cleanupRoutes(page, root, app);
  }
});

test('the primary Cancel aborts a file import and preserves the previous draft', async ({
  page,
}) => {
  const root = await temporary();
  let app: any, release: (() => void) | undefined;
  try {
    app = await startApp(join(root, 'app'));
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await expect(page.locator('#creation-view')).toBeVisible();
    const id = new URL(page.url()).hash.split('/')[2],
      before = await app.api('/api/creation', { action: 'get_draft', id });
    let ready: () => void;
    const waiting = new Promise<void>((resolve) => (ready = resolve));
    await page.route('**/api/file-imports/*/0', async (route) => {
      await new Promise<void>((resolve) => {
        release = resolve;
        ready();
      });
      try {
        await route.continue();
      } catch {}
    });
    await page
      .locator('#creation-add-files-files')
      .setInputFiles({ name: 'cancel.txt', mimeType: 'text/plain', buffer: Buffer.from('cancel') });
    await waiting;
    await expect(page.locator('#creation-submit')).toHaveAttribute('aria-label', 'Cancel');
    await page.locator('#creation-submit').click();
    await expect(page.locator('#creation-submit')).toHaveAttribute('aria-label', 'OK');
    release!();
    await expect(page.locator('#creation-entries')).toContainText('No items');
    expect(await app.api('/api/creation', { action: 'get_draft', id })).toEqual(before);
  } finally {
    release?.();
    await cleanup(root, app);
  }
});

test('background draft polling stops at the unload boundary and resumes in the new document', async ({
  page,
}) => {
  const root = await temporary();
  let app: any;
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window),
      interval = window.setInterval.bind(window);
    let leaving = false;
    window.fetch = (input, init) => {
      if (leaving && String(input).includes('api/creation'))
        sessionStorage.setItem(
          'draftPollAfterUnload',
          String(Number(sessionStorage.getItem('draftPollAfterUnload') || 0) + 1),
        );
      return originalFetch(input, init);
    };
    window.setInterval = ((handler: any, delay?: number, ...args: any[]) => {
      // Run the real background callback at the lifecycle boundary, rather
      // than relying on a 1500ms interval randomly coinciding with reload.
      if (delay === 1500 && typeof handler === 'function')
        window.addEventListener('beforeunload', () => {
          leaving = true;
          queueMicrotask(() => handler(...args));
        });
      return interval(handler, delay, ...args);
    }) as typeof window.setInterval;
  });
  try {
    app = await startApp(root);
    const first = page.waitForResponse(
      (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON()?.action === 'list',
    );
    await page.goto(app.url);
    await (await first).finished();
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
    const next = page.waitForResponse(
      (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON()?.action === 'list',
    );
    await page.reload();
    await (await next).finished();
    await expect(page.locator('#open-button')).toBeEnabled();
    expect(
      await page.evaluate(() => Number(sessionStorage.getItem('draftPollAfterUnload') || 0)),
    ).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await cleanup(root, app);
  }
});
