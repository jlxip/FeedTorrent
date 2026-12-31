import { controlNotifications } from './snapshot-fixture.js';
import { expect, test } from '@playwright/test';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import { cleanup, startApp, temporary } from './helpers.mjs';
import { draftBackup } from './creation-fixture.js';
async function fixture(page: any) {
  const root = await temporary();
  let app;
  try {
    app = await startApp(join(root, 'app'));
    const ids: string[] = [];
    for (const name of ['First', 'Second']) {
      const key = generateKeyPairSync('ed25519')
        .publicKey.export({ type: 'spki', format: 'der' })
        .subarray(-32)
        .toString('hex');
      const uri = 'magnet:?xs=urn:btpk:' + key,
        { id } = await app.command({ type: 'inspect_source', uri });
      ids.push(id);
      await app.command({
        type: 'follow_post',
        uri,
        config: { name, mode: 'current_catalog', automatic_limit: 8388608 },
      });
    }
    const open = async (id = ids[0]) => {
      if (page.url().startsWith(app!.url)) {
        if (await page.locator('#reader-settings-dialog').isVisible())
          await page.locator('#reader-settings-dialog [data-close]').click();
        await page.evaluate((value) => {
          location.hash = '#/posts/' + value;
        }, id);
      } else await page.goto(app!.url + '/#/posts/' + id);
      await page.locator('#post-settings').click();
      await expect(page.locator('#reader-settings-dialog')).toBeVisible();
    };
    return {
      root,
      app,
      ids,
      open,
      post: async (id = ids[0]) => (await app!.api()).posts.find((p: any) => p.id === id),
    };
  } catch (error) {
    await cleanup(root, app);
    throw error;
  }
}
const close = async (page: any) => {
  await page.locator('#reader-settings-dialog [data-close]').click();
  await expect(page.locator('#reader-settings-dialog')).toBeHidden();
};

test('removing a subscription elsewhere retires its unfinished settings before a new Follow', async ({
  page,
}) => {
  const x = await fixture(page);
  try {
    await x.open();
    const { magnet } = await x.post();
    const limit = page.locator('#reader-post-limit');
    await limit.fill('0');
    await expect(page.locator('#reader-settings-error')).toContainText('positive whole MiB');
    await x.app.deletePost('followed', x.ids[0]);
    await expect(page.locator('#post-settings')).toBeHidden();
    await expect(page.locator('#reader-settings-dialog')).toBeHidden();
    await x.app.command({
      type: 'follow_post',
      uri: magnet,
      config: { name: 'Followed again', mode: 'current_catalog', automatic_limit: 12582912 },
    });
    await x.open();
    await expect(limit).toHaveValue('12');
    await expect(page.locator('#reader-post-name')).toHaveValue('Followed again');
    await expect(page.locator('#reader-settings-status')).toHaveText('Saved');
  } finally {
    await cleanup(x.root, x.app);
  }
});

for (const observed of [true, false])
  test(
    'Delete and Follow before the reply, ' +
      (observed ? 'edit the new subscription' : 'snapshots coalesce'),
    async ({ page }) => {
      const x = await fixture(page),
        deleted = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      try {
        // In the coalesced case the sync after Delete is the first view of the new Follow.
        if (!observed)
          await page.addInitScript(() => {
            (window as any).EventSource = class extends EventTarget {
              close() {}
            };
          });
        const id = x.ids[0],
          { magnet } = await x.post(id);
        await page.route('**/api/commands', async (route) => {
          if (route.request().postDataJSON().type !== 'delete_post') return route.continue();
          const response = await route.fetch();
          deleted.resolve();
          await release.promise;
          await route.fulfill({ response });
        });
        await x.open();
        const limit = page.locator('#reader-post-limit');
        await limit.fill('0');
        await expect(page.locator('#reader-settings-error')).toContainText('positive whole MiB');
        await page.locator('#reader-post-remove').click();
        await page.locator('#post-remove-submit').click();
        await deleted.promise;
        if (observed) {
          await expect(page.locator('#post-settings')).toBeHidden();
          await page.locator('#post-remove-dialog [data-close]').click();
          await expect(page.locator('#reader-settings-dialog')).toBeHidden();
        }
        await x.app.command({
          type: 'follow_post',
          uri: magnet,
          config: { name: 'Again', mode: 'current_catalog', automatic_limit: 12582912 },
        });
        if (observed) {
          await x.open();
          await expect(limit).toHaveValue('12');
          await limit.fill('0');
          await expect(page.locator('#reader-settings-error')).toContainText('positive whole MiB');
        }
        const refreshed = page.waitForResponse((r) => r.url().endsWith('/api/snapshot'));
        release.resolve();
        await (await refreshed).finished();
        await expect(page.locator('#post-remove-dialog')).toBeHidden();
        await page.evaluate(() => new Promise(requestAnimationFrame));
        expect(new URL(page.url()).hash).toBe('#/posts/' + id);
        if (observed) await expect(page.locator('#reader-settings-dialog')).toBeVisible();
        await x.open();
        await expect(limit).toHaveValue(observed ? '0' : '12');
        await expect(page.locator('#reader-settings-status')).toHaveText(
          observed ? 'Not saved' : 'Saved',
        );
      } finally {
        release.resolve();
        await cleanup(x.root, x.app);
      }
    },
  );

for (const accepted of [true, false])
  test(
    'Delete waits for the current save and ' +
      (accepted ? 'retires' : 'resumes') +
      ' pending settings',
    async ({ page }) => {
      const x = await fixture(page),
        ready = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      try {
        const id = x.ids[0];
        const sent: string[] = [];
        await page.route('**/api/commands', async (route) => {
          const { type } = route.request().postDataJSON();
          if (type === 'configure_post') {
            sent.push(type);
            const reply = await route.fetch();
            ready.resolve();
            await release.promise;
            return route.fulfill({ response: reply });
          }
          if (type === 'set_image_preferences' || type === 'delete_post') sent.push(type);
          if (type === 'delete_post' && !accepted)
            return route.fulfill({ status: 409, json: { error: 'Could not delete' } });
          await route.continue();
        });
        await x.open(id);
        await page.locator('#reader-post-name').fill('Edited');
        await page.locator('#reader-image-policy').selectOption('always');
        await ready.promise;
        await page.locator('#reader-post-remove').click();
        await page.locator('#post-remove-submit').click();
        await expect(page.locator('#post-remove-submit')).toBeDisabled();
        expect(sent).toEqual(['configure_post']);
        release.resolve();
        if (accepted) {
          await expect(page.locator('#post-settings')).toBeHidden();
          expect(sent).toEqual(['configure_post', 'delete_post']);
        } else {
          await expect(page.locator('#post-remove-error')).toContainText('Could not delete');
          await expect
            .poll(async () => (await x.app.api()).image_preferences.posts[id])
            .toBe('always');
          expect(sent).toEqual(['configure_post', 'delete_post', 'set_image_preferences']);
        }
      } finally {
        release.resolve();
        await cleanup(x.root, x.app);
      }
    },
  );
