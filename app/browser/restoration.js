export class Restorations {
  constructor(app) {
    this.app = app;
    this.running = new Map();
    this.waiting = new Map();
  }
  async job(id) {
    return this.app.storage.wasm({ op: 'app_restore_job', id });
  }
  async change(job, action, extra = {}) {
    return this.app.serializeCore(async () => {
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
    for (const { id, restoration } of posts) {
      if (this.running.size >= 2) break;
      if (!restoration || restoration.retry_at > Date.now() || this.running.has(id)) continue;
      // Transfers keep looking for peers independently. Reserve a slot only for
      // resolving a pointer, validating a catalog or committing recovered files.
      const wait = this.waiting.get(id),
        record = wait?.record;
      if (record && record.active && !record.error && transfers.records[record.id] === record) {
        const torrent = transfers.live.get(record.id);
        if (
          transfers.opening.has(record.id) ||
          (torrent && !torrent.destroyed && record.payload_enabled && !torrent.done)
        )
          continue;
      }
      this.waiting.delete(id);
      const promise = this.perform(id, wait)
        .catch((error) => this.app.warning(error))
        .finally(() => {
          this.running.delete(id);
          this.app.changed();
        });
      this.running.set(id, promise);
    }
  }
  async begin(job) {
    const app = this.app,
      uri = new URL(job.magnet);
    let record = null;
    try {
      if (!job.synchronization)
        record = await app.network.lookup({
          key: uri.searchParams.get('xs').slice('urn:btpk:'.length),
          salt: uri.searchParams.get('s') || '',
          magnet: job.magnet,
        });
    } catch (error) {
      if (error.conflict) throw error;
    } // A verified backup pointer remains useful offline.
    if (app.closed) return;
    await this.change(job, 'begin', { record });
  }
  async perform(id, wait) {
    const app = this.app;
    let job = await this.job(id);
    if (!job) return;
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
        if (!resumed) job = await this.job(id);
        if (!job) return;
        if (!job.next) throw Error('Recovery has no pending catalog');
        const { hash, metainfo } = job.next;
        let record = resumed;
        if (job.automatic) {
          record = app.transfers.records[hash];
          if (!record?.active || !record.payload_enabled || !app.transfers.live.get(hash)?.done) {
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
        const files = await app.storage.call({
          op: 'restore_sources',
          owner: id,
          metainfo: record.metainfo,
        });
        if (app.closed) return;
        const result = await this.change(job, 'catalog', {
          package: { metainfo: Array.from(record.metainfo), files },
        });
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
      if (job.automatic && current.error === message && message === 'Download update to continue')
        return;
      await this.change(job, 'error', { error: message });
    }
  }
}
