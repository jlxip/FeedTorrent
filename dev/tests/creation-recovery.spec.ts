import { controlNotifications } from './snapshot-fixture.js';
import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { temporary, startApp, cleanup } from './helpers.mjs';
import {
  cleanupRoutes,
  holdCreationResponse,
  duringList,
  draftBackup,
} from './creation-fixture.js';

for (const failure of [undefined, 'No reply'])
  test(
    'a late type change cannot enable an obsolete draft before its replacement loads ' +
      (failure ? 'after an error' : 'after success'),
    async ({ page }) => {
      const root = await temporary(),
        reading = Promise.withResolvers<void>(),
        deliver = Promise.withResolvers<void>();
      let app, list, save;
      try {
        app = await startApp(join(root, 'app'));
        const password = 'Temporary copy test password';
        await app.api('/api/publishing', {
          action: 'create_key',
          password,
          confirmation: password,
        });
        const api = (c: object) => app!.api('/api/creation', c);
        const { id, draft, revision } = await api({ action: 'create_draft' });
        const restore = await draftBackup(app, password);
        await page.goto(app.url + '/#/create/' + id);
        const title = page.locator('#creation-title');
        await expect(title).toHaveValue('Untitled');
        list = await holdCreationResponse(page, 'list');
        await list.started;
        save = await holdCreationResponse(page, 'save_draft', failure);
        await page.locator('#creation-regular').check();
        await save.started;
        const old = await api({ action: 'get_draft', id });
        expect(old.post).toBe(false);
        await api({ action: 'delete_draft', id, revision: old.revision, instance: old.instance });
        await restore();
        draft.pages[0].title = 'From backup';
        draft.pages[0].body = 'Recovered content';
        const restored = await api({
          action: 'save_draft',
          id,
          revision,
          post: true,
          copy_files: true,
          draft,
        });
        expect(restored.instance).not.toBe(old.instance);
        expect(restored.revision).toBe(old.revision);
        await page.route('**/api/creation', async (route) => {
          if (route.request().postDataJSON().action !== 'get_draft') return route.fallback();
          const response = await route.fetch();
          reading.resolve();
          await deliver.promise;
          return route.fulfill({ response });
        });
        list.release();
        await reading.promise;
        // A list has identified the replacement but the full editor has not loaded.
        const reply = page.waitForResponse(
          (r) =>
            r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'save_draft',
        );
        save.release();
        await (await reply).finished();
        await page.evaluate(() => new Promise(requestAnimationFrame));
        const staleEnabled = await title.isEnabled();
        deliver.resolve();
        await expect(title).toHaveValue('From backup');
        await expect(title).toBeEnabled();
        await expect(page.locator('#creation-body')).toHaveValue('Recovered content');
        await expect(page.locator('#creation-post')).toBeChecked();
        await expect(page.locator('#creation-error')).toBeEmpty();
        const current = await api({ action: 'get_draft', id });
        expect(current.instance).toBe(restored.instance);
        expect(current.draft.pages[0].body).toBe('Recovered content');
        expect(staleEnabled).toBe(false);
      } finally {
        deliver.resolve();
        save?.release();
        list?.release();
        await cleanupRoutes(page, root, app);
      }
    },
  );
test('restoring and editing a draft back to its original revision', async ({ page }) => {
  const root = await temporary();
  let app, list;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'Temporary backup test password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const api = (c: object) => app!.api('/api/creation', c);
    const { id, draft, revision } = await api({ action: 'create_draft' });
    const restore = await draftBackup(app, password);
    const save = (title: string) => {
      draft.pages[0].title = title;
      draft.pages[0].body = 'Body ' + title;
      return api({ action: 'save_draft', id, revision, post: true, copy_files: true, draft });
    };
    const saved = await save('First');
    await page.goto(app.url + '/#/create/' + id);
    const title = page.locator('#creation-title');
    await expect(title).toHaveValue('First');
    list = await holdCreationResponse(page, 'list');
    await list.started;
    await api({ action: 'delete_draft', id, revision: saved.revision });
    await restore();
    const another = await save('Second');
    expect(another.revision).toBe(saved.revision);
    list.release();
    await expect(page.locator('#creation-post-drafts a[href="#/create/' + id + '"]')).toContainText(
      'Second',
    );
    await expect(title).toHaveValue('Second');
    await expect(page.locator('#creation-body')).toHaveValue('Body Second');
  } finally {
    list?.release();
    await cleanup(root, app);
  }
});

for (const scenario of ['accepted', 'rejected'])
  test('a restored draft survives a publication that is ' + scenario, async ({ page }) => {
    const root = await temporary(),
      release = Promise.withResolvers<void>();
    let app;
    try {
      app = await startApp(join(root, 'app'));
      const password = 'creation backup password';
      await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
      await expect.poll(async () => (await app!.api()).publishing.has_key).toBe(true);
      const api = (c: object) => app!.api('/api/creation', c);
      const { id, draft, revision } = await api({ action: 'create_draft' });
      const save = (revision: number) =>
        api({ action: 'save_draft', id, revision, post: true, copy_files: true, draft });
      draft.pages[0].body = 'Content to publish';
      const saved = await save(revision);
      const restore = await draftBackup(app, password);
      const editor = app.url + '/#/create/' + id;
      await page.goto(editor);
      await page.route('**/api/publishing', async (route) => {
        if (route.request().postDataJSON().action !== 'publish') return route.continue();
        await release.promise;
        if (scenario === 'rejected')
          return route.fulfill({ status: 409, json: { error: 'Draft changed' } });
        return route.continue();
      });
      await page.locator('#creation-submit').click();
      await page.locator('#creation-password').fill(password);
      await Promise.all([
        page.waitForRequest(
          (r) => r.url().endsWith('/api/publishing') && r.postDataJSON().action === 'publish',
        ),
        page.locator('#creation-password-submit').click(),
      ]);
      const dialog = page.locator('#creation-password-dialog');
      if (scenario === 'accepted') {
        await page.goto(app.url + '/#/library');
        await expect(dialog).toBeHidden();
      }
      await restore();
      draft.pages[0].title = 'Another copy';
      draft.pages[0].body = 'Restored and edited';
      await save(saved.revision);
      const card = page.locator('#creation-post-drafts a[href="#/create/' + id + '"]');
      await expect(card).toContainText('Another copy');
      if (scenario === 'accepted') await card.click();
      const discarded = page.waitForResponse(
        (r) =>
          r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'delete_draft',
      );
      release.resolve();
      if (scenario === 'rejected') {
        await expect(page.locator('#creation-password-error')).toContainText('Draft changed');
        await page.waitForResponse(
          (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'list',
        );
        await expect(dialog).toBeVisible();
        await dialog.locator('[data-close]').click();
      }
      expect((await discarded).status()).toBe(400);
      if (scenario === 'accepted') {
        await expect(page.locator('#creation-body')).toBeEnabled();
        await expect(page.locator('#creation-body')).toHaveValue('Restored and edited');
        expect(page.url()).toBe(editor);
      } else await expect(page.locator('#own-body')).toHaveValue('Content to publish');
      expect((await api({ action: 'get_draft', id })).draft.pages[0].body).toBe(
        'Restored and edited',
      );
    } finally {
      release.resolve();
      await cleanupRoutes(page, root, app);
    }
  });

test('a Delete press cannot discard a replacement draft', async ({ page }) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const { id, draft, revision } = await app.api('/api/creation', { action: 'create_draft' });
    await page.goto(app.url + '/#/create/' + id);
    const button = page.locator('#creation-delete'),
      title = page.locator('#creation-title');
    await expect(title).toHaveValue('Untitled');
    await button.hover();
    await page.mouse.down();
    draft.pages[0].title = 'Saved in the other tab';
    await app.api('/api/creation', {
      action: 'save_draft',
      id,
      revision,
      post: true,
      copy_files: true,
      draft,
    });
    await expect(title).toHaveValue('Saved in the other tab');
    await button.hover();
    await page.mouse.up();
    await page.waitForResponse(
      (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'list',
    );
    const { drafts } = await app.api('/api/creation', { action: 'list' });
    expect(drafts.map((d: { id: string }) => d.id)).toContain(id);
    await button.click();
    await expect(page).toHaveURL(app.url + '/#/library');
  } finally {
    await cleanup(root, app);
  }
});

