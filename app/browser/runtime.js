import { migrateStorage } from './storage-state.js';
import { Storage } from './rpc.js';
import { retentionRecords, Transfers } from './transfers.js';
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
// Keep the submitted values through both queues, including removal targets
// and upload manifests. Copy torrent bytes directly into their compact form.
function queuedOperation(operation) {
  if (operation.kind === 'command' && operation.command.type === 'add_torrent') {
    const { data, ...command } = operation.command;
    return {
      kind: 'command',
      command: { ...structuredClone(command), data: new Uint8Array(data) },
    };
  }
  return structuredClone(operation);
}

class CommandQueue {
  #settled = Promise.resolve();

  run(work) {
    const result = this.drain().then(work);
    // Keep neither a large reply nor a rejection on the queue.
    this.#settled = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async drain() {
    // Let the caller handle the previous result (including closing the app)
    // before the next command checks whether it can start.
    await this.#settled;
  }
}

// This adapter owns browser I/O. All application state is an opaque Rust checkpoint.
export class BrowserApp {
  constructor() {
    this.storage = new Storage();
    this.streams = new Set();
    this.snapshotSerial = 0;
    this.domainSerial = 0;
    this.imports = new Map();
    this.jobs = new Map();
    this.creating = new Map();
    this.generation = 0;
    this.closed = false;
    // Commands can wait for the core, which can wait for storage. Background
    // jobs can enter either inner queue. Never wait for the queue you're in.
    this.commands = new CommandQueue();
    this.coreCommands = new CommandQueue();
    this.saving = Promise.resolve();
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
    // The epoch belongs to this serial counter. WebKit's time origin can drift.
    this.snapshotEpoch = uuid();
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
    const loaded = await this.storage.wasm({
      op: 'app_load',
      domain: true,
      checkpoint: this.data.application || null,
      legacy: saved?.version === 1 ? saved : null,
      transfers: retentionRecords(this.data.transfers),
      now: Date.now(),
      elapsed: Math.floor(performance.now()),
    });
    this.compactReconciliation = loaded.compact_reconciliation;
    // A reader opening the same catalog can clear its suppression later.
    // Preserve pauses from checkpoints predating the transfer marker.
    let marked = false;
    for (const id of loaded.suppressed) {
      const record = this.data.transfers[id];
      if (!record.active && !record.user_paused) {
        record.user_paused = true;
        marked = true;
      }
    }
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
      marked ||
      compact ||
      saved?.version !== 4 ||
      !saved.storage_namespace ||
      !saved.retained ||
      loaded.checkpoint !== null ||
      checkpoint !== saved.checkpoint
    )
      await this.storage.call({ op: 'save', state: next });
    this.data = next;
    this.domain = loaded.domain;
    this.network = new Network(this.storage, () => this.domain.settings);
    this.verification = new PublicationVerification(this);
    this.reading = new PostReading(this.storage, this.network, () => this.domain.settings);
    this.previews = new SourcePreviews(this.storage, () => this.domain.settings, this.reading);
    this.transfers = new Transfers({
      storage: this.storage,
      records: this.data.transfers,
      retained: this.data.retained,
      settings: () => this.domain.settings,
      save: () => this.save(),
      // A verified recovery can replace a paused transfer that was removed.
      // Let the post index this catalog without granting Download once.
      saveSelection: (record) =>
        this.updateTransfer(
          record,
          { payload_enabled: true },
          record.permission === 'recovery' && record.meta?.catalog ? 'resume_metadata' : undefined,
        ),
      changed: (catalogDone) => this.transferChanged(catalogDone),
      claim: (options, addition) => this.reserveSource(options, addition),
      beforeRescan: () => this.coreCommands.drain(),
      metadata: (id) => this.reading.metainfo(id),
    });
    this.following = new Following(this);
    this.restorations = new Restorations(this);
    await this.verification.flushObservations();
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
  reconciliationTransfers() {
    // Older workers require full views even for the retention graph.
    if (!this.compactReconciliation || !this.transfers) return this.transferViews();
    return retentionRecords(this.data.transfers, this.transfers.live);
  }
  serializeCore(work) {
    return this.coreCommands.run(work);
  }
  async writeApplication(application, { accept, addition, unfollow }) {
    if (unfollow) {
      // A detached post can have no files and thus no remaining cleanup job.
      // Its subscription must disappear in the same IndexedDB transaction.
      const checkpoint = await this.following.call({ op: 'unfollow_checkpoint', id: unfollow });
      if (checkpoint) {
        await this.writeState({ application, checkpoint });
        await this.following.call({ op: 'unfollow', id: unfollow });
        return;
      }
    }
    if (addition) {
      const transfer = this.transfers.prepareAddition(addition);
      transfer.state.application = application;
      return this.writeTransfer(transfer.id, transfer.reactivate && 'resume_metadata', transfer);
    }
    const rollback = accept?.();
    try {
      await this.writeState({ application });
    } catch (error) {
      rollback?.();
      throw error;
    }
  }
  // A read can recover a lost commit reply. Order both kinds of updates
  // when queued on the Worker so a late reply cannot undo a newer one.
  installDomain(domain, serial) {
    if (serial > this.domainSerial) {
      this.domainSerial = serial;
      this.domain = domain;
    }
  }
  async persistCandidate({ token, checkpoint: application, unfollow }, options = {}) {
    let committed;
    try {
      committed = await this.queueSave(async () => {
        const write =
          !options.onlyIfChanged || !this.data.checkpoint || application !== this.data.application;
        if (write) {
          // Until both replies arrive, IndexedDB may be ahead of the live domain.
          this.unconfirmedApplication ??= this.data.application;
          await this.writeApplication(application, { ...options, unfollow });
          this.data.application = application;
        }
        const serial = ++this.snapshotSerial;
        const reply = await this.storage.wasm({ op: 'app_commit', token, domain: true });
        this.installDomain(reply.domain, serial);
        if (write) this.unconfirmedApplication = undefined;
        return reply;
      });
    } catch (error) {
      // A failed Worker cannot roll back. Preserve the error that closed it.
      if (!this.storage.closed) await this.storage.wasm({ op: 'app_rollback', token });
      throw error;
    }
    // A subscription or a verification can supersede an operation without
    // an explicit Cancel command. Only stop a worker after the write commits.
    for (const [id, job] of this.jobs) {
      const post = this.domain.publishing.posts.find((p) => p.id === id);
      if (!post?.active && post?.operation !== job.operation) {
        job.controller.abort();
        if (job.unsaved) this.jobs.delete(id);
      }
    }
    return committed.effects;
  }
  async transition(request, { accept, onlyIfChanged, ...extra } = {}) {
    const previous = this.domain?.settings;
    const candidate = await this.storage.wasm({
      op: 'app_prepare',
      request,
      ...extra,
      now: Date.now(),
      running: [...this.jobs.keys()],
      creating: this.creating.size,
    });
    if (candidate.read_only) return { reply: candidate.reply, committed: false };
    const effects = await this.persistCandidate(candidate, { accept, onlyIfChanged });
    for (const effect of effects) {
      switch (effect.type) {
        case 'create_torrent': {
          const d = effect.draft,
            task = { operation: d.operation, controller: new AbortController() };
          this.creating.set(d.id, task);
          task.promise = this.createTorrent(d, task);
          break;
        }
        case 'cancel_publication': {
          this.verification.interrupt(effect.id);
          break;
        }
        case 'cancel_creation': {
          const task = this.creating.get(effect.id);
          const error = 'Creation canceled; draft preserved';
          if (task) task.controller.abort(Error(error));
          // The worker can be gone if it could not save its final error.
          else await this.failCreation(effect, error);
          break;
        }
        case 'configure':
          if (this.network.configure(previous))
            await this.following.call({ op: 'cancel_renewals' });
          await this.transfers.configure(previous);
          break;
      }
    }
    this.changed();
    return { reply: candidate.reply, committed: true };
  }
  async core(request, extra) {
    const { reply } = await this.serializeCore(() => this.transition(request, extra));
    return reply;
  }
  renewalBlocked(id) {
    const post = this.domain.publishing.posts.find((p) => p.id === id);
    const outcome = this.jobs.get(id)?.result;
    return (
      this.closed ||
      outcome?.external ||
      outcome?.receipt ||
      this.verification.pending(id, post?.operation)
    );
  }
  // Check unsaved author results after earlier commands settle. WASM
  // checks both committed records at the point of admission.
  currentRenewal({ post: id, work }) {
    return this.serializeCore(
      () => !this.renewalBlocked(id) && this.following.currentWork('current_renewal', work),
    );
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
        transfers: this.reconciliationTransfers(),
        now: Date.now(),
        skip_unchanged: true,
      });
      if (!candidate) return;
      await this.persistCandidate(candidate);
    });
  }
  async reserveSource(options, addition) {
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
      // A pause, Remove, unfollow or newer head can supersede a stage while parsing metadata.
      if (addition?.stage && !(await this.following.currentStage(addition.stage))) return false;
      addition?.signal?.throwIfAborted();
      const current = this.data.transfers[options.id];
      // Creating a torrent can wait on another owner's download. Reuse
      // its handle without claiming a personal Pin before creation finishes.
      if (current && addition && !addition.pinned && !options.owner && !options.origin) {
        // Supply missing metadata without changing an existing approval.
        const { metainfo } = addition.source;
        if (metainfo && !current.metainfo && !this.transfers.live.has(options.id))
          await this.updateTransfer(current, { metainfo });
        return true;
      }
      const candidate = await this.storage.wasm({
        op: 'app_source_prepare',
        ...options,
        // A duplicate or a claim on an existing transfer cannot cancel a Remove.
        new_transfer: !!addition && !current,
        catalog_reference,
        catalog_available,
      });
      await this.persistCandidate(candidate, { addition });
      return true;
    });
  }
  async catalogScan() {
    // A deletion preview must see embedded references from verified paused catalogs.
    await this.transfers.verifyPaused();
    const transfers = this.transferViews();
    const checked = new Map(
      transfers.map((view) => {
        const record = this.data.transfers[view.id];
        return [record, { metainfo: record.metainfo, view }];
      }),
    );
    // A transfer can arrive or finish checking while the worker is reading
    // other files. Leave deletion to the next tick if the scan missed it.
    const current = () =>
      Object.values(this.data.transfers).every((record) => {
        const prior = checked.get(record);
        if (!prior || prior.metainfo !== record.metainfo) return false;
        const view = this.transfers.view(record);
        return (
          view.state === prior.view.state &&
          view.verification_pending === prior.view.verification_pending &&
          view.error === prior.view.error &&
          view.files.length === prior.view.files.length &&
          view.files.every((file, i) => file.ready === prior.view.files[i].ready)
        );
      });
    const { edges, unavailable } = await this.resources({ type: 'retention' }, transfers);
    return { edges, unavailable, current };
  }
  async scanCatalogs(target) {
    const { edges, unavailable } = await this.catalogScan();
    await this.core({ kind: 'catalog_edges', edges, unavailable, target });
  }
  async discardSources(candidates) {
    if (this.storage.closed) return;
    const keep = new Set(this.domain.sources);
    const names = candidates.filter((name) => name && !keep.has(name));
    if (!names.length) return;
    try {
      // After a lost reply only the previous confirmed checkpoint proves
      // these names are unused. Otherwise leave them for startup to resolve.
      const prior = this.unconfirmedApplication;
      if (prior !== undefined && (await this.storage.call({ op: 'load' }))?.application !== prior)
        return;
      await this.storage.call({ op: 'discard_sources', names });
    } catch (error) {
      this.warning(error);
    }
  }
  async pruneSources() {
    const keep = new Set(this.domain.sources);
    for (const task of this.imports.values())
      for (const source of task.sources) if (source) keep.add(source);
    await this.storage.call({ op: 'prune_sources', keep: [...keep] });
  }
  async commitPause(record) {
    record.active = false;
    // A reader may retry metadata while the user still wants this transfer
    // paused. Its suppression alone cannot identify a pause inherited from v1.
    record.user_paused = true;
    await this.following.call({ op: 'suppress', id: record.id });
    const checkpoint = await this.nextCheckpoint();
    const paused = { ...record };
    await this.writeState({ checkpoint });
    return paused;
  }
  async writeTransfer(id, decision, transfer) {
    const state = transfer?.state ?? {};
    // The post permission, transfer and any new retention claim must survive
    // restart together. Only expose the new record after IndexedDB accepts it.
    if (decision)
      state.checkpoint = await this.following.call({
        op: 'resume_checkpoint',
        id,
        approve: decision === 'approve',
      });
    // A repeat can unblock a post without changing the saved permission.
    if (transfer || state.checkpoint !== this.data.checkpoint) await this.writeState(state);
    transfer?.install();
    if (decision) await this.following.call({ op: decision, id });
  }
  updateTransfer(record, changes, decision) {
    return this.queueSave(() => {
      const { id } = record;
      if (this.transfers.record(id) !== record) throw Error('Transfer replaced');
      if (!changes) return this.writeTransfer(id, decision);
      if (!record.active && !changes.active) throw Error('Torrent is paused or stopped');
      const transfers = { ...this.data.transfers, [id]: { ...record, ...changes } };
      return this.writeTransfer(id, decision, {
        state: { transfers },
        install: () => Object.assign(record, changes),
      });
    });
  }
  async writeState(changes) {
    const state = { ...this.data, ...changes };
    if (!state.checkpoint) state.checkpoint = await this.following.call({ op: 'checkpoint' });
    await this.storage.call({ op: 'save', state });
    this.data.checkpoint = state.checkpoint;
  }
  nextCheckpoint() {
    // Until the write succeeds even an unrelated settings save must retry
    // this checkpoint.
    this.data.checkpoint = null;
    return this.following.call({ op: 'checkpoint' });
  }
  async writeFollowing({ onlyIfChanged = false } = {}) {
    const saved = this.data.checkpoint;
    const checkpoint = await this.nextCheckpoint();
    if (onlyIfChanged && checkpoint === saved) {
      this.data.checkpoint = saved;
      return;
    }
    await this.writeState({ checkpoint });
  }
  save() {
    return this.queueSave(() => this.writeState());
  }
  // Serialize checkpoint reads with their writes so a concurrent flush can
  // never publish an older permission alongside newer transfer flags.
  async queueSave(write) {
    this.saving = this.saving.catch(() => {}).then(write);
    try {
      return await this.saving;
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
  snapshotStamp() {
    return {
      snapshot_epoch: this.snapshotEpoch,
      snapshot_serial: ++this.snapshotSerial,
    };
  }
  async snapshot() {
    await this.following.refreshAuthorizations();
    const observation = this.snapshotStamp();
    const { domain, ...posts } = await this.storage.wasm({
      op: 'app_snapshot',
      transfers: this.transferViews(),
    });
    this.installDomain(domain, observation.snapshot_serial);
    return {
      ...posts,
      ...domain,
      ...observation,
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
  async resources({ post_only, ...query }, transfers = this.transferViews()) {
    const data = {};
    let candidate;
    for (;;) {
      const result = await this.storage.wasm({
        op: 'app_query',
        query,
        data,
        transfers,
        post_only,
      });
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
    operation = queuedOperation(operation);
    const work = async () => {
      if (this.closed) throw Error('FeedTorrent is closed');
      switch (operation.kind) {
        case 'snapshot':
          return this.snapshot();
        case 'command': {
          const c = operation.command;
          const result = await this.command(c);
          if (
            c.include_settings &&
            (c.type === 'configure' || c.type === 'set_image_preferences')
          ) {
            return {
              ...result,
              ...this.snapshotStamp(),
              settings: this.domain.settings,
              automatic: this.domain.image_preferences.automatic,
            };
          }
          return result;
        }
        case 'publishing':
          return this.publishing(operation.command);
        case 'creation':
          return this.creation(operation.command);
        case 'import_start':
          return this.startImport(operation);
        case 'import_commit':
          return this.commitImport(operation.id);
        case 'import_cancel': {
          const task = this.importTask(operation.id);
          this.imports.delete(operation.id);
          await this.discardSources(task.sources);
          return { ok: true };
        }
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
    if (operation.kind === 'command' && operation.command.type === 'pause' && this.transfers)
      return this.transfers.whilePausing(operation.command.id, () => this.commands.run(work));
    return this.commands.run(work);
  }
  async upload(id, index, file, signal, progress) {
    if (this.closed) throw Error('FeedTorrent is closed');
    if (signal.aborted) throw signal.reason;
    const task = this.importTask(id);
    if (
      !Number.isInteger(index) ||
      !task.files[index] ||
      !(file instanceof Blob) ||
      file.size !== task.files[index].size
    )
      throw Error('Import size mismatch');
    const source = 'sources/' + uuid();
    try {
      await this.storage.call({ op: 'source', name: source, file, signal });
      // Serialize only the handoff. A commit can be saving the previous
      // contents of this slot while the new file is still being copied.
      await this.commands.run(async () => {
        if (signal.aborted) throw signal.reason;
        if (this.imports.get(id) !== task) throw Error('Import unavailable');
        const prior = task.sources[index];
        task.sources[index] = source;
        if (prior) await this.discardSources([prior]);
      });
    } catch (error) {
      await this.discardSources([source]);
      throw error;
    }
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
  // A Library refresh can itself require another transaction. Keep the
  // committed command's reply, including the revision for the next edit.
  // The next tick retries reconciliation before starting more work.
  async reconcileAfterCommit() {
    try {
      await this.reconcile();
      return true;
    } catch (error) {
      this.warning(error);
      return false;
    }
  }
  async updateSubscription(decision) {
    const id = await this.following.decide(decision);
    await this.reconcileAfterCommit();
    await this.following.pump();
    return id ? { id } : { ok: true };
  }
  async command(c) {
    const f = this.following;
    switch (c.type) {
      case 'take_initial_post':
        return this.queueSave(async () => {
          const id = this.data.initial_post;
          if (!id) return { id: null };
          const state = await f.call({ op: 'state' });
          // A concurrent save must never see a take that may still fail.
          await this.writeState({ initial_post: null });
          this.data.initial_post = null;
          return { id: state.posts.some((p) => p.id === id) ? id : null };
        });
      case 'prepare_post_edit': {
        const source = await this.storage.wasm({ op: 'app_edit_source', id: c.id });
        const result = await this.core({
          kind: 'publishing',
          command: { action: 'prepare_edit', ...source },
        });
        if (await this.reconcileAfterCommit()) this.restorations.pump();
        return result;
      }
      case 'inspect_source':
        return this.storage.wasm({ op: 'inspect', uri: c.uri });
      case 'add_magnet':
        return { id: (await this.transfers.add(c.uri, { origin: c.origin })).id };
      case 'add_torrent': {
        const bytes = c.data instanceof Uint8Array ? c.data : new Uint8Array(c.data);
        return { id: (await this.transfers.add(bytes, { origin: c.origin })).id };
      }
      case 'pause':
        await this.transfers.pause(c.id, (record) =>
          this.queueSave(() => this.commitPause(record)),
        );
        break;
      case 'resume':
      case 'approve_transfer': {
        const record = this.transfers.record(c.id);
        if (c.type === 'resume' && !this.transfers.canResume(c.id))
          throw Error('Download requires approval; use Download once');
        if (c.type === 'approve_transfer' && !record.metainfo)
          throw Error('Waiting for torrent metadata');
        // Resuming an unresolved magnet or a recovery only resumes metadata.
        // Leave the post limit and the recovery's own validation in force.
        const approve =
          c.type === 'approve_transfer' ||
          record.permission === 'explicit' ||
          record.payload_enabled;
        await this.transfers.resume(c.id, approve, (changes) =>
          this.updateTransfer(record, changes, approve ? 'approve' : 'resume_metadata'),
        );
        break;
      }
      case 'follow_post': {
        const source = await this.storage.wasm({ op: 'inspect', uri: c.uri });
        if (source.kind !== 'post') throw Error('Invalid post magnet');
        return this.updateSubscription({
          op: 'follow',
          uri: source.magnet,
          config: c.config,
          record: this.reading.record(source.magnet),
        });
      }
      case 'configure_post':
        return this.updateSubscription({
          op: 'configure',
          id: c.id,
          config: c.config,
          subscription: c.subscription,
          expected: c.expected,
        });
      case 'unfollow_post':
        throw Error('Reload FeedTorrent and use Delete post with a deletion preview');
      case 'refresh_post':
        await f.call({ op: 'refresh', id: c.id });
        await f.flush();
        break;
      case 'open_catalog':
        return this.updateSubscription({ op: 'open_catalog', post: c.post, id: c.id });
      case 'download_entry': {
        const id = await f.decide({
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
        return { body: (await this.resources({ type: 'body', post: c.post, id: c.catalog })).body };
      case 'read_content':
        return this.resources({
          type: 'content',
          id: c.id,
          index: c.index,
          pointer: c.pointer,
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
        await f.decide({
          op: 'mark_read',
          post: c.post,
          catalog: c.catalog,
          sequence: c.sequence,
          through: c.through,
          wall: Date.now(),
        });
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
        return this.core(
          { kind: 'preferences', update: c.update },
          { subscription: c.subscription, expected: c.expected, owned: c.expected?.owned },
        );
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
        await this.scanCatalogs(c.target);
        return this.storage.wasm({
          op: 'app_preview_removal',
          subscription: c.subscription,
          target: c.target,
          transfers: this.transferViews(),
        });
      case 'retry_cleanup':
        await this.core({ kind: 'cleanup_error', job: c.id, error: '' });
        await this.collect();
        return { ok: true };
      case 'delete_post': {
        const removal = await this.beginRemoval(
          { kind: 'post', post_kind: c.post_kind, id: c.id },
          c.revision,
          c.subscription,
        );
        return { ...removal, ...this.snapshotStamp() };
      }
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
    await this.reconcileAfterCommit();
    return { ok: true };
  }
  publicationStatus(post) {
    const verification = post && this.verification.status(post);
    return verification ? { ...post, verification } : post;
  }
  async publishing(command) {
    if (command.action === 'publish' || command.action === 'set_active')
      await this.verification.flushObservations();
    switch (command.action) {
      case 'remove_post':
        throw Error('Reload FeedTorrent and use Delete post with a deletion preview');
      case 'create_from_draft':
        throw Error('Use Bind post with a saved draft');
      case 'get_post':
        return this.publicationStatus(
          (await this.resources({ type: 'own_post', id: command.id, post_only: true })).post,
        );
      case 'inspect_entry': {
        // Preserve the distinction between an omitted digest and a nonmatching
        // value across JSON, which turns non-finite numbers into null.
        // Rust strings cannot contain lone surrogates.
        const key = (v) => (typeof v === 'string' && !/[\uD800-\uDFFF]/u.test(v) ? v : '');
        return this.storage.call({
          op: 'inspect_entry',
          id: command.id,
          page: typeof command.page === 'number' ? command.page : null,
          infohash: key(command.infohash),
          sha256: command.sha256 == null ? undefined : key(command.sha256),
        });
      }
      default:
        return this.authorCommand({ kind: 'publishing', command });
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
  creation(command) {
    return this.authorCommand({ kind: 'creation', command });
  }
  async authorCommand(request) {
    // A creation cancellation can deliver its signal without a new checkpoint.
    const onlyIfChanged = request.kind === 'creation' && request.command.action === 'cancel';
    const { reply, committed } = await this.serializeCore(() =>
      this.transition(request, { onlyIfChanged }),
    );
    // WASM distinguishes previews and reads from edits. Reconciliation
    // needs its own turn on the core queue after an edit.
    if (committed && (await this.reconcileAfterCommit()))
      void this.pumpPublications().catch((error) => this.warning(error));
    return reply;
  }
  async pumpPublications() {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    try {
      await this.verification.flushObservations();
      // Retry the local commit only. A receipt or a conflicting observation
      // must survive a temporary storage failure without another network PUT.
      for (const [id, job] of this.jobs) {
        if (job.unsaved) job.promise = this.runPublication(id, job);
      }
      for (;;) {
        const ready = await this.core({ kind: 'event', event: { type: 'start_publication' } });
        if (!ready) break;
        const operation = Number(ready.operation),
          id = ready.id;
        const job = { operation, controller: new AbortController() };
        this.jobs.set(id, job);
        job.promise = this.runPublication(id, job);
      }
    } finally {
      this.pumping = false;
    }
  }
  async publicationEvent(type, id, operation, fields = {}) {
    return this.core({ kind: 'event', event: { type, id, operation, ...fields } });
  }
  async checkPublication(value, signal) {
    try {
      return await this.storage.wasm(value);
    } catch (error) {
      if (value.remote && (this.closed || signal?.aborted) && !error.external)
        error.external = value.remote;
      throw error;
    }
  }
  async publish(id, operation, signal) {
    try {
      if (this.closed) return;
      const request = { op: 'app_job', id, operation };
      const checkJob = (remote) =>
        this.checkPublication({ ...request, remote, projection: 'check' }, signal);
      const { magnet, signed } = await this.storage.wasm({
        ...request,
        remote: null,
        projection: 'identity',
      });
      const saved = this.verification.savedReceipt(id, operation, signed);
      if (saved) return { receipt: saved };
      const url = new URL(magnet),
        key = url.searchParams.get('xs').slice('urn:btpk:'.length),
        salt = url.searchParams.get('s') || '';
      const identity = { key, salt, magnet, publication: true };
      const remote = await this.verification.lookup(id, identity, signal);
      if (this.closed) return remote && { external: remote, transient: true };
      const job = await this.checkPublication({ ...request, remote }, signal);
      // A newer signature of the same catalog is returned on success.
      // Let the final Worker write keep it even if Preparing cannot start.
      if (this.closed) return job.observation && { external: job.observation, transient: true };
      let record = job.signed;
      let recoveryError;
      if (!record) {
        // Preserve the verified observation even if this first save fails.
        if (job.observation) {
          try {
            await this.publicationEvent('phase', id, operation, {
              phase: 'Preparing',
              observation: job.observation,
            });
          } catch (error) {
            throw Object.assign(error, { external: job.observation });
          }
        }
        await this.storage.wasm({ op: 'app_unlock', id, operation });
        if (!job.observation)
          await this.publicationEvent('phase', id, operation, { phase: 'Preparing' });
        const previous = (await this.resources({ type: 'own_previous', id })).previous;
        const built = await this.storage.wasm({
          op: 'build',
          page_refs: true,
          draft: job.draft,
          magnet: job.magnet,
          previous,
          previous_root: job.previous_root,
          time: job.time,
        });
        if (this.closed) return;
        await this.publicationEvent('phase', id, operation, { phase: 'Checking catalogs' });
        for (const pack of [...built.linked, ...built.catalogs]) {
          await checkJob(remote);
          await this.transfers.seed(pack, 'own:' + id, operation, signal);
        }
        const { pages } = built;
        for (const page of built.reused) {
          const ref = job.previous_refs[page];
          if (!ref) throw Error('Built catalog reference missing');
          pages[page] = ref;
        }
        // Seeding has verified the new packages, but the root may also
        // refer to unchanged child catalogs from a previous edition.
        await this.transfers.checkCatalogs(
          new Set(Object.values(pages).map((page) => page.hash)),
          signal,
          { seeded: new Set(built.catalogs.map((pack) => pack.id)) },
        );
        // Same native ordering: verify/seed, sign, durably store the immutable record, then PUT.
        record = await this.storage.wasm({
          op: 'app_sign',
          id,
          operation,
          hash: built.root,
          sequence: job.sequence,
        });
        let observed;
        if (job.recheck) {
          const current = await this.verification.lookup(id, identity, signal);
          if (this.closed) return current && { external: current, transient: true };
          await this.checkPublication(
            {
              op: 'app_check_prepared',
              id,
              operation,
              remote: current,
              record,
            },
            signal,
          );
          // A matching remote signature remains evidence even if this
          // operation disappears before its own signature commits.
          if (current && String(current.sequence) === String(record.sequence)) observed = current;
        }
        try {
          await this.publicationEvent('signed', id, operation, {
            record,
            pages,
            hashes: [...built.linked, ...built.catalogs].map((p) => p.id),
          });
        } catch (error) {
          if (observed) error.external ??= observed;
          throw error;
        }
      } else if (job.recovery_assets) {
        try {
          for (const pack of [...job.recovery_assets.linked, ...job.recovery_assets.catalogs])
            await this.transfers.seed(pack, 'own:' + id, operation, signal);
        } catch (error) {
          // A failed migration can veto a new PUT, but cannot undo a receipt.
          recoveryError = error;
        }
      }
      // A retry can still confirm a previous PUT by lookup, even if its
      // local replica has since been paused. Check again only for a new PUT.
      // A new signature already committed the Publishing phase.
      if (job.signed) await this.publicationEvent('phase', id, operation, { phase: 'Publishing' });
      if (this.closed || signal.aborted) return;
      // A lookup on the old network cannot authorize sending to a new one.
      const access = this.network.signal(signal);
      const fresh = await this.verification.freshLookup(id, record, job.magnet, access);
      if (this.closed) return fresh && { external: fresh, transient: true };
      await checkJob(fresh);
      if (this.closed) return;
      access.throwIfAborted();
      const receipt = await this.verification.publish(
        id,
        record,
        job.magnet,
        operation,
        fresh,
        access,
        recoveryError,
      );
      return { receipt };
    } catch (error) {
      const message = String(error.message || error);
      return { error: message, transient: !!error.transient, external: error.external ?? null };
    }
  }
  async runPublication(id, job) {
    const {
      operation,
      controller: { signal },
    } = job;
    job.unsaved = false;
    try {
      const result = (job.result ??= await this.publish(id, operation, signal));
      if (this.closed || !result) return;
      if (signal.aborted) {
        // The reader can retire the operation while a higher verified
        // response is on its way back from the worker. Ignore stale ACKs.
        if (result.external) {
          await this.core({
            kind: 'event',
            event: { type: 'publication_observed', id, record: result.external },
          });
          await this.reconcile();
        }
        return;
      }
      const { receipt } = result;
      if (receipt) {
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
      } else {
        const credentials = await this.storage.wasm({ op: 'app_has_credentials', operation });
        await this.publicationEvent('finished', id, operation, { ...result, credentials });
        await this.reconcile();
      }
    } catch (error) {
      if (!this.closed) {
        const post = this.domain.publishing.posts.find((post) => post.id === id);
        if (post && job.result && (post.operation === operation || job.result.external)) {
          await this.verification.preserve(id, operation, job.result);
          job.unsaved = !signal.aborted;
        }
        if (!signal.aborted) this.warning(error);
      }
    } finally {
      if (!job.unsaved) this.jobs.delete(id);
      this.changed();
    }
  }
  // Run on the core queue. A lost commit reply can mean the torrent
  // was already created, even though its producer saw an error.
  async failCreation({ id, operation }, error) {
    const { reply } = await this.transition({
      kind: 'creation',
      command: { action: 'get_draft', id },
    });
    if (reply.operation !== operation || reply.phase !== 'Preparing') return;
    await this.transition({
      kind: 'event',
      event: { type: 'created', id, operation, hash: null, error },
    });
  }
  async createTorrent(d, task) {
    const { signal } = task.controller;
    try {
      const pack = await this.storage.wasm({
        op: 'build_torrent',
        name: d.draft.pages.find((p) => p.id === d.draft.root).title,
        draft: d.draft,
      });
      const record = await this.transfers.seed(pack, null, undefined, signal);
      // A cancellation queued first must win. Once adoption starts,
      // finish recording the result before processing a later cancellation.
      await this.serializeCore(async () => {
        signal.throwIfAborted();
        if (this.transfers.record(record.id) !== record) throw Error('Transfer replaced');
        // A new transfer was pinned at registration. Reusing an existing
        // download may still require a durable Pin.
        await this.transition(
          { kind: 'pin', id: record.id },
          { onlyIfChanged: this.unconfirmedApplication === undefined },
        );
        await this.transition({
          kind: 'event',
          event: {
            type: 'created',
            id: d.id,
            operation: d.operation,
            hash: record.id,
            error: null,
          },
        });
      });
    } catch (error) {
      await this.serializeCore(() => this.failCreation(d, String(error.message || error))).catch(
        (e) => this.warning(e),
      );
    } finally {
      if (this.creating.get(d.id) === task) this.creating.delete(d.id);
      this.changed();
    }
  }
  async beginRemoval(target, revision, subscription) {
    await this.reconcile();
    await this.scanCatalogs(target);
    const { job } = await this.core({ kind: 'begin_removal', target, revision }, { subscription });
    await this.core({ kind: 'detach_removal', job });
    await this.collect();
    const pending = (await this.cleanupJobs()).find((p) => p.job.id === job);
    if (pending?.job.error) throw Error(pending.job.error);
    return { ok: true, job, cleanup_pending: !!pending };
  }
  cleanupJobs(unavailable) {
    return this.storage.wasm({
      op: 'app_cleanup',
      unavailable,
      running: [...this.jobs.keys(), ...this.restorations.running.keys()],
    });
  }
  async cleanupFailed(job, error) {
    await this.core({
      kind: 'cleanup_error',
      job: job.id,
      error: 'Cleanup pending: ' + String(error.message || error),
    });
    this.warning(error);
  }
  async collect() {
    if (this.collecting || this.closed) return;
    this.collecting = true;
    try {
      const jobs = await this.cleanupJobs();
      if (!jobs.length) return;
      for (const { job } of jobs) {
        if (job.error || (job.detached && job.target.kind !== 'post')) continue;
        // A crash can leave a confirmed post deletion with its old root attached.
        // Recheck the same removal before considering any physical deletion.
        if (!job.detached) {
          try {
            await this.scanCatalogs(job.target);
          } catch (error) {
            // A temporarily unreadable parent need not block an independent job.
            this.warning(error);
            continue;
          }
        }
        try {
          await this.core({ kind: 'detach_removal', job: job.id });
        } catch (error) {
          await this.cleanupFailed(job, error);
        }
      }
      const { edges, unavailable, current: filesCurrent } = await this.catalogScan();
      await this.core({ kind: 'catalog_edges', edges });
      for (const pending of await this.cleanupJobs(unavailable)) {
        const { job } = pending;
        if (!job.detached || job.error) continue;
        if (pending.blocked) {
          this.warning(pending.blocked);
          continue;
        }
        try {
          for (const candidate of pending.candidates) {
            const blocked = await this.serializeCore(async () => {
              const prepared = await this.storage.wasm({
                op: 'app_reconcile',
                transfers: this.reconciliationTransfers(),
                now: Date.now(),
              });
              await this.persistCandidate(prepared);
              // A Pin can land after the scan or between candidates. Check
              // unreadable parents in the same queue as the physical removal.
              const plan = (await this.cleanupJobs(unavailable)).find((p) => p.job.id === job.id);
              if (plan?.blocked) return plan.blocked;
              const current = plan?.candidates.find((c) => c.id === candidate.id);
              if (!current || current.busy) return;
              if (current.delete) {
                if (!filesCurrent()) return;
                const explicit = job.target.kind === 'torrent';
                const keepFiles = explicit && !job.target.delete_files;
                await this.queueSave(async () => {
                  // Persist the user's decision with the removed transfer, before
                  // deleting pieces. A followed post must not download it again.
                  if (explicit) await this.following.call({ op: 'suppress', id: current.id });
                  await this.following.call({ op: 'removed', id: current.id });
                  await this.transfers.remove(current.id, !keepFiles, () => this.writeFollowing());
                });
              }
              await this.transition({
                kind: 'acknowledge_removal',
                job: job.id,
                id: current.id,
                deleted: current.delete,
              });
            });
            if (blocked) {
              this.warning(blocked);
              break;
            }
          }
        } catch (error) {
          await this.cleanupFailed(job, error);
        }
      }
    } catch (error) {
      this.warning(error);
    } finally {
      this.collecting = false;
    }
  }
  importTask(id) {
    const task = this.imports.get(id);
    if (!task) throw Error('Import unavailable');
    return task;
  }
  async startImport({ owner, revision, page, files = null }) {
    const target = { owner_kind: owner.kind, id: owner.id, revision, page };
    await this.storage.wasm({ op: 'app_check_import', ...target, files });
    if (this.imports.size >= 16) throw Error('Too many unfinished imports');
    const id = uuid();
    this.imports.set(id, { target, files, sources: [] });
    return { id };
  }
  async commitImport(id) {
    const { target, files, sources } = this.importTask(id);
    // A concurrent edit takes precedence over missing or unreadable uploads.
    await this.storage.wasm({ op: 'app_check_import', ...target });
    if (sources.length !== files.length || files.some((_, index) => !sources[index]))
      throw Error('Import incomplete');
    const result = await this.core({
      kind: 'import_files',
      ...target,
      files: files.map(({ path, size }, index) => ({
        path,
        source: sources[index],
        length: size,
        modified: 'browser',
      })),
    });
    this.imports.delete(id);
    return result;
  }

  async importBackup(file, password) {
    if (this.jobs.size || this.imports.size || this.creating.size)
      throw Error('Wait for active operations before importing keys');
    try {
      const manifest = await readBackup(file, this.storage);
      const result = await this.core(null, { manifest, password });
      if (await this.reconcileAfterCommit()) this.restorations.pump();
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
      const current = this.transfers.records[id];
      const source = await this.storage.wasm({
        op: 'image_torrent_source',
        id,
        path,
        padding_indices: current?.meta?.padding_indices,
        transfers: current?.meta ? [this.transfers.view(current)] : [],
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
    // Fence new Worker requests before interrupting producers. Its final
    // message preserves completed publications after earlier writes settle.
    const storage = this.storage.close(() => this.verification?.drain());
    storage.catch(() => {});
    for (const job of this.jobs.values()) job.controller.abort();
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
        this.imports.clear();
        for (const task of this.creating.values()) task.controller.abort();
        await Promise.all([this.previews?.close(), this.transfers?.close(), this.reading?.close()]);
        await Promise.allSettled([...this.creating.values()].map((task) => task.promise));
        await Promise.allSettled([
          ...Array.from(this.jobs.values(), (job) => job.promise),
          ...(this.restorations?.running.values() || []),
        ]);
        await this.commands.drain();
        await this.coreCommands.drain();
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
