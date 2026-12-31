// Deliver real snapshots in the order observed by a reconnecting tab.
export async function controlNotifications(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    (window as any).EventSource = class extends EventTarget {
      constructor() {
        super();
        (window as any).__settingsEvents = this;
      }
      close() {}
    };
  });
  return (snapshot: unknown) =>
    page.evaluate(async (s) => {
      const events = (window as any).__settingsEvents;
      if (s === null) events.onerror();
      else events.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(s) }));
      await new Promise(requestAnimationFrame);
    }, snapshot);
}

// Hold only the refresh that follows a successful native command.
export async function holdConfirmation(
  page: import('@playwright/test').Page,
  type: string,
  fail = false,
) {
  const notify = await controlNotifications(page);
  const refreshing = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  let sent = 0,
    accepted = false,
    held = false;
  page.on('request', (request) => {
    if (!request.url().endsWith('/api/commands') || request.postDataJSON().type !== type) return;
    sent++;
  });
  page.on('response', (response) => {
    if (
      response.url().endsWith('/api/commands') &&
      response.ok() &&
      response.request().postDataJSON().type === type
    )
      accepted = true;
  });
  await page.route('**/api/snapshot', async (route) => {
    if (!accepted || held) return route.continue();
    held = true;
    refreshing.resolve();
    await resume.promise;
    if (fail) return route.fulfill({ status: 503, json: { error: 'No updated view' } });
    return route.continue();
  });
  return { refreshing: refreshing.promise, release: resume.resolve, count: () => sent, notify };
}
