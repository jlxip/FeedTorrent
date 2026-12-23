import WebTorrent from './webtorrent.js';
export class SourcePreviews {
  constructor(storage, settings, reading) {
    this.reading = reading;
    this.storage = storage;
    this.settings = settings;
    this.active = new Map();
  }
  async resolve(uri, signal) {
    if (this.closed) throw Error('FeedTorrent is closed');
    if (this.active.size >= 4) throw Error('Preview is busy');
    const controller = new AbortController(),
      abort = () => controller.abort(signal.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    let finished;
    this.active.set(controller, new Promise((resolve) => (finished = resolve)));
    const timer = setTimeout(() => controller.abort(Error('Title unavailable')), 30000);
    let client;
    try {
      const inspected = await this.storage.wasm({ op: 'inspect', uri });
      controller.signal.throwIfAborted();
      uri = inspected.magnet || inspected.uri;
      const known = this.reading.source(uri);
      if (known) return { title: known.title };
      const target =
        inspected.kind === 'post'
          ? await this.reading.lookup(uri, controller.signal)
          : await this.storage.wasm({ op: 'source_preview_target', uri });
      controller.signal.throwIfAborted();
      let bytes = this.reading.metainfo(target.id);
      if (!bytes) {
        const settings = this.settings();
        client = new WebTorrent({
          dht: false,
          lsd: false,
          webSeeds: false,
          tracker: {
            rtcConfig: {
              iceServers: settings.webtorrent_stun_server
                ? [{ urls: 'stun:' + settings.webtorrent_stun_server }]
                : [],
            },
          },
        });
        bytes = await new Promise((resolve, reject) => {
          const stop = () => reject(controller.signal.reason || Error('Preview canceled'));
          controller.signal.addEventListener('abort', stop, { once: true });
          const finish = (error, data) => {
            controller.signal.removeEventListener('abort', stop);
            error ? reject(error) : resolve(data);
          };
          client.on('error', (error) => finish(error));
          // No application store, retained transfer or payload selection belongs to a preview.
          const Store = class {
            put(_index, _data, cb) {
              cb(Error('Preview does not accept content'));
            }
            get(_index, _options, cb) {
              if (typeof _options === 'function') cb = _options;
              cb(Error('Preview has no content'));
            }
            close(cb) {
              cb?.();
            }
            destroy(cb) {
              cb?.();
            }
          };
          const torrent = client.add(target.transportUri || target.uri, {
            announce: settings.webtorrent_trackers,
            store: Store,
            deselect: true,
            storeCacheSlots: 0,
          });
          torrent.on('error', (error) => finish(error));
          torrent.once('metadata', () => {
            try {
              if (torrent.metadata.length > 8 * 1024 * 1024)
                throw Error('Torrent metadata exceeds 8 MiB');
              const bytes = new Uint8Array(torrent.torrentFile);
              torrent.pause();
              finish(null, bytes);
            } catch (error) {
              finish(error);
            }
          });
          if (controller.signal.aborted) stop();
        });
      }
      controller.signal.throwIfAborted();
      const result = await this.storage.wasm({
        op: 'source_preview_title',
        uri,
        id: target.id,
        data: Array.from(bytes),
      });
      controller.signal.throwIfAborted();
      this.reading.keep(uri, {
        uri,
        id: target.id,
        title: result.title,
        root: target.root,
        metainfo: bytes,
      });
      return result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (client) await new Promise((resolve) => client.destroy(() => resolve()));
      this.active.delete(controller);
      finished();
    }
  }
  close() {
    this.closed = true;
    for (const controller of this.active.keys()) controller.abort(Error('FeedTorrent is closed'));
    return Promise.all(this.active.values());
  }
}
