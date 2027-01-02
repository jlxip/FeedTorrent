import WebTorrent, { Buffer, parseTorrent } from './webtorrent.js';
import { rtcConfig, webTorrentOptions } from '../../lib/client/webtorrent-options.js';
import { transferRecord } from './storage-state.js';
import { waitFor } from './wait.js';
const once = (target, event, signal) =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const cleanup = () => {
        signal?.removeEventListener('abort', abort);
        target.off('error', fail);
        target.off(event, done);
        target.off('close', closed);
      },
      done = (value) => {
        cleanup();
        resolve(value);
      },
      fail = (error) => {
        cleanup();
        reject(error);
      },
      closed = () => fail(Error('Torrent was stopped')),
      abort = () => fail(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    target.once(event, done);
    target.once('error', fail);
    target.once('close', closed);
  });
// WebTorrent's rescan updates the local bitfield, but only a network
// download announces new pieces to peers that already have our bitfield.
async function rescan(torrent) {
  const available = Uint8Array.from(torrent.pieces, (_, i) => torrent.bitfield.get(i));
  await new Promise((resolve, reject) => {
    torrent.rescanFiles((error) => (error ? reject(error) : resolve()));
  });
  if (!torrent.done) throw Error('Published files are not downloaded and verified');
  for (const wire of torrent.wires) {
    for (let i = 0; i < available.length; i++)
      if (!available[i] && !wire.peerPieces.get(i)) wire.have(i);
  }
}
function hasPermission(record) {
  return (
    record.payload_enabled || record.permission === 'explicit' || record.permission === 'recovery'
  );
}

// Opening replaces the saved fields, including the metainfo buffer.
// The derived file list and parsed metadata are non-enumerable.
function changedSince(record, saved) {
  return Object.keys(record).some((key) => record[key] !== saved[key]);
}

function transferKind(record, torrent) {
  return !torrent && record.meta?.catalog ? 'catalog' : record.kind;
}

export function retentionRecords(records, live) {
  return Object.values(records).map((record) => ({
    id: record.id,
    kind: transferKind(record, live?.get(record.id)),
  }));
}