test('a Cancel press expires when a profile lookup sees the draft restored', async ({ page }) => {
  const root = await temporary(),
    ready = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let app, poll;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    await page.locator('#post-add').click();
    await expect(page.locator('#creation-title')).toHaveValue('Untitled');
    await page.locator('#creation-regular').check();
    const button = page.locator('#creation-submit');
    await expect(button).toBeEnabled();
    const actions: string[] = [];
    let restored = false;
    await page.route('**/api/creation', async (r) => {
      const { action } = r.request().postDataJSON();
      if (action === 'list') {
        const data = await (await r.fetch()).json();
        if (restored) {
          ready.resolve();
          await release.promise;
        } else for (const d of data.drafts) Object.assign(d, { operation: 1, phase: 'Preparing' });
        return r.fulfill({ json: data });
      }
      if (action === 'cancel' || action === 'create_torrent') actions.push(action);
      return r.continue();
    });
    await expect(button).toHaveAttribute('aria-label', 'Cancel');
    poll = await holdCreationResponse(page, 'list');
    await poll.started;
    restored = true;
    await page.locator('#my-profile-open').click();
    await ready.promise;
    await page.locator('#my-profile-dialog [data-close]').click();
    await button.hover();
    await page.mouse.down();
    release.resolve();
    await expect(button).toHaveAttribute('aria-label', 'OK');
    await expect(button).toBeEnabled();
    await button.hover();
    await page.mouse.up();
    const list = page.waitForResponse(
      (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'list',
    );
    poll.release();
    await (await list).finished();
    expect(actions).toEqual([]);
  } finally {
    poll?.release();
    release.resolve();
    await cleanupRoutes(page, root, app);
  }
});