async function followOwn(x: Awaited<ReturnType<typeof fixture>>) {
  const password = 'Shared preferences test secret';
  const publish = (data: object) => x.app.api('/api/publishing', data);
  await publish({ action: 'create_key', password, confirmation: password });
  const { id } = await publish({ action: 'create_post', title: 'Mine' });
  const own = async () => (await x.app.api()).publishing.posts.find((p: any) => p.id === id);
  await expect.poll(own).toBeTruthy();
  await x.app.command({
    type: 'follow_post',
    uri: (await own()).magnet,
    config: { name: 'Followed own', mode: 'current_catalog', automatic_limit: 8388608 },
  });
  await expect.poll(() => x.post(id)).toBeTruthy();
  return { publish, id, own };
}

test('removing a subscription does not resubmit a conflicting author preference', async ({
  page,
}) => {
  const x = await fixture(page),
    ready = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  try {
    const { id, own } = await followOwn(x);
    const { magnet } = await own();
    await x.open(id);
    let sent = 0;
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'set_image_preferences') {
        sent++;
        ready.resolve();
        await finish.promise;
      }
      return route.continue();
    });
    await page.locator('#reader-image-policy').selectOption('always');
    await ready.promise;
    await x.app.command({
      type: 'set_image_preferences',
      update: { scope: 'post', id, policy: 'ask' },
    });
    finish.resolve();
    await expect(page.locator('#reader-settings-error')).toContainText('Image policy changed');
    await page.locator('#reader-post-remove').click();
    await page.locator('#post-remove-submit').click();
    await expect(page.locator('#post-remove-dialog')).toBeHidden();
    await expect.poll(() => x.post(id)).toBeUndefined();
    await page.goto(x.app.url + '/#/own/' + id);
    await page.locator('#own-settings').click();
    await expect(page.locator('#reader-settings-error')).toContainText('Image policy changed');
    expect(sent).toBe(1);
    expect((await x.app.api()).image_preferences.posts[id]).toBe('ask');
    await x.app.deletePost('own', id);
    await x.app.command({
      type: 'follow_post',
      uri: magnet,
      config: { name: 'Again', mode: 'current_catalog', automatic_limit: 8388608 },
    });
    const policy = (await x.app.api()).image_preferences.posts[id] || null;
    await expect(
      x.app.command({
        type: 'set_image_preferences',
        expected: { policy, owned: true },
        update: { scope: 'post', id, policy: 'always' },
      }),
    ).rejects.toThrow('Subscription changed');
    expect((await x.app.api()).image_preferences.posts[id] || null).toBe(policy);
  } finally {
    finish.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await cleanup(x.root, x.app);
  }
});

test('removing a subscription from settings keeps the post we also author', async ({ page }) => {
  const x = await fixture(page);
  try {
    const { publish, id, own } = await followOwn(x);
    const before = await publish({ action: 'get_post', id });
    await x.open(id);
    await page.locator('#reader-post-remove').click();
    await expect(page.locator('#post-remove-dialog')).toBeVisible();
    await expect(page.locator('#post-remove-name')).toHaveText('Followed own');
    await expect(page.locator('#post-remove-submit')).toBeEnabled();
    await expect(page.locator('#post-remove-description')).not.toContainText('and its draft');
    await page.locator('#post-remove-submit').click();
    await expect(page.locator('#post-remove-dialog')).toBeHidden();
    await expect.poll(() => x.post(id)).toBeUndefined();
    expect(await own()).toBeTruthy();
    expect(await publish({ action: 'get_post', id })).toEqual(before);
  } finally {
    await cleanup(x.root, x.app);
  }
});

for (const retry of [false, true])
  test(
    'a late preview cannot authorize deletion of a new subscription to the same post' +
      (retry ? ' after conflict' : ''),
    async ({ page }) => {
      const x = await fixture(page),
        ready = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      try {
        const [id] = x.ids;
        const { magnet } = await x.post(id);
        let conflict = retry;
        await page.route('**/api/commands', async (route) => {
          const { type } = route.request().postDataJSON();
          if (conflict && type === 'delete_post') {
            conflict = false;
            return route.fulfill({ status: 409, json: { error: 'References changed' } });
          }
          if (!conflict && type === 'preview_removal') {
            ready.resolve();
            await release.promise;
          }
          await route.continue();
        });
        await x.open(id);
        await page.locator('#reader-post-remove').click();
        if (retry) await page.locator('#post-remove-submit').click();
        await ready.promise;
        await x.app.deletePost('followed', id);
        await expect(page.locator('#post-settings')).toBeHidden();
        await x.app.command({
          type: 'follow_post',
          uri: magnet,
          config: { name: 'First', mode: 'current_catalog', automatic_limit: 12582912 },
        });
        const preview = page.waitForResponse(
          (r) =>
            r.url().endsWith('/api/commands') &&
            r.request().postDataJSON().type === 'preview_removal',
        );
        release.resolve();
        await (await preview).finished();
        await expect(page.locator('#post-remove-dialog')).toBeHidden();
        await x.open(id);
        await expect(page.locator('#reader-post-limit')).toHaveValue('12');
        await page.locator('#reader-post-remove').click();
        await page.locator('#post-remove-submit').click();
        await expect.poll(() => x.post(id)).toBeUndefined();
      } finally {
        release.resolve();
        await cleanup(x.root, x.app);
      }
    },
  );

for (const field of ['mode', 'policy'])
  test('a refresh failure after saving does not replay the accepted ' + field, async ({ page }) => {
    const x = await fixture(page),
      ready = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    try {
      await page.addInitScript(() => {
        Object.defineProperty(window, 'EventSource', {
          value: class extends EventTarget {
            close() {}
          },
        });
      });
      const [id] = x.ids;
      let saves = 0,
        reads = 0;
      await page.route('**/api/commands', async (route) => {
        if (
          ['configure_post', 'set_image_preferences'].includes(route.request().postDataJSON().type)
        )
          saves++;
        await route.continue();
      });
      await page.route('**/api/snapshot', async (route) => {
        if (!saves || ++reads > 1) return route.continue();
        ready.resolve();
        await release.promise;
        await route.fulfill({ status: 503, json: { error: 'No refresh' } });
      });
      await x.open(id);
      const mode = field === 'mode';
      const select = page.locator(mode ? '#reader-post-mode' : '#reader-image-policy');
      await select.selectOption(mode ? 'mirror_catalogs' : 'always');
      await ready.promise;
      // Another client commits a different choice before the refresh fails.
      if (mode)
        await x.app.command({
          type: 'configure_post',
          id,
          config: { name: 'First', mode: 'mirror_all', automatic_limit: 8388608 },
        });
      else
        await x.app.command({
          type: 'set_image_preferences',
          update: { scope: 'post', id, policy: 'ask' },
        });
      release.resolve();
      await expect(select).toHaveValue(mode ? 'mirror_all' : 'ask');
      expect(saves).toBe(1);
    } finally {
      release.resolve();
      await page.unrouteAll({ behavior: 'wait' });
      await cleanup(x.root, x.app);
    }
  });

