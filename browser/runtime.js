import { migrateStorage } from './storage-state.js';
import { Storage } from './rpc.js';
import { Transfers } from './transfers.js';
import { Restorations } from './restoration.js';
import { Following } from './following.js';
import { Network } from './network.js';
import { PublicationVerification } from './publication-verification.js';
import { PostReading } from './post-read.js';
import { SourcePreviews } from './source-preview.js';
import { backup, readBackup } from './backup.js';
const uuid = () => crypto.randomUUID().replaceAll('-', '');
export class BrowserOwnerBusyError extends Error {
  constructor() {
    super('FeedTorrent is already active in another tab. Close it and retry.');
  }
}
// This adapter owns browser I/O. All application state is an opaque Rust checkpoint.
export class BrowserApp {
  constructor() {
    this.storage = new Storage();
    this.streams = new Set();
    this.imports = new Map();
    this.jobs = new Map();
    this.creating = new Map();
    this.generation = 0;
    this.closed = false;
    this.saving = Promise.resolve();
    this.commands = Promise.resolve();
    this.coreCommands = Promise.resolve();
    this.lastWarning = '';
  }
  start({ deferBackground = false } = {}) {
    if (!this.starting) this.starting = this.startOnce(deferBackground);
    return this.starting;
  }
  async acquireOwner() {
    if (this.owner) return;
    if (this.acquiring) return this.acquiring;
    this.acquiring = new Promise((resolve, reject) => {
      if (!navigator.locks) {
        reject(Error('This browser does not support Web Locks'));
        return;
      }
      this.lock = navigator.locks
        .request(
          'feedtorrent-browser-owner',
          { mode: 'exclusive', ifAvailable: true },
          async (lock) => {
            if (!lock) {
              reject(new BrowserOwnerBusyError());
              return;
            }
            this.owner = true;
            resolve();
            await new Promise((release) => (this.release = release));
            this.owner = false;
          },
        )
        .catch(reject);
    });
    try {
      await this.acquiring;
    } finally {
      this.acquiring = null;
    }
  }
  async startOnce(deferBackground) {
    if (this.closed) throw Error('FeedTorrent is closed');
    if (!isSecureContext) throw Error('FeedTorrent Web requires HTTPS or localhost');
    if (!navigator.locks || !navigator.storage?.getDirectory || !globalThis.RTCPeerConnection)
      throw Error(
        'This browser does not support the storage and WebRTC features FeedTorrent needs',
      );
    await this.acquireOwner();
    if (this.closed) throw Error('FeedTorrent is closed');
    await this.storage.call({ op: 'init' });
    const saved = await this.storage.call({ op: 'load' });
    const compact =
      saved?.version === 4 &&
      [saved.transfers, saved.retained].some((records) =>
        Object.values(records || {}).some((record) => record.meta || record.cachedFiles),
      );
    this.data = migrateStorage(saved, uuid());
    if (!saved) {
      const initial = await this.storage.wasm({ op: 'initial_post' });
      this.data.checkpoint = initial.checkpoint;
      this.data.initial_post = initial.id;
    }
    this.data.storage_namespace ||= uuid();
    this.data.retained ||= {};
    await this.storage.call({ op: 'namespace', value: this.data.storage_namespace });
    await this.storage.wasm({
      op: 'restore',
      checkpoint: this.data.checkpoint,
      now: Math.floor(performance.now()),
    });
    const transfers = Object.values(this.data.transfers).map(({ id, kind }) => ({ id, kind }));
    const loaded = await this.storage.wasm({
      op: 'app_load',
      checkpoint: this.data.application || null,
      legacy: saved?.version === 1 ? saved : null,
      transfers,
      now: Date.now(),
      elapsed: Math.floor(performance.now()),
    });
    const dirty = !this.data.checkpoint || (await this.storage.wasm({ op: 'dirty' }));
    const checkpoint = dirty ? await this.storage.wasm({ op: 'checkpoint' }) : this.data.checkpoint;
    const next = {
      version: 4,
      application: loaded.checkpoint ?? this.data.application,
      checkpoint,
      transfers: this.data.transfers,
      retained: this.data.retained,
      storage_namespace: this.data.storage_namespace,
      publication_checks: this.data.publication_checks || {},
      initial_post: this.data.initial_post || null,
    };
    if (
      compact ||
      saved?.version !== 4 ||
      !saved.storage_namespace ||
      !saved.retained ||
      loaded.checkpoint !== null ||
      checkpoint !== saved.checkpoint
    )
      await this.storage.call({ op: 'save', state: next });
    this.data = next;
    await this.refreshDomain();
    this.network = new Network(this.storage, () => this.domain.settings);
    this.verification = new PublicationVerification(this);
    this.reading = new PostReading(this.storage, this.network, () => this.domain.settings);
    this.previews = new SourcePreviews(this.storage, () => this.domain.settings, this.reading);
    this.transfers = new Transfers(
      this.storage,
      this.data.transfers,
      () => this.domain.settings,
      () => this.save(),
      (catalogDone) => this.transferChanged(catalogDone),
      this.data.retained,
      (options) => this.reserveSource(options),
      (id) => this.reading.metainfo(id),
    );
    this.following = new Following(this);
    this.restorations = new Restorations(this);
    await this.pruneSources();
    this.transfers.restore();
    if (!deferBackground) this.startBackground();
    return this;
  }
  startBackground() {
    if (this.closed || this.timer) return;
    this.transfers.openActive();
    this.recover = () => {
      if (document.visibilityState === 'visible') {
        this.transfers.openActive();
        this.verification.recover();
        void this.tick();
      }
    };
    addEventListener('online', this.recover);
    addEventListener('pageshow', this.recover);
    document.addEventListener('visibilitychange', this.recover);
    this.timer = setInterval(() => void this.tick(), 1000);
    this.restorations.pump();
    void this.following.pump();
    void this.pumpPublications().catch((error) => this.warning(error));
    void this.collect();
  }
  transferViews() {
    return this.transfers
      ? Object.values(this.data.transfers).map((r) => this.transfers.view(r))
      : [];
  }
  async refreshDomain() {
    this.domain = await this.storage.wasm({ op: 'app_view', transfers: this.transferViews() });
    return this.domain;
  }
  serializeCore(work) {
    const result = this.coreCommands.catch(() => {}).then(work);
    this.coreCommands = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  async persistCandidate(candidate, accept) {
    let committed;
    this.saving = this.saving
      .catch(() => {})
      .then(async () => {
        const previous = accept ? structuredClone(this.data.publication_checks) : null;
        accept?.();
        try {
          await this.storage.call({
            op: 'save',
            state: { ...this.data, application: candidate.checkpoint },
          });
        } catch (error) {
          if (previous) this.data.publication_checks = previous;
          throw error;
        }
        this.data.application = candidate.checkpoint;
        committed = await this.storage.wasm({ op: 'app_commit', token: candidate.token });
      });
    try {
      await this.saving;
    } catch (error) {
      await this.storage.wasm({ op: 'app_rollback', token: candidate.token });
      this.warning(error);
      throw error;
    }
    await this.refreshDomain();
    return committed.effects;
  }
  async transition(request, { accept, ...extra } = {}) {
    const previous = this.domain?.settings;
    const candidate = await this.storage.wasm({
      op: 'app_prepare',
      request,
      ...extra,
      now: Date.now(),
      running: [...this.jobs.keys()],
      creating: this.creating.size,
    });
    if (candidate.read_only) return candidate.reply;
    const effects = await this.persistCandidate(candidate, accept);
    for (const effect of effects) {
      switch (effect.type) {
        case 'create_torrent': {
          const d = effect.draft,
            task = { operation: d.operation, canceled: false };
          this.creating.set(d.id, task);
          task.promise = this.createTorrent(d, task);
          break;
        }
        case 'cancel_creation': {
          const task = this.creating.get(effect.id);
          if (task) task.canceled = true;
          break;
        }
        case 'unfollow': {
          const state = await this.storage.wasm({ op: 'state' });
          if (state.posts.some((p) => p.id === effect.id))
            await this.following.call({ op: 'unfollow', id: effect.id });
          await this.following.flush();
          break;
        }
        case 'configure':
          this.network.configure(previous);
          await this.transfers.configure(previous);
          break;
      }
    }
    this.changed();
    return candidate.reply;
  }
  core(request, extra) {
    return this.serializeCore(() => this.transition(request, extra));
  }
  reconcile() {
    return this.serializeCore(async () => {
      await this.storage.wasm({
        op: 'app_sync_posts',
        now: Math.floor(performance.now()),
        wall: Date.now(),
      });
      await this.following.flush();
      const candidate = await this.storage.wasm({
        op: 'app_reconcile',
        transfers: this.transferViews(),
        now: Date.now(),
        skip_unchanged: true,
      });
      if (!candidate) return;
      await this.persistCandidate(candidate);
    });
  }
  async reserveSource(options) {
    let catalog_reference = false,
      catalog_available = false;
    if (options.origin?.kind === 'catalog') {
      await this.resources({
        type: 'reference',
        parent: options.origin.parent,
        id: options.id,
        index: options.origin.index,
      });
      catalog_reference = true;
      catalog_available = !!this.data.transfers[options.origin.parent];
    }
    return this.serializeCore(async () => {
      const candidate = await this.storage.wasm({
        op: 'app_source_prepare',
        ...options,
        catalog_reference,
        catalog_available,
      });
      await this.persistCandidate(candidate);
    });
  }
  async scanCatalogs() {
    // A deletion preview must see embedded references from verified paused catalogs.
    await this.transfers.verifyPaused();
    const { edges } = await this.resources({ type: 'retention' });
    await this.core({ kind: 'catalog_edges', edges });
  }
  async pruneSources() {
    const keep = new Set(this.domain.sources);
    for (const task of this.imports.values())
      for (const source of task.sources) if (source) keep.add(source);
    await this.storage.call({ op: 'prune_sources', keep: [...keep] });
  }
  async save() {
    this.saving = this.saving
      .catch(() => {})
      .then(() => this.storage.call({ op: 'save', state: this.data }));
    try {
      await this.saving;
    } catch (error) {
      this.warning(error);
      throw error;
    }
  }
  warning(error) {
    this.lastWarning = String(error.message || error);
    this.changed();
  }
  changed() {
    this.generation++;
    if (this.emitTimer || this.closed) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      void this.emit().catch((e) => this.warningOnce(e));
    }, 100);
  }
  warningOnce(error) {
    this.lastWarning = String(error.message || error);
    for (const stream of this.streams) stream.onerror?.(new Event('error'));
  }
  async emit() {
    const snapshot = await this.snapshot();
    for (const stream of this.streams)
      stream.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(snapshot) }));
  }
  events() {
    if (this.closed) throw Error('FeedTorrent is closed');
    const target = new EventTarget();
    target.onerror = null;
    target.close = () => this.streams.delete(target);
    this.streams.add(target);
    return target;
  }
  transferChanged(catalogDone) {
    this.changed();
    // A snapshot alone cannot make the catalog readable. Sync it with the post manager first.
    if (!catalogDone || !this.timer || this.closed || this.catalogPending) return;
    this.catalogPending = true;
    if (!this.ticking) queueMicrotask(() => void this.tick());
  }
  async tick() {
    if (this.ticking || this.closed) return;
    this.ticking = true;
    this.catalogPending = false;
    try {
      await this.following.tick();
      await this.reconcile();
      await this.pumpPublications();
      this.verification.tick();
      this.restorations.pump();
      await this.collect();
      await this.emit();
    } catch (e) {
      this.warning(e);
    } finally {
      this.ticking = false;
      if (this.catalogPending) void this.tick();
    }
  }
  async snapshot() {
    await this.following.refreshAuthorizations();
    const posts = await this.storage.wasm({ op: 'state' }),
      domain = await this.refreshDomain();
    return {
      ...posts,
      ...domain,
      publishing: {
        ...domain.publishing,
        posts: domain.publishing.posts.map((post) => this.publicationStatus(post)),
      },
      initial_post: this.data.initial_post || null,
      engine: 'WebTorrent / Rust WASM',
      dht_gateway: { running: false, listen: '', error: '' },
      dht_nodes: 0,
      listen_port: 0,
      warning: this.lastWarning,
      ready: !this.closed,
      post_error: '',
      post_time_ms: Math.floor(performance.now()),
    };
  }
  async resources(query) {
    const data = {},
      transfers = this.transferViews();
    let candidate;
    for (;;) {
      const result = await this.storage.wasm({ op: 'app_query', query, data, transfers });
      if (!result.needs.length) return result.value;
      for (const need of result.needs) {
        const key = need.kind === 'metainfo' ? `meta/${need.id}` : `file/${need.id}/${need.index}`;
        if (data[key]) throw Error('Resource query did not converge');
        if (need.kind === 'file' && need.id === query.parent) {
          if (candidate) delete data[candidate];
          candidate = key;
        }
        try {
          let bytes;
          if (need.kind === 'metainfo') {
            const record = this.transfers.record(need.id);
            if (!record.metainfo) throw Error('Waiting for torrent metadata');
            bytes = record.metainfo;
          } else bytes = await this.transfers.bytes(need.id, need.index, need.limit);
          data[key] = { bytes: Array.from(bytes), error: null };
        } catch (error) {
          data[key] = { bytes: null, error: String(error.message || error) };
        }
      }
    }
  }
  async execute(operation, signal) {
    if (signal?.aborted) throw signal.reason;
    if (operation.kind === 'post_read') {
      if (this.closed) throw Error('FeedTorrent is closed');
      const request = operation.request;
      return request.type === 'load'
        ? this.reading.load(request, signal, operation.progress)
        : this.reading.get(request.id).query(request.query, signal);
    }
    if (operation.kind === 'source_preview') {
      if (this.closed) throw Error('FeedTorrent is closed');
      return this.previews.resolve(operation.uri, signal);
    }
    if (operation.kind === 'command' && operation.command.type === 'recover_profile') {
      return this.recoverProfile(signal);
    }
    const work = async () => {
      if (this.closed) throw Error('FeedTorrent is closed');
      switch (operation.kind) {
        case 'snapshot':
          return this.snapshot();
        case 'command':
          return this.command(operation.command);
        case 'publishing':
          return this.publishing(operation.command);
        case 'creation':
          return this.creation(operation.command);
        case 'import_start': {
          const { kind, ...manifest } = operation;
          return this.fileImport([], { method: 'POST', manifest });
        }
        case 'import_commit':
          return this.fileImport([operation.id, 'commit'], { method: 'POST' });
        case 'import_cancel':
          return this.fileImport([operation.id], { method: 'DELETE' });
        case 'backup_prepare': {
          const archive = await this.storage.wasm({ op: 'app_backup', full: operation.full });
          this.exports ||= new Map();
          const token = uuid();
          this.exports.set(token, backup(archive));
          return { token };
        }
        case 'backup_import':
          return this.importBackup(operation.file, operation.password);
        case 'image_load':
          return this.image(operation.resource, true);
        default:
          throw Error('Unsupported application operation');
      }
    };
    const result = this.commands.catch(() => {}).then(work);
    this.commands = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  async upload(id, index, file, signal, progress) {
    if (this.closed) throw Error('FeedTorrent is closed');
    if (signal.aborted) throw signal.reason;
    await this.fileImport([id, String(index)], { method: 'PUT', body: file, signal });
    progress(file.size);
  }
  async resource(resource) {
    if (this.closed) throw Error('FeedTorrent is closed');
    let blob;
    switch (resource.kind) {
      case 'torrent': {
        const record = this.transfers.record(resource.id);
        if (!record.metainfo) throw Error('Waiting for torrent metadata');
        blob = new Blob([record.metainfo], { type: 'application/x-bittorrent' });
        break;
      }
      case 'backup':
        blob = this.exports?.get(resource.token);
        if (!blob) throw Error('Backup expired; prepare it again');
        this.exports.delete(resource.token);
        break;
      case 'image':
        blob = await this.image(resource, false);
        break;
      case 'post_read_file':
        blob = this.reading.get(resource.id).file(resource.index);
        break;
      default:
        throw Error('Unsupported resource');
    }
    return blob;
  }
  async asset(resource) {
    return URL.createObjectURL(await this.resource(resource));
  }
  async command(c) {
    const f = this.following;
    switch (c.type) {
      case 'take_initial_post': {
        const id = this.data.initial_post || null;
        if (!id) return { id: null };
        const state = await f.call({ op: 'state' });
        this.data.initial_post = null;
        try {
          await this.save();
        } catch (error) {
          this.data.initial_post = id;
          throw error;
        }
        return { id: state.posts.some((p) => p.id === id) ? id : null };
      }
      case 'prepare_post_edit': {
        const source = await this.storage.wasm({ op: 'app_edit_source', id: c.id });
        const result = await this.core({
          kind: 'publishing',
          command: { action: 'prepare_edit', ...source },
        });
        await this.reconcile();
        this.restorations.pump();
        return result;
      }
      case 'inspect_source':
        return this.storage.wasm({ op: 'inspect', uri: c.uri });
      case 'add_magnet':
        return { id: (await this.transfers.add(c.uri, { origin: c.origin })).id };
      case 'add_torrent':
        return { id: (await this.transfers.add(new Uint8Array(c.data), { origin: c.origin })).id };
      case 'pause':
        await f.call({ op: 'suppress', id: c.id });
        await this.transfers.pause(c.id);
        break;
      case 'resume':
      case 'approve_transfer':
        await f.call({ op: 'approve', id: c.id });
        await this.transfers.resume(c.id);
        break;
      case 'follow_post': {
        const source = await this.storage.wasm({ op: 'inspect', uri: c.uri });
        if (source.kind !== 'post') throw Error('Invalid post magnet');
        const id = await f.call({
          op: 'follow',
          uri: source.magnet,
          config: c.config,
          record: this.reading.record(source.magnet),
        });
        await f.flush();
        await this.reconcile();
        await f.pump();
        return { id };
      }
      case 'configure_post':
        await f.call({ op: 'configure', id: c.id, config: c.config });
        break;
      case 'unfollow_post':
        await f.call({ op: 'unfollow', id: c.id });
        break;
      case 'refresh_post':
        await f.call({ op: 'refresh', id: c.id });
        break;
      case 'open_catalog':
        await f.call({ op: 'open_catalog', post: c.post, id: c.id });
        break;
      case 'download_entry': {
        const id = await f.call({
          op: 'download',
          post: c.post,
          catalog: c.catalog,
          index: c.index,
        });
        await f.pump();
        return { id };
      }
      case 'catalog_page':
        return {
          ...(await f.call({ op: 'page', post: c.post, catalog: c.catalog, offset: c.offset })),
          ...(await this.resources({ type: 'dates', id: c.catalog })),
        };
      case 'read_catalog_entry':
        return this.resources({ type: 'entry', id: c.id, path: c.path });
      case 'read_link_targets': {
        if (c.post)
          return f.call({ op: 'link_targets', post: c.post, catalog: c.id, paths: c.paths });
        const targets = Object.create(null);
        // Materialize only the requested local metadata, in small batches in WASM.
        for (let i = 0; i < c.paths.length; i += 8) {
          Object.assign(
            targets,
            await this.resources({
              type: 'link_targets',
              id: c.id,
              paths: c.paths.slice(i, i + 8),
            }),
          );
        }
        return targets;
      }
      case 'read_catalog_body':
        return { body: (await this.resources({ type: 'body', id: c.catalog })).body };
      case 'read_content':
        return this.resources({
          type: 'content',
          id: c.id,
          index: c.index,
          offset: c.offset || 0,
          parent: c.parent || null,
        });
      case 'read_post_version':
        return f.call({ op: 'version', post: c.post, catalog: c.catalog, sequence: c.sequence });
      case 'read_post_history':
        return this.resources({ type: 'history', post_kind: c.post_kind, id: c.id });
      case 'news_page':
        return f.call({ op: 'news', offset: c.offset, anchor: c.anchor, hide_read: c.hide_read });
      case 'mark_catalog_read':
        await f.call({ op: 'mark_read', post: c.post, catalog: c.catalog, sequence: c.sequence });
        await f.flush();
        return { ok: true };
      case 'read_peers': {
        const torrent = this.transfers.live.get(c.id);
        return {
          id: c.id,
          peers: (torrent?.wires || []).map((w) => ({
            address: w.remoteAddress || 'WebRTC',
            port: w.remotePort || 0,
            connected: true,
            down: w.downloadSpeed?.() || 0,
            up: w.uploadSpeed?.() || 0,
            country: null,
          })),
        };
      }
      case 'reveal':
        if (c.file === null) throw Error('Choose a file in Contents to download it');
        await this.download(
          await this.transfers.file(c.id, c.file),
          this.transfers.view(this.transfers.record(c.id)).files[c.file].name.split('/').at(-1),
        );
        return { ok: true };
      case 'reveal_entry':
        await this.download(
          await this.transfers.file(c.catalog, c.index),
          this.transfers
            .view(this.transfers.record(c.catalog))
            .files[c.index].name.split('/')
            .at(-1),
        );
        return { ok: true };
      case 'configure':
        return this.core({ kind: 'configure', settings: c.settings });
      case 'set_publisher_name':
        return this.core({ kind: 'set_publisher_name', key: c.key, name: c.name });
      case 'set_image_preferences':
        return this.core({ kind: 'preferences', update: c.update });
      case 'organize_post':
        return this.core({
          kind: 'organize',
          revision: c.revision,
          key: c.key,
          action: c.action,
          parent: c.parent ?? null,
          before: c.before ?? null,
        });
      case 'preview_removal':
        await this.reconcile();
        await this.scanCatalogs();
        return this.storage.wasm({
          op: 'app_preview_removal',
          target: c.target,
          transfers: this.transferViews(),
        });
      case 'retry_cleanup':
        await this.core({ kind: 'cleanup_error', job: c.id, error: '' });
        await this.collect();
        return { ok: true };
      case 'delete_post':
        return this.beginRemoval({ kind: 'post', post_kind: c.post_kind, id: c.id }, c.revision);
      case 'set_pin':
        if (c.pinned) return this.core({ kind: 'pin', id: c.id });
        return this.beginRemoval({ kind: 'unpin', id: c.id }, c.revision);
      case 'remove':
        return this.beginRemoval(
          { kind: 'torrent', id: c.id, delete_files: c.delete_files },
          c.revision,
        );
      default:
        throw Error('Unsupported browser command: ' + c.type);
    }
    await f.pump();
    await this.save();
    await this.reconcile();
    return { ok: true };
  }
  publicationStatus(post) {
    const verification = post && this.verification.status(post);
    return verification ? { ...post, verification } : post;
  }
  async publishing(command) {
    switch (command.action) {
      case 'get_post':
        return this.publicationStatus(
          (await this.resources({ type: 'own_post', id: command.id })).post,
        );
      case 'inspect_entry': {
        const { draft } = await this.storage.wasm({
          op: 'app_draft',
          owner_kind: 'own',
          id: command.id,
        });
        const entry = draft.pages
          .find((p) => p.id === command.page)
          ?.entries.find(
            (e) =>
              e.kind === 'stored_torrent' &&
              e.data.infohash === command.infohash &&
              (!command.sha256 || e.data.sha256 === command.sha256),
          );
        if (!entry) throw Error('Torrent reference unavailable');
        const data = await this.storage.wasm({ op: 'read_metainfo', reference: entry.data });
        return { ...(await this.storage.wasm({ op: 'preview_content', data })), source: data };
      }
      default: {
        const result = await this.core({ kind: 'publishing', command });
        await this.reconcile();
        void this.pumpPublications().catch((error) => this.warning(error));
        return result;
      }
    }
  }
  async recoverProfile(signal) {
    if (this.closed) throw Error('FeedTorrent is closed');
    const { publishing } = this.domain;
    if (!publishing.has_key) return { id: null };
    const { public_key: key, profile_magnet: magnet } = publishing;
    const own = publishing.posts.find((post) => post.magnet === magnet);
    if (own) return { id: own.id };
    const record = await this.network.lookup({ key, salt: '', magnet }, signal);
    if (!record) return { id: null };
    const encoded = await this.storage.wasm({ op: 'profile_record', key, record });
    const result = await this.execute(
      {
        kind: 'publishing',
        command: { action: 'prepare_edit', magnet, title: 'Profile', record: encoded },
      },
      signal,
    );
    this.restorations.pump();
    return result;
  }
  async creation(command) {
    const result = await this.core({ kind: 'creation', command });
    if (command.action === 'list' || command.action === 'get_draft') return result;
    await this.reconcile();
    void this.pumpPublications().catch((error) => this.warning(error));
    return result;
  }
  async pumpPublications() {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    try {
      for (;;) {
        const ready = await this.core({ kind: 'event', event: { type: 'start_publication' } });
        if (!ready) break;
        const operation = Number(ready.operation),
          id = ready.id;
        const job = this.publish(id, operation).finally(() => {
          this.jobs.delete(id);
          this.changed();
        });
        this.jobs.set(id, job);
      }
    } finally {
      this.pumping = false;
    }
  }
  async publicationEvent(type, id, operation, fields = {}) {
    return this.core({ kind: 'event', event: { type, id, operation, ...fields } });
  }
  async publish(id, operation) {
    let external = null;
    try {
      if (this.closed) return;
      let job = await this.storage.wasm({ op: 'app_job', id, operation, remote: null });
      const url = new URL(job.magnet),
        key = url.searchParams.get('xs').slice('urn:btpk:'.length),
        salt = url.searchParams.get('s') || '';
      const remote = await this.network.lookup({ key, salt, magnet: job.magnet });
      external = remote;
      job = await this.storage.wasm({ op: 'app_job', id, operation, remote });
      if (this.closed) return;
      let record = job.signed;
      if (!record) {
        await this.storage.wasm({ op: 'app_unlock', id, operation });
        await this.publicationEvent('phase', id, operation, { phase: 'Preparing' });
        const previous = (await this.resources({ type: 'own_previous', id })).previous;
        const built = await this.storage.wasm({
          op: 'build',
          draft: job.draft,
          magnet: job.magnet,
          previous,
          previous_root: job.previous_root,
          time: job.time,
        });
        if (this.closed) return;
        await this.publicationEvent('phase', id, operation, { phase: 'Checking catalogs' });
        for (const pack of [...built.linked, ...built.catalogs]) {
          await this.storage.wasm({ op: 'app_job', id, operation, remote });
          await this.transfers.seed(pack, 'own:' + id, operation);
        }
        // Same native ordering: verify/seed, sign, durably store the immutable record, then PUT.
        record = await this.storage.wasm({
          op: 'app_sign',
          id,
          operation,
          hash: built.root,
          sequence: job.sequence,
        });
        const pages = {};
        for (const [page, p] of Object.entries(built.previous)) {
          const hash =
            built.catalogs.find((c) => String(c.page) === page)?.id ||
            job.previous_refs[page]?.hash;
          if (!hash) throw Error('Built catalog reference missing');
          pages[page] = { fingerprint: p.fingerprint, hash };
        }
        if (!salt) {
          const current = await this.network.lookup({ key, salt, magnet: job.magnet });
          await this.storage.wasm({ op: 'app_job', id, operation, remote: current });
        }
        await this.publicationEvent('signed', id, operation, {
          record,
          pages,
          hashes: [...built.linked, ...built.catalogs].map((p) => p.id),
        });
      } else if (job.recovery_assets) {
        for (const pack of [...job.recovery_assets.linked, ...job.recovery_assets.catalogs])
          await this.transfers.seed(pack, 'own:' + id, operation);
      }
      if (job.signed) {
        for (const page of Object.values(job.pages)) {
          const record = this.transfers.record(page.hash);
          if (!record.metainfo || (await this.transfers.cached(record)).some((file) => !file.ready))
            throw Error('Published files are not downloaded and verified');
        }
      }
      // A paused or evicted published package must not be announced as locally available.
      await this.publicationEvent('phase', id, operation, { phase: 'Publishing' });
      if (this.closed) return;
      const fresh = await this.verification.freshLookup(id, record, job.magnet);
      external = fresh;
      await this.storage.wasm({ op: 'app_job', id, operation, remote: fresh });
      if (this.closed) return;
      const receipt = await this.verification.publish(id, record, job.magnet, operation, fresh);
      if (this.closed) return;
      await this.core(
        {
          kind: 'event',
          event: {
            type: 'finished',
            id,
            operation,
            acknowledgements: receipt.acknowledged_nodes,
            observed: receipt.observed,
            error: null,
          },
        },
        { accept: () => this.verification.accept(id, receipt) },
      );
      this.verification.tick();
    } catch (error) {
      if (this.closed) return;
      try {
        const credentials = await this.storage.wasm({ op: 'app_has_credentials', operation });
        const message = String(error.message || error);
        const revision = message.startsWith('External revision differs')
          ? error.external || external
          : null;
        await this.publicationEvent('finished', id, operation, {
          error: message,
          transient: !!error.transient,
          credentials,
          external: revision,
        });
      } catch {
        /* A superseded operation cannot commit a late result. */
      }
    }
  }
  async createTorrent(d, task) {
    try {
      const pack = await this.storage.wasm({
        op: 'build_torrent',
        name: d.draft.pages.find((p) => p.id === d.draft.root).title,
        draft: d.draft,
      });
      if (task.canceled) throw Error('Creation canceled; draft preserved');
      const record = await this.transfers.seed(pack, null);
      if (task.canceled) throw Error('Creation canceled; draft preserved');
      await this.core({ kind: 'pin', id: record.id });
      await this.core({
        kind: 'event',
        event: { type: 'created', id: d.id, operation: d.operation, hash: record.id, error: null },
      });
    } catch (error) {
      await this.core({
        kind: 'event',
        event: {
          type: 'created',
          id: d.id,
          operation: d.operation,
          hash: null,
          error: String(error.message || error),
        },
      }).catch((e) => this.warning(e));
    } finally {
      this.creating.delete(d.id);
      this.changed();
    }
  }
  async beginRemoval(target, revision) {
    await this.reconcile();
    await this.scanCatalogs();
    const { job } = await this.core({ kind: 'begin_removal', target, revision });
    await this.core({ kind: 'detach_removal', job });
    await this.collect();
    const pending = (
      await this.storage.wasm({
        op: 'app_cleanup',
        running: [...this.jobs.keys(), ...this.restorations.running.keys()],
      })
    ).find((p) => p.job.id === job);
    if (pending?.job.error) throw Error(pending.job.error);
    return { ok: true, job, cleanup_pending: !!pending };
  }
  async collect() {
    if (this.collecting || this.closed) return;
    this.collecting = true;
    try {
      if (
        !(
          await this.storage.wasm({
            op: 'app_cleanup',
            running: [...this.jobs.keys(), ...this.restorations.running.keys()],
          })
        ).length
      )
        return;
      await this.scanCatalogs();
      for (const pending of await this.storage.wasm({
        op: 'app_cleanup',
        running: [...this.jobs.keys(), ...this.restorations.running.keys()],
      })) {
        if (pending.job.error) continue;
        try {
          if (!pending.job.detached || pending.job.target.kind === 'post')
            await this.core({ kind: 'detach_removal', job: pending.job.id });
          for (const candidate of pending.candidates)
            await this.serializeCore(async () => {
              const prepared = await this.storage.wasm({
                op: 'app_reconcile',
                transfers: this.transferViews(),
                now: Date.now(),
              });
              await this.persistCandidate(prepared);
              const current = (
                await this.storage.wasm({
                  op: 'app_cleanup',
                  running: [...this.jobs.keys(), ...this.restorations.running.keys()],
                })
              )
                .find((p) => p.job.id === pending.job.id)
                ?.candidates.find((c) => c.id === candidate.id);
              if (!current || current.busy) return;
              if (current.delete) {
                await this.following.call({ op: 'removed', id: current.id });
                const keepFiles =
                  pending.job.target.kind === 'torrent' && !pending.job.target.delete_files;
                await this.transfers.remove(current.id, !keepFiles);
              }
              await this.transition({
                kind: 'acknowledge_removal',
                job: pending.job.id,
                id: current.id,
                deleted: current.delete,
              });
            });
        } catch (error) {
          await this.core({
            kind: 'cleanup_error',
            job: pending.job.id,
            error: 'Cleanup pending: ' + String(error.message || error),
          });
          this.warning(error);
        }
      }
    } catch (error) {
      this.warning(error);
    } finally {
      this.collecting = false;
    }
  }
  async fileImport(path, init) {
    const parts = path,
      method = init.method || 'GET';
    if (parts.length === 0) {
      const c = init.manifest,
        target = await this.storage.wasm({
          op: 'app_draft',
          owner_kind: c.owner.kind,
          id: c.owner.id,
        });
      if (target.revision !== c.revision) throw Error('Draft changed');
      await this.storage.wasm({ op: 'validate_import', files: c.files });
      if (!target.draft.pages.some((p) => p.id === c.page)) throw Error('Page unavailable');
      if (this.imports.size >= 16) throw Error('Too many unfinished imports');
      const id = uuid();
      this.imports.set(id, { ...c, sources: [], cancelled: false });
      return { id };
    }
    const task = this.imports.get(parts[0]);
    if (!task) throw Error('Import unavailable');
    if (method === 'DELETE') {
      task.cancelled = true;
      this.imports.delete(parts[0]);
      return { ok: true };
    }
    if (parts[1] === 'commit') {
      const target = await this.storage.wasm({
        op: 'app_draft',
        owner_kind: task.owner.kind,
        id: task.owner.id,
      });
      if (target.revision !== task.revision) throw Error('Draft changed');
      if (
        task.sources.length !== task.files.length ||
        task.files.some((_, index) => !task.sources[index])
      )
        throw Error('Import incomplete');
      const files = task.files.map((file, index) => ({
        path: file.path,
        source: task.sources[index],
        length: file.size,
        modified: 'browser',
      }));
      let post = task.owner.kind === 'own';
      if (!post)
        post = (
          await this.core({ kind: 'creation', command: { action: 'get_draft', id: task.owner.id } })
        ).post;
      const draft = await this.storage.wasm({
        op: 'import_draft',
        draft: target.draft,
        page: task.page,
        files,
        post,
      });
      const result = await this.core({
        kind: 'import_draft',
        owner_kind: task.owner.kind,
        id: task.owner.id,
        revision: task.revision,
        draft,
      });
      this.imports.delete(parts[0]);
      return result;
    }
    const index = Number(parts[1]);
    if (
      !Number.isInteger(index) ||
      !task.files[index] ||
      !(init.body instanceof Blob) ||
      init.body.size !== task.files[index].size
    )
      throw Error('Import size mismatch');
    if (task.cancelled) throw Error('Import cancelled');
    const source = 'sources/' + uuid();
    await this.storage.call({ op: 'source', name: source, file: init.body, signal: init.signal });
    task.sources[index] = source;
    return { ok: true };
  }
  async importBackup(file, password) {
    if (this.jobs.size || this.imports.size || this.creating.size)
      throw Error('Wait for active operations before importing keys');
    try {
      const manifest = await readBackup(file, this.storage);
      const result = await this.core(null, { manifest, password });
      await this.reconcile();
      this.restorations.pump();
      return result;
    } finally {
      password = '';
    }
  }
  async image(resource, allowPending) {
    const { context, id, path } = resource;
    let blob, metainfo;
    if (context === 'post_read') {
      const catalog = this.reading.get(id);
      const source = await catalog.query({ type: 'image', path });
      if (!source) throw Error('Image attachment unavailable');
      blob = catalog.file(source[0]);
      metainfo = catalog.metainfo;
    } else if (context === 'torrent') {
      const source = await this.storage.wasm({
        op: 'image_torrent_source',
        id,
        path,
        transfers: this.transferViews(),
      });
      if (source.state === 'pending') {
        if (allowPending) return null;
        throw Error('Image is not downloaded and verified');
      }
      blob = await this.transfers.file(id, source.index);
      const record = this.transfers.record(id);
      if (record.meta?.catalog || record.kind === 'catalog') metainfo = record.metainfo;
    } else if (context === 'own') {
      const file = await this.storage.wasm({
        op: 'app_image_source',
        id,
        path,
        page: resource.page,
        revision: resource.revision,
      });
      blob = await this.storage.call({ op: 'source_blob', name: file.source });
      if (blob.size !== file.length) throw Error('Image attachment changed');
    } else throw Error('Invalid image context');
    const mime = await this.storage.wasm({
      op: 'image_mime',
      path,
      data: Array.from(new Uint8Array(await blob.slice(0, 512).arrayBuffer())),
    });
    if (!mime) throw Error('Unsupported image format');
    if (metainfo) {
      const expected = await this.storage.wasm({
        op: 'image_hash',
        id,
        path,
        length: blob.size,
        metainfo: Array.from(metainfo),
      });
      if (expected) {
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', await blob.arrayBuffer()));
        if (!hash.every((byte, i) => expected[i] === byte))
          throw Error('Image attachment SHA-1 mismatch');
      }
    }
    return blob.slice(0, blob.size, mime);
  }
  async download(blob, name) {
    const url = URL.createObjectURL(blob),
      link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async storageStatus() {
    return navigator.storage.estimate();
  }
  close({ retainOwner = false } = {}) {
    this.retainOwner ||= retainOwner;
    if (this.closing) return this.closing;
    this.closed = true;
    // Fence the Worker before awaiting any producer. Its close message drains prior I/O.
    const storage = this.storage.close();
    storage.catch(() => {});
    this.verification?.close();
    this.network?.close();
    this.previews?.close();
    this.reading?.close();
    if (this.following) this.following.stopped = true;
    this.closing = (async () => {
      try {
        await this.starting?.catch(() => {});
        clearInterval(this.timer);
        clearTimeout(this.emitTimer);
        removeEventListener('online', this.recover);
        removeEventListener('pageshow', this.recover);
        document.removeEventListener('visibilitychange', this.recover);
        this.streams.clear();
        if (this.following) this.following.stopped = true;
        this.verification?.close();
        this.network?.close();
        for (const task of this.imports.values()) task.cancelled = true;
        this.imports.clear();
        for (const task of this.creating.values()) task.canceled = true;
        await Promise.all([this.previews?.close(), this.transfers?.close(), this.reading?.close()]);
        await Promise.allSettled([...this.creating.values()].map((task) => task.promise));
        await Promise.allSettled([
          ...this.jobs.values(),
          ...(this.restorations?.running.values() || []),
        ]);
        await this.commands.catch(() => {});
        await this.coreCommands.catch(() => {});
        await this.saving.catch(() => {});
        await storage;
      } finally {
        if (!this.retainOwner) {
          this.release?.();
          await this.lock;
        }
      }
    })();
    return this.closing;
  }
}