for (const removal of ['local', 'remote', 'remote with a poll in flight'])
  test(
    'restoring a draft starts a new attempt counter after ' + removal + ' deletion',
    async ({ page }) => {
      const root = await temporary();
      let app;
      let poll: Awaited<ReturnType<typeof holdCreationResponse>> | undefined;
      let lookup: typeof poll;
      try {
        app = await startApp(join(root, 'app'));
        const password = 'creation backup password';
        await app.api('/api/publishing', {
          action: 'create_key',
          password,
          confirmation: password,
        });
        const api = (c: object) => app!.api('/api/creation', c);
        const { id, draft, revision } = await api({ action: 'create_draft' });
        draft.pages[0].title = 'Saved';
        const saved = await api({
          action: 'save_draft',
          id,
          revision,
          post: false,
          copy_files: true,
          draft,
        });
        const restore = await draftBackup(app, password);
        const get = () => api({ action: 'get_draft', id });
        const attempt = async () => {
          await api({ action: 'create_torrent', id, revision: saved.revision });
          await expect.poll(async () => (await get()).phase).toBe('Draft');
          expect((await get()).operation).toBe(1);
        };
        await attempt();
        const local = removal === 'local';
        const opened = local ? id : (await api({ action: 'create_draft' })).id;
        await page.goto(app.url + '/#/create/' + opened);
        const title = page.locator('#creation-title'),
          button = page.locator('#creation-submit');
        const card = page.locator('#creation-library a[href="#/create/' + id + '"]');
        await expect(title).toHaveValue(local ? 'Saved' : 'Untitled');
        await expect(card).toHaveCount(1);
        poll = await holdCreationResponse(page, 'list');
        await poll.started;
        if (local) {
          await page.locator('#creation-delete').click();
          await expect(page).toHaveURL(/#\/library$/);
        } else if (removal === 'remote') {
          // A profile lookup can outlive both its dialog and the draft it saw.
          lookup = await holdCreationResponse(page, 'list');
          await page.locator('#my-profile-open').click();
          await lookup.started;
          await page.locator('#my-profile-dialog [data-close]').click();
          await api({ action: 'delete_draft', id, revision: saved.revision });
          poll.release();
        } else {
          // The profile lookup can also be the first to observe deletion.
          await api({ action: 'delete_draft', id, revision: saved.revision });
          await page.locator('#my-profile-open').click();
          await expect(page.locator('#my-profile-create')).toBeVisible();
          await page.locator('#my-profile-dialog [data-close]').click();
        }
        if (local || lookup) await expect(card).toHaveCount(0);
        await restore();
        expect((await get()).operation).toBe(0);
        await page.evaluate((id) => {
          location.hash = '#/create/' + id;
        }, id);
        await expect(title).toBeVisible();
        await expect(title).toHaveValue('Saved');
        await expect(button).toBeEnabled();
        await expect(page.locator('#creation-error')).toBeEmpty();
        const list = () =>
          page.waitForResponse(
            (r) =>
              r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'list',
          );
        const stale = page.waitForResponse(
          async (r) =>
            r.url().endsWith('/api/creation') &&
            r.request().postDataJSON().action === 'list' &&
            (await r.json()).drafts.some(
              (d: { id: string; operation: number }) => d.id === id && d.operation === 1,
            ),
        );
        (lookup ?? poll).release();
        await (await stale).finished();
        await page.evaluate(() => new Promise(requestAnimationFrame));
        await list();
        await expect(page.locator('#creation-error')).toBeEmpty();
        let attempts = 0;
        page.on('request', (r) => {
          if (r.url().endsWith('/api/creation') && r.postDataJSON().action === 'create_torrent')
            attempts++;
        });
        await button.hover();
        await page.mouse.down();
        await attempt();
        await expect(page.locator('#creation-error')).toContainText('Add files before creating');
        await button.hover();
        await page.mouse.up();
        await list();
        expect(attempts).toBe(0);
        expect((await get()).operation).toBe(1);
        await button.click();
        await expect.poll(async () => (await get()).operation).toBe(2);
        expect(attempts).toBe(1);
      } finally {
        poll?.release();
        lookup?.release();
        await cleanup(root, app);
      }
    },
  );

for (const action of ['get_draft', 'create_draft']) {
  test(
    'a remote deletion during ' + action + ' does not redirect or reopen stale data',
    async ({ page }) => {
      const root = await temporary();
      let app, lookup, poll;
      try {
        app = await startApp(root);
        const api = (c: object) => app!.api('/api/creation', c);
        const first = await api({ action: 'create_draft' });
        const second = action === 'get_draft' ? await api({ action: 'create_draft' }) : null;
        await page.goto(app.url + '/#/create/' + first.id);
        const title = page.locator('#creation-title');
        const card = page.locator('#creation-post-drafts a[href="#/create/' + first.id + '"]');
        await expect(title).toBeEnabled();
        await expect(card).toHaveCount(1);
        if (second) {
          // Only the profile lookup can see the new version before the editor opens.
          poll = await holdCreationResponse(page, 'list');
          await poll.started;
        }
        lookup = await holdCreationResponse(page, action);
        if (second)
          await page.locator('#creation-post-drafts a[href="#/create/' + second.id + '"]').click();
        else await page.locator('#post-add').click();
        await lookup.started;
        await api({ action: 'delete_draft', id: first.id, revision: first.revision });
        const { drafts } = await api({ action: 'list' });
        expect(drafts).toHaveLength(1);
        const { id, revision, draft } =
          second ?? (await api({ action: 'get_draft', id: drafts[0].id }));
        draft.pages[0].title = 'Saved elsewhere';
        await api({ action: 'save_draft', id, revision, draft, post: true, copy_files: true });
        if (second) {
          await page.locator('#my-profile-open').click();
          await expect(page.locator('#my-profile-create')).toBeVisible();
          await page.locator('#my-profile-dialog [data-close]').click();
        } else {
          await expect(card).toHaveCount(0);
          await expect(
            page.locator('#creation-post-drafts a[href="#/create/' + id + '"]'),
          ).toContainText('Saved elsewhere');
          poll = await holdCreationResponse(page, 'list');
        }
        lookup.release();
        await expect(page).toHaveURL(app.url + '/#/create/' + drafts[0].id);
        await expect(title).toBeEnabled();
        await expect(title).toHaveValue('Saved elsewhere');
      } finally {
        lookup?.release();
        poll?.release();
        await cleanupRoutes(page, root, app);
      }
    },
  );
}

for (const bind of [false, true])
  test(
    'deletion never unlocks the replaced draft after ' + (bind ? 'binding' : 'deletion'),
    async ({ page }) => {
      const root = await temporary(),
        ready = Promise.withResolvers<void>(),
        finish = Promise.withResolvers<void>(),
        deliver = Promise.withResolvers<void>();
      let app;
      try {
        app = await startApp(join(root, 'app'));
        const password = 'Temporary backup test password';
        await app.api('/api/publishing', {
          action: 'create_key',
          password,
          confirmation: password,
        });
        const api = (c: object) => app!.api('/api/creation', c);
        const { id, draft } = await api({ action: 'create_draft' });
        draft.pages[0].title = 'First';
        draft.pages[0].body = 'Body of First';
        const { revision, instance } = await api({
          action: 'save_draft',
          id,
          revision: 1,
          post: true,
          copy_files: true,
          draft,
        });
        const restore = await draftBackup(app, password);
        await page.goto(app.url + '/#/create/' + id);
        await expect(page.locator('#creation-title')).toHaveValue('First');
        await page.route('**/api/creation', async (route) => {
          if (route.request().postDataJSON().action === 'delete_draft') {
            ready.resolve();
            await finish.promise;
          }
          await route.continue();
        });
        await page.locator('#creation-delete').click();
        await ready.promise;
        if (bind)
          await api({
            action: 'bind_post',
            id,
            revision,
            instance,
            password,
            confirmation: password,
          });
        else await api({ action: 'delete_draft', id, revision });
        await restore();
        await page.route('**/api/creation', async (route) => {
          if (route.request().postDataJSON().action !== 'get_draft') return route.fallback();
          const r = await route.fetch();
          await deliver.promise;
          await route.fulfill({ response: r });
        });
        const notice = await page.waitForResponse(
          async (r) =>
            r.url().endsWith('/api/creation') &&
            r.request().postDataJSON().action === 'list' &&
            (await r.json()).drafts.some(
              (d: { id: string; instance: string }) => d.id === id && d.instance !== instance,
            ),
        );
        await notice.finished();
        await page.evaluate(() => new Promise(requestAnimationFrame));
        await expect(page.locator('#creation-title')).toBeDisabled();
        const response = page.waitForResponse(
          (r) =>
            r.url().endsWith('/api/creation') &&
            r.request().postDataJSON().action === 'delete_draft',
        );
        finish.resolve();
        const answer = await response;
        await answer.finished();
        await page.evaluate(() => new Promise(requestAnimationFrame));
        const obsoleteEnabled = await page.locator('#creation-title').isEnabled();
        deliver.resolve();
        const status = answer.status();
        const live = (await api({ action: 'list' })).drafts.find(
          (d: { id: string }) => d.id === id,
        );
        if (live) {
          expect(live.instance).not.toBe(instance);
          expect(live.revision).toBe(revision);
          expect((await api({ action: 'get_draft', id })).draft.pages[0].body).toBe(
            'Body of First',
          );
        }
        expect(obsoleteEnabled).toBe(false);
        const beforeRestart = !!live;
        await page.unrouteAll({ behavior: 'wait' });
        await page.goto('about:blank');
        await app.stop();
        app = await startApp(join(root, 'app'));
        const afterRestart = (await api({ action: 'list' })).drafts.some(
          (d: { id: string }) => d.id === id,
        );
        expect({ status, beforeRestart, afterRestart }).toEqual({
          status: 400,
          beforeRestart: true,
          afterRestart: true,
        });
        const reloaded = await api({ action: 'get_draft', id });
        expect(reloaded.instance).not.toBe(instance);
        expect(reloaded.revision).toBe(revision);
        expect(reloaded.draft.pages[0].body).toBe('Body of First');
      } finally {
        deliver.resolve();
        finish.resolve();
        await cleanupRoutes(page, root, app);
      }
    },
  );
test('a replaced draft reported in a detail stays locked after Delete fails', async ({ page }) => {
  const root = await temporary(),
    read = Promise.withResolvers<void>(),
    fetchDetail = Promise.withResolvers<void>(),
    future = Promise.withResolvers<void>();
  let app, remove;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'Local backup password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const api = (body: object) => app!.api('/api/creation', body);
    const { id, draft, revision, instance } = await api({ action: 'create_draft' });
    const restore = await draftBackup(app, password);
    await page.goto(app.url + '/#/create/' + id);
    const title = page.locator('#creation-title');
    await expect(title).toHaveValue('Untitled');
    let first = true;
    await page.route('**/api/creation', async (r) => {
      const action = r.request().postDataJSON().action;
      if (!first && action === 'list') await future.promise;
      if (first && action === 'get_draft') {
        first = false;
        read.resolve();
        await fetchDetail.promise;
      }
      await r.fallback();
    });
    draft.pages[0].title = 'Another edit';
    const next = await api({
      action: 'save_draft',
      id,
      revision,
      instance,
      draft,
      post: true,
      copy_files: true,
    });
    await read.promise;
    remove = await holdCreationResponse(page, 'delete_draft');
    await page.locator('#creation-delete').click();
    await remove.started;
    await api({ action: 'delete_draft', id, instance, revision: next.revision });
    await restore();
    const reply = (action: string) =>
      page.waitForResponse(
        (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === action,
      );
    const detail = reply('get_draft');
    fetchDetail.resolve();
    const restored = await (await detail).json();
    expect(restored.instance).not.toBe(instance);
    expect(restored.revision).toBe(revision);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await page.route('**/api/creation', async (r) => {
      if (r.request().postDataJSON().action === 'get_draft') await future.promise;
      await r.fallback();
    });
    const denied = reply('delete_draft');
    remove.release();
    expect((await denied).status()).toBe(400);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const oldWasEnabled = await title.isEnabled();
    future.resolve();
    expect(oldWasEnabled).toBe(false);
    await expect(title).toBeEnabled();
    await title.fill('New revision');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    const current = await api({ action: 'get_draft', id });
    expect(current.instance).toBe(restored.instance);
    expect(current.draft.pages[0].title).toBe('New revision');
  } finally {
    fetchDetail.resolve();
    future.resolve();
    remove?.release();
    await cleanupRoutes(page, root, app);
  }
});

for (const control of ['radio', 'label', 'new page'])
  test('a held ' + control + ' cannot modify another draft version', async ({ page }) => {
    const root = await temporary();
    let app;
    try {
      app = await startApp(root);
      const api = (body: object) => app!.api('/api/creation', body);
      const { id, draft, revision, instance } = await api({ action: 'create_draft' });
      await page.goto(app.url + '/#/create/' + id);
      const title = page.locator('#creation-title');
      await expect(title).toHaveValue('Untitled');
      const button = page.locator(
        control === 'radio'
          ? '#creation-regular'
          : control === 'label'
            ? '#creation-type-options label:last-child'
            : '#creation-new-page',
      );
      const writes: string[] = [];
      page.on('request', (r) => {
        if (r.url().endsWith('/api/creation') && r.postDataJSON().action === 'save_draft')
          writes.push(r.postDataJSON().id);
      });
      await button.hover();
      await page.mouse.down();
      draft.pages[0].title = 'Other revision';
      const next = await api({
        action: 'save_draft',
        id,
        instance,
        draft,
        revision,
        post: true,
        copy_files: true,
      });
      await expect(title).toHaveValue('Other revision');
      await button.hover();
      await page.mouse.up();
      const list = () =>
        page.waitForResponse(
          (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'list',
        );
      await list();
      await list();
      const current = await api({ action: 'get_draft', id });
      expect({
        writes,
        post: current.post,
        revision: current.revision,
        pages: current.draft.pages.length,
      }).toEqual({ writes: [], post: true, revision: next.revision, pages: 1 });
      await expect(page.locator('#creation-post')).toBeChecked();
      await button.click();
      await expect
        .poll(async () => (await api({ action: 'get_draft', id })).revision)
        .toBe(next.revision + 1);
    } finally {
      await cleanup(root, app);
    }
  });

test('explicit discard releases unsaved edits without deleting the restored copy', async ({
  page,
}) => {
  const root = await temporary(),
    ready = Promise.withResolvers<void>(),
    proceed = Promise.withResolvers<void>();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'Local copy password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const api = (body: object) => app!.api('/api/creation', body);
    const { id, instance, revision } = await api({ action: 'create_draft' });
    const restore = await draftBackup(app, password);
    await page.goto(app.url + '/#/create/' + id);
    const title = page.locator('#creation-title'),
      deletes: string[] = [];
    await expect(title).toHaveValue('Untitled');
    await page.route('**/api/creation', async (r) => {
      const c = r.request().postDataJSON();
      if (c.action === 'save_draft') {
        ready.resolve();
        await proceed.promise;
      }
      if (c.action === 'delete_draft') deletes.push(c.instance);
      await r.continue();
    });
    await title.fill('Keep until discard');
    await ready.promise;
    await api({ action: 'delete_draft', id, revision, instance });
    await restore();
    const newer = await api({ action: 'get_draft', id });
    expect(newer.instance).not.toBe(instance);
    proceed.resolve();
    await expect(page.locator('#creation-error')).toContainText('Draft changed');
    await expect(page.locator('#creation-status')).toHaveText('Not saved');
    await expect(title).toHaveValue('Keep until discard');
    await page.locator('#creation-delete').click();
    await expect(page).toHaveURL(app.url + '/#/library');
    expect(deletes).toEqual([]);
    expect(await api({ action: 'get_draft', id })).toEqual(newer);
    await page.locator('#post-add').click();
    await expect(title).toHaveValue('Untitled');
    await title.fill('Next');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
  } finally {
    proceed.resolve();
    await cleanup(root, app);
  }
});

for (const switched of [false, true])
  for (const restored of [false, true])
    test(
      'a late save cannot resume editing after deletion' +
        (switched ? ' across editors' : '') +
        (restored ? ' with restoration' : ''),
      async ({ page }) => {
        const root = await temporary(),
          block = Promise.withResolvers<void>(),
          ready = Promise.withResolvers<void>(),
          send = Promise.withResolvers<void>();
        let app, save;
        try {
          app = await startApp(join(root, 'app'));
          const api = (body: object) => app!.api('/api/creation', body),
            password = 'Local copy password';
          await app.api('/api/publishing', {
            action: 'create_key',
            password,
            confirmation: password,
          });
          const { id, instance } = await api({ action: 'create_draft' });
          const restore = restored && (await draftBackup(app, password));
          if (switched) {
            const other = await api({ action: 'create_draft' });
            await page.goto(app.url + '/#/create/' + other.id);
            const card = page.locator('#creation-post-drafts a[href="#/create/' + id + '"]');
            await expect(card).toBeVisible();
            await page.route('**/api/creation', async (r) => {
              if (r.request().postDataJSON().action === 'list') {
                ready.resolve();
                await send.promise;
              }
              await r.fallback();
            });
            await ready.promise;
            const loaded = page.waitForResponse(
              (r) =>
                r.url().endsWith('/api/creation') &&
                r.request().postDataJSON().action === 'get_draft' &&
                r.request().postDataJSON().id === id,
            );
            await card.click();
            await (await loaded).finished();
          } else await page.goto(app.url + '/#/create/' + id);
          const title = page.locator('#creation-title');
          await expect(title).toHaveValue('Untitled');
          save = await holdCreationResponse(page, 'save_draft');
          await title.fill('Already stored');
          await save.started;
          const old = await api({ action: 'get_draft', id });
          expect(old.draft.pages[0].title).toBe('Already stored');
          await api({ action: 'delete_draft', id, instance, revision: old.revision });
          const seen = async (expected?: string) => {
            const r = await page.waitForResponse(
              async (r) =>
                r.url().endsWith('/api/creation') &&
                r.request().postDataJSON().action === 'list' &&
                (await r.json()).drafts.find((d: { id: string }) => d.id === id)?.instance ===
                  expected,
            );
            await r.finished();
            await page.evaluate(() => new Promise(requestAnimationFrame));
          };
          if (restore) {
            await restore();
            const next = await api({ action: 'get_draft', id });
            expect(next.instance).not.toBe(instance);
            const noticed = seen(next.instance);
            send.resolve();
            await noticed;
            await api({
              action: 'delete_draft',
              id,
              instance: next.instance,
              revision: next.revision,
            });
          } else if (switched) {
            // The request from the previous editor alone cannot confirm a deletion.
            const earlier = seen();
            send.resolve();
            await earlier;
          }
          await seen();
          await page.route('**/api/creation', async (r) => {
            if (r.request().postDataJSON().action === 'list') await block.promise;
            await r.fallback();
          });
          const reply = page.waitForResponse(
            (r) =>
              r.url().endsWith('/api/creation') &&
              r.request().postDataJSON().action === 'save_draft',
          );
          save.release();
          await (await reply).finished();
          await page.evaluate(() => new Promise(requestAnimationFrame));
          await expect(page).toHaveURL(app.url + '/#/library');
          await expect(title).toBeHidden();
        } finally {
          send.resolve();
          save?.release();
          block.resolve();
          await cleanupRoutes(page, root, app);
        }
      },
    );
test('a held New page cannot insert into another parent selected by keyboard', async ({ page }) => {
  const root = await temporary();
  let app;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    await page.locator('#post-add').click();
    const title = page.locator('#creation-title'),
      add = page.locator('#creation-new-page');
    await expect(title).toHaveValue('Untitled');
    await title.fill('Parent');
    await add.click();
    await title.fill('Child');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    const pages = page.locator('#creation-pages button');
    await expect(pages).toHaveCount(2);
    await add.hover();
    await page.mouse.down();
    await pages.first().press('Enter');
    await expect(title).toHaveValue('Parent');
    await add.hover();
    await page.mouse.up();
    expect(await title.inputValue()).toBe('Parent');
    await expect(pages).toHaveCount(2);
    await add.click();
    await expect(pages).toHaveCount(3);
  } finally {
    await cleanup(root, app);
  }
});