test('reconnect reads current settings without repeating a confirmed save', async ({ page }) => {
  const x = await fixture(page),
    pending = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  try {
    const push = await controlNotifications(page);
    const [id] = x.ids;
    let writes = 0;
    await x.open(id);
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'configure_post') writes++;
      await route.continue();
    });
    await page.route(
      '**/api/snapshot',
      async (route) => {
        pending.resolve();
        await release.promise;
        await route.continue();
      },
      { times: 1 },
    );
    const mode = page.locator('#reader-post-mode');
    await mode.selectOption('mirror_catalogs');
    await pending.promise;
    await push(null);
    release.resolve();
    await expect(page.locator('#reader-settings-error')).toContainText('disconnected');
    await x.app.command({
      type: 'configure_post',
      id,
      config: { name: 'Again', mode: 'mirror_all', automatic_limit: 12582912 },
    });
    await push(await x.app.api());
    await expect(mode).toHaveValue('mirror_all');
    await expect(page.locator('#reader-settings-status')).toHaveText('Saved');
    expect(writes).toBe(1);
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await cleanup(x.root, x.app);
  }
});

test('a late settings refresh preserves other saves without reviving a removed subscription', async ({
  page,
}) => {
  const x = await fixture(page);
  const editing = Promise.withResolvers<void>(),
    save = Promise.withResolvers<void>(),
    queued = Promise.withResolvers<void>(),
    rename = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  try {
    const push = await controlNotifications(page);
    const [id, other] = x.ids;
    const { magnet } = await x.post(id);
    let hold = false,
      failures = 0;
    await page.route('**/api/snapshot', async (route) => {
      if (hold) {
        hold = false;
        const response = await route.fetch();
        pending.resolve();
        await release.promise;
        return route.fulfill({ response });
      }
      if (failures) {
        failures--;
        return route.fulfill({ status: 503, json: { error: 'No refresh' } });
      }
      return route.continue();
    });
    await page.route('**/api/commands', async (route) => {
      const c = route.request().postDataJSON();
      if (c.type === 'configure_post' && c.id === other) {
        if (c.config.name === 'Revised') {
          queued.resolve();
          await rename.promise;
        } else {
          editing.resolve();
          await save.promise;
        }
      }
      if (c.type !== 'delete_post') return route.continue();
      const response = await route.fetch();
      await x.app.command({
        type: 'follow_post',
        uri: magnet,
        config: { name: 'Again', mode: 'current_catalog', automatic_limit: 12582912 },
      });
      failures = 2;
      await route.fulfill({ response });
    });
    await x.open(other);
    await page.locator('#reader-post-mode').selectOption('mirror_catalogs');
    await editing.promise;
    await page.locator('#reader-post-name').fill('Revised');
    await close(page);
    await x.open(id);
    await page.locator('#reader-post-remove').click();
    await expect(page.locator('#post-remove-submit')).toBeEnabled();
    hold = true;
    save.resolve();
    await pending.promise;
    const before = await x.app.api();
    await page.locator('#post-remove-submit').click();
    await expect(page.locator('#post-remove-dialog')).toBeHidden();
    await push(before);
    await expect(page.locator('#post-settings')).toBeHidden();
    release.resolve();
    await queued.promise;
    // The next save's refresh must not mask a stale value from the first one.
    await x.open(id);
    await expect(page.locator('#reader-post-limit')).toHaveValue('12');
    rename.resolve();
    await expect.poll(async () => (await x.post(other)).local_name).toBe('Revised');
    expect((await x.post(other)).mode).toBe('mirror_catalogs');
    await expect(page.locator('#reader-post-limit')).toHaveValue('12');
  } finally {
    save.resolve();
    release.resolve();
    rename.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await cleanup(x.root, x.app);
  }
});
test('a late notification cannot undo a saved mode or release an edit after removal', async ({
  page,
}) => {
  const x = await fixture(page),
    release = Promise.withResolvers<void>();
  try {
    const push = await controlNotifications(page);
    const [id] = x.ids;
    const writes: string[] = [];
    const pending = Promise.withResolvers<void>(),
      queued = Promise.withResolvers<void>();
    let reads = 0;
    await page.route('**/api/commands', async (route) => {
      const { type } = route.request().postDataJSON();
      if (type === 'configure_post' || type === 'set_image_preferences') writes.push(type);
      await route.continue();
    });
    await page.route('**/api/snapshot', async (route) => {
      if (!writes.length) return route.continue();
      if (++reads === 1) pending.resolve();
      else queued.resolve();
      await release.promise;
      await route.continue();
    });
    await x.open(id);
    const before = await x.app.api();
    await page.locator('#reader-post-mode').selectOption('mirror_catalogs');
    await pending.promise;
    await page.locator('#reader-post-name').fill('Revised');
    const saved = await x.app.api();
    expect(saved.snapshot_serial).toBeGreaterThan(before.snapshot_serial);
    await push(before);
    await expect(page.locator('#reader-post-mode')).toHaveValue('mirror_catalogs');
    await push(saved);
    // A current push can acknowledge the first save while its GET is still pending.
    await queued.promise;
    const revised = await x.post();
    expect([revised.local_name, revised.mode]).toEqual(['Revised', 'mirror_catalogs']);
    await page.locator('#reader-image-policy').selectOption('always');
    await x.app.deletePost('followed', id);
    const removed = await x.app.api();
    await push({ ...removed, publishing: { ...removed.publishing, error: 'Author unavailable' } });
    await expect(page.locator('#reader-settings-dialog')).toBeHidden();
    await push(removed);
    release.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    expect(writes).toEqual(['configure_post', 'configure_post']);
    expect((await x.app.api()).image_preferences.posts[id]).toBeUndefined();
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await cleanup(x.root, x.app);
  }
});
test('a disconnect before deletion and a late notice cannot reopen the old post', async ({
  page,
}) => {
  const x = await fixture(page),
    pending = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  try {
    const push = await controlNotifications(page);
    const [id] = x.ids;
    const { magnet } = await x.post();
    await x.open(id);
    let reads = 0;
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type !== 'delete_post') return route.continue();
      pending.resolve();
      await release.promise;
      await route.continue();
    });
    await page.locator('#reader-post-remove').click();
    await page.locator('#post-remove-submit').click();
    await pending.promise;
    await page.route('**/api/snapshot', async (route) => {
      reads++;
      await route.fulfill({ status: 503, json: { error: 'No refresh' } });
    });
    await push(null);
    await push(await x.app.api());
    const late = await x.app.api();
    release.resolve();
    await expect(page.locator('#post-remove-dialog')).toBeHidden();
    expect(reads).toBe(2);
    await push(late);
    await expect(page.locator('#post-settings')).toBeHidden();
    // Saving a global setting produces a receipt, not a new subscription view.
    await page.locator('#settings-open').click();
    await page.locator('#seed-by-default').uncheck();
    await expect(page.locator('#settings-save-status')).toHaveText('Saved');
    await page.locator('#settings-dialog [data-close]').click();
    await expect(page.locator('#settings-dialog')).toBeHidden();
    for (const route of ['#/library', '#/posts/' + id]) {
      await page.evaluate(async (value) => {
        if (location.hash === value) return;
        const changed = new Promise<void>((resolve) =>
          window.addEventListener('hashchange', () => resolve(), { once: true }),
        );
        location.hash = value;
        await changed;
      }, route);
    }
    expect(await page.locator('#post-settings').isVisible()).toBe(false);
    const removed = await x.app.api();
    await x.app.command({
      type: 'follow_post',
      uri: magnet,
      config: { name: 'Again', mode: 'current_catalog', automatic_limit: 12582912 },
    });
    await push(await x.app.api());
    await x.open(id);
    const name = page.locator('#reader-post-name');
    await expect(name).toHaveValue('Again');
    // This notification was collected after the removal reply but before Follow.
    await name.fill('After readd');
    await push(null);
    await push(removed);
    await push(await x.app.api());
    await expect.poll(async () => (await x.post()).local_name).toBe('After readd');
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await cleanup(x.root, x.app);
  }
});
for (const pending of [false, true])
  test(
    'a refollow elsewhere rejects ' +
      (pending ? 'an earlier request' : 'unsubmitted edits') +
      ' even when notifications coalesce',
    async ({ page }) => {
      const x = await fixture(page),
        ready = Promise.withResolvers<void>(),
        finish = Promise.withResolvers<void>();
      try {
        const push = await controlNotifications(page);
        const [id] = x.ids;
        const { magnet } = await x.post();
        await x.open(id);
        const sent: string[] = [];
        await page.route('**/api/commands', async (route) => {
          const c = route.request().postDataJSON();
          if (c.type === 'configure_post') {
            sent.push(c.config.name);
            ready.resolve();
            await finish.promise;
          }
          await route.continue();
        });
        const name = page.locator('#reader-post-name');
        await name.fill('Old name');
        if (pending) await ready.promise;
        else await push(null);
        await x.app.deletePost('followed', id);
        await x.app.command({
          type: 'follow_post',
          uri: magnet,
          config: { name: 'New name', mode: 'mirror_all', automatic_limit: 12582912 },
        });
        await push(await x.app.api());
        const rejected = pending
          ? page.waitForResponse(
              (r) =>
                r.url().endsWith('/api/commands') &&
                r.request().postDataJSON().type === 'configure_post',
            )
          : null;
        finish.resolve();
        if (rejected) expect((await rejected).status()).toBe(400);
        await expect(page.locator('#reader-settings-dialog')).toBeHidden();
        await x.open(id);
        await expect(name).toHaveValue('New name');
        await name.fill('Accepted');
        await expect.poll(async () => (await x.post()).local_name).toBe('Accepted');
        const post = await x.post();
        expect([post.mode, post.automatic_limit]).toEqual(['mirror_all', 12582912]);
        expect(sent).toEqual(pending ? ['Old name', 'Accepted'] : ['Accepted']);
      } finally {
        finish.resolve();
        await page.unrouteAll({ behavior: 'wait' });
        await cleanup(x.root, x.app);
      }
    },
  );
