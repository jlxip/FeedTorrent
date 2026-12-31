import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { cleanup, dhtNetwork, startApp, temporary, wait } from './helpers.mjs';
import { checkSignature } from './dht-gateway-fixture.mjs';
import { keysWithoutPosts } from './ownership-fixture.mjs';

test('native profile under a fixed key supports publication, recovery and local deletion', async ({
  page,
}) => {
  const root = await temporary();
  const network = await dhtNetwork({ verify: checkSignature });
  const apps: Awaited<ReturnType<typeof startApp>>[] = [];
  const args = ['--dht-bootstrap', network.bootstrap.map((n) => n.host + ':' + n.port).join(',')];
  const password = 'profile fixture password';
  try {
    const author = await startApp(join(root, 'author'), args);
    apps.push(author);
    await page.goto(author.url + '/#/library');
    await page.getByRole('button', { name: 'My profile', exact: true }).click();
    await page.getByRole('button', { name: 'Create profile', exact: true }).click();
    await expect(page.locator('#creation-title')).toHaveValue('Profile');
    await expect(page.getByRole('radiogroup', { name: 'Content type' })).toBeHidden();
    await page.locator('#creation-body').fill('About the author');
    await expect(page.locator('#creation-status')).toHaveText('Draft saved');
    const draftRoute = new URL(page.url()).hash;
    await page.reload();
    await page.locator('#transfers-nav').click();
    await page.getByRole('button', { name: 'My profile', exact: true }).click();
    await expect(page).toHaveURL((url) => url.hash === draftRoute);
    await expect(page.locator('#creation-body')).toHaveValue('About the author');
    await expect(page.locator('#creation-post-drafts li')).toHaveCount(0);
    expect((await author.api()).publishing.has_key).toBe(false);

    await page.locator('#creation-submit').click();
    await page.locator('#creation-password').fill(password);
    await page.locator('#creation-confirm').fill(password);
    await page.locator('#creation-password-submit').click();
    const published = await wait(
      async () => {
        const state = await author.api();
        return state.publishing.posts[0]?.published_sequence === '0' && state;
      },
      'first unsalted publication',
      90000,
    );
    const key = published.publishing.public_key;
    const id = createHash('sha1').update(Buffer.from(key, 'hex')).digest('hex');
    const magnet = 'magnet:?xs=urn:btpk:' + key;
    expect(published.publishing.posts[0]).toMatchObject({ id, magnet });
    await expect(page.locator('#own-preview')).toContainText('About the author');
    await expect(page.locator('#post-tree .post-row')).toHaveCount(0);

    const hash = await wait(
      async () => (await author.api()).posts.find((post: any) => post.id === id)?.head,
      'published profile catalog',
    );
    // A previous manual transfer was paused, then removed from this installation.
    const readerRoot = join(root, 'reader');
    const previous = await startApp(readerRoot);
    try {
      await previous.command({ type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + hash });
      await previous.command({ type: 'pause', id: hash });
      const target = { kind: 'unpin', id: hash };
      const { revision } = await previous.command({ type: 'preview_removal', target });
      await previous.command({ type: 'set_pin', id: hash, pinned: false, revision });
      await wait(async () => {
        const state = await previous.api();
        return !state.transfers.length && !state.cleanup.length;
      }, 'removed profile catalog');
    } finally {
      await previous.stop();
    }
    const reader = await startApp(readerRoot, args);
    apps.push(reader);
    const backup = await fetch(author.url + '/api/publishing/backup?full=false', {
      headers: { Cookie: author.cookie },
    });
    const imported = await fetch(reader.url + '/api/publishing/import', {
      method: 'POST',
      headers: {
        Cookie: reader.cookie,
        Origin: reader.url,
        'Content-Type': 'application/zip',
        'X-FeedTorrent-Password': Buffer.from(password).toString('hex'),
      },
      body: keysWithoutPosts(Buffer.from(await backup.arrayBuffer())),
    });
    expect(imported.ok).toBe(true);
    await page.goto(reader.url + '/#/library');
    const lookup = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/commands') &&
        response.request().postDataJSON()?.type === 'recover_profile',
    );
    await page.getByRole('button', { name: 'My profile', exact: true }).click();
    expect(await (await lookup).json()).toEqual({ id });
    await expect(page).toHaveURL(new RegExp('#/own/' + id + '/read'));
    await expect(page.locator('#own-preview')).toContainText('About the author');
    const catalog = await wait(async () => {
      const post = (await reader.api()).posts.find((p: any) => p.id === id);
      return post?.catalogs.find((c: any) => c.id === hash && c.ready && c.total > 0);
    }, 'verified recovery indexed the previously removed profile catalog');
    expect(catalog.name).toBe('Profile');
    const fullBackup = await fetch(reader.url + '/api/publishing/backup?full=true', {
      headers: { Cookie: reader.cookie },
    });
    expect(fullBackup.ok).toBe(true);
    await fullBackup.arrayBuffer();
    await page.locator('#own-toggle').click();
    await expect(page.locator('#own-body')).toHaveValue('About the author');
    await page.locator('#own-body').fill('Updated from another installation');
    await expect(page.locator('#own-draft-status')).toContainText('Unpublished changes');
    await page.locator('#own-publish').click();
    await page.locator('#own-publish-password').fill(password);
    await page.locator('#own-publish-submit').click();
    await wait(async () => {
      const post = (await reader.api()).publishing.posts[0];
      if (post?.state === 'Error') throw Error(post.error);
      return post?.published_sequence === '1';
    }, 'profile revision 1');
    await page.getByRole('button', { name: 'My profile', exact: true }).click();
    await expect(page.locator('#own-preview')).toContainText('Updated from another installation');

    const state = await reader.api();
    expect(state.library_posts.filter((p) => p.id === id)).toHaveLength(1);
    expect(state.posts.filter((p) => p.id === id)).toHaveLength(1);
    const feed = await reader.command({
      type: 'news_page',
      offset: 0,
      anchor: null,
      hide_read: false,
    });
    expect(feed.entries.filter((entry: any) => entry.post === id)).toHaveLength(1);

    await page.setViewportSize({ width: 320, height: 740 });
    const sections = page.getByRole('button', { name: 'Sections', exact: true });
    await sections.click();
    const profileControl = page.getByRole('button', { name: 'My profile', exact: true });
    await expect(profileControl).toBeEnabled();
    await expect
      .poll(async () => {
        const bounds = await profileControl.boundingBox();
        return !!bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320;
      })
      .toBe(true);
    await profileControl.click();
    await expect(sections).toHaveAttribute('aria-expanded', 'false');
    await page.setViewportSize({ width: 1280, height: 740 });

    await page.getByRole('button', { name: 'Delete profile', exact: true }).click();
    await expect(page.locator('#post-remove-dialog')).toBeVisible();
    await page.locator('#post-remove-submit').click();
    await expect(page).toHaveURL((url) => url.hash === '#/library');
    expect((await reader.api()).publishing.posts).toHaveLength(0);
    await expect(page.getByRole('button', { name: 'My profile', exact: true })).toBeVisible();
  } finally {
    await cleanup(root, ...apps, network);
  }
});

