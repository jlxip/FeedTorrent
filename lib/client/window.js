import { WindowTorrents } from './transport.js';
import { WindowTorrentPort } from './port.js';
import { createStorage } from './storage.js';
export { createStorage };
export function attachTransport(
  port,
  { storage = createStorage(), seeding = false, ...options } = {},
) {
  return new WindowTorrentPort(
    port,
    (sources, onProgress) =>
      new WindowTorrents({ ...options, storage, seeding, sources, onProgress }),
    () => storage.clearCache(),
    options.iceServers,
  );
}