test('an earlier list cannot discard edits to the restored copy', async ({ page }) => {
  const root = await temporary();
  let app, save: Awaited<ReturnType<typeof holdCreationResponse>> | undefined;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'Temporary backup test password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const api = (c: object) => app!.api('/api/creation', c);
    const { id, revision } = await api({ action: 'create_draft' });
    const restore = await draftBackup(app, password);
    const other = await api({ action: 'create_draft' });
    await page.goto(app.url + '/#/create/' + other.id);
    const body = page.locator('#creation-body');
    await expect(page.locator('#creation-post-drafts a[href="#/create/' + id + '"]')).toBeVisible();
    await duringList(page, async () => {
      await api({ action: 'delete_draft', id, revision });
      await restore();
      // Both titles are Untitled. Wait for the intended editor before typing.
      const loaded = page.waitForResponse(
        (r) =>
          r.url().endsWith('/api/creation') &&
          r.request().postDataJSON().action === 'get_draft' &&
          r.request().postDataJSON().id === id,
      );
      await page.locator('#creation-post-drafts a[href="#/create/' + id + '"]').click();
      await (await loaded).finished();
      await expect(page.locator('#creation-title')).toHaveValue('Untitled');
      save = await holdCreationResponse(page, 'save_draft');
      await body.fill('Edited 1');
      await save.started;
      await body.fill('Edited 2');
    });
    save!.release();
    await expect
      .poll(async () => (await api({ action: 'get_draft', id })).draft.pages[0].body)
      .toBe('Edited 2');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
  } finally {
    save?.release();
    await cleanupRoutes(page, root, app);
  }
});