test('a remote profile that appears during creation blocks publishing and preserves the local draft', async ({
  page,
}) => {
  const root = await temporary();
  const network = await dhtNetwork({ verify: checkSignature });
  const apps: Awaited<ReturnType<typeof startApp>>[] = [];
  const args = ['--dht-bootstrap', network.bootstrap.map((n) => n.host + ':' + n.port).join(',')];
  const password = 'profile collision fixture';
  try {
    const author = await startApp(join(root, 'author'), args);
    apps.push(author);
    await author.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const rival = await startApp(join(root, 'rival'), args);
    apps.push(rival);
    const backup = await fetch(author.url + '/api/publishing/backup?full=false', {
      headers: { Cookie: author.cookie },
    });
    const imported = await fetch(rival.url + '/api/publishing/import', {
      method: 'POST',
      headers: {
        Cookie: rival.cookie,
        Origin: rival.url,
        'Content-Type': 'application/zip',
        'X-FeedTorrent-Password': Buffer.from(password).toString('hex'),
      },
      body: await backup.arrayBuffer(),
    });
    expect(imported.ok).toBe(true);
    const key = await wait(
      async () => (await rival.api()).publishing.public_key,
      'imported profile key',
    );
    const id = createHash('sha1').update(Buffer.from(key, 'hex')).digest('hex');
    expect(await rival.command({ type: 'recover_profile' })).toEqual({ id: null });
    const create = async (app: Awaited<ReturnType<typeof startApp>>, body: string) => {
      const draft = await app.api('/api/creation', { action: 'create_draft', profile: true });
      draft.draft.pages[0].body = body;
      const saved = await app.api('/api/creation', {
        action: 'save_draft',
        id: draft.id,
        revision: draft.revision,
        post: true,
        copy_files: true,
        draft: draft.draft,
      });
      return app.api('/api/creation', {
        action: 'bind_post',
        id: draft.id,
        revision: saved.revision,
        password,
        confirmation: password,
      });
    };
    const local = await create(rival, 'The local draft to preserve');
    const remote = await create(author, 'The remote profile');
    expect(local.id).toBe(id);
    expect(remote.id).toBe(id);
    await author.api('/api/publishing', { action: 'publish', ...remote, password });
    await wait(
      async () => (await author.api()).publishing.posts[0]?.published_sequence === '0',
      'original profile published',
    );
    await rival.api('/api/publishing', { action: 'publish', ...local, password });
    await wait(
      async () => (await rival.api()).publishing.posts[0]?.profile_conflict,
      'remote profile conflict',
    );
    await page.goto(rival.url + '/#/own/' + id);
    await expect(page.locator('#own-body')).toHaveValue('The local draft to preserve');
    await page.getByRole('button', { name: 'Open published profile', exact: true }).click();
    await expect(page).toHaveURL(/#\/read\?magnet=/);
    await expect(page.locator('#post-reading')).toContainText('The remote profile');
    expect((await rival.api()).posts.some((post: any) => post.id === id)).toBe(false);
    const saved = await rival.api('/api/publishing', { action: 'get_post', id });
    expect(saved.draft.pages[0].body).toBe('The local draft to preserve');
  } finally {
    await cleanup(root, ...apps, network);
  }
});
