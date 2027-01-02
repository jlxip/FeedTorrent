import WebTorrent, { prepareOffers } from './webtorrent.js';
import { webTorrentOptions } from './webtorrent-options.js';
import { attachDhtBridge } from './dht-bridge.js';
import { waitFor } from './wait.js';

const IDLE_TIMEOUT = 5 * 60_000;
const DISCOVERY_TIMEOUT = 15_000;
const MAX_CONNECTIONS = 8;

class ControlStore {
  get(_index, options, callback) {
    (callback || options)(Error('The DHT control swarm has no payload'));
  }

  put(_index, _bytes, callback) {
    callback(Error('The DHT control swarm does not store pieces'));
  }

  close(callback) {
    callback?.();
  }
  destroy(callback) {
    callback?.();
  }
}

function unavailable(message = 'No DHT bridge available') {
  return Object.assign(Error(message), { transient: true });
}

async function fetchControlTorrent(signal) {
  const response = await fetch(new URL('./dht-control.torrent', import.meta.url), { signal });
  if (!response.ok) throw unavailable('DHT control torrent unavailable');
  return response.arrayBuffer();
}

export class DhtDiscovery {
  constructor(settings, iceServers) {
    this.iceServers = iceServers;
    this.settings = settings;
    this.waiting = new Set();
    this.providers = new Map();
    this.active = 0;
  }

  async use(signal, operation) {
    ++this.active;
    clearTimeout(this.idle);
    try {
      await this.open(signal);
      return await operation();
    } finally {
      if (--this.active === 0 && this.client)
        this.idle = setTimeout(() => this.reset(), IDLE_TIMEOUT);
    }
  }

  async controlTorrent(signal) {
    if (this.metainfo) return this.metainfo;
    // A canceled lookup releases its own wait without interrupting other readers.
    if (!this.loading) {
      const controller = new AbortController();
      this.loading = { controller, promise: fetchControlTorrent(controller.signal), users: 0 };
    }
    const load = this.loading;
    ++load.users;
    try {
      this.metainfo = await waitFor(load.promise, signal);
      return this.metainfo;
    } finally {
      if (--load.users === 0) {
        this.loading = null;
        if (!this.metainfo) load.controller.abort();
      }
    }
  }

  async open(signal) {
    signal?.throwIfAborted();
    const { webtorrent_trackers: announce, webtorrent_stun_server: stun } = this.settings();
    if (!announce?.length) throw unavailable('No WebRTC trackers configured');
    const metainfo = new Uint8Array(await this.controlTorrent(signal));
    signal?.throwIfAborted();
    if (this.client) return;
    const options = webTorrentOptions(stun);
    if (this.iceServers) options.tracker.rtcConfig = { iceServers: this.iceServers };
    options.maxConns = MAX_CONNECTIONS;
    options.tracker.getAnnounceOpts = () => ({
      dhtControl: true,
      dhtSearching: this.waiting.size > 0 || (this.active > 0 && this.providers.size < 2),
    });
    const client = new WebTorrent(options);
    this.client = client;
    const fail = (error) => {
      if (this.client === client) this.reset(error);
    };
    client.on('error', fail);
    const torrent = client.add(metainfo, {
      announce,
      deselect: true,
      store: ControlStore,
      uploads: false,
    });
    this.cancelOffers = prepareOffers(client.tracker.rtcConfig, signal);
    torrent.on('error', fail);
    torrent.on('wire', (wire) => {
      let negotiated = false;
      const deadline = setTimeout(() => {
        if (!negotiated) wire.destroy();
      }, 3000);
      attachDhtBridge(wire, (provider) => {
        if (this.client !== client || !provider.id || wire.destroyed) return;
        negotiated = true;
        clearTimeout(deadline);
        const current = this.providers.get(provider.id);
        if (current && !current.wire.destroyed) {
          wire.destroy();
          return;
        }
        this.providers.set(provider.id, { ...provider, wire });
        this.notify();
      });
      wire.once('close', () => {
        clearTimeout(deadline);
        if (this.providers.get(wire.peerId)?.wire === wire) {
          this.providers.delete(wire.peerId);
          this.notify();
        }
      });
    });
  }

  notify() {
    for (const notify of this.waiting) notify();
  }

  available(predicate) {
    return [...this.providers.values()].filter(
      (provider) => !provider.wire.destroyed && predicate(provider),
    );
  }

  wait(predicate, signal, timeout = DISCOVERY_TIMEOUT) {
    signal?.throwIfAborted();
    const available = this.available(predicate);
    if (available.length) return Promise.resolve(available);
    if (!this.client) return Promise.reject(unavailable());
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.waiting.delete(wake);
        signal?.removeEventListener('abort', abort);
      };
      const wake = () => {
        const matches = this.available(predicate);
        if (!matches.length && this.client) return;
        cleanup();
        if (matches.length) resolve(matches);
        else reject(unavailable());
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        cleanup();
        const error = unavailable();
        if (timeout === DISCOVERY_TIMEOUT && !this.available(() => true).length) this.reset();
        reject(error);
      }, timeout);
      this.waiting.add(wake);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  prepareCatalog(signal) {
    if (!this.client || this.providers.size < 2) return;
    this.cancelOffers?.();
    this.cancelOffers = prepareOffers(this.client.tracker.rtcConfig, signal, true);
  }

  reset() {
    clearTimeout(this.idle);
    this.cancelOffers?.();
    this.cancelOffers = null;
    const client = this.client;
    this.client = null;
    this.providers.clear();
    this.notify();
    client?.destroy(() => {});
  }
}
