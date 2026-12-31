function downloadedUpdate(transfers, hash) {
  const record = transfers.records[hash];
  return record?.active && record.payload_enabled && transfers.live.get(hash)?.done ? record : null;
}

export class Restorations {
  constructor(app) {
    this.app = app;
    this.running = new Map();
    this.lastStarted = '';
    this.waiting = new Map();
  }
  async job(id) {
    return this.app.storage.wasm({ op: 'app_restore_job', id });
  }
  async change(job, action, extra = {}) {
    await this.app.verification.flushObservation(job.id);
    return this.app.serializeCore(async () => {
      if (this.app.verification.pending(job.id))
        throw Error('Post recovery is waiting for signed observations');
      const candidate = await this.app.storage.wasm({
        op: 'app_restore_prepare',
        id: job.id,
        revision: job.revision,
        operation: job.operation,
        action,
        now: Date.now(),
        ...extra,
      });
      await this.app.persistCandidate(candidate);
      this.app.changed();
      return candidate.reply;
    });
  }
  pump() {
    if (this.app.closed) return;
    const posts = this.app.domain.publishing.posts,
      transfers = this.app.transfers;
    if (this.waiting.size) {
      const operations = new Map(posts.map((post) => [post.id, post.restoration?.operation]));
      for (const [id, wait] of this.waiting)
        if (operations.get(id) !== wait.operation) this.waiting.delete(id);
    }
    // Slow lookups can outlast the other jobs' retry delays. Posts are in
    // ID order, so we can resume after the last start even if it was removed.
    const start = Math.max(
      0,
      posts.findIndex((post) => post.id > this.lastStarted),
    );
    for (let i = 0; i < posts.length && this.running.size < 2; i++) {
      const { id, restoration } = posts[(start + i) % posts.length];
      if (
        !restoration ||
        restoration.waiting_for_library ||
        restoration.retry_at > Date.now() ||
        this.running.has(id)
      )
        continue;
      // Transfers keep looking for peers independently. Reserve a slot only for
      // resolving a pointer, validating a catalog or committing recovered files.
      const wait = this.waiting.get(id),
        record = wait?.record;
      // An automatic update may not have a transfer until the user approves it.
      if (wait?.update && !downloadedUpdate(transfers, wait.update)) continue;
      if (record && record.active && !record.error && transfers.records[record.id] === record) {
        const torrent = transfers.live.get(record.id);
        if (transfers.opening.has(record.id)) continue;
        // Only a validated catalog can keep a recovery waiting for pieces.
        if (
          record.meta?.catalog &&
          record.payload_enabled &&
          torrent &&
          !torrent.destroyed &&
          !torrent.done
        )
          continue;
      }
      this.waiting.delete(id);
      const promise = this.perform(id, wait, restoration.operation)
        .catch((error) => this.app.warning(error))
        .finally(() => {
          this.running.delete(id);
          this.app.changed();
        });
      this.running.set(id, promise);
      this.lastStarted = id;
    }
  }
  async begin(job) {
    const app = this.app,
      uri = new URL(job.magnet);
    let record = null;
    let observed = false;
    try {
      if (!job.synchronization)
        record = await app.network.lookup({
          key: uri.searchParams.get('xs').slice('urn:btpk:'.length),
          salt: uri.searchParams.get('s') || '',
          magnet: job.magnet,
          // A verified update can block renewal without invalidating the backup.
          recovery: true,
        });
    } catch (error) {
      if (error.fork) {
        await app.verification.observeFork(job.id, error.fork, error.external);
        observed = true;
        if (job.operation != null) {
          job = await this.job(job.id);
          if (!job) return;
        }
      }
      // A disconnect cannot undo a verified update. With no observation
      // the backup remains usable unless the lookup found a fork.
      record = error.external ?? null;
      if (error.conflict && !record) throw error;
    }
    if (record && !observed)
      await app.verification.preserve(job.id, null, { external: record, transient: true });
    if (app.closed) return;
    await app.verification.flushObservation(job.id);
    const current = await this.job(job.id);
    if (!current || current.operation !== job.operation) return;
    await this.change(job, 'begin', { record });
  }
  async perform(id, wait, operation) {
    const app = this.app;
    let job = await this.job(id);
    if (!job || (operation !== undefined && job.operation !== operation)) return;
    let pendingUpdate;
    try {
      let resumed = wait?.record;
      if (
        resumed &&
        (wait.operation !== job.operation ||
          resumed.id !== job.next?.hash ||
          app.transfers.records[resumed.id] !== resumed)
      )
        resumed = null;
      if (!resumed && (!job.synchronization || !job.next)) await this.begin(job);
      for (;;) {
        if (app.closed) return;
        if (!resumed) {
          const current = await this.job(id);
          if (current?.operation !== job.operation) return;
          job = current;
        }
        if (!job.next) throw Error('Recovery has no pending catalog');
        const { hash, metainfo } = job.next;
        let record = resumed;
        if (job.automatic) {
          record = downloadedUpdate(app.transfers, hash);
          if (!record) {
            pendingUpdate = { operation: job.operation, update: hash };
            throw Error('Download update to continue');
          }
          await app.reserveSource({ id: hash, owner: 'restoring:' + id });
        } else if (!record) {
          record = await app.transfers.add(
            metainfo ? new Uint8Array(metainfo) : `magnet:?xt=urn:btih:${hash}`,
            { permission: 'recovery', pinned: false, owner: 'restoring:' + id },
          );
        }
        if (!record.active) throw Error('Catalog is paused; resume it in Library');
        resumed = null;
        const pending = { record, operation: job.operation };
        if (app.transfers.opening.has(hash)) {
          this.waiting.set(id, pending);
          return;
        }
        const torrent = app.transfers.live.get(hash);
        if (!torrent?.ready || torrent.destroyed || record.error)
          throw Error(record.error || 'Catalog transfer stopped; resume it in Library');
        if (!record.meta?.catalog) throw Error('Invalid post catalog');
        if (!record.payload_enabled) await app.transfers.enablePayload(record, torrent);
        if (!torrent.done) {
          this.waiting.set(id, pending);
          return;
        }
        const { files, created } = await app.storage.call({
          op: 'restore_sources',
          owner: id,
          metainfo: record.metainfo,
        });
        if (app.closed) return;
        let result;
        try {
          result = await this.change(job, 'catalog', {
            package: { metainfo: Array.from(record.metainfo), files },
          });
        } finally {
          await app.discardSources(created);
        }
        if (result.complete) {
          await app.reconcile();
          return;
        }
      }
    } catch (error) {
      if (app.closed) return;
      const current = await this.job(id);
      if (current?.operation !== job.operation) return;
      const message = String(error.message || error);
      if (!pendingUpdate || current.error !== message)
        await this.change(job, 'error', { error: message });
      if (pendingUpdate) this.waiting.set(id, pendingUpdate);
    }
  }
}
