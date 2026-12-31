import { expect, type Page } from '@playwright/test';
import { cleanup, type startApp } from './helpers.mjs';

// Release held requests first. A polling route can still be fetching from
// the app, and a disconnected browser can reject the removal itself.
export async function cleanupRoutes(
  page: Page,
  root: string,
  app?: Awaited<ReturnType<typeof startApp>>,
) {
  try {
    await page.unrouteAll({ behavior: 'wait' });
  } finally {
    await cleanup(root, app);
  }
}

export async function holdCreationResponse(page: Page, action: string, failure?: string) {
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let waiting = true;
  await page.route('**/api/creation', async (route) => {
    if (!waiting || route.request().postDataJSON().action !== action) return route.fallback();
    waiting = false;
    const response = await route.fetch();
    started.resolve();
    await release.promise;
    if (failure) return route.fulfill({ status: 404, json: { error: failure } });
    await route.fulfill({ response });
  });
  return { started: started.promise, release: release.resolve };
}

export async function duringList(page: Page, change: () => Promise<void>) {
  const pending = await holdCreationResponse(page, 'list');
  try {
    await pending.started;
    await change();
    const response = page.waitForResponse(
      (r) => r.url().endsWith('/api/creation') && r.request().postDataJSON().action === 'list',
    );
    pending.release();
    await (await response).finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
  } finally {
    pending.release();
  }
}

export async function draftBackup(app: Awaited<ReturnType<typeof startApp>>, password: string) {
  const backup = await fetch(app.url + '/api/publishing/backup?full=true', {
    headers: { Cookie: app.cookie },
  });
  expect(backup.ok).toBe(true);
  const zip = await backup.arrayBuffer();
  return async () => {
    const restored = await fetch(app.url + '/api/publishing/import', {
      method: 'POST',
      headers: {
        Cookie: app.cookie,
        Origin: app.url,
        'Content-Type': 'application/zip',
        'X-FeedTorrent-Password': Buffer.from(password).toString('hex'),
      },
      body: zip,
    });
    expect(restored.ok, await restored.text()).toBe(true);
  };
}
