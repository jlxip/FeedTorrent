import type { Capabilities } from './types.js';
export function renderCapabilities(caps: Capabilities | undefined | null) {
  if (!caps) return;
  const field = (id: string, visible: boolean) => {
    document
      .getElementById(id)
      ?.closest<HTMLElement>('.field')
      ?.toggleAttribute('hidden', !visible);
  };
  document.getElementById('storage-settings')!.hidden = !caps.download_directory;
  field('peer-port', caps.peer_port);
  field('seed-by-default', caps.seed_setting);
  for (const id of [
    'dht-bridge',
    'dht-gateway-enabled',
    'dht-gateway-listen',
    'dht-gateway-publish',
  ])
    field(id, caps.gateway_server);
  for (const id of ['post-mode', 'reader-post-mode']) {
    field(id, caps.mirror);
    if (!caps.mirror) (document.getElementById(id) as HTMLSelectElement).value = 'current_catalog';
  }
  for (const id of ['post-limit-help', 'reader-post-limit-help']) {
    const e = document.getElementById(id)!;
    e.textContent = caps.mirror
      ? 'Maximum size of each automatically downloaded torrent, including catalogs and content in either recursive mirror mode. This is not a total storage quota. Download once does not change this limit.'
      : 'Maximum size of each automatically downloaded catalog. This is not a total storage quota. Download once does not change this limit.';
  }
  for (const id of ['application-version', 'application-update'])
    if (!caps.application_update) document.getElementById(id)!.hidden = true;
  for (const id of ['own-export-full', 'own-author-help', 'own-import-hint'])
    document.getElementById(id)!.hidden = !caps.full_backup;
  (document.getElementById('own-import-password') as HTMLInputElement).required = !caps.full_backup;
  field('browser-dht-mode', caps.gateway_client);
  for (const id of ['browser-storage', 'browser-limits'])
    document.getElementById(id)!.hidden = !caps.gateway_client;
  document
    .getElementById('dht-gateway-status')!
    .closest<HTMLElement>('.field')
    ?.toggleAttribute('hidden', !caps.gateway_server);
}