test('a late detail cannot open a draft absent from the first list', async ({ page }) => {
  const root = await temporary(),
    ready = Promise.withResolvers<void>(),
    start = Promise.withResolvers<void>(),
    later = Promise.withResolvers<void>();
  let app, detail;
  try {
    app = await startApp(root);
    const api = (c: object) => app!.api('/api/creation', c);
    const { id, revision, instance } = await api({ action: 'create_draft' });
    let count = 0,
      reads = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/api/creation') && request.postDataJSON().action === 'get_draft')
        reads++;
    });
    await page.route('**/api/creation', async (r) => {
      if (r.request().postDataJSON().action === 'list') {
        if (++count === 1) {
          ready.resolve();
          await start.promise;
        } else await later.promise;
      }
      await r.fallback();
    });
    // Measure the retry caused by the first list. A later snapshot renders
    // the still-open URL again and can independently retry the missing draft.
    await page.route('**/api/events', async (route) => {
      await later.promise;
      await route.continue();
    });
    // Retain a successful detail while the first list observes the deletion.
    detail = await holdCreationResponse(page, 'get_draft');
    await page.goto(app.url + '/#/create/' + id);
    await Promise.all([detail.started, ready.promise]);
    await api({ action: 'delete_draft', id, revision, instance });
    const empty = page.waitForResponse(
      (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'list',
    );
    start.resolve();
    expect((await (await empty).json()).drafts).toEqual([]);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    detail.release();
    await expect(page.locator('#creation-error')).toContainText('Draft unavailable');
    await expect(page.locator('#creation-title')).toBeDisabled();
    expect(reads).toBe(2);
  } finally {
    detail?.release();
    start.resolve();
    later.resolve();
    await cleanupRoutes(page, root, app);
  }
});
test('a late save honors deletion even if another draft forces a list retry', async ({ page }) => {
  const root = await temporary(),
    ready = Promise.withResolvers<void>(),
    start = Promise.withResolvers<void>(),
    hold = Promise.withResolvers<void>(),
    retry = Promise.withResolvers<void>();
  let app, save;
  try {
    app = await startApp(root);
    const api = (c: object) => app!.api('/api/creation', c);
    const a = await api({ action: 'create_draft' }),
      b = await api({ action: 'create_draft' });
    await page.goto(app.url + '/#/create/' + a.id);
    const title = page.locator('#creation-title');
    await expect(title).toHaveValue('Untitled');
    await expect(page.locator('#creation-post-drafts a')).toHaveCount(2);
    save = await holdCreationResponse(page, 'save_draft');
    let n = 0;
    await page.route('**/api/creation', async (r) => {
      if (r.request().postDataJSON().action === 'list') {
        if (++n === 1) {
          ready.resolve();
          await start.promise;
        } else if (n >= 3) {
          retry.resolve();
          await hold.promise;
        }
      }
      await r.fallback();
    });
    await title.fill('Already stored');
    await Promise.all([ready.promise, save.started]);
    await api({ action: 'delete_draft', id: b.id, instance: b.instance, revision: b.revision });
    await page.locator('#my-profile-open').click();
    await expect(page.locator('#my-profile-create')).toBeVisible();
    await page.locator('#my-profile-dialog [data-close]').click();
    const stored = await api({ action: 'get_draft', id: a.id });
    expect(stored.draft.pages[0].title).toBe('Already stored');
    await api({
      action: 'delete_draft',
      id: a.id,
      instance: a.instance,
      revision: stored.revision,
    });
    start.resolve();
    await retry.promise;
    save.release();
    await expect(page).toHaveURL(app.url + '/#/library');
    await expect(title).toBeHidden();
  } finally {
    start.resolve();
    hold.resolve();
    save?.release();
    await cleanupRoutes(page, root, app);
  }
});
test('a late save after deletion cannot reopen a draft on return while submitting', async ({
  page,
}) => {
  const root = await temporary(),
    hold = Promise.withResolvers<void>();
  let app, save;
  try {
    app = await startApp(root);
    const api = (c: object) => app!.api('/api/creation', c);
    const { id, instance } = await api({ action: 'create_draft' });
    const url = app.url + '/#/create/' + id;
    await page.goto(url);
    const title = page.locator('#creation-title');
    await expect(title).toHaveValue('Untitled');
    await expect(page.locator('#creation-post-drafts a')).toHaveCount(1);
    save = await holdCreationResponse(page, 'save_draft');
    await title.fill('Already stored');
    await save.started;
    await page.locator('#creation-submit').click();
    await expect(title).toBeDisabled();
    await page.goto(app.url + '/#/library');
    await expect(title).toBeHidden();
    await page.goto(url);
    await expect(page.locator('#creation-heading')).toHaveText('Loading…');
    await expect(title).toBeDisabled();
    const stored = await api({ action: 'get_draft', id });
    await api({ action: 'delete_draft', id, instance, revision: stored.revision });
    await expect(page.locator('#creation-post-drafts a')).toHaveCount(0);
    await page.route('**/api/creation', async (r) => {
      if (r.request().postDataJSON().action === 'list') await hold.promise;
      await r.fallback();
    });
    save.release();
    await expect(page).toHaveURL(app.url + '/#/library');
    await expect(title).toBeHidden();
  } finally {
    hold.resolve();
    save?.release();
    await cleanupRoutes(page, root, app);
  }
});