test('queued image preference detects a competing edit', async ({ page }) => {
  const x = await fixture(page),
    ready = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  try {
    const [id] = x.ids;
    const push = await controlNotifications(page);
    await x.open(id);
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'configure_post') {
        ready.resolve();
        await finish.promise;
      }
      return route.continue();
    });
    const name = page.locator('#reader-post-name');
    await name.fill('Alice');
    await ready.promise;
    const policy = page.locator('#reader-image-policy');
    await policy.selectOption('always');
    await x.app.command({
      type: 'set_image_preferences',
      update: { scope: 'post', id, policy: 'ask' },
    });
    await push(await x.app.api());
    const ack = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/commands') &&
        r.request().postDataJSON().type === 'set_image_preferences',
    );
    finish.resolve();
    expect((await ack).status()).toBe(409);
    await expect(page.locator('#reader-settings-error')).toContainText('Image policy changed');
    await expect(policy).toHaveValue('always');
    expect((await x.app.api()).image_preferences.posts[id]).toBe('ask');
    expect((await x.post()).local_name).toBe('Alice');
    await policy.selectOption('inherit');
    await expect(page.locator('#reader-settings-status')).toHaveText('Saved');
    expect((await x.app.api()).image_preferences.posts[id]).toBeUndefined();
  } finally {
    finish.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await cleanup(x.root, x.app);
  }
});

for (const notified of [true, false])
  test(
    'a name receipt cannot mask a mode changed by another window ' +
      (notified ? 'before acknowledgment' : 'after acknowledgment'),
    async ({ page }) => {
      const x = await fixture(page),
        sent = Promise.withResolvers<void>(),
        deliver = Promise.withResolvers<void>(),
        reading = Promise.withResolvers<void>(),
        finish = Promise.withResolvers<void>();
      try {
        const push = await controlNotifications(page);
        const [id] = x.ids;
        await x.open(id);
        let writes = 0;
        await page.route('**/api/commands', async (route) => {
          if (route.request().postDataJSON().type === 'configure_post' && ++writes === 1) {
            const response = await route.fetch();
            sent.resolve();
            await deliver.promise;
            return route.fulfill({ response });
          }
          return route.continue();
        });
        await page.route('**/api/snapshot', async (route) => {
          reading.resolve();
          await finish.promise;
          return route.continue();
        });
        await page.locator('#reader-post-name').fill('Alice');
        await sent.promise;
        await x.app.command({
          type: 'configure_post',
          id,
          config: { name: 'Alice', mode: 'mirror_all', automatic_limit: 8388608 },
        });
        if (notified) await push(await x.app.api());
        const mode = page.locator('#reader-post-mode');
        if (notified) await expect(mode).toHaveValue('mirror_all');
        deliver.resolve();
        await reading.promise;
        if (!notified) await push(await x.app.api());
        await expect(mode).toHaveValue('mirror_all');
        await mode.selectOption('current_catalog');
        finish.resolve();
        await expect(page.locator('#reader-settings-status')).toHaveText('Saved');
        const saved = await x.post();
        expect([saved.local_name, saved.mode]).toEqual(['Alice', 'current_catalog']);
        expect(writes).toBe(2);
      } finally {
        deliver.resolve();
        finish.resolve();
        await page.unrouteAll({ behavior: 'wait' });
        await cleanup(x.root, x.app);
      }
    },
  );

for (const field of ['name', 'policy'])
  test('editing ' + field + ' again before the accepted write is read back', async ({ page }) => {
    const x = await fixture(page),
      ready = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    try {
      await controlNotifications(page);
      const [id] = x.ids;
      await x.open(id);
      let reads = 0;
      await page.route('**/api/snapshot', async (route) => {
        if (++reads === 1) {
          ready.resolve();
          await finish.promise;
        }
        return route.continue();
      });
      const name = page.locator('#reader-post-name'),
        policy = page.locator('#reader-image-policy');
      if (field === 'name') await name.fill('Alice');
      else await policy.selectOption('always');
      await ready.promise;
      if (field === 'name') await name.fill('Second edit');
      else await policy.selectOption('ask');
      const ack = page.waitForResponse(
        (r) =>
          r.url().endsWith('/api/commands') &&
          r.request().postDataJSON().type ===
            (field === 'name' ? 'configure_post' : 'set_image_preferences'),
      );
      finish.resolve();
      expect((await ack).status()).toBe(200);
      await expect(page.locator('#reader-settings-status')).toHaveText('Saved');
      const current = await x.app.api();
      if (field === 'name') expect((await x.post()).local_name).toBe('Second edit');
      else expect(current.image_preferences.posts[id]).toBe('ask');
    } finally {
      finish.resolve();
      await page.unrouteAll({ behavior: 'wait' });
      await cleanup(x.root, x.app);
    }
  });

