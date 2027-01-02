import {
  publicationIdentity,
  verifyMetadata,
  verifyCatalogItem,
  verifyCatalogSource,
  metadataInfoHash,
  infoHash,
} from './protocol.js';
import { createStorage } from './storage.js';
import { createRecords } from './records.js';
import { createPublisher } from './publisher.js';
import { torrentSources } from './sources.js';
import { TorrentPort } from './port.js';
import { loadProtocol } from './protocol-loader.js';
export { createStorage, loadProtocol, TorrentPort, createRecords, createPublisher };
export const MAX_RANGE_BYTES = 1024 * 1024;
const MAX_METADATA_BYTES = 40 * 1024 * 1024;
let serial = 0;
const fail = (code, message) => Object.assign(Error(message), { code });
const cancelled = () => fail('CANCELLED', 'Publication is closed');
// Count traversal work separately from the unique metadata cache. Every
// reference consumes a visit and its item bytes, even under a different prefix.
function enumerationBudget(signal, maxVisits = 1024, maxBytes = MAX_METADATA_BYTES) {
  let visits = 0,
    bytes = 0;
  return (depth, length = 0) => {
    signal.throwIfAborted();
    if (depth > 16) throw fail('INVALID_PUBLICATION', 'Catalog nesting exceeds limit');
    if (visits >= maxVisits)
      throw fail('INVALID_PUBLICATION', 'Publication traversal exceeds its visit budget');
    if (!Number.isSafeInteger(length) || length < 0 || length > maxBytes - bytes)
      throw fail('INVALID_PUBLICATION', 'Catalog items exceed their traversal byte budget');
    visits++;
    bytes += length;
  };
}
// IDs duplicate inherited prefixes for each output. Charge their UTF-16
// units before copying path references or joining strings. Nonempty components
// make the number of retained path references proportional to this budget too.
function enumerationPaths(signal, maxBytes = MAX_METADATA_BYTES) {
  let remaining = Math.floor(maxBytes / 2);
  return (prefix, components) => {
    signal.throwIfAborted();
    let units = Math.max(0, prefix.length + components.length - 1);
    const check = () => {
      if (units > remaining)
        throw fail('INVALID_PUBLICATION', 'Publication paths exceed their text budget');
    };
    check();
    for (const group of [prefix, components]) {
      for (let index = 0; index < group.length; index++) {
        signal.throwIfAborted();
        units += group[index].length;
        check();
      }
    }
    remaining -= units;
    const path = [...prefix, ...components];
    return { id: path.join('/'), path: Object.freeze(path) };
  };
}
function inBounds(offset, length, size) {
  return (
    Number.isSafeInteger(offset) &&
    Number.isSafeInteger(length) &&
    offset >= 0 &&
    length >= 0 &&
    offset + length <= size
  );
}
function path(value) {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some(
      (p) =>
        typeof p !== 'string' || !p || p === '.' || p === '..' || /[\x00-\x1f\x7f/\\:]/.test(p),
    )
  )
    throw fail('INVALID_PUBLICATION', 'Invalid publication path');
  return [...value];
}
export async function createClient({
  port,
  io,
  identity: given,
  sources,
  storage = createStorage(),
  protocol,
  onProgress = () => {},
} = {}) {
  const client = new PublicationClient({
    io,
    identity: given,
    sources,
    storage,
    protocol,
    onProgress,
  });
  if (port) {
    if (io) throw new TypeError('Choose a port or transport');
    client.io = new TorrentPort(
      port,
      (session, value) => client.progress(session, value),
      () => void client.close(),
    );
    client.ownsPort = true;
  }
  if (!client.io?.call) throw new TypeError('Expected a Window transport port');
  try {
    client.protocol ||= await loadProtocol(undefined, client.lifetime.signal);
    if (client.io.closed) throw cancelled();
  } catch (error) {
    if (client.ownsPort) client.io.close();
    throw error;
  }
  if (client.identity) {
    client.records = createRecords({
      io: client.io,
      storage,
      identity: client.identity,
      verify: client.protocol.verify,
    });
    client.publisher = createPublisher({
      storage,
      identity: client.identity,
      verify: client.protocol.verify,
      records: client.records,
    });
  }
  return client;
}
class PublicationClient {
  constructor({ io, identity, sources, storage, protocol, onProgress }) {
    this.io = io;
    this.identity = identity ? publicationIdentity(identity) : null;
    this.sources = torrentSources(sources);
    this.lifetime = new AbortController();
    this.storage = storage;
    this.protocol = protocol;
    this.onProgress = onProgress;
    this.handles = new Set();
    this.jobs = new Set();
    this.watchers = new Set();
    this.closed = false;
  }
  check() {
    if (this.closed) throw cancelled();
  }
  progress(session, value) {
    for (const job of this.jobs)
      if (job.session === session) {
        if (value.replicas) job.replication(value.replicas);
        if (value.error) job.seedingError(value.error);
      }
    this.onProgress(session, value);
  }
  async openPublication({
    infoHash: fixed,
    signal,
    waitForFinal = false,
    onDiscovery = () => {},
  } = {}) {
    this.check();
    signal = AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : [])]);
    if (signal.aborted) throw signal.reason;
    if (!fixed && !this.identity)
      throw fail('INVALID_PUBLICATION', 'Expected an identity or fixed infohash');
    const lifetime = new AbortController();
    let record = null,
      lookup = Promise.resolve(),
      publication;
    const abort = () => lifetime.abort(signal.reason || cancelled());
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (fixed) infoHash(fixed);
      else {
        let accept, reject;
        const first = new Promise((yes, no) => {
          accept = yes;
          reject = no;
        });
        lookup = this.records
          .resolveRecord(this.sources, {
            signal: lifetime.signal,
            onStatus: onDiscovery,
            onRecord: (value) => {
              if (!waitForFinal) accept(value);
            },
          })
          .then(
            (value) => {
              accept(value);
              return value;
            },
            (error) => {
              reject(error);
              throw error;
            },
          );
        void lookup.catch(() => {});
        record = await first;
        if (!record) throw fail('NO_PUBLICATION', 'No publication was found');
        fixed = record.infoHash;
      }
      publication = new Publication(this, fixed, record, lifetime);
      this.handles.add(publication);
      await this.io.call(
        'create',
        { session: publication.session, sources: this.sources },
        lifetime.signal,
      );
      publication.root = await publication.metadata(
        fixed,
        undefined,
        lifetime.signal,
        this.identity ? 'catalog' : undefined,
      );
      if (this.identity) verifyCatalogSource(publication.root.source, this.identity);
      publication.lookup = lookup;
      void lookup.catch((error) => {
        if (error.verifiedConflict) publication.error = error;
      });
      if (this.records)
        publication.unwatch = this.records.watchRecord(
          (state) => {
            if (
              state.blocked &&
              (!record || BigInt(state.record.sequence) >= BigInt(record.sequence))
            )
              publication.error = fail(
                'PUBLICATION_CONFLICT',
                'Conflicting signed publications exist',
              );
          },
          (error) => {
            publication.error = error;
          },
        );
      return publication;
    } catch (error) {
      lifetime.abort(error);
      if (publication) await publication.close();
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
  watch(onChange, { onError = () => {} } = {}) {
    this.check();
    if (!this.records)
      throw fail('INVALID_PUBLICATION', 'A fixed snapshot has no mutable identity');
    const controller = new AbortController();
    let active = true,
      timer,
      last;
    const deliver = (value) => {
      const key = value.sequence + ':' + value.value;
      if (active && key !== last) {
        last = key;
        onChange(value);
      }
    };
    const unwatch = this.records.watchRecord(
      (state) => {
        if (active)
          state.blocked
            ? onError(fail('PUBLICATION_CONFLICT', 'Conflicting signed publications exist'))
            : state.record && deliver(state.record);
      },
      (error) => {
        if (active) onError(error);
      },
    );
    const poll = async () => {
      try {
        await this.records.resolveRecord(this.sources, {
          signal: controller.signal,
          onRecord: deliver,
        });
      } catch (error) {
        if (active) onError(error);
      } finally {
        if (active) timer = setTimeout(poll, 15 * 60 * 1000);
      }
    };
    const stop = () => {
      active = false;
      clearTimeout(timer);
      controller.abort(cancelled());
      unwatch();
      this.watchers.delete(stop);
    };
    this.watchers.add(stop);
    void poll();
    return stop;
  }
  async prepare({ name = 'publication', entries, signal } = {}) {
    this.check();
    signal = AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : [])]);
    if (!this.identity) throw fail('INVALID_PUBLICATION', 'Publishing requires a public identity');
    if (!Array.isArray(entries) || !entries.length || entries.length > 15)
      throw fail('INVALID_PUBLICATION', 'Expected 1..15 publication entries');
    const rows = [],
      parts = new Map(),
      seen = new Set();
    for (const entry of entries) {
      signal.throwIfAborted();
      const itemPath = path(entry.path),
        id = itemPath.join('/');
      if (itemPath.length !== 1 || seen.has(id) || !id.endsWith('.torrent'))
        throw fail('INVALID_PUBLICATION', 'Expected unique .torrent items at the catalog root');
      seen.add(id);
      let metadata, blob;
      if (entry.data !== undefined) {
        if (!(entry.data instanceof Blob) || entry.metadata !== undefined)
          throw fail('INVALID_PUBLICATION', 'Choose immutable bytes or existing metainfo');
        blob = entry.data;
        const pieceLength = 262144,
          hashes = [];
        for (let offset = 0; offset < blob.size; offset += pieceLength) {
          const piece = await blob.slice(offset, offset + pieceLength).arrayBuffer();
          signal.throwIfAborted();
          const hash = await crypto.subtle.digest('SHA-1', piece);
          signal.throwIfAborted();
          hashes.push(...new Uint8Array(hash));
        }
        const built = this.protocol.call({
          op: 'file',
          name: entry.name || itemPath.at(-1).slice(0, -8),
          size: blob.size,
          pieceLength,
          hashes,
          trackers: this.sources.trackers,
        });
        metadata = new Uint8Array(built.metadata);
      } else if (entry.metadata instanceof Uint8Array) metadata = entry.metadata.slice();
      else throw fail('INVALID_PUBLICATION', 'Expected immutable bytes or existing metainfo');
      const hash = await metadataInfoHash(metadata);
      signal.throwIfAborted();
      const meta = await verifyMetadata(metadata, hash);
      signal.throwIfAborted();
      if (meta.kind === 'catalog')
        throw fail('INVALID_PUBLICATION', 'Publishing nested catalogs is not supported');
      rows.push({ path: itemPath, metadata: [...metadata] });
      if (!parts.has(hash) || blob)
        parts.set(hash, { infoHash: hash, metadata, kind: hash, ...(blob ? { blob } : {}) });
    }
    const built = this.protocol.call({
      op: 'catalog',
      name,
      identity: this.identity,
      entries: rows,
      trackers: this.sources.trackers,
    });
    const metadata = new Uint8Array(built.metadata),
      blob = new Blob([new Uint8Array(built.payload)]);
    parts.set(built.infoHash, { infoHash: built.infoHash, metadata, blob, kind: built.infoHash });
    return Object.freeze({ infoHash: built.infoHash, parts: [...parts.values()] });
  }
  async publish({ signer, expected, previous, onStatus = () => {}, signal, ...content } = {}) {
    this.check();
    if (!this.publisher || typeof signer !== 'function')
      throw fail('INVALID_PUBLICATION', 'Expected a synchronous Worker signer');
    if (previous && (!this.jobs.has(previous._job) || !previous._job.active))
      throw fail(
        'INVALID_PUBLICATION',
        'Previous publication belongs to another client or is closed',
      );
    const snapshot = await this.prepare({ ...content, signal });
    this.check();
    const job = new this.publisher.PublicationJob({
      io: this.io,
      sources: this.sources,
      publicKey: this.identity.key,
      verify: this.protocol.verify,
      sign: signer,
      onStatus,
    });
    job.target = this.protocol.call({ op: 'identity', ...this.identity }).target;
    this.jobs.add(job);
    job.onStop = () => this.jobs.delete(job);
    try {
      await job.start(
        snapshot,
        AbortSignal.any([this.lifetime.signal, job.lifetime.signal, ...(signal ? [signal] : [])]),
        { expected, previous: previous?._job },
      );
    } catch (error) {
      this.jobs.delete(job);
      throw error;
    }
    return Object.freeze({
      _job: job,
      status: () => job.current(),
      replicas: () => job.current().replicas,
      announce: () => job.announce(),
      close: () => job.stop(),
    });
  }
  close() {
    return (this.closing ||= (async () => {
      this.closed = true;
      this.lifetime.abort(cancelled());
      for (const stop of [...this.watchers]) stop();
      await Promise.allSettled([...this.handles].map((h) => h.close()));
      await Promise.allSettled([...this.jobs].map((j) => j.stop()));
      this.jobs.clear();
      if (this.ownsPort) this.io.close();
    })());
  }
}
class Publication {
  constructor(client, hash, record, lifetime) {
    this.client = client;
    this.infoHash = hash;
    this.record = record;
    this.lifetime = lifetime;
    this.session = 'torrent:' + ++serial;
    this.metadataBytes = 0;
    this.metas = new Map();
    this.pending = new Map();
    this.watches = new Set();
    this.closed = false;
  }
  check() {
    this.client.check();
    if (this.closed) throw cancelled();
    if (this.error) throw this.error;
  }
  async operation(signal, work) {
    this.check();
    const controller = new AbortController(),
      signals = [this.lifetime.signal, ...(signal ? [signal] : [])];
    const abort = () => controller.abort(signals.find((s) => s.aborted)?.reason || cancelled());
    for (const s of signals) s.addEventListener('abort', abort, { once: true });
    if (signals.some((s) => s.aborted)) abort();
    try {
      if (controller.signal.aborted) throw controller.signal.reason;
      const result = await work(controller.signal);
      this.check();
      return result;
    } finally {
      for (const s of signals) s.removeEventListener('abort', abort);
    }
  }
  async shared(key, signal, work) {
    signal.throwIfAborted();
    let job = this.pending.get(key);
    if (!job) {
      const controller = new AbortController();
      job = { controller, readers: 0 };
      this.pending.set(key, job);
      job.promise = Promise.resolve()
        .then(() => {
          controller.signal.throwIfAborted();
          return work(controller.signal);
        })
        .finally(() => {
          if (this.pending.get(key) === job) this.pending.delete(key);
        });
    }
    job.readers++;
    return new Promise((resolve, reject) => {
      let waiting = true;
      const finish = (callback, value) => {
        if (!waiting) return;
        waiting = false;
        signal.removeEventListener('abort', abort);
        if (!--job.readers && this.pending.get(key) === job) {
          // The last subscriber left early. A retry in the same turn
          // must not join an operation that is being cancelled.
          this.pending.delete(key);
          job.controller.abort(signal.reason);
        }
        callback(value);
      };
      const abort = () => finish(reject, signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      job.promise.then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error),
      );
    });
  }
  async metadata(hash, metadata, signal, kind) {
    signal.throwIfAborted();
    if (this.metas.has(hash)) return this.metas.get(hash);
    return this.shared(hash, signal, async (signal) => {
      const bytes = await this.client.io.call(
        'metadata',
        { session: this.session, infoHash: hash, metadata, kind },
        signal,
      );
      const result = await verifyMetadata(bytes, hash);
      signal.throwIfAborted();
      if (this.metadataBytes + bytes.byteLength > MAX_METADATA_BYTES)
        throw fail('INVALID_PUBLICATION', 'Publication metadata exceeds its budget');
      this.metadataBytes += bytes.byteLength;
      this.metas.set(hash, result);
      return result;
    });
  }
  async entries({ signal } = {}) {
    return this.operation(
      signal,
      (signal) =>
        this.files ||
        this.shared('entries', signal, async (signal) => {
          const files = [],
            ids = new Set(),
            visit = enumerationBudget(signal),
            location = enumerationPaths(signal);
          const collect = async (meta, prefix, depth) => {
            signal.throwIfAborted();
            if (meta.kind === 'catalog') {
              for (const file of meta.files) {
                signal.throwIfAborted();
                if (file.padding) continue;
                if (file.path.length !== 1 || !file.filename.endsWith('.torrent')) {
                  add(meta, file, prefix);
                  continue;
                }
                const item = meta.items.find((item) => item.filename === file.filename);
                visit(depth + 1, item.length);
                const bytes = new Uint8Array(item.length);
                for (let offset = 0; offset < item.length; offset += MAX_RANGE_BYTES) {
                  signal.throwIfAborted();
                  const length = Math.min(MAX_RANGE_BYTES, item.length - offset),
                    part = await this.client.io.call(
                      'read',
                      {
                        session: this.session,
                        infoHash: meta.infoHash,
                        offset: item.offset + offset,
                        length,
                      },
                      signal,
                    );
                  signal.throwIfAborted();
                  if (part.length !== length)
                    throw fail('TRANSPORT_ERROR', 'Short catalog item read');
                  bytes.set(part, offset);
                }
                const child = await verifyCatalogItem(bytes, item);
                signal.throwIfAborted();
                await this.metadata(child.infoHash, child.metadata, signal, child.kind);
                await collect(child, [...prefix, ...item.path], depth + 1);
              }
            } else {
              for (const file of meta.files) {
                signal.throwIfAborted();
                if (!file.padding) add(meta, file, prefix);
              }
            }
          };
          const add = (meta, file, prefix) => {
            if (files.length >= 1024)
              throw fail('INVALID_PUBLICATION', 'Duplicate or excessive publication files');
            const { id, path } = location(prefix, file.path);
            if (ids.has(id))
              throw fail('INVALID_PUBLICATION', 'Duplicate or excessive publication files');
            ids.add(id);
            files.push(
              Object.freeze({
                id,
                path,
                size: file.length,
                infoHash: meta.infoHash,
                offset: file.offset,
              }),
            );
          };
          visit(0);
          await collect(this.root, [], 0);
          signal.throwIfAborted();
          this.files = Object.freeze(files);
          return this.files;
        }),
    );
  }
  async readRange(id, { offset, length, signal } = {}) {
    return this.operation(signal, async (signal) => {
      const file = (await this.entries({ signal })).find((f) => f.id === id);
      if (!file || !inBounds(offset, length, file.size) || length > MAX_RANGE_BYTES)
        throw fail('INVALID_RANGE', 'File range is out of bounds');
      return this.client.io.call(
        'read',
        { session: this.session, infoHash: file.infoHash, offset: file.offset + offset, length },
        signal,
      );
    });
  }
  async prefetch(id, ranges, { signal } = {}) {
    return this.operation(signal, async (signal) => {
      const file = (await this.entries({ signal })).find((f) => f.id === id);
      if (!file || !Array.isArray(ranges))
        throw fail('INVALID_RANGE', 'Prefetch range is out of bounds');
      const absolute = [];
      for (const range of ranges) {
        const { offset, length } = range ?? {};
        if (!inBounds(offset, length, file.size))
          throw fail('INVALID_RANGE', 'Prefetch range is out of bounds');
        absolute.push({ offset: file.offset + offset, length });
      }
      return this.client.io.call(
        'prefetch',
        { session: this.session, infoHash: file.infoHash, ranges: absolute },
        signal,
      );
    });
  }
  watch(callback, options) {
    this.check();
    if (!this.record) throw fail('INVALID_PUBLICATION', 'A fixed snapshot cannot be followed');
    const unwatch = this.client.watch((value) => {
      if (BigInt(value.sequence) > BigInt(this.record.sequence)) callback(value);
    }, options);
    const stop = () => {
      unwatch();
      this.watches.delete(stop);
    };
    this.watches.add(stop);
    return stop;
  }
  close() {
    return (this.closing ||= (async () => {
      this.closed = true;
      for (const stop of [...this.watches]) stop();
      this.unwatch?.();
      this.lifetime.abort(cancelled());
      await this.client.io.call('close', { session: this.session }).catch(() => {});
      this.client.handles.delete(this);
    })());
  }
}