test('a late detail sees an absent draft before a different deletion can finish polling', async ({
  page,
}) => {
  const root = await temporary(),
    ready = Promise.withResolvers<void>(),
    start = Promise.withResolvers<void>(),
    retry = Promise.withResolvers<void>(),
    hold = Promise.withResolvers<void>();
  let app, remove, detail;
  try {
    app = await startApp(root);
    const api = (c: object) => app!.api('/api/creation', c);
    const b = await api({ action: 'create_draft' });
    await page.goto(app.url + '/#/create/' + b.id);
    const title = page.locator('#creation-title');
    await expect(title).toHaveValue('Untitled');
    await expect(page.locator('#creation-post-drafts a')).toHaveCount(1);
    let first = true;
    await page.route('**/api/creation', async (r) => {
      if (r.request().postDataJSON().action === 'list') {
        if (first) {
          first = false;
          ready.resolve();
          await start.promise;
        } else {
          retry.resolve();
          await hold.promise;
        }
      }
      await r.fallback();
    });
    await ready.promise;
    const a = await api({ action: 'create_draft' });
    remove = await holdCreationResponse(page, 'delete_draft');
    await page.locator('#creation-delete').click();
    await remove.started;
    detail = await holdCreationResponse(page, 'get_draft');
    await page.goto(app.url + '/#/create/' + a.id);
    await detail.started;
    await api({ action: 'delete_draft', id: a.id, instance: a.instance, revision: a.revision });
    const ack = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'delete_draft',
    );
    remove.release();
    expect((await ack).ok()).toBe(true);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    start.resolve();
    await retry.promise;
    detail.release();
    await expect(page.locator('#creation-error')).toContainText('Draft unavailable');
    await expect(title).toBeDisabled();
  } finally {
    remove?.release();
    detail?.release();
    start.resolve();
    hold.resolve();
    await cleanupRoutes(page, root, app);
  }
});
for (const leave of ['before', 'after'])
  test(
    'a list before creation cannot conceal a restored detail during Delete, leave ' + leave,
    async ({ page }) => {
      const root = await temporary(),
        ready = Promise.withResolvers<void>(),
        send = Promise.withResolvers<void>(),
        reread = Promise.withResolvers<void>(),
        hold = Promise.withResolvers<void>();
      let app, detail, list;
      try {
        app = await startApp(root);
        const api = (c: object) => app!.api('/api/creation', c),
          password = 'Local backup password';
        await app.api('/api/publishing', {
          action: 'create_key',
          password,
          confirmation: password,
        });
        list = await holdCreationResponse(page, 'list');
        await page.goto(app.url + '/#/library');
        await list.started;
        const { id, instance, revision, draft } = await api({ action: 'create_draft' });
        const restore = await draftBackup(app, password);
        draft.pages[0].title = 'Previous copy';
        const next = await api({
          action: 'save_draft',
          id,
          instance,
          revision,
          draft,
          post: true,
          copy_files: true,
        });
        const url = app.url + '/#/create/' + id;
        await page.goto(url);
        const title = page.locator('#creation-title');
        await expect(title).toHaveValue('Previous copy');
        await page.route('**/api/creation', async (r) => {
          const action = r.request().postDataJSON().action;
          if (action === 'delete_draft') {
            ready.resolve();
            await send.promise;
          }
          if (action === 'list') await hold.promise;
          if (action === 'get_draft') {
            reread.resolve();
            await hold.promise;
          }
          await r.fallback();
        });
        await page.locator('#creation-delete').click();
        await ready.promise;
        await api({ action: 'delete_draft', id, instance, revision: next.revision });
        await restore();
        detail = await holdCreationResponse(page, 'get_draft');
        await page.goto(app.url + '/#/library');
        await expect(title).toBeHidden();
        await page.goto(url);
        await detail.started;
        const response = (action: string) =>
          page.waitForResponse(
            (r) =>
              r.url().endsWith('/api/creation') && r.request().postDataJSON().action === action,
          );
        const empty = response('list');
        list.release();
        expect((await (await empty).json()).drafts).toEqual([]);
        await page.evaluate(() => new Promise(requestAnimationFrame));
        const navigate = async () => {
          await page.goto(app.url + '/#/library');
          await expect(page.locator('#creation-view')).toBeHidden();
        };
        if (leave === 'before') await navigate();
        const restored = response('get_draft');
        detail.release();
        expect((await (await restored).json()).instance).not.toBe(instance);
        if (leave === 'after') {
          await reread.promise;
          await navigate();
        } else await page.evaluate(() => new Promise(requestAnimationFrame));
        const ack = response('delete_draft');
        send.resolve();
        expect((await ack).status()).toBe(400);
        await page.evaluate(() => new Promise(requestAnimationFrame));
        await page.goto(url);
        await expect(page.locator('#creation-view')).toBeVisible();
        expect(await title.isEnabled()).toBe(false);
        hold.resolve();
        await expect(title).toHaveValue('Untitled');
        await expect(title).toBeEnabled();
      } finally {
        detail?.release();
        list?.release();
        send.resolve();
        hold.resolve();
        await cleanupRoutes(page, root, app);
      }
    },
  );