for (const replacement of ['subscription', 'owner', 'partial'])
  for (const observed of [true, false])
    test(
      'a policy sent as author cannot block the replacement ' +
        replacement +
        ' ' +
        (observed ? 'after a notification' : 'without a notification'),
      async ({ page }) => {
        const x = await fixture(page),
          ready = Promise.withResolvers<void>(),
          finish = Promise.withResolvers<void>();
        try {
          const { id, own } = await followOwn(x);
          const { magnet } = await own();
          await x.app.deletePost('followed', id);
          const restore =
            replacement !== 'subscription'
              ? await draftBackup(x.app, 'Shared preferences test secret')
              : undefined;
          const push = await controlNotifications(page);
          let initial;
          if (replacement === 'partial') {
            initial = await x.app.api();
            initial.publishing.posts = [];
            await page.route('**/api/snapshot', (route) => route.fulfill({ json: initial }));
          }
          await page.goto(x.app.url + '/#/own/' + id);
          if (replacement === 'partial') {
            const partial = await x.app.api();
            partial.post_error = 'Reader unavailable';
            await push(partial);
            await page.unroute('**/api/snapshot');
          }
          await page.locator('#own-settings').click();
          await page.route('**/api/commands', async (route) => {
            if (route.request().postDataJSON().type === 'set_image_preferences') {
              ready.resolve();
              await finish.promise;
            }
            return route.continue();
          });
          await page.locator('#reader-image-policy').selectOption('always');
          await ready.promise;
          await x.app.deletePost('own', id);
          if (restore) {
            await expect.poll(own).toBeFalsy();
            await restore();
            await expect.poll(own).toBeTruthy();
          } else
            await x.app.command({
              type: 'follow_post',
              uri: magnet,
              config: { name: 'Reader', mode: 'current_catalog', automatic_limit: 8388608 },
            });
          if (observed) await push(await x.app.api());
          const ack = page.waitForResponse(
            (r) =>
              r.url().endsWith('/api/commands') &&
              r.request().postDataJSON().type === 'set_image_preferences',
          );
          finish.resolve();
          expect((await ack).status()).toBe(400);
          await expect(page.locator('#reader-settings-dialog')).toBeHidden();
          if (restore) {
            expect((await x.app.api()).image_preferences.posts[id]).toBeUndefined();
            await page.locator('#own-settings').click();
            await expect(page.locator('#reader-image-policy')).not.toHaveValue('always');
            await page.locator('#reader-image-policy').selectOption('ask');
            await expect
              .poll(async () => (await x.app.api()).image_preferences.posts[id])
              .toBe('ask');
            return;
          }
          await x.open(id);
          await expect(page.locator('#reader-image-policy')).not.toHaveValue('always');
          await page.locator('#reader-post-name').fill('Current');
          await expect.poll(async () => (await x.post(id)).local_name).toBe('Current');
        } finally {
          finish.resolve();
          await page.unrouteAll({ behavior: 'wait' });
          await cleanup(x.root, x.app);
        }
      },
    );

for (const queued of [true, false])
  test(
    'an applied mode change with a lost reply can be undone ' +
      (queued ? 'while saving' : 'once idle'),
    async ({ page }) => {
      const x = await fixture(page),
        applied = Promise.withResolvers<void>(),
        finish = Promise.withResolvers<void>();
      try {
        await controlNotifications(page);
        await x.open();
        let writes = 0;
        await page.route('**/api/commands', async (route) => {
          if (route.request().postDataJSON().type === 'configure_post' && ++writes === 1) {
            const result = await route.fetch();
            expect(result.ok()).toBe(true);
            applied.resolve();
            await finish.promise;
            return route.fulfill({ status: 503, json: { error: 'No reply' } });
          }
          return route.continue();
        });
        const mode = page.locator('#reader-post-mode'),
          status = page.locator('#reader-settings-status');
        await mode.selectOption('mirror_all');
        await applied.promise;
        expect((await x.post()).mode).toBe('mirror_all');
        if (queued) await mode.selectOption('current_catalog');
        finish.resolve();
        if (!queued) {
          await expect(status).not.toHaveText('Saving…');
          await mode.selectOption('current_catalog');
        }
        await expect(status).toHaveText('Saved');
        expect((await x.post()).mode).toBe('current_catalog');
        await expect(mode).toHaveValue('current_catalog');
        expect(writes).toBe(2);
      } finally {
        finish.resolve();
        await page.unrouteAll({ behavior: 'wait' });
        await cleanup(x.root, x.app);
      }
    },
  );
for (const retry of [false, true])
  for (const reconnect of [false, true])
    test(
      'a lost reply cannot rebase a retry over a later name' +
        (reconnect ? ' across a reconnect' : '') +
        (retry ? ' on a second attempt' : ''),
      async ({ page }) => {
        const x = await fixture(page),
          applied = Promise.withResolvers<void>(),
          reading = Promise.withResolvers<void>(),
          deliver = Promise.withResolvers<void>(),
          finish = Promise.withResolvers<void>();
        try {
          const push = await controlNotifications(page);
          const [id] = x.ids;
          await x.open(id);
          let writes = 0;
          await page.route('**/api/commands', async (route) => {
            if (route.request().postDataJSON().type !== 'configure_post') return route.continue();
            ++writes;
            if (retry && writes === 1)
              return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
            if (writes === (retry ? 2 : 1)) {
              const result = await route.fetch();
              expect(result.ok()).toBe(true);
              applied.resolve();
              await finish.promise;
              return route.fulfill({ status: 503, json: { error: 'No reply' } });
            }
            return route.continue();
          });
          const name = page.locator('#reader-post-name');
          await name.fill('Alice');
          await applied.promise;
          expect((await x.post()).local_name).toBe('Alice');
          const delayed = await x.app.api();
          if (reconnect)
            await page.route(
              '**/api/snapshot',
              async (route) => {
                const response = await route.fetch();
                reading.resolve();
                await deliver.promise;
                return route.fulfill({ response });
              },
              { times: 1 },
            );
          await x.app.command({
            type: 'configure_post',
            id,
            config: { name: 'Bob', mode: 'current_catalog', automatic_limit: 8388608 },
          });
          finish.resolve();
          if (reconnect) {
            await reading.promise;
            await push(null);
            await push(delayed);
            if (retry) await push(await x.app.api());
            deliver.resolve();
          }
          await expect(page.locator('#reader-settings-error')).toContainText('Post name changed');
          await expect(name).toHaveValue('Alice');
          expect((await x.post()).local_name).toBe('Bob');
          await name.fill('Alice again');
          await expect(page.locator('#reader-settings-status')).toHaveText('Saved');
          expect((await x.post()).local_name).toBe('Alice again');
        } finally {
          deliver.resolve();
          finish.resolve();
          await page.unrouteAll({ behavior: 'wait' });
          await cleanup(x.root, x.app);
        }
      },
    );
