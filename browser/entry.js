import '../initial-post.js';
import { BrowserApp, BrowserOwnerBusyError } from './runtime.js';
import { registerFullReset } from './reset.js';
const app = new BrowserApp();
function notice(error) {
  const alert = document.getElementById('notice');
  const content = alert.firstElementChild;
  const message = document.createElement('p');
  message.textContent = String(error.message || error);
  content.replaceChildren(message);
  if (error instanceof BrowserOwnerBusyError) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn';
    retry.dataset.variant = 'outline';
    retry.textContent = 'Retry';
    retry.addEventListener('click', () => location.reload());
    content.append(retry);
  }
  alert.hidden = false;
  document.getElementById('status').textContent = 'Unavailable';
  document.getElementById('network').textContent = '';
}
const resetting = registerFullReset(app, notice);
addEventListener('pagehide', (event) => {
  if (!event.persisted) void app.close().catch(() => {});
});
try {
  await app.start({ deferBackground: true });
  if (!resetting()) {
    window.feedtorrentServices = {
      capabilities: app.domain.capabilities,
      execute: app.execute.bind(app),
      events: app.events.bind(app),
      asset: app.asset.bind(app),
      resource: app.resource.bind(app),
      upload: app.upload.bind(app),
      storage: app.storageStatus.bind(app),
    };
    await import('../main.js');
    if (!resetting() && !app.closed) {
      app.startBackground();
      void app.transfers.verifyPaused();
    }
  }
} catch (error) {
  if (!resetting()) notice(error);
  await app.close({ retainOwner: resetting() && app.owner }).catch(() => {});
}