test('a late detail from an abandoned visit cannot invalidate a newer editor', async ({ page }) => {
  const root = await temporary(),
    hold = Promise.withResolvers<void>();
  let app, list, detail, save;
  try {
    app = await startApp(root);
    const api = (c: object) => app!.api('/api/creation', c),
      password = 'Local backup password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    list = await holdCreationResponse(page, 'list');
    await page.goto(app.url + '/#/library');
    await list.started;
    const { id, instance, revision } = await api({ action: 'create_draft' });
    const restore = await draftBackup(app, password);
    const url = app.url + '/#/create/' + id;
    detail = await holdCreationResponse(page, 'get_draft');
    await page.goto(url);
    await detail.started;
    await page.goto(app.url + '/#/library');
    await expect(page.locator('#creation-view')).toBeHidden();
    await api({ action: 'delete_draft', id, instance, revision });
    await restore();
    const copy = await api({ action: 'get_draft', id });
    expect(copy.instance).not.toBe(instance);
    await page.goto(url);
    const title = page.locator('#creation-title');
    await expect(title).toHaveValue('Untitled');
    save = await holdCreationResponse(page, 'save_draft');
    await title.fill('Already stored');
    await save.started;
    let reads = 0;
    await page.route('**/api/creation', async (r) => {
      const action = r.request().postDataJSON().action;
      if (action === 'get_draft') reads++;
      if (action === 'list' || action === 'get_draft') await hold.promise;
      await r.fallback();
    });
    const reply = (action: string) =>
      page.waitForResponse(
        (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === action,
      );
    const empty = reply('list');
    list.release();
    expect((await (await empty).json()).drafts).toEqual([]);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const outdated = reply('get_draft');
    detail.release();
    expect((await (await outdated).json()).instance).toBe(instance);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const accepted = reply('save_draft');
    save.release();
    expect((await (await accepted).json()).instance).toBe(copy.instance);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(await title.isEnabled()).toBe(true);
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    expect(reads).toBe(0);
    expect((await api({ action: 'get_draft', id })).draft.pages[0].title).toBe('Already stored');
  } finally {
    list?.release();
    detail?.release();
    save?.release();
    hold.resolve();
    await cleanupRoutes(page, root, app);
  }
});

test('a late publication after binding belongs only to the original post', async ({ page }) => {
  const root = await temporary(),
    release = Promise.withResolvers<void>();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const password = 'creation backup password';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    await expect.poll(async () => (await app!.api()).publishing.has_key).toBe(true);
    const api = (c: object) => app!.api('/api/creation', c);
    const { id, draft, revision } = await api({ action: 'create_draft' });
    draft.pages[0].body = 'Original publication';
    await api({ action: 'save_draft', id, revision, post: true, copy_files: true, draft });
    await page.goto(app.url + '/#/create/' + id);
    await page.route('**/api/publishing', async (route) => {
      if (route.request().postDataJSON().action === 'publish') await release.promise;
      await route.continue();
    });
    await page.locator('#creation-submit').click();
    await page.locator('#creation-password').fill(password);
    const pending = page.waitForRequest(
      (r) => r.url().endsWith('/api/publishing') && r.postDataJSON().action === 'publish',
    );
    await page.locator('#creation-password-submit').click();
    const request = await pending,
      cmd = request.postDataJSON();
    const current = async () =>
      (await app!.api()).publishing.posts.find((p: { id: string }) => p.id === cmd.id);
    await expect.poll(current).toBeTruthy();
    const restore = await draftBackup(app, password);
    const target = { kind: 'post', post_kind: 'own', id: cmd.id };
    const preview = await app.command({ type: 'preview_removal', target });
    await app.command({
      type: 'delete_post',
      post_kind: 'own',
      id: cmd.id,
      revision: preview.revision,
    });
    await expect.poll(current).toBeFalsy();
    await restore();
    await expect.poll(current).toBeTruthy();
    const before = await current();
    expect(before.operation == null).toBe(true);
    const response = page.waitForResponse((r) => r.request() === request);
    release.resolve();
    const result = await response,
      ack = await result.json();
    expect(result.status()).toBe(400);
    expect(ack.error).toMatch(/post changed/i);
    expect(before.revision).toBe(cmd.revision);
    expect((await current()).operation == null).toBe(true);
  } finally {
    release.resolve();
    await cleanup(root, app);
  }
});