test('a deliberate edit after a failed save has its own starting value', async ({ page }) => {
  const x = await fixture(page);
  try {
    const push = await controlNotifications(page);
    const [id] = x.ids;
    await x.open(id);
    let writes = 0;
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'configure_post' && ++writes === 1)
        return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
      return route.continue();
    });
    const name = page.locator('#reader-post-name');
    await name.fill('First attempt');
    await expect(page.locator('#reader-settings-error')).toContainText('Unavailable');
    await name.fill('Alice');
    await x.app.command({
      type: 'configure_post',
      id,
      config: { name: 'Bob', mode: 'current_catalog', automatic_limit: 8388608 },
    });
    await push(await x.app.api());
    await expect(page.locator('#reader-settings-error')).toContainText('Post name changed');
    expect((await x.post()).local_name).toBe('Bob');
    await expect(name).toHaveValue('Alice');
    expect(writes).toBe(2);
  } finally {
    await cleanup(x.root, x.app);
  }
});

test('an author edit after a replacement follow starts from the new image policy', async ({
  page,
}) => {
  const x = await fixture(page),
    reading = Promise.withResolvers<void>(),
    deliver = Promise.withResolvers<void>();
  try {
    const { id, own } = await followOwn(x),
      { magnet } = await own();
    await controlNotifications(page);
    // The first window has not learned that we can also author this post.
    const initial = await x.app.api();
    initial.publishing.posts = [];
    await page.route('**/api/snapshot', (route) => route.fulfill({ json: initial }), { times: 1 });
    await x.open(id);
    await page.route(
      '**/api/snapshot',
      async (route) => {
        reading.resolve();
        await deliver.promise;
        return route.continue();
      },
      { times: 1 },
    );
    const policy = page.locator('#reader-image-policy');
    await policy.selectOption('always');
    await reading.promise;
    await policy.selectOption('inherit');
    // Ownership, a replacement subscription and a new policy are first seen
    // together by the read of the accepted edit.
    await x.app.deletePost('followed', id);
    await x.app.command({
      type: 'follow_post',
      uri: magnet,
      config: { name: 'Again', mode: 'current_catalog', automatic_limit: 8388608 },
    });
    await x.app.command({
      type: 'set_image_preferences',
      update: { scope: 'post', id, policy: 'ask' },
    });
    deliver.resolve();
    await expect(page.locator('#reader-settings-dialog')).toBeHidden();
    await x.open(id);
    await expect(policy).toHaveValue('ask');
    const saved = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/commands') &&
        r.request().postDataJSON().type === 'set_image_preferences',
    );
    await policy.selectOption('inherit');
    const result = await saved;
    expect(result.request().postDataJSON().expected).toEqual({ owned: true, policy: 'ask' });
    expect(result.ok()).toBe(true);
    await expect(page.locator('#reader-settings-status')).toHaveText('Saved');
    expect((await x.app.api()).image_preferences.posts[id]).toBeUndefined();
  } finally {
    deliver.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await cleanup(x.root, x.app);
  }
});
test('removing a conflicting follow releases the independent owner policy', async ({ page }) => {
  const x = await fixture(page);
  try {
    const { id } = await followOwn(x);
    const push = await controlNotifications(page);
    await x.open(id);
    await x.app.command({
      type: 'configure_post',
      id,
      config: { name: 'Bob', mode: 'current_catalog', automatic_limit: 8388608 },
    });
    await page.locator('#reader-post-name').fill('Alice');
    await expect(page.locator('#reader-settings-error')).toContainText('Post name changed');
    await page.locator('#reader-image-policy').selectOption('always');
    await x.app.deletePost('followed', id);
    await push(await x.app.api());
    await expect.poll(async () => (await x.app.api()).image_preferences.posts[id]).toBe('always');
  } finally {
    await cleanup(x.root, x.app);
  }
});

test('a failed mode save cannot rebase a name which was never sent', async ({ page }) => {
  const x = await fixture(page),
    ready = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  try {
    const push = await controlNotifications(page);
    const [id] = x.ids;
    await x.open(id);
    let attempts = 0;
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'configure_post' && ++attempts === 1) {
        ready.resolve();
        await finish.promise;
        return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
      }
      return route.continue();
    });
    await page.locator('#reader-post-mode').selectOption('mirror_all');
    await ready.promise;
    const name = page.locator('#reader-post-name');
    await name.fill('Alice');
    await x.app.command({
      type: 'configure_post',
      id,
      config: { name: 'Bob', mode: 'current_catalog', automatic_limit: 8388608 },
    });
    await push(await x.app.api());
    finish.resolve();
    await expect(page.locator('#reader-settings-error')).toContainText('Post name changed');
    await expect(name).toHaveValue('Alice');
    const remote = await x.post();
    expect(remote.local_name).toBe('Bob');
    // No partial commit when the two changes travel in the same retry.
    expect(remote.mode).toBe('current_catalog');
    await name.fill('Our feed');
    await expect(page.locator('#reader-settings-status')).toHaveText('Saved');
    const saved = await x.post();
    expect([saved.local_name, saved.mode]).toEqual(['Our feed', 'mirror_all']);
  } finally {
    finish.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await cleanup(x.root, x.app);
  }
});

test('a fresh removal revision does not let an old dialog delete a new follow', async ({
  page,
}) => {
  const x = await fixture(page);
  try {
    const [id] = x.ids,
      { magnet } = await x.post();
    const subscription = (await x.app.api()).subscriptions[id];
    const target = { kind: 'post', post_kind: 'followed', id };
    await x.app.deletePost('followed', id);
    await x.app.command({
      type: 'follow_post',
      uri: magnet,
      config: { name: 'First', mode: 'current_catalog', automatic_limit: 8388608 },
    });
    const fresh = (await x.app.api()).subscriptions[id];
    expect(fresh).not.toBe(subscription);
    const { revision } = await x.app.command({
      type: 'preview_removal',
      target,
      subscription: fresh,
    });
    await expect(x.app.command({ type: 'preview_removal', target, subscription })).rejects.toThrow(
      'Subscription changed',
    );
    await expect(
      x.app.command({ type: 'delete_post', post_kind: 'followed', id, revision, subscription }),
    ).rejects.toThrow('Subscription changed');
    const image = {
      type: 'set_image_preferences',
      update: { scope: 'post', id: id.toUpperCase(), policy: 'ask' },
    };
    await expect(x.app.command({ ...image, subscription })).rejects.toThrow('Subscription changed');
    await x.app.command({ ...image, subscription: fresh });
    await expect(
      x.app.command({
        ...image,
        expected: { policy: null },
        update: { ...image.update, policy: 'always' },
      }),
    ).rejects.toThrow('Image policy changed');
    const after = await x.app.api();
    expect(after.subscriptions[id]).toBe(fresh);
    expect(after.image_preferences.posts[id]).toBe('ask');
  } finally {
    await cleanup(x.root, x.app);
  }
});

