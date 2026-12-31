// UI state transitions use the same SSE contract with controlled server responses.
import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { temporary, startApp, wait, cleanup } from './helpers.mjs';
test('publication presentation, shared actions, dates, tabs and disconnect at 320px', async ({
  page,
  context,
}, info) => {
  const root = await temporary();
  let app: any;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'controlled publication password';
    const pub = (body: any) => app.api('/api/publishing', body);
    await pub({ action: 'create_key', password, confirmation: password });
    const { id } = await pub({ action: 'create_post', title: 'Status test' });
    await pub({
      action: 'save_draft',
      id,
      revision: 1,
      draft: {
        root: 1,
        pages: [
          {
            id: 1,
            title: 'Status test',
            body: 'This snapshot is published.',
            entries: [{ kind: 'page', page: 2 }],
          },
          { id: 2, title: 'Nested', body: 'Nested content', entries: [] },
        ],
      },
    });
    let state: any = await wait(async () => {
      const s = await app.api();
      return s.publishing.posts.some((p) => p.id === id) && s;
    }, 'controlled post snapshot');
    const own = () => state.publishing.posts.find((p: any) => p.id === id);
    const instance = own().instance;
    expect(instance).toMatch(/\S/);
    let dates: any = {},
      differs = false,
      operation = 40;
    const calls: any[] = [];
    const retrySent = Promise.withResolvers<void>(),
      releaseRetry = Promise.withResolvers<void>();
    await context.addInitScript(() => {
      (window as any).testSources = [];
      (window as any).EventSource = class extends EventTarget {
        onerror: any;
        constructor() {
          super();
          (window as any).testSources.push(this);
        }
        close() {}
      };
    });
    await context.route('**/api/snapshot', (r) => r.fulfill({ json: state }));
    await context.route('**/api/publishing', async (r) => {
      const body = r.request().postDataJSON();
      calls.push(body);
      if (body.action === 'get_post') {
        const result = await r.fetch(),
          value = await result.json();
        await r.fulfill({ json: { ...value, published_dates: dates, draft_differs: differs } });
      } else if (body.action === 'publish') {
        Object.assign(own(), {
          state: 'Publication pending',
          phase: 'Retrying',
          operation: ++operation,
          pending_revision: own().revision,
          pending_sequence: own().published_sequence === null ? '0' : '1',
          next_retry_at: 1794009600,
          error: 'DHT: NoAcknowledgements',
        });
        await r.fulfill({ json: { operation } });
      } else if (body.action === 'retry_publication') {
        retrySent.resolve();
        await releaseRetry.promise;
        const error =
          body.operation === own().operation ? 'Publication already running' : 'Superseded retry';
        await r.fulfill({ status: 409, json: { error } });
      } else if (body.action === 'cancel_publication') await r.fulfill({ json: {} });
      else {
        const result = await r.fetch(),
          value = await result.json();
        if (body.action === 'save_draft') own().revision = value.revision;
        await r.fulfill({ response: result, json: value });
      }
    });
    async function emit() {
      for (const tab of context.pages())
        if (tab.url().startsWith(app.url))
          await tab.evaluate((s) => {
            for (const source of (window as any).testSources || [])
              source.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(s) }));
          }, state);
    }
    await page.goto(app.url + '/#/own/' + id);
    await expect(page.locator('#own-body')).toHaveValue('This snapshot is published.');
    const remove = page.getByRole('button', { name: 'Remove Nested' }),
      first = page.getByRole('button', { name: 'Move Nested up' });
    await expect(remove).toBeEnabled();
    await page.locator('#own-add-files').click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: 'Files…', exact: true }).click();
    const picker = await chooser;
    const imports: string[] = [];
    page.on('request', (req) => {
      if (req.url().endsWith('/api/file-imports')) imports.push(req.url());
    });
    await page.evaluate(() => {
      for (const source of (window as any).testSources) source.onerror?.();
    });
    await expect(page.locator('#own-title')).toBeDisabled();
    await expect(remove).toBeDisabled();
    await picker.setFiles({
      name: 'offline.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('abc'),
    });
    await emit();
    await expect(remove).toBeEnabled();
    await expect(first).toBeDisabled();
    expect(imports).toEqual([]);
    const light = page.locator('#own-indicator'),
      help = page.locator('#own-publication-help');
    await light.hover();
    await expect(help).toHaveText(/^(Draft|Unpublished changes)$/);
    await page.locator('#own-heading').click();
    await expect(help).toBeHidden();
    await light.click();
    await expect(help).toBeVisible();
    await page.locator('#own-heading').click();
    await expect(help).toBeHidden();
    await page.locator('#own-publish').click();
    await page.locator('#own-publish-password').fill(password);
    await page.locator('#own-publish-submit').click();
    await expect(page).toHaveURL(new RegExp('#/own/' + id + '/read/1$'));
    await expect(page.locator('#own-publish-password')).toHaveValue('');
    await emit();
    const pendingMetadata = page.locator('#own-preview .reader-dates');
    await expect(pendingMetadata.locator('.reader-publisher')).toBeVisible();
    await expect(pendingMetadata).not.toContainText('Created');
    await expect(pendingMetadata.locator('time')).toHaveCount(0);
    await expect(page.locator('#own-top-actions #own-publish')).toBeVisible();
    await expect(page.locator('#own-retry')).toBeVisible();
    await expect(page.locator('#own-publish')).toBeEnabled();
    await expect(light).toHaveAttribute('data-state', 'pending');
    await light.hover();
    for (const text of ['Retrying', 'Next retry:', 'Publishing Version 0', 'DHT'])
      await expect(help).toContainText(text);
    await expect(help).not.toContainText('Published Version');
    await expect(help).not.toContainText('draft revision');
    const second = await context.newPage();
    await second.goto(app.url + '/#/own/' + id);
    await expect(second.locator('#own-body')).toHaveValue('This snapshot is published.');
    await expect(second.locator('#own-publish')).toHaveAttribute('aria-label', 'Cancel');
    await expect(second.locator('#own-indicator')).toHaveAttribute('data-state', 'pending');
    await page.locator('#own-toggle').click();
    await expect(page.locator('#own-editor-actions #own-publish')).toBeVisible();
    await page.locator('#own-body').fill('Edits remain unpublished.');
    await expect(page.locator('#own-draft-status')).toContainText('Draft saved');
    await page.locator('#own-toggle').click();
    await expect(page.locator('#own-top-actions #own-retry')).toBeVisible();
    await expect(page.locator('#own-retry')).toHaveCount(1);
    const retry = page.locator('#own-retry');
    await retry.hover();
    await page.mouse.down();
    // Another tab starts a new operation on the same post during the press.
    own().operation = ++operation;
    await emit();
    await page.mouse.up();
    await expect(retry).toBeEnabled();
    const response = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/publishing') &&
        r.request().postDataJSON().action === 'retry_publication',
    );
    const cancel = page.locator('#own-publish');
    try {
      await retry.click();
      await retrySent.promise;
      expect(calls.filter((c) => c.action === 'retry_publication')).toEqual([
        { action: 'retry_publication', id, instance, operation },
      ]);
      await emit();
      expect(await retry.isDisabled()).toBe(true);
      expect(await cancel.isDisabled()).toBe(true);
      own().operation = ++operation;
      await emit();
      await expect(retry).toBeEnabled();
      await expect(cancel).toBeEnabled();
    } finally {
      releaseRetry.resolve();
    }
    await (await response).finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const alert = page.locator('#own-error');
    await expect(alert).toBeHidden();
    // A failure of the current operation still belongs in this view.
    await retry.click();
    await expect(alert).toContainText('Publication already running');
    expect(await retry.isEnabled()).toBe(true);
    expect(await cancel.isEnabled()).toBe(true);
    dates = { '1': { created_at: 1794009600, updated_at: 1794009600 } };
    differs = true;
    Object.assign(own(), {
      state: 'Published',
      phase: 'Published',
      error: '',
      operation: null,
      pending_sequence: null,
      published_sequence: '0',
      sequence: '0',
      published_revision: 2,
      next_retry_at: null,
    });
    await emit();
    await expect(light).toHaveAttribute('data-state', 'draft');
    await expect(second.locator('#own-indicator')).toHaveAttribute('data-state', 'draft');
    const datesTab = await context.newPage();
    const previous = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let reads = 0;
    await datesTab.route('**/api/publishing', async (route) => {
      if (route.request().postDataJSON().action !== 'get_post' || ++reads !== 2)
        return route.fallback();
      const response = await route.fetch();
      const old = {
        ...(await response.json()),
        published_dates: structuredClone(dates),
        draft_differs: differs,
      };
      previous.resolve();
      await release.promise;
      await route.fulfill({ json: old });
    });
    await datesTab.goto(app.url + '/#/own/' + id + '/read/1');
    await previous.promise;
    const row = datesTab.locator('#own-preview .reader-dates');
    await expect(row).toContainText('Last published version');
    await expect(row.locator('time')).toHaveCount(1);
    await expect(row).not.toContainText('Updated');
    await expect(row.locator(':scope > span[aria-hidden]')).toHaveCount(1);
    const initial = await row
      .locator('time')
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('datetime')));
    expect(initial).toEqual(['2026-11-07T00:00:00.000Z']);
    await datesTab.setViewportSize({ width: 320, height: 740 });
    await datesTab.screenshot({
      path: info.outputPath('last-published-320.png'),
      animations: 'disabled',
    });
    // A slow Edit response used to navigate back to the editor after Publish.
    let resumeEdit!: () => void;
    const gate = new Promise<void>((resolve) => {
      resumeEdit = resolve;
    });
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'prepare_post_edit') await gate;
      await route.continue();
    });
    const edit = page.waitForRequest(
      (r) => r.url().endsWith('/api/commands') && r.postDataJSON().type === 'prepare_post_edit',
    );
    try {
      await page.locator('#own-toggle').click();
      await edit;
      await emit();
      expect(await page.locator('#own-publish').isDisabled()).toBe(true);
    } finally {
      resumeEdit();
    }
    await page.locator('#own-editor-actions #own-publish').click();
    await page.locator('#own-publish-password').fill(password);
    await page.locator('#own-publish-submit').click();
    await expect(page).toHaveURL(new RegExp('#/own/' + id + '/read/1$'));
    await emit();
    await light.hover();
    await expect(help).toContainText('Publishing Version 1');
    await expect(help).toContainText('Published Version 0');
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await light.hover();
      await page.screenshot({
        path: info.outputPath(`versions-pending-${width}.png`),
        animations: 'disabled',
      });
      const b = await help.boundingBox();
      expect(b!.x).toBeGreaterThanOrEqual(0);
      expect(b!.x + b!.width).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    }
    expect(
      await row
        .locator('time')
        .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('datetime'))),
    ).toEqual(initial);
    await expect(row).toContainText('Last published version');
    await expect(row).not.toContainText('Updated');
    Object.assign(own(), {
      state: 'Published',
      phase: 'Published',
      error: '',
      operation: null,
      pending_sequence: null,
      published_sequence: '1',
      sequence: '1',
      published_revision: own().revision,
      next_retry_at: null,
    });
    dates['1'].updated_at = 1794009601;
    differs = false;
    await emit();
    await expect(light).toHaveAttribute('data-state', 'published');
    await light.hover();
    await expect(help).toContainText('Published Version 1');
    await expect(row.locator('time')).toHaveCount(2);
    const stale = datesTab.waitForResponse(
      (r) =>
        r.url().endsWith('/api/publishing') && r.request().postDataJSON().action === 'get_post',
    );
    release.resolve();
    await (await stale).finished();
    await datesTab.evaluate(() => new Promise(requestAnimationFrame));
    expect(await row.locator('time').count()).toBe(2);
    expect(await row.textContent()).not.toContain('Last published version');
    await datesTab.reload();
    await expect(row).not.toContainText('Last published version');
    await expect(row).toContainText('Updated');
    await expect(row.locator('time')).toHaveCount(2);
    expect(
      await row
        .locator('time')
        .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('datetime'))),
    ).toEqual(['2026-11-07T00:00:00.000Z', '2026-11-07T00:00:01.000Z']);
    await datesTab.close();
    Object.assign(own(), { state: 'Error', error: 'Incorrect password', sequence: '1' });
    await emit();
    await expect(light).toHaveAttribute('data-state', 'error');
    await light.hover();
    await expect(help).toContainText('Incorrect password');
    await expect(page.locator('#own-error')).toBeHidden();
    await expect(page.locator('#own-publish')).toBeEnabled();
    await expect(page.locator('#own-preview')).toBeVisible();
    expect((await app.api()).transfers).toHaveLength(0);
    Object.assign(own(), {
      state: 'Publication pending',
      phase: 'Retrying',
      error: '',
      operation: ++operation,
      pending_sequence: '2',
      sequence: '2',
      next_retry_at: 1794009600,
    });
    await emit();
    await page.goto(app.url + '/#/own/' + id + '/read/2');
    await expect(page.locator('#own-preview')).toContainText('Nested content');
    await expect(page.locator('#own-top-actions #own-publish')).toBeVisible();
    const canceled = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/publishing') &&
        r.request().postDataJSON().action === 'cancel_publication',
    );
    await cancel.click();
    await (await canceled).finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(await cancel.isDisabled()).toBe(true);
    expect(await retry.isDisabled()).toBe(true);
    expect(calls.filter((c) => c.action === 'cancel_publication')).toEqual([
      { action: 'cancel_publication', id, instance, operation },
    ]);
    Object.assign(own(), {
      state: 'Canceled',
      phase: 'Canceled',
      operation: null,
      pending_sequence: null,
      next_retry_at: null,
    });
    await emit();
    await light.hover();
    for (const text of ['Publication canceled', 'Signed Version 2', 'Published Version 1'])
      await expect(help).toContainText(text);
    await expect(light).toHaveAttribute('data-state', 'draft');
    await expect(page.locator('#own-retry')).toBeHidden();
    await expect(page.locator('#own-publish')).toHaveAttribute('aria-label', 'Publish');
    await expect(page.locator('#own-publish')).toBeEnabled();
    await expect(page.locator('#own-preview')).toContainText('Nested content');
    await expect(page.locator('#own-status')).toHaveCSS('position', 'absolute');
    Object.assign(own(), {
      state: 'Restored; publishing disabled',
      operation: null,
      restoration: { phase: 'Downloading post…', error: '', retry_at: 0, verified: 50, total: 100 },
    });
    await emit();
    await expect(light).toHaveAttribute('data-state', 'pending');
    await expect(light).toHaveAttribute('aria-label', 'Downloading post… · 50%');
    await expect(page.locator('#own-publish')).toBeDisabled();
    await page.screenshot({
      path: info.outputPath('restoration-pending.png'),
      fullPage: true,
      animations: 'disabled',
    });
    own().restoration.error = 'No space available';
    own().restoration.retry_at = 1794009600000;
    await emit();
    await expect(light).toHaveAttribute('data-state', 'error');
    await light.hover();
    await expect(help).toContainText('No space available');
    await expect(page.locator('#own-publish')).toBeDisabled();
    delete own().restoration;
    await emit();
    await expect(light).toHaveAttribute('data-state', 'draft');
    await expect(light).toHaveAttribute('aria-label', 'Restored; publishing disabled');
    await expect(page.locator('#own-publish')).toBeEnabled();
    await page.locator('#own-heading').click();
    await expect(help).toBeHidden();
    await page.evaluate(() => {
      for (const source of (window as any).testSources) source.onerror?.();
    });
    await expect(light).toHaveAttribute('aria-label', 'Server disconnected');
    await expect(light).toHaveAttribute('data-state', 'draft');
    await second.close();
  } finally {
    await cleanup(root, app);
  }
});

