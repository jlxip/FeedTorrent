const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
export class Following {
  constructor(app) {
    this.app = app;
    this.initialPost = app.data.initial_post;
    this.renewing = new Set();
    this.lookups = new Set();
    this.pumping = false;
    this.again = false;
    this.stopped = false;
  }
  async call(value) {
    return this.app.storage.wasm({ ...value, now: Math.floor(performance.now()) });
  }
  async refreshAuthorizations() {
    this.app.transfers.authorizations = await this.call({
      op: 'download_authorizations',
      ids: Object.keys(this.app.data.transfers),
    });
  }
  decide(decision) {
    return this.app.serializeCore(() =>
      this.app.queueSave(async () => {
        const { checkpoint, reply } = await this.app.storage.call({
          op: 'save',
          state: this.app.data,
          decision: { ...decision, now: Math.floor(performance.now()) },
        });
        this.app.data.checkpoint = checkpoint;
        return reply;
      }),
    );
  }
  flush() {
    return this.app.queueSave(async () => {
      // Startup or a previous flush can save these bytes before actions acknowledge them.
      if ((await this.call({ op: 'dirty' })) || !this.app.data.checkpoint)
        await this.app.writeFollowing({ onlyIfChanged: true });
      return this.app.data.checkpoint;
    });
  }
  async pump(ensureSaved = false) {
    if (this.pumping) {
      this.again = true;
      if (!ensureSaved) return;
      // The active pump may already have saved an older checkpoint.
      // queueSave reports any write error. Keep the author's evidence then.
      return this.flush().then(
        () => true,
        () => false,
      );
    }
    if (this.stopped) return;
    this.pumping = true;
    try {
      const checkpoint = await this.flush();
      const actions = await this.call({ op: 'actions', checkpoint });
      await this.refreshAuthorizations();
      for (const action of actions)
        void this.perform(action).catch((error) => this.app.warning(error));
      return true; // This caller crossed the durable checkpoint barrier.
    } catch (error) {
      this.app.warning(error);
    } finally {
      this.pumping = false;
      if (this.again) {
        this.again = false;
        void this.pump();
      }
    }
  }
  currentStage({ work, post, id, catalog }) {
    return this.call({ op: 'current_stage', work, post, id, catalog });
  }
  // Wait for both the durable save and the in-memory commit of any pending unsubscribe.
  currentWork(op, work) {
    return this.app.queueSave(() => this.call({ op, work }));
  }
  perform(a) {
    const promise = this.run(a);
    if (a.type === 'lookup') {
      this.lookups.add(promise);
      promise.finally(() => this.lookups.delete(promise)).catch(() => {});
    }
    return promise;
  }
  async run(a) {
    const { storage, transfers, network } = this.app;
    let staged;
    try {
      switch (a.type) {
        case 'lookup': {
          const prepareCatalog = !!this.initialPost && a.post === this.initialPost;
          if (prepareCatalog) this.initialPost = null;
          const magnet = 'magnet:?xs=urn:btpk:' + a.key + (a.salt ? '&s=' + a.salt : '');
          let record = null,
            error,
            fork,
            external,
            conflict = false;
          const access = network.signal();
          const subscription = {
            renewal: !!a.renewal,
            current: () => this.currentWork('work_is_current', a.work),
          };
          const check = { id: a.post };
          if (this.app.domain.publishing.posts.some(({ id }) => id === a.post)) {
            this.app.verification.comparisons.add(check);
            subscription.compare = (candidate, fork) => {
              check.candidate = candidate;
              check.fork = fork;
            };
          }
          try {
            const onRecord = async (record) => {
              // The reader can retire this work while the providers are
              // replying. The author still needs the verified observation.
              if (subscription.compare) external = record;
              if (this.stopped) return;
              const accepted = await this.call({ op: 'lookup_observation', work: a.work, record });
              if ((await this.pump(accepted && !!subscription.compare)) && accepted)
                external = undefined;
              this.app.changed();
            };
            record = await network.lookup({ ...a, magnet }, undefined, {
              subscription,
              prepareCatalog: !a.renewal && prepareCatalog,
              onRecord,
              onConflict: (fork) => {
                // A provider report has no sequence. Do not lose it when
                // another provider also disputes an older signed edition.
                if (!fork) check.conflict = true;
              },
            });
          } catch (e) {
            error = String(e.message || e);
            conflict = !!e.conflict;
            fork = e.fork;
            external = e.external ?? external;
          }
          try {
            if (subscription.compare) {
              if (fork) await this.app.verification.observeFork(a.post, fork, external);
              else if (external)
                await this.app.verification.preserve(a.post, null, { external, transient: true });
            }
          } finally {
            if (subscription.compare) this.app.verification.comparisons.delete(check);
          }
          // An interrupted lookup cannot authorize publication on the new network.
          if (a.renewal && access.aborted) {
            await this.call({ op: 'cancel', work: a.work });
            break;
          }
          await this.call({
            op: 'lookup',
            conflict,
            work: a.work,
            renewal: a.renewal || false,
            record,
            error,
          });
          break;
        }
        case 'renew': {
          const superseded = Error('Post renewal superseded');
          this.renewing.add(a);
          try {
            const magnet =
              'magnet:?xs=urn:btpk:' +
              hex(a.record.key) +
              (a.record.salt.length ? '&s=' + hex(a.record.salt) : '');
            const result = await network.put(a.record, magnet, {
              // A subscription can end during discovery or between providers.
              beforeSend: async () => {
                if (!(await this.app.currentRenewal(a))) throw superseded;
              },
              assertCanSend: () => {
                if (
                  !this.renewing.has(a) ||
                  this.app.verification.blocksSend(a.post, a.record) ||
                  this.app.renewalBlocked(a.post)
                )
                  throw superseded;
              },
            });
            await this.call({
              op: 'renewed',
              work: a.work,
              target: result.target,
              acks: result.acknowledged_nodes,
            });
          } catch (error) {
            if (error === superseded) await this.call({ op: 'cancel', work: a.work });
            else
              await this.call({
                op: 'renewed',
                work: a.work,
                error: String(error.message || error),
                conflict: !!error.conflict,
              });
          } finally {
            this.renewing.delete(a);
          }
          break;
        }
        case 'stage': {
          const post =
            a.catalog &&
            (await this.call({ op: 'state' })).posts.find((post) => post.id === a.post);
          const cached = post && this.app.reading?.reusable(a.id, post.automatic_limit);
          const metainfo = a.source.data;
          const record = await transfers.add(metainfo ? new Uint8Array(metainfo) : a.source.uri, {
            permission: 'policy',
            pinned: false,
            owner: 'followed:' + a.post,
            stage: a,
            readingPieces: cached?.store.pieces,
          });
          if (!record) {
            await this.call({ op: 'cancel', work: a.work });
            break;
          }
          staged = record;
          if (!record.active) throw Error('Torrent is paused');
          const torrent = await transfers.open(record);
          await this.call({
            op: 'metadata',
            work: a.work,
            data: Array.from(torrent.torrentFile),
            payload_enabled: record.payload_enabled,
          });
          break;
        }
        case 'approve': {
          const record = transfers.record(a.id),
            torrent = await transfers.open(record);
          // Recheck the policy after earlier decisions commit. Keep a later
          // change from overtaking selection while its write is in flight.
          await this.app.serializeCore(async () => {
            const allowed = await this.call({ op: 'can_release', post: a.post, id: a.id });
            if (allowed) await transfers.enablePayload(record, torrent);
            await this.call({ op: allowed ? 'approved' : 'cancel', work: a.work });
          });
          break;
        }
        case 'read': {
          const torrent = transfers.live.get(a.catalog),
            file = torrent?.files[a.index];
          if (!file) throw Error('Catalog file unavailable');
          if (file.downloaded !== file.length) {
            await new Promise((resolve, reject) => {
              const done = () => {
                  if (file.downloaded === file.length) {
                    cleanup();
                    resolve();
                  }
                },
                fail = (error) => {
                  cleanup();
                  reject(error);
                },
                closed = () => fail(Error('Catalog transfer stopped'));
              const cleanup = () => {
                torrent.off('download', done);
                torrent.off('done', done);
                torrent.off('error', fail);
                torrent.off('close', closed);
              };
              torrent.on('download', done);
              torrent.on('done', done);
              torrent.once('error', fail);
              torrent.once('close', closed);
              done();
            });
          }
          if (a.length <= 8 * 1024 * 1024) {
            const bytes = await transfers.bytes(a.catalog, a.index);
            await this.call({ op: 'item', work: a.work, data: Array.from(bytes) });
          } else {
            const name = 'sources/' + crypto.randomUUID().replaceAll('-', ''),
              blob = await transfers.file(a.catalog, a.index);
            try {
              await storage.call({ op: 'source', name, file: blob });
              await this.call({
                op: 'item_file',
                work: a.work,
                file: { source: name, length: blob.size, path: [file.name], modified: 'browser' },
              });
            } finally {
              await this.app.discardSources([name]);
            }
          }
          break;
        }
      }
    } catch (error) {
      if (this.stopped) return;
      // A metadata error consumes the work ID. Report it only on the same
      // active transfer, never on a new download of the same hash.
      if (staged?.active && this.app.data.transfers[a.id] === staged)
        transfers.failed(staged, error);
      await this.call({ op: 'fail', work: a.work, error: String(error.message || error) });
    }
    if (!this.stopped) {
      await this.pump();
      this.app.changed();
    }
  }
  async tick() {
    if (this.stopped) return;
    await this.refreshAuthorizations();
    for (const record of Object.values(this.app.data.transfers)) {
      const view = this.app.transfers.view(record),
        torrent = this.app.transfers.live.get(record.id);
      // WebTorrent counts in-flight blocks in downloaded before verification and storage.
      const ready = view.progress === 1 && (!torrent || torrent.done);
      await this.call({ op: 'transfer', id: record.id, state: view.state, ready });
    }
    await this.call({ op: 'tick', wall: Date.now() });
    await this.pump();
  }
}
