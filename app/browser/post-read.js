import WebTorrent, { Buffer } from './webtorrent.js';
import { webTorrentOptions } from '../../lib/client/webtorrent-options.js';

const cacheBytes = 64 * 1024 * 1024;
const maxSources = 4;
const recentMs = 120000;

class ReadingStore {
  constructor(pieceLength) {
    this.pieceLength = pieceLength;
    this.chunkLength = pieceLength;
    this.pieces = new Map();
  }

  put(index, bytes, callback) {
    this.pieces.set(index, Buffer.from(bytes));
    queueMicrotask(() => callback(null));
  }

  get(index, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const bytes = this.pieces.get(index);
    const start = options?.offset || 0;
    queueMicrotask(() =>
      bytes
        ? callback(null, bytes.subarray(start, start + (options?.length ?? bytes.length)))
        : callback(Object.assign(Error('Piece unavailable'), { notFound: true })),
    );
  }

  close(callback) {
    queueMicrotask(() => callback?.(null));
  }
  destroy(callback) {
    this.pieces.clear();
    this.close(callback);
  }

  parts(offset, length) {
    const parts = [];
    while (length > 0) {
      const index = Math.floor(offset / this.pieceLength);
      const start = offset % this.pieceLength;
      const bytes = this.pieces.get(index);
      if (!bytes || bytes.length <= start) throw Error('Verified piece unavailable');
      const part = bytes.subarray(start, start + length);
      parts.push(part);
      offset += part.length;
      length -= part.length;
    }
    return parts;
  }
}

class Catalog {
  constructor(id, meta, metainfo, store, wasm) {
    Object.assign(this, { id, meta, metainfo, store, wasm });
    this.references = new Map();
    let offset = 0;
    this.offsets = meta.entries.map((entry) => {
      const start = offset;
      offset += entry.length;
      return start;
    });
  }

  get cost() {
    return this.meta.total + this.metainfo.length;
  }

  summary(phase = 'ready') {
    return { phase, id: this.id, name: this.meta.name, total: this.meta.total };
  }

  parts(index, limit) {
    const file = this.meta.files[index];
    if (!file?.ready || this.meta.entries[index].padding) throw Error('File unavailable');
    if (limit !== undefined && file.length > limit) throw Error('Content metadata exceeds limit');
    return this.store.parts(this.offsets[index], file.length);
  }

  file(index, type = 'application/octet-stream') {
    return new Blob(this.parts(index), { type });
  }

  async query(query, signal) {
    const { name, total, files } = this.meta;
    let data = {};
    if (query.type === 'reference' && query.index == null) {
      query = { ...query, index: this.references.get(query.id) };
    }
    for (;;) {
      signal?.throwIfAborted();
      const result = await this.wasm({
        op: 'post_read_query',
        id: this.id,
        name,
        total,
        files,
        metainfo: Array.from(this.metainfo),
        query,
        data,
      });
      signal?.throwIfAborted();
      if (!result.needs.length) {
        const { value, source_index: index } = result;
        if (query.type === 'reference' && index != null) this.references.set(query.id, index);
        const entries =
          query.type === 'page' ? value.entries : query.type === 'entry' ? [value] : [];
        for (const entry of entries)
          if (entry.infohash) this.references.set(entry.infohash, entry.index);
        return value;
      }
      for (const need of result.needs) {
        const key = 'file/' + need.id + '/' + need.index;
        if (need.kind !== 'file' || data[key]) throw Error('Catalog query did not converge');
        if (query.type === 'reference') data = {};
        try {
          const parts = this.parts(need.index, need.limit);
          const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts);
          data[key] = { bytes: Array.from(bytes), error: null };
        } catch (error) {
          data[key] = { bytes: null, error: String(error.message || error) };
        }
      }
    }
  }
}

// Even a refresh of the same catalog can have different signed extensions.
function checkRevision(old, id, root) {
  if (
    old.root.sequence === root.sequence &&
    (old.id !== id || !Buffer.from(old.root.record.value).equals(Buffer.from(root.record.value)))
  )
    throw Error('Conflicting post revision');
}

export class PostReading {
  constructor(storage, network, settings) {
    this.wasm = (request) => storage.wasm(request);
    this.network = network;
    this.settings = settings;
    this.catalogs = new Map();
    this.roots = new Map();
    this.pending = new Map();
    this.recent = new Map();
    this.active = new Map();
  }

  get(id) {
    const catalog = this.catalogs.get(id);
    if (!catalog) throw Error('Catalog is no longer cached');
    this.catalogs.delete(id);
    this.catalogs.set(id, catalog);
    return catalog;
  }

  source(uri) {
    const pending = this.pending.get(uri);
    if (pending) return pending;
    const preview = this.recent.get(uri);
    if (preview?.expires > performance.now()) return preview;
    this.recent.delete(uri);
    const root = this.roots.get(uri);
    const catalog = root && this.catalogs.get(root.id);
    if (catalog)
      return { uri, id: root.id, root, title: catalog.meta.name, metainfo: catalog.metainfo };
  }

  record(uri) {
    return this.source(uri)?.root?.record;
  }