test('verified followed dates use the common reader without the own-draft warning', async ({
  page,
  context,
}) => {
  const root = await temporary();
  let app: any;
  try {
    app = await startApp(join(root, 'app'));
    const state = await app.api(),
      id = 'a'.repeat(40),
      hash = 'b'.repeat(40);
    const catalog = {
      id: hash,
      name: 'Verified catalog',
      total: 0,
      state: 'Ready',
      error: '',
      ready: true,
      previous: null,
      archive: null,
      foreign_post: null,
      count: 0,
      indexed: 0,
    };
    state.posts = [
      {
        id,
        name: 'Followed dates',
        local_name: 'Followed dates',
        magnet: 'magnet:?xs=urn:btpk:' + 'c'.repeat(64),
        mode: 'current_catalog',
        automatic_limit: null,
        sequence: '0',
        head: hash,
        available: hash,
        state: 'Ready',
        error: '',
        update_peers: 0,
        last_checked_ms: 0,
        catalogs: [catalog],
        mirror_status: '',
      },
    ];
    await context.addInitScript(() => {
      (window as any).EventSource = class extends EventTarget {
        close() {}
      };
    });
    await context.route('**/api/snapshot', (r) => r.fulfill({ json: state }));
    await context.route('**/api/commands', async (r) => {
      const body = r.request().postDataJSON();
      if (body.type === 'catalog_page')
        await r.fulfill({
          json: {
            catalog,
            entries: [],
            offset: 0,
            total: 0,
            created_at: 1794009600,
            updated_at: 1794009601,
          },
        });
      else if (body.type === 'read_catalog_body') await r.fulfill({ json: { body: null } });
      else if (body.type === 'mark_catalog_read') await r.fulfill({ json: {} });
      else await r.continue();
    });
    await page.goto(app.url + '/#/posts/' + id + '/' + hash);
    const row = page.locator('#post-reader .reader-dates');
    await expect(row.locator('time')).toHaveCount(2);
    await expect(row).not.toContainText('Last published version');
    expect(
      await row.locator('time').evaluateAll((n) => n.map((e) => e.getAttribute('datetime'))),
    ).toEqual(['2026-11-07T00:00:00.000Z', '2026-11-07T00:00:01.000Z']);
  } finally {
    await cleanup(root, app);
  }
});