for (const conflict of [false, true])
  test(
    'two native readers preserve ' + (conflict ? 'a conflicting draft' : 'different fields'),
    async ({ page, context }) => {
      const x = await fixture(page),
        ready = Promise.withResolvers<void>(),
        finish = Promise.withResolvers<void>();
      const other = await context.newPage();
      try {
        const [id] = x.ids;
        await x.open();
        await other.goto(x.app.url + '/#/posts/' + id);
        await other.locator('#post-settings').click();
        let writes = 0;
        await page.route('**/api/commands', async (route) => {
          if (route.request().postDataJSON().type === 'configure_post') {
            writes++;
            ready.resolve();
            await finish.promise;
          }
          await route.continue();
        });
        const name = page.locator('#reader-post-name');
        await name.fill('Alice');
        await ready.promise;
        if (conflict) await other.locator('#reader-post-name').fill('Bob');
        else await other.locator('#reader-post-limit').fill('12');
        await expect
          .poll(async () => {
            const p = await x.post();
            return conflict ? p.local_name : p.automatic_limit;
          })
          .toEqual(conflict ? 'Bob' : 12582912);
        const ack = page.waitForResponse(
          (r) =>
            r.url().endsWith('/api/commands') &&
            r.request().postDataJSON().type === 'configure_post',
        );
        finish.resolve();
        expect((await ack).status()).toBe(conflict ? 409 : 200);
        if (conflict) {
          await expect(page.locator('#reader-settings-error')).toContainText('changed');
          await expect(name).toHaveValue('Alice');
          await close(page);
          await x.open();
          await expect(name).toHaveValue('Alice');
          expect((await x.post()).local_name).toBe('Bob');
          expect(writes).toBe(1);
          await name.fill('Alice and Bob');
        }
        await expect(page.locator('#reader-settings-status')).toHaveText('Saved');
        const saved = await x.post();
        expect([saved.local_name, saved.automatic_limit]).toEqual(
          conflict ? ['Alice and Bob', 8388608] : ['Alice', 12582912],
        );
        expect(writes).toBe(conflict ? 2 : 1);
      } finally {
        finish.resolve();
        await page.unrouteAll({ behavior: 'wait' });
        await other.close();
        await cleanup(x.root, x.app);
      }
    },
  );

test('post configuration lives beside the title and automatically saves valid fields, including on dismissal', async ({
  page,
}, info) => {
  const x = await fixture(page);
  try {
    await x.open();
    await expect(page.locator('#reader-settings-title')).toHaveText('Post settings');
    await expect(
      page.locator('#reader-settings-dialog').getByRole('button', { name: 'Save', exact: true }),
    ).toHaveCount(0);
    expect(
      await page
        .locator('#post-settings')
        .evaluate((e) => e.previousElementSibling?.classList.contains('help-control')),
    ).toBe(true);
    await expect(page.locator('#reader-post-magnet')).toHaveAttribute('readonly', '');
    await expect(page.locator('.reader-body select,.reader-body #reader-load-images')).toHaveCount(
      0,
    );
    await expect(page.locator('#reader-load-images')).toBeHidden();
    await page.locator('#reader-post-name').fill('Renamed');
    await expect.poll(async () => (await x.post()).local_name).toBe('Renamed');
    await expect(page.locator('#reader-settings-dialog')).toBeVisible();
    await page.locator('#reader-post-mode').selectOption('mirror_catalogs');
    await expect.poll(async () => (await x.post()).mode).toBe('mirror_catalogs');
    await page.locator('#reader-post-limit').fill('17');
    await close(page);
    await expect.poll(async () => (await x.post()).automatic_limit).toBe(17 * 1048576);
    await page.locator('#post-settings').click();
    await expect(page.locator('#reader-post-limit')).toHaveValue('17');
    await page.locator('#reader-post-unlimited').check();
    await expect(page.locator('#reader-post-limit')).toBeDisabled();
    await expect.poll(async () => (await x.post()).automatic_limit).toBe(null);
    await page.locator('#reader-post-name').fill('Outside dismissal');
    await page.mouse.click(2, 2);
    await expect(page.locator('#reader-settings-dialog')).toBeHidden();
    await expect.poll(async () => (await x.post()).local_name).toBe('Outside dismissal');
    for (const width of [320, 1280])
      for (const theme of ['light', 'dark'] as const) {
        await page.setViewportSize({ width, height: 740 });
        await page.emulateMedia({ colorScheme: theme });
        await page.locator('#post-settings').click();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        expect(
          await page
            .locator('#reader-settings-dialog .dialog-surface')
            .evaluate((e) => e.scrollWidth <= e.clientWidth),
        ).toBe(true);
        await page.screenshot({
          path: info.outputPath(`followed-settings-${width}-${theme}.png`),
          fullPage: true,
          animations: 'disabled',
        });
        await close(page);
      }
  } finally {
    await cleanup(x.root, x.app);
  }
});

test('edits queued during a save survive its response, snapshots and closing the settings', async ({
  page,
}) => {
  const x = await fixture(page);
  let release = () => {};
  try {
    await x.open();
    let held = true,
      seen = false,
      active = 0,
      maximum = 0;
    const commands: any[] = [];
    const gate = new Promise<void>((r) => (release = r));
    await page.route('**/api/commands', async (route) => {
      const command = route.request().postDataJSON();
      if (command.type !== 'configure_post') {
        await route.continue();
        return;
      }
      commands.push(command);
      ++active;
      maximum = Math.max(maximum, active);
      try {
        if (held) {
          held = false;
          seen = true;
          await gate;
        }
        await route.continue();
      } finally {
        --active;
      }
    });
    await page.locator('#reader-post-name').fill('First save');
    await page.locator('#reader-post-mode').selectOption('mirror_catalogs');
    await expect.poll(() => seen).toBe(true);
    await page.locator('#reader-post-name').fill('Newer edit');
    await page.locator('#reader-post-limit').fill('23');
    await page.locator('#reader-image-policy').selectOption('always');
    await page.locator('#reader-image-policy').selectOption('ask');
    await close(page);
    await page.locator('#post-settings').click();
    await expect(page.locator('#reader-post-name')).toHaveValue('Newer edit');
    await expect(page.locator('#reader-post-limit')).toHaveValue('23');
    release();
    await expect
      .poll(async () => {
        const p = await x.post();
        return [p.local_name, p.mode, p.automatic_limit];
      })
      .toEqual(['Newer edit', 'mirror_catalogs', 23 * 1048576]);
    await expect(page.locator('#reader-settings-status')).toHaveText('Saved');
    expect(commands).toHaveLength(2);
    expect(maximum).toBe(1);
    expect((await x.app.api()).image_preferences.posts[x.ids[0]]).toBe('ask');
    await expect(page.locator('#reader-post-name')).toHaveValue('Newer edit');
    await expect(page.locator('#reader-settings-dialog')).toBeVisible();
  } finally {
    release();
    await cleanup(x.root, x.app);
  }
});