  metainfo(id) {
    const catalog = this.catalogs.get(id);
    if (catalog) return catalog.metainfo;
    for (const entry of this.pending.values()) if (entry.id === id) return entry.metainfo;
    for (const entry of this.recent.values()) {
      if (entry.id === id && entry.expires > performance.now()) return entry.metainfo;
    }
  }

  checkedRoot(id, root) {
    const old = this.source(root.uri);
    if (!old?.root) return root;
    if (BigInt(old.root.sequence) > BigInt(root.sequence)) {
      // A newer signature can arrive during an approved download.
      if (old.id === id) return old.root;
      throw Error('Post has an older revision');
    }
    checkRevision(old, id, root);
    return root;
  }

  keep(key, entry) {
    if (entry.root) {
      const root = this.checkedRoot(entry.id, entry.root);
      entry = { ...entry, root };
      if (this.roots.get(key)?.id !== entry.id) this.roots.delete(key);
      const pending = this.pending.get(key);
      if (pending && pending.id !== entry.id) this.pending.delete(key);
      else if (pending && !entry.approval) {
        this.pending.set(key, { ...pending, root });
        return;
      }
    }
    this.recent.delete(key);
    const cache = entry.approval ? this.pending : this.recent;
    cache.delete(key);
    cache.set(key, entry.approval ? entry : { ...entry, expires: performance.now() + recentMs });
    if (cache.size > maxSources) cache.delete(cache.keys().next().value);
  }

  reusable(id, limit) {
    const catalog = this.catalogs.get(id);
    return catalog && (limit === null || catalog.meta.total <= limit) ? catalog : undefined;
  }

  remember(catalog, root, key = root?.uri) {
    if (root) {
      root = this.checkedRoot(catalog.id, root);
      this.roots.set(root.uri, { ...root, id: catalog.id });
      this.recent.delete(root.uri);
    }
    if (key) this.pending.delete(key);
    this.catalogs.delete(catalog.id);
    this.catalogs.set(catalog.id, catalog);
    let size = [...this.catalogs.values()].reduce((sum, item) => sum + item.cost, 0);
    for (const [id, item] of this.catalogs) {
      if (size <= cacheBytes || this.catalogs.size === 1) break;
      this.catalogs.delete(id);
      size -= item.cost;
    }
    for (const [uri, value] of this.roots) {
      if (!this.catalogs.has(value.id)) this.roots.delete(uri);
    }
    return catalog;
  }

  async lookup(uri, signal) {
    const magnet = new URL(uri);
    const record = await this.network.lookup(
      {
        key: magnet.searchParams.get('xs').slice('urn:btpk:'.length),
        salt: magnet.searchParams.get('s') || '',
        magnet: uri,
      },
      signal,
      { first: true },
    );
    signal.throwIfAborted();
    const target = await this.wasm({ op: 'source_preview_target', uri, record });
    signal.throwIfAborted();
    return {
      id: target.id,
      transportUri: target.uri,
      root: { uri, sequence: target.sequence, record },
    };
  }

  async postSource(uri, refresh, signal, progress) {
    let old = this.source(uri);
    if (!refresh && old) return old;
    progress?.({ phase: 'resolving' });
    const target = await this.lookup(uri, signal);
    old = this.source(uri) || old;
    if (old?.root) {
      if (BigInt(old.root.sequence) > BigInt(target.root.sequence)) return old;
      checkRevision(old, target.id, target.root);
      if (old.id === target.id) return { ...old, root: target.root };
    }
    return { ...target, metainfo: this.metainfo(target.id) };
  }