export class Transfers {
  constructor({
    storage,
    records,
    retained = {},
    settings,
    save,
    saveSelection,
    changed,
    claim,
    beforeRescan,
    metadata = () => undefined,
  }) {
    this.saveSelection = saveSelection;
    this.metadata = metadata;
    this.claim = claim;
    this.beforeRescan = beforeRescan;
    this.retained = retained;
    this.storage = storage;
    this.records = records;
    this.settings = settings;
    this.save = save;
    this.changed = changed;
    this.authorizations = {};
    this.live = new Map();
    this.opening = new Map();
    this.priming = new Map();
    this.pendingPaused = new Map();
    this.restoredPauses = new WeakMap();
    this.pausing = new Map();
    this.closed = false;
    const self = this;
    this.Store = class {
      constructor(length, options) {
        this.hash = options.torrent.infoHash;
        this.length = length;
        this.chunkLength = length;
        this.total = options.length;
        this.closed = false;
      }
      put(index, bytes, cb) {
        self.storage
          .call({ op: 'put', hash: this.hash, index, data: new Uint8Array(bytes) })
          .then(() => cb(null), cb);
      }
      get(index, options, cb) {
        if (typeof options === 'function') {
          cb = options;
          options = {};
        }
        if (this.closed) {
          cb(Error('Store is closed'));
          return;
        }
        const total = Math.min(this.length, this.total - index * this.length),
          offset = options.offset || 0,
          length = options.length ?? total - offset;
        if (
          !Number.isInteger(index) ||
          index < 0 ||
          offset < 0 ||
          length < 0 ||
          offset + length > total
        ) {
          cb(Error('Invalid piece range'));
          return;
        }
        self.storage
          .call({ op: 'get', hash: this.hash, index, offset, length })
          .then(
            (bytes) => cb(null, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
            cb,
          );
      }
      close(cb) {
        this.closed = true;
        queueMicrotask(() => cb?.(null));
      }
      destroy(cb) {
        this.close(cb);
      }
    };
    this.client = new WebTorrent(webTorrentOptions(this.settings().webtorrent_stun_server));
    this.client.on('error', (error) => {
      this.error = String(error.message || error);
      changed();
    });
  }
  rtcConfig() {
    return rtcConfig(this.settings().webtorrent_stun_server);
  }
  async configure(previous) {
    this.client.tracker = { rtcConfig: this.rtcConfig() };
    const changed =
      JSON.stringify(previous.webtorrent_trackers) !==
      JSON.stringify(this.settings().webtorrent_trackers);
    for (const [id, torrent] of this.live) {
      const discovery = torrent.discovery;
      if (!discovery?.tracker || discovery.destroyed) continue;
      discovery._trackerOpts = { ...(discovery._trackerOpts || {}), rtcConfig: this.rtcConfig() };
      discovery.tracker._rtcConfig = this.rtcConfig();
      if (changed) {
        await new Promise((resolve) => discovery.tracker.destroy(() => resolve()));
        if (torrent.destroyed || discovery.destroyed) continue;
        const record = this.records[id];
        discovery._announce = [
          ...new Set([...(record?.sourceTrackers || []), ...this.settings().webtorrent_trackers]),
        ];
        discovery.tracker = discovery._createTracker();
      } else discovery.tracker.update();
    }
  }
  restore() {
    for (const record of Object.values(this.records)) {
      record.cachedFiles = undefined;
      if (!record.active && record.metainfo) {
        this.pendingPaused.set(record, {});
        if (record.payload_enabled && !record.user_paused)
          this.restoredPauses.set(record, record.metainfo);
      }
    }
  }
  openActive() {
    for (const record of Object.values(this.records)) {
      if (record.active && !this.live.has(record.id)) void this.open(record);
    }
  }
  verifyPaused() {
    this.verifyingPaused ??= this.scanPaused().finally(() => {
      this.verifyingPaused = null;
    });
    return this.verifyingPaused;
  }
  async scanPaused() {
    for (const [record, check] of this.pendingPaused) {
      if (this.closed) break;
      if (check.running) {
        await check.running;
        continue;
      }
      const { id, metainfo } = record;
      const current = () =>
        !this.closed &&
        this.pendingPaused.get(record) === check &&
        this.records[id] === record &&
        !record.active &&
        record.metainfo === metainfo;
      let completed = false;
      try {
        let first = true;
        while (current()) {
          const result = await this.storage.call({
            op: 'cached_step',
            id,
            metainfo: first ? metainfo : undefined,
          });
          first = false;
          if (!result) continue;
          completed = true;
          if (current()) {
            record.meta = result.meta;
            record.cachedFiles = result.files;
          }
          break;
        }
      } catch (error) {
        if (current()) check.error = error;
      } finally {
        if (!completed && !this.closed)
          await this.storage.call({ op: 'cancel_cached', id }).catch(() => {});
        if (this.pendingPaused.get(record) === check) {
          // A failed check is retryable. Never use an incomplete file list to
          // decide whether a pinned catalog still protects another transfer.
          if (completed || !current()) this.pendingPaused.delete(record);
          if (!this.closed) this.changed();
        }
      }
    }
  }
  failed(record, error) {
    record.error = String(error.message || error);
    this.changed();
  }
  async add(
    input,
    {
      permission = 'explicit',
      pinned = true,
      owner,
      origin,
      operation,
      readingPieces,
      stage,
      signal,
    } = {},
  ) {
    let meta, uri;
    if (typeof input === 'string') {
      const value = await this.storage.wasm({ op: 'inspect', uri: input });
      if (value.kind !== 'torrent') throw Error('Use Follow for a post magnet');
      uri = value.uri;
      meta = { id: value.id };
    } else {
      meta = await this.storage.wasm({
        op: 'inspect_torrent',
        summary: true,
        data: Array.from(input),
      });
    }
    const parsed = await parseTorrent(typeof input === 'string' ? uri : Buffer.from(input));
    const source = {
      id: meta.id,
      uri,
      metainfo: typeof input === 'string' ? null : new Uint8Array(input),
      name: meta.name || meta.id,
      kind: meta.catalog ? 'catalog' : 'torrent',
      sourceTrackers: parsed.announce || [],
    };
    const reserved = await this.claim(
      { id: meta.id, owner: owner || null, origin: origin || null, operation },
      { source, owner, permission, pinned, readingPieces, stage, signal },
    );
    if (!reserved) return null;
    const record = this.record(meta.id);
    if (record.active) void this.open(record);
    else if (this.pendingPaused.has(record)) void this.verifyPaused();
    return record;
  }
  // Compute a durable view without changing a live record while the write is pending.
  prepareAddition({ source, owner, permission, pinned, readingPieces }) {
    const { id } = source;
    const existing = this.records[id],
      retained = this.retained[id];
    // A manual add chooses the source again. A new magnet can reuse the
    // retained metadata and pieces, but supplies its own URI and trackers.
    const manual = pinned && permission === 'explicit';
    let initial = source;
    if (retained) {
      if (!manual) initial = retained;
      else if (!source.metainfo)
        initial = { ...retained, uri: source.uri, sourceTrackers: source.sourceTrackers };
    }
    const record =
      existing ||
      transferRecord({
        ...initial,
        active: true,
        payload_enabled: false,
        permission,
        pinned,
        owners: owner ? [owner] : [],
        error: '',
      });
    const changes = {};
    if (existing) {
      if (owner && !record.owners.includes(owner)) changes.owners = [...record.owners, owner];
      if (pinned) changes.pinned = true;
      if (
        permission === 'explicit' ||
        (permission === 'recovery' && record.permission === 'policy' && !record.payload_enabled)
      )
        changes.permission = permission;
    }
    if (!record.metainfo && !this.live.has(id)) {
      const bytes = source.metainfo || this.metadata(id);
      if (bytes) changes.metainfo = new Uint8Array(bytes);
    }
    const state = { transfers: { ...this.records, [id]: { ...record, ...changes } } };
    if (!existing && retained) {
      state.retained = { ...this.retained };
      delete state.retained[id];
    }
    return {
      id,
      state,
      // Explicitly re-adding a removed torrent clears its old pause. Duplicates
      // must preserve the state of a transfer still present in the library.
      reactivate: !existing && manual,
      install: () => {
        Object.assign(record, changes);
        if (!record.active && changes.metainfo) this.pendingPaused.set(record, {});
        if (existing) return;
        this.records[id] = record;
        if (retained) delete this.retained[id];
        else if (readingPieces?.size) this.prime(id, readingPieces);
      },
    };
  }
  prime(id, pieces) {
    const copy = async () => {
      for (const [index, bytes] of pieces)
        await this.storage.call({ op: 'put', hash: id, index, data: new Uint8Array(bytes) });
    };
    this.priming.set(
      id,
      copy()
        .catch(() => {})
        .finally(() => this.priming.delete(id)),
    );
  }
  open(record) {
    const { id } = record;
    const pending = this.opening.get(id);
    if (pending) return pending.promise;
    const controller = new AbortController();
    const promise = this.openTorrent(record, controller.signal).catch(async (error) => {
      if (
        !controller.signal.aborted &&
        !this.closed &&
        record.active &&
        this.records[id] === record
      ) {
        // A live torrent can still lack validated metadata or a saved selection.
        // Discard it so the next open retries verification and persistence.
        this.failed(record, error);
        await this.stop(id);
      }
      throw error;
    });
    this.opening.set(id, { controller, promise });
    // The opening may be shared by background recovery and an explicit command.
    const finish = () => {
      if (this.opening.get(id)?.promise === promise) this.opening.delete(id);
    };
    promise.then(finish, finish);
    return promise;
  }
  cancelOpening(id) {
    const pending = this.opening.get(id);
    this.opening.delete(id);
    pending?.controller.abort(Error('Torrent was stopped'));
  }
  async openTorrent(record, signal) {
    if (this.live.has(record.id)) {
      const torrent = this.live.get(record.id);
      if (
        torrent.ready &&
        record.meta &&
        record.permission === 'explicit' &&
        !record.payload_enabled
      )
        await this.enablePayload(record, torrent);
      return torrent;
    }
    await this.priming.get(record.id);
    signal.throwIfAborted();
    if (this.closed) throw Error('Transfer engine closed');
    const before = { ...record };
    record.error = '';
    let source = record.metainfo ? Buffer.from(record.metainfo) : record.uri;
    if (record.metainfo) {
      source = await parseTorrent(source);
      signal.throwIfAborted();
      if (source.infoHash !== record.id || source.private)
        throw Error('Invalid cached torrent metadata');
      record.sourceTrackers ??= record.uri ? [] : source.announce;
      source.announce = record.sourceTrackers;
      if (record.uri) source.urlList = [];
    }
    if (this.closed || !record.active || this.records[record.id] !== record)
      throw Error('Torrent is paused or stopped');
    const torrent = this.client.add(source, {
      announce: this.settings().webtorrent_trackers,
      store: this.Store,
      storeCacheSlots: 4,
      skipVerify: false,
      destroyStoreOnDestroy: false,
      deselect: true,
    });
    this.live.set(record.id, torrent);
    torrent.on('error', (error) => {
      if (this.live.get(record.id) !== torrent) return;
      this.live.delete(record.id);
      this.failed(record, error);
    });
    torrent.on('warning', (error) => {
      if (this.live.get(record.id) !== torrent) return;
      if (!/^Connection error:/.test(String(error.message || error)))
        record.warning = String(error.message || error);
      this.changed();
    });
    torrent.on('wire', (wire) => {
      wire.on('error', () => {});
      this.changed();
    });
    torrent.on('done', () => {
      if (
        this.closed ||
        torrent.destroyed ||
        this.records[record.id] !== record ||
        this.live.get(record.id) !== torrent
      )
        return;
      const catalogDone =
        torrent.ready &&
        torrent.done &&
        record.active &&
        record.payload_enabled &&
        record.meta?.catalog;
      this.changed(catalogDone);
    });
    torrent.on('download', () => this.changed());
    torrent.on('upload', () => this.changed());
    // Metadata may arrive before the first ready event. Hold payload until inspection.
    torrent.on('metadata', () => {
      if (this.live.get(record.id) === torrent && torrent.private) {
        record.active = false;
        record.error = 'Private torrents are not supported in the browser';
        torrent.emit('error', Error(record.error));
        torrent.destroy();
        void this.save();
      }
    });
    if (!torrent.ready) await once(torrent, 'ready', signal);
    signal.throwIfAborted();
    if (torrent.private) throw Error('Private torrents are not supported in the browser');
    const meta = await waitFor(
      this.storage.wasm({
        op: 'inspect_torrent',
        summary: true,
        data: Array.from(torrent.torrentFile),
      }),
      signal,
    );
    signal.throwIfAborted();
    if (meta.id !== record.id) throw Error('Torrent identity mismatch');
    record.metainfo ??= new Uint8Array(torrent.torrentFile);
    record.name = torrent.name;
    record.kind = meta.catalog ? 'catalog' : 'torrent';
    record.meta = meta;
    record.error = '';
    // A held download still needs its metadata checkpoint. An authorized
    // one can reopen unchanged. A concurrent pause handles late metadata.
    const saveMetadata = record.payload_enabled
      ? changedSince(record, before)
      : record.permission !== 'explicit';
    if (record.active && saveMetadata) await this.save();
    if (record.payload_enabled || record.permission === 'explicit')
      await this.enablePayload(record, torrent);
    this.changed();
    return torrent;
  }
  // Pause may be waiting in either the command or storage queue. Block
  // publication immediately, keeping uncommitted changes out of other saves.
  async whilePausing(id, work) {
    this.pausing.set(id, (this.pausing.get(id) || 0) + 1);
    try {
      return await work();
    } finally {
      const remaining = this.pausing.get(id) - 1;
      if (remaining) this.pausing.set(id, remaining);
      else this.pausing.delete(id);
    }
  }
  async pause(id, commit) {
    const record = this.record(id);
    this.restoredPauses.delete(record);
    let saved, failure;
    try {
      saved = await this.whilePausing(id, () => commit(record));
    } catch (error) {
      failure = error;
    }
    // A failed save still stops the live torrent. Recheck its files without
    // waiting for unrelated startup scans. Retention must await this same check.
    const stopped = this.stop(id);
    // stop() cancels the opening synchronously. Finish saving metadata that
    // arrived during the pause write before the file scan can occupy the worker.
    let metadataError;
    const metadata =
      saved &&
      changedSince(record, saved) &&
      this.save().catch((error) => {
        metadataError = error;
      });
    const ready = Promise.all([stopped, metadata]);
    if (record.metainfo) {
      record.cachedFiles = undefined;
      const check = {};
      this.pendingPaused.set(record, check);
      check.running = ready
        .then(() => {
          if (this.pendingPaused.get(record) === check) return this.cached(record);
        })
        .catch((error) => {
          check.error = error;
        });
      this.changed();
      await check.running;
      check.running = null;
      failure ??= check.error;
    } else await ready;
    this.changed();
    if (failure) throw failure;
    if (metadataError) throw metadataError;
  }
  async enablePayload(record, torrent) {
    if (this.closed || !record.active || torrent.destroyed)
      throw Error('Torrent is paused or stopped');
    if (!torrent.ready || !record.meta) throw Error('Torrent metadata has not been validated');
    this.releases ??= new WeakMap();
    if (this.releases.has(torrent)) return this.releases.get(torrent);
    const release = (async () => {
      if (!record.payload_enabled) await this.saveSelection(record);
      if (this.closed || !record.active || torrent.destroyed)
        throw Error('Torrent is paused or stopped');
      if (torrent.pieces.length) torrent.select(0, torrent.pieces.length - 1);
    })();
    this.releases.set(torrent, release);
    try {
      await release;
    } catch (error) {
      this.releases.delete(torrent);
      throw error;
    }
  }
  async resume(id, approve, commit) {
    const record = this.record(id);
    const live = this.live.get(id);
    const ready = approve && live?.ready && record.meta && !record.payload_enabled;
    const permission = approve ? 'explicit' : record.permission;
    if (ready || !record.active || permission !== record.permission) {
      const changes = { active: true, permission };
      if (record.user_paused) changes.user_paused = false;
      if (ready) changes.payload_enabled = true;
      await commit(changes);
    } else if (approve) {
      // The manager can still have a blocked request for the same torrent.
      await commit(null);
    }
    this.pendingPaused.delete(record);
    this.restoredPauses.delete(record);
    if (ready) {
      await this.enablePayload(record, live);
    } else {
      // A magnet can wait for peers indefinitely. Keep the command queue available for pause.
      const opening = this.open(record);
      if (record.metainfo) await opening;
    }
    this.changed();
  }
  record(id) {
    const record = this.records[id];
    if (!record) throw Error('Torrent unavailable');
    return record;
  }
  async cached(record) {
    const check = this.pendingPaused.get(record);
    const { id, metainfo } = record;
    const result = await this.storage.call({ op: 'cached', id, metainfo });
    if (
      this.records[id] === record &&
      record.metainfo === metainfo &&
      this.pendingPaused.get(record) === check
    ) {
      this.pendingPaused.delete(record);
      record.meta = result.meta;
      record.cachedFiles = result.files;
    }
    return result.files;
  }
  async stop(id) {
    this.cancelOpening(id);
    const torrent = this.live.get(id);
    this.live.delete(id);
    this.pendingPaused.delete(this.records[id]);
    this.restoredPauses.delete(this.records[id]);
    if (torrent && !torrent.destroyed)
      await new Promise((resolve) => torrent.destroy({ destroyStore: false }, () => resolve()));
  }
  async remove(id, deleteFiles, commit = () => this.save()) {
    const record = this.records[id];
    // A prior cleanup may replay after a newer Remove kept the files.
    // Only re-adding the transfer puts those pieces back under management.
    if (!record && this.retained[id]) return commit();
    if (!record && !deleteFiles) throw Error('Torrent unavailable');
    if (record) record.active = false;
    await this.stop(id);
    // The reading cache writes independently of the WebTorrent connection.
    await this.priming.get(id);
    if (!deleteFiles) this.retained[id] = record;
    delete this.records[id];
    await commit();
    if (deleteFiles) await this.storage.call({ op: 'delete', hash: id });
    this.changed();
  }
  canResume(id) {
    const record = this.records[id];
    return (
      !!record &&
      (hasPermission(record) ||
        !record.metainfo ||
        !!record.error ||
        !!this.pendingPaused.get(record)?.error)
    );
  }
  view(record) {
    const torrent = this.live.get(record.id),
      cached = torrent ? undefined : record.meta,
      files = torrent?.files || record.cachedFiles || [],
      verified = Math.max(
        0,
        torrent?.downloaded ?? files.reduce((sum, f) => sum + (f.verified || 0), 0),
      ),
      total = torrent?.length ?? record.meta?.total ?? 0,
      ready = torrent?.done ?? (files.length > 0 && files.every((f) => f.ready));
    const permission = hasPermission(record)
      ? 'granted'
      : this.authorizations[record.id] || 'pending';
    const check = this.pendingPaused.get(record);
    const error = record.error || check?.error?.message || '';
    const state = error
      ? 'Error'
      : !record.active
        ? check
          ? 'Checking'
          : 'Paused'
        : !record.payload_enabled && permission === 'not_requested'
          ? 'Not downloaded'
          : !files.length
            ? 'Waiting for metadata'
            : !torrent?.ready
              ? 'Checking'
              : !record.payload_enabled
                ? permission === 'required'
                  ? 'Awaiting approval'
                  : permission === 'not_requested'
                    ? 'Not downloaded'
                    : 'Checking'
                : ready
                  ? 'Seeding'
                  : 'Downloading';
    return {
      id: record.id,
      name: cached?.name || record.name || record.id,
      state,
      error,
      warning: record.warning || '',
      active: record.active,
      verification_pending: record.active ? !torrent?.ready : !!check,
      verified,
      total,
      progress: total ? verified / total : ready ? 1 : 0,
      down: Math.max(0, Math.floor(torrent?.downloadSpeed || 0)),
      up: Math.max(0, Math.floor(torrent?.uploadSpeed || 0)),
      peers: torrent?.numPeers || 0,
      files: files.map((f) => ({
        name: f.path || f.name,
        length: f.length,
        verified: Math.max(0, f.downloaded ?? f.verified ?? 0),
        ready: (f.downloaded ?? f.verified) === f.length,
      })),
      save_path: '',
      held: !record.payload_enabled,
      can_resume: !record.payload_enabled && !record.active && this.canResume(record.id),
      approval_size: !record.payload_enabled && files.length ? total : null,
      kind: transferKind(record, torrent),
      post: record.owners[0] || null,
      pinned: record.pinned,
      protected_by: record.owners,
      used_by: record.owners,
      is_private: false,
    };
  }
  file(id, index, limit) {
    return this.read(id, index, limit, false);
  }
  bytes(id, index, limit = 8 * 1024 * 1024) {
    return this.read(id, index, limit, true);
  }
  async read(id, index, limit, asBytes) {
    const torrent = this.live.get(id);
    if (!torrent) {
      const record = this.record(id);
      if (!record.metainfo) throw Error('Waiting for torrent metadata');
      const request = { op: 'read_cached', id, index, limit, asBytes };
      return (
        (await this.storage.call(request)) ??
        this.storage.call({ ...request, metainfo: record.metainfo })
      );
    }
    if (!torrent.ready) throw Error('File is not downloaded and verified');
    const file = torrent.files[index];
    if (!file || file.downloaded !== file.length)
      throw Error('File is not downloaded and verified');
    if (limit !== undefined && file.length > limit) throw Error('Content metadata exceeds limit');
    // WebTorrent already reads an ArrayBuffer to construct a Blob. Avoid
    // creating and rereading a document-bound Blob for an internal query.
    if (!asBytes) return file.blob();
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length !== file.length) throw Error('File is incomplete');
    return bytes;
  }
  // Keep the checked transfer identities until the synchronous handoff
  // to the provider. A pause or replacement while saving still vetoes a PUT.
  async checkCatalogs(hashes, signal, { seeded, legacyReplay } = {}) {
    const checked = [];
    const current = (record, metainfo) => {
      signal?.throwIfAborted();
      // A v1 replay can reuse an intact, already paused replica. Check
      // its pieces without starting it. A new pause or replacement vetoes it.
      if (
        this.pausing.has(record.id) ||
        (!record.active && !(legacyReplay && this.restoredPauses.get(record) === metainfo))
      )
        throw Error('Published catalog is paused');
      if (record.error) throw Error(record.error);
      if (
        !metainfo ||
        !record.payload_enabled ||
        this.records[record.id] !== record ||
        record.metainfo !== metainfo
      )
        throw Error('Published files are not downloaded and verified');
    };
    for (const id of hashes) {
      const record = this.record(id),
        metainfo = record.metainfo;
      current(record, metainfo);
      checked.push({ record, metainfo });
      if (seeded?.has(id)) continue;
      let start = 0,
        sendMetadata = true;
      for (;;) {
        const next = await this.storage.call({
          op: 'check_catalog',
          id,
          metainfo: sendMetadata ? metainfo : undefined,
          start,
        });
        if (next === true) break;
        current(record, metainfo);
        // Another read can evict a layout between two chunks.
        sendMetadata = next === null;
        if (!sendMetadata) start = next;
      }
    }
    const assertReady = () => {
      for (const { record, metainfo } of checked) current(record, metainfo);
    };
    assertReady();
    return assertReady;
  }
  async seed(pack, owner, operation, signal) {
    signal?.throwIfAborted();
    const meta = await this.storage.wasm({
      op: 'inspect_torrent',
      summary: true,
      data: pack.metainfo,
    });
    const existing = this.records[meta.id];
    if (existing && !existing.active) {
      if ((await this.cached(existing)).some((file) => !file.ready))
        throw Error('Published files are not downloaded and verified');
      return existing;
    }
    // The protocol builder uses 16 KiB pieces for its generated torrents.
    const pieceLength = meta.piece_length || 16384;
    await this.storage.call({
      op: 'prepare',
      metainfo: new Uint8Array(pack.metainfo),
      pieceLength,
      files: pack.files,
    });
    signal?.throwIfAborted();
    const record = await this.add(new Uint8Array(pack.metainfo), {
      permission: 'explicit',
      pinned: false,
      owner,
      operation,
      signal,
    });
    if (!record.active) {
      const files = await this.cached(record);
      if (!files.every((file) => file.ready))
        throw Error('Published files are not downloaded and verified');
      return record;
    }
    const torrent = await waitFor(this.open(record), signal);
    if (torrent.ready && !torrent.done) {
      // A shared download checked its store before prepare wrote the local
      // pieces. Let queued cancellations win before touching the live torrent.
      await this.beforeRescan();
      signal?.throwIfAborted();
      if (!torrent.done) await waitFor(rescan(torrent), signal);
    }
    if (!torrent.done) await once(torrent, 'done', signal);
    return record;
  }
  async close() {
    this.closed = true;
    for (const id of this.opening.keys()) this.cancelOpening(id);
    await new Promise((resolve) => this.client.destroy(() => resolve()));
    this.live.clear();
  }
}