test('save errors and invalid limits retain entity drafts with automatic retries or blocking other valid edits', async ({
  page,
  context,
}) => {
  const x = await fixture(page);
  try {
    await x.open();
    let reject = true,
      attempts = 0;
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'configure_post') {
        ++attempts;
        if (reject) {
          await route.fulfill({ status: 503, json: { error: 'Configuration unavailable' } });
          return;
        }
      }
      await route.continue();
    });
    await page.locator('#reader-post-name').fill('Keep this draft');
    await expect(page.locator('#reader-settings-error')).toContainText('Configuration unavailable');
    const failed = attempts;
    await close(page);
    await x.open(x.ids[1]);
    await expect(page.locator('#reader-post-name')).toHaveValue('Second');
    await x.app.command({
      type: 'configure_post',
      id: x.ids[0],
      config: { name: 'Other tab', mode: 'mirror_catalogs', automatic_limit: 8388608 },
    });
    await x.open();
    await expect(page.locator('#reader-post-name')).toHaveValue('Keep this draft');
    await expect(page.locator('#reader-post-mode')).toHaveValue('mirror_catalogs');
    expect(attempts).toBeGreaterThanOrEqual(failed);
    reject = false;
    await expect(page.locator('#reader-settings-retry')).toHaveCount(0);
    await expect.poll(async () => (await x.post()).local_name).toBe('Keep this draft');
    await expect(page.locator('#reader-settings-status')).toHaveText('Saved');
    await page.locator('#reader-post-limit').fill('0');
    await page.locator('#reader-post-name').fill('Valid name');
    await expect.poll(async () => (await x.post()).local_name).toBe('Valid name');
    expect((await x.post()).automatic_limit).toBe(8388608);
    await expect(page.locator('#reader-post-limit')).toHaveAttribute('aria-invalid', 'true');
    await close(page);
    await page.locator('#post-settings').click();
    await expect(page.locator('#reader-post-limit')).toHaveValue('0');
    const other = await context.newPage();
    await other.goto(x.app.url + '/#/posts/' + x.ids[0]);
    await other.locator('#post-settings').click();
    await other.locator('#reader-post-mode').selectOption('mirror_all');
    await expect(page.locator('#reader-post-mode')).toHaveValue('mirror_all');
    await expect(page.locator('#reader-post-limit')).toHaveValue('0');
    await page.locator('#reader-post-limit').fill('3');
    await expect.poll(async () => (await x.post()).automatic_limit).toBe(3 * 1048576);
    await expect(other.locator('#reader-post-limit')).toHaveValue('3');
    await other.close();
  } finally {
    await cleanup(x.root, x.app);
  }
});

test('navigation flushes valid edits without letting late saves reopen settings, and Follow post still needs confirmation', async ({
  page,
}) => {
  const x = await fixture(page);
  let release = () => {};
  try {
    await x.open();
    const gate = new Promise<void>((r) => (release = r));
    let seen = false;
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'configure_post') {
        seen = true;
        await gate;
      }
      await route.continue();
    });
    await page.locator('#reader-post-name').fill('Saved after leaving');
    await page.evaluate((id) => {
      location.hash = '#/posts/' + id;
    }, x.ids[1]);
    await expect(page.locator('#reader-settings-dialog')).toBeHidden();
    await expect.poll(() => seen).toBe(true);
    await page.locator('#post-settings').click();
    await expect(page.locator('#reader-post-name')).toHaveValue('Second');
    release();
    await expect.poll(async () => (await x.post()).local_name).toBe('Saved after leaving');
    await expect(page.locator('#reader-post-name')).toHaveValue('Second');
    await close(page);
    await page.locator('#open-button').click();
    const key = generateKeyPairSync('ed25519')
      .publicKey.export({ type: 'spki', format: 'der' })
      .subarray(-32)
      .toString('hex');
    await page.locator('#magnet').fill('magnet:?xs=urn:btpk:' + key);
    await page.locator('#magnet-form button[type=submit]').click();
    await page
      .locator('#post-reading')
      .getByRole('button', { name: 'Follow', exact: true })
      .click();
    await expect(page.locator('#post-dialog')).toBeVisible();
    await expect(page.locator('#post-submit')).toHaveText('Follow post');
    await page.locator('#post-name').fill('Not followed yet');
    await page.locator('#post-mode').selectOption('mirror_catalogs');
    await page.locator('#post-dialog [data-close]').click();
    expect((await x.app.api()).posts).toHaveLength(2);
    await expect(page).toHaveURL(/#\/read\?magnet=/);
  } finally {
    release();
    await cleanup(x.root, x.app);
  }
});

test('autosaves pending settings after reconnect without a manual Retry control', async ({
  page,
  context,
}) => {
  const x = await fixture(page);
  try {
    await page.addInitScript(() => {
      const Native = window.EventSource;
      (window as any).EventSource = class extends Native {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init);
          (window as any).__settingsEvents = this;
        }
      };
    });
    await x.open();
    await context.setOffline(true);
    await page.evaluate(() => {
      const input = document.getElementById('reader-post-name') as HTMLInputElement;
      input.value = 'Pending offline name';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const events = (window as any).__settingsEvents;
      events.close();
      events.dispatchEvent(new Event('error'));
    });
    await expect(page.locator('#post-refresh')).toBeDisabled();
    await expect(page.locator('#reader-settings-error')).toBeVisible();
    await expect(page.locator('#reader-settings-status')).toHaveText('Not saved');
    expect((await x.post()).local_name).not.toBe('Pending offline name');
    await context.setOffline(false);
    const snapshot = await x.app.api();
    await page.evaluate(
      (snapshot) =>
        (window as any).__settingsEvents.dispatchEvent(
          new MessageEvent('snapshot', { data: JSON.stringify(snapshot) }),
        ),
      snapshot,
    );
    await expect.poll(async () => (await x.post()).local_name).toBe('Pending offline name');
    await expect(page.locator('#reader-settings-status')).toHaveText('Saved');
  } finally {
    await context.setOffline(false);
    await cleanup(x.root, x.app);
  }
});

test('editing a followed own post releases the old operation after restore', async ({ page }) => {
  const x = await fixture(page),
    hold = Promise.withResolvers<void>();
  let blocked = true;
  try {
    const { id, own } = await followOwn(x);
    const magnet = (await own()).magnet;
    const restore = await draftBackup(x.app, 'Shared preferences test secret');
    const push = await controlNotifications(page);
    await page.goto(x.app.url + '/#/posts/' + id);
    const edit = page.locator('#post-edit');
    await expect(edit).toBeVisible();
    await page.route('**/api/commands', async (route) => {
      if (route.request().postDataJSON().type === 'prepare_post_edit' && blocked) {
        blocked = false;
        await hold.promise;
      }
      await route.continue();
    });
    const requested = page.waitForRequest(
      (r) => r.url().endsWith('/api/commands') && r.postDataJSON().type === 'prepare_post_edit',
    );
    await edit.click();
    const old = await requested;
    const original = (await own()).instance;
    expect(old.postDataJSON().instance).toBe(original);
    await x.app.deletePost('own', id);
    await expect.poll(own).toBeFalsy();
    await restore();
    await expect.poll(own).toBeTruthy();
    await x.app.command({
      type: 'follow_post',
      uri: magnet,
      config: { name: 'Reader', mode: 'current_catalog', automatic_limit: 8388608 },
    });
    await push(await x.app.api());
    await expect(edit).toBeEnabled();
    await edit.click();
    await expect(page).toHaveURL(new RegExp('#/own/' + id + '$'));
    const answered = page.waitForResponse((r) => r.request() === old);
    hold.resolve();
    expect((await answered).status()).toBe(400);
    await expect(page).toHaveURL(new RegExp('#/own/' + id + '$'));
  } finally {
    hold.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await cleanup(x.root, x.app);
  }
});