  async load({ source, approved, refresh }, signal, progress) {
    if (this.closed || this.active.size >= 4) throw Error('Post reader is busy');
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    let finish;
    this.active.set(
      controller,
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    let timer = setTimeout(() => controller.abort(Error('Post unavailable or timed out')), 30000);
    const stop = controller.signal;
    let client;
    try {
      stop.throwIfAborted();
      let uri, transportUri, id, metainfo, root, meta;
      if (source.kind === 'post') {
        const inspected = await this.wasm({ op: 'inspect', uri: source.uri });
        stop.throwIfAborted();
        if (inspected.kind !== 'post') throw Error('Invalid post magnet');
        uri = inspected.magnet;
      }
      const key = uri || JSON.stringify([source.parent, source.id, source.index]);
      const pending = this.pending.get(key);
      if (approved != null) {
        // An overlapping read may have consumed the approval. Only serve a
        // cached result if the requested source still refers to this catalog.
        if (!refresh && !pending && this.catalogs.has(approved)) {
          if (uri && this.roots.get(uri)?.id === approved) return this.get(approved).summary();
          if (!uri && source.id === approved) {
            const parent = this.catalogs.get(source.parent);
            const bytes = await parent
              ?.query({ type: 'reference', id: approved, index: source.index }, stop)
              .catch(() => null);
            stop.throwIfAborted();
            if (bytes && this.catalogs.has(approved)) return this.get(approved).summary();
          }
        }
        if (refresh || !pending || pending.id !== approved)
          throw Error('Approval expired. Refresh the post.');
        ({ uri, id, metainfo, root } = pending);
      } else if (!refresh && pending) {
        if (this.catalogs.has(pending.id))
          return this.remember(this.get(pending.id), pending.root, key).summary();
        return pending.approval;
      } else if (source.kind === 'post') {
        const target = await this.postSource(uri, refresh, stop, progress);
        stop.throwIfAborted();
        ({ id, root, metainfo, transportUri } = target);
        if (target.approval) {
          if (this.catalogs.has(id)) return this.remember(this.get(id), root, key).summary();
          this.keep(key, target);
          return target.approval;
        }
        // A catalog cached by hash alone still needs the source identity check.
        if (this.roots.get(uri)?.id === id && this.catalogs.has(id)) {
          return this.remember(this.get(id), root).summary();
        }
      } else {
        const parent = this.get(source.parent);
        id = source.id;
        uri = 'magnet:?xt=urn:btih:' + id;
        if (source.index == null && parent.references.has(id) && this.catalogs.has(id))
          return this.get(id).summary();
        metainfo = Uint8Array.from(
          await parent.query({ type: 'reference', id, index: source.index }, stop),
        );
        stop.throwIfAborted();
        if (this.catalogs.has(id)) return this.get(id).summary();
      }

      const inspect = async (bytes) => {
        const result = await this.wasm({
          op: 'post_read_inspect',
          uri,
          id,
          metainfo: Array.from(bytes),
          approved,
        });
        stop.throwIfAborted();
        const entry = { uri, id, root, title: result.name, metainfo: bytes };
        if (!result.allowed) {
          // A cached child may now be the root of a post. Inspect its source
          // before reuse, and ask for approval only for a new download.
          if (this.catalogs.has(id)) return this.remember(this.get(id), root, key).summary();
          entry.approval = {
            phase: 'approval',
            id,
            name: result.name,
            total: result.total,
            limit: result.limit,
          };
          this.keep(key, entry);
          return entry.approval;
        }
        if (root && !approved) this.keep(key, entry);
        meta = result;
      };
      stop.throwIfAborted();
      if (metainfo) {
        const response = await inspect(metainfo);
        if (response) return response;
        if (this.catalogs.has(id)) return this.remember(this.get(id), root, key).summary();
      } else progress?.({ phase: 'metadata' });
      const settings = this.settings();
      client = new WebTorrent(webTorrentOptions(settings.webtorrent_stun_server));
      let store;
      const Store = class extends ReadingStore {
        constructor(length) {
          super(length);
          store = this;
        }
      };
      const catalog = await new Promise((resolve, reject) => {
        stop.addEventListener('abort', () => reject(stop.reason), { once: true });
        client.on('error', reject);
        const torrent = client.add(metainfo ? Buffer.from(metainfo) : transportUri, {
          announce: settings.webtorrent_trackers,
          store: Store,
          deselect: true,
          storeCacheSlots: 0,
          uploads: 0,
        });
        torrent.on('error', reject);
        torrent.once('metadata', async () => {
          try {
            if (torrent.metadata.length > 8 * 1024 * 1024)
              throw Error('Torrent metadata exceeds 8 MiB');
            if (!meta) {
              metainfo = new Uint8Array(torrent.torrentFile);
              const response = await inspect(metainfo);
              if (response) {
                resolve(response);
                return;
              }
            }
            stop.throwIfAborted();
            if (torrent.infoHash !== id) throw Error('Torrent identity mismatch');
            let last = 0;
            const update = () => {
              last = performance.now();
              progress?.({
                phase: 'downloading',
                name: meta.name,
                total: meta.total,
                verified: torrent.downloaded,
              });
            };
            update();
            const restartIdleTimer = () => {
              clearTimeout(timer);
              timer = setTimeout(
                () => controller.abort(Error('Catalog download timed out')),
                180000,
              );
            };
            torrent.on('download', () => {
              restartIdleTimer();
              if (performance.now() - last >= 250) update();
            });
            restartIdleTimer();
            const complete = () => resolve(new Catalog(id, meta, metainfo, store, this.wasm));
            if (torrent.done) complete();
            else {
              torrent.once('done', complete);
              const select = () => {
                if (!torrent.done && !stop.aborted) torrent.select(0, torrent.pieces.length - 1);
              };
              if (torrent.ready) select();
              else torrent.once('ready', select);
            }
          } catch (error) {
            reject(error);
          }
        });
      });
      stop.throwIfAborted();
      if (!(catalog instanceof Catalog)) return catalog;
      await new Promise((resolve) => client.destroy(resolve));
      client = null;
      stop.throwIfAborted();
      return this.remember(catalog, root, key).summary();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (client) await new Promise((resolve) => client.destroy(resolve));
      this.active.delete(controller);
      finish();
    }
  }

  close() {
    this.closed = true;
    for (const controller of this.active.keys()) controller.abort(Error('FeedTorrent is closed'));
    this.catalogs.clear();
    this.roots.clear();
    this.pending.clear();
    this.recent.clear();
    return Promise.all(this.active.values());
  }
}