for (const action of ['save_draft', 'import_start', 'preview_removal', 'reload'] as const)
  test('own post replacement cannot inherit an old editor action: ' + action, async ({ page }) => {
    const root = await temporary(),
      release = Promise.withResolvers<void>();
    let app;
    try {
      app = await startApp(join(root, 'app'));
      const password = 'restored post test password';
      const api = (c: object) => app!.api('/api/publishing', c);
      await api({ action: 'create_key', password, confirmation: password });
      const { id } = await api({ action: 'create_post', title: 'Archived copy' });
      const current = async () =>
        (await app!.api()).publishing.posts.find((p: { id: string }) => p.id === id);
      await expect.poll(current).toBeTruthy();
      const restore = await draftBackup(app, password);
      const get = () => api({ action: 'get_post', id });
      const edit = async (text: string) => {
        const { draft, revision } = await get();
        draft.pages[0].body = text;
        const saved = await api({ action: 'save_draft', id, revision, draft });
        await expect.poll(async () => (await current())?.revision).toBe(saved.revision);
      };
      await edit('Original post');
      const original = await current();
      // Deliver the next view without the intermediate absence, as after a reconnect.
      const push = await controlNotifications(page);
      await page.goto(app.url + '/#/own/' + id);
      const body = page.locator('#own-body');
      await expect(body).toHaveValue('Original post');
      const replace = async () => {
        await app!.deletePost('own', id);
        await expect.poll(current).toBeFalsy();
        await restore();
        await expect.poll(current).toBeTruthy();
        await edit('From replacement');
        expect((await current()).revision).toBe(original.revision);
      };
      if (action === 'reload') {
        const menu = page
          .locator('.post-row[data-key="own:' + id + '"]')
          .getByRole('button', { name: /Actions for/ });
        await menu.click();
        await expect(menu).toHaveAttribute('aria-expanded', 'true');
        await replace();
        await push(await app.api());
        await expect(menu).toHaveAttribute('aria-expanded', 'false');
        await expect(body).toHaveValue('From replacement');
        expect((await current()).instance).not.toBe(original.instance);
        const now = await app.command({
          type: 'preview_removal',
          target: { kind: 'post', post_kind: 'own', id },
        });
        await expect(
          app.command({
            type: 'delete_post',
            post_kind: 'own',
            id,
            revision: now.revision,
            instance: original.instance,
          }),
        ).rejects.toThrow(/post changed/i);
        await body.fill('Current editor');
        await expect.poll(async () => (await get()).draft.pages[0].body).toBe('Current editor');
        return;
      }
      const path =
        action === 'save_draft'
          ? '/api/publishing'
          : action === 'preview_removal'
            ? '/api/commands'
            : '/api/file-imports';
      const matches = (r: import('@playwright/test').Request) => {
        if (!r.url().endsWith(path) || r.method() !== 'POST') return false;
        const value = r.postDataJSON();
        return action === 'import_start' || value.action === action || value.type === action;
      };
      await page.route('**' + path, async (route) => {
        if (matches(route.request())) await release.promise;
        await route.continue();
      });
      const pending = page.waitForRequest(matches);
      if (action === 'save_draft') await body.fill('Delayed update');
      else if (action === 'import_start')
        await page.locator('#own-add-files-files').setInputFiles({
          name: 'late.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('Late import'),
        });
      else {
        await page
          .locator('.post-row[data-key="own:' + id + '"]')
          .getByRole('button', { name: /Actions for/ })
          .click();
        await page.getByRole('menuitem', { name: 'Delete post…', exact: true }).click();
      }
      const request = await pending;
      await replace();
      if (action === 'import_start' || action === 'save_draft') {
        await push(await app.api());
        await expect(body).toHaveValue('From replacement');
        await expect(body).toBeEditable();
        await expect(page.locator('#own-publish')).toHaveAccessibleName('Publish');
      }
      if (action === 'save_draft') {
        const text = page.locator('#own-unsaved textarea');
        await page.locator('#own-unsaved summary').click();
        await expect(text).toHaveValue(/Delayed update/);
        await expect(text).not.toBeEditable();
      }
      const answered = page.waitForResponse((r) => r.request() === request);
      release.resolve();
      const response = await answered;
      expect(response.status()).toBe(400);
      expect((await response.json()).error).toMatch(/post changed/i);
      const after = await get();
      expect(after.revision).toBe(original.revision);
      expect(after.draft.pages[0].body).toBe('From replacement');
      expect(after.draft.pages[0].entries).toEqual([]);
      if (action === 'save_draft') {
        await expect(page.locator('#own-unsaved textarea')).toHaveValue(/Delayed update/);
        await page.reload();
        await expect(body).toHaveValue('From replacement');
        await expect(page.locator('#own-unsaved')).toBeHidden();
      }
    } finally {
      release.resolve();
      await cleanup(root, app);
    }
  });

for (const action of ['delete_post', 'publish', 'move'])
  test('a replaced owner releases its ' + action + ' dialog', async ({ page }) => {
    const root = await temporary(),
      hold = Promise.withResolvers<void>();
    let app;
    try {
      app = await startApp(join(root, 'app'));
      const password = 'outstanding author passphrase';
      const api = (c: object) => app!.api('/api/publishing', c);
      await api({ action: 'create_key', password, confirmation: password });
      const { id } = await api({ action: 'create_post', title: 'Replace me' });
      const current = async () => (await app!.api()).publishing.posts.find((p) => p.id === id);
      await expect.poll(current).toBeTruthy();
      const restore = await draftBackup(app, password);
      const push = await controlNotifications(page);
      await page.goto(app.url + '/#/own/' + id);
      const body = page.locator('#own-body');
      await expect(body).toHaveValue('');
      const menu = page
        .locator('.post-row[data-key="own:' + id + '"]')
        .getByRole('button', { name: /Actions for/ });
      let answered;
      if (action === 'publish') {
        const requested = page.waitForRequest(
          (r) => r.url().endsWith('/api/publishing') && r.postDataJSON().action === 'publish',
        );
        await page.route('**/api/publishing', async (route) => {
          if (route.request().postDataJSON().action === 'publish') await hold.promise;
          await route.continue();
        });
        await page.locator('#own-publish').click();
        await page.locator('#own-publish-password').fill(password);
        await page.locator('#own-publish-submit').click();
        const request = await requested;
        answered = page.waitForResponse((r) => r.request() === request);
      } else {
        await menu.click();
        await page
          .getByRole('menuitem', {
            name: action === 'move' ? 'Move…' : 'Delete post…',
            exact: true,
          })
          .click();
        if (action === 'delete_post') {
          const removed = Promise.withResolvers<void>();
          await page.route('**/api/commands', async (route) => {
            if (route.request().postDataJSON().type !== 'delete_post') return route.continue();
            const response = await route.fetch();
            removed.resolve();
            await hold.promise;
            await route.fulfill({ response });
          });
          await page.locator('#post-remove-submit').click();
          await removed.promise;
        }
      }
      if (action !== 'delete_post') await app.deletePost('own', id);
      await expect.poll(current).toBeFalsy();
      await restore();
      await expect.poll(current).toBeTruthy();
      await push(await app.api());
      await expect(body).toBeEditable();
      await expect(page.locator('#post-remove-dialog')).toBeHidden();
      await expect(page.locator('#post-move-dialog')).toBeHidden();
      if (action === 'delete_post') {
        await menu.click();
        await page.getByRole('menuitem', { name: 'Delete post…', exact: true }).click();
        await expect(page.locator('#post-remove-dialog')).toBeVisible();
        await page.locator('#post-remove-dialog [data-close]').click();
      }
      if (action === 'publish') {
        await page.locator('#own-publish').click();
        await expect(page.locator('#own-publish-submit')).toBeEnabled();
        hold.resolve();
        await answered;
        await expect(page.locator('#own-publish-dialog')).toBeVisible();
        await page.locator('#own-publish-dialog [data-close]').click();
      }
      await body.fill('Edit restored copy');
      await expect
        .poll(async () => (await api({ action: 'get_post', id })).draft.pages[0].body)
        .toBe('Edit restored copy');
    } finally {
      hold.resolve();
      await page.unrouteAll({ behavior: 'wait' });
      await cleanup(root, app);
    }
  });
