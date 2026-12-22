const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
export class Following {
  constructor(app) {
    this.app = app;
    this.initialPost = app.data.initial_post;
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
  async flush() {
    if ((await this.call({ op: 'dirty' })) || !this.app.data.checkpoint) {
      this.app.data.checkpoint = await this.call({ op: 'checkpoint' });
      await this.app.save();
    }
    return this.app.data.checkpoint;
  }
  async pump() {
    if (this.pumping) {
      this.again = true;
      return;
    }
    if (this.stopped) return;
    this.pumping = true;
    try {
      const checkpoint = await this.flush();
      const actions = await this.call({ op: 'actions', checkpoint });
      await this.refreshAuthorizations();
      for (const action of actions)
        void this.perform(action).catch((error) => this.app.warning(error));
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
  async perform(a) {
    const { storage, transfers, network } = this.app;
    try {
      switch (a.type) {
        case 'lookup': {
          const prepareCatalog = !!this.initialPost && a.post === this.initialPost;
          if (prepareCatalog) this.initialPost = null;
          const magnet = 'magnet:?xs=urn:btpk:' + a.key + (a.salt ? '&s=' + a.salt : '');
          let record = null,
            error;
          try {
            record = await network.lookup(
              { ...a, magnet },
              undefined,
              a.renewal
                ? undefined
                : {
                    prepareCatalog,
                    onRecord: async (record) => {
                      if (this.stopped) return;
                      await this.call({ op: 'lookup_observation', work: a.work, record });
                      await this.pump();
                      this.app.changed();
                    },
                  },
            );
          } catch (e) {
            error = String(e.message || e);
          }
          await this.call({
            op: 'lookup',
            work: a.work,
            renewal: a.renewal || false,
            record,
            error,
          });
          break;
        }
        case 'renew': {
          try {
            const magnet =
              'magnet:?xs=urn:btpk:' +
              hex(a.record.key) +
              (a.record.salt.length ? '&s=' + hex(a.record.salt) : '');
            const result = await network.put(a.record, magnet);
            await this.call({
              op: 'renewed',
              work: a.work,
              target: result.target,
              acks: result.acknowledged_nodes,
            });
          } catch (error) {
            await this.call({ op: 'renewed', work: a.work, error: String(error.message || error) });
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
            readingPieces: cached?.store.pieces,
          });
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
          if (!(await this.call({ op: 'can_release', post: a.post, id: a.id }))) {
            await this.call({ op: 'cancel', work: a.work });
            break;
          }
          await transfers.enablePayload(record, torrent);
          await this.call({ op: 'approved', work: a.work });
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
            await storage.call({ op: 'source', name, file: blob });
            await this.call({
              op: 'item_file',
              work: a.work,
              file: { source: name, length: blob.size, path: [file.name], modified: 'browser' },
            });
          }
          break;
        }
      }
    } catch (error) {
      if (a.type === 'stage') {
        const record = this.app.data.transfers[a.id];
        if (record?.active) transfers.failed(record, error);
      }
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
