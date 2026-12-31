use super::*;
use crate::lifecycle::SourceMode;
use feedtorrent_bep::TorrentMetadataBackend;
use serde_json::{json, Value};

impl Engine {
    pub(super) fn attach_transfer(
        &mut self,
        transfer: AddTransfer<'_>,
        held: bool,
        metainfo: &[u8],
        cached: Option<&crate::post_read::Catalog>,
    ) -> Result<()> {
        use publishing::files::{external, PayloadNames};
        let root = Path::new(transfer.save_path);
        let names = match transfer.source {
            TorrentSource::Torrent(bytes) if fs::read_dir(root)?.next().is_some() => {
                let desc = LibtorrentBackend::describe_torrent(bytes)?;
                PayloadNames::stored(root, &desc, &external(root)?)?
            }
            _ => PayloadNames::Current,
        };
        let original = names == PayloadNames::Original;
        if let Some(catalog) = cached.filter(|_| !original) {
            catalog.copy_payload(root);
        }
        self.native.add_stored(transfer, held, metainfo, original)?;
        Ok(())
    }

    pub(super) fn inspect_magnet(&self, uri: &str) -> Result<Value> {
        let uri = normalize_magnet_input(uri)?;
        let id = self.native.inspect(TorrentSource::Magnet(&uri))?;
        Ok(json!({"ok": true, "kind": "torrent", "uri": uri, "id": id}))
    }

    pub(super) fn send_magnet_info(
        &self,
        id: &str,
        bytes: oneshot::Sender<Vec<u8>>,
    ) -> Result<Value> {
        let info = self
            .native
            .info_bytes(id)?
            .context("Torrent metadata is unavailable")?;
        // Keep the binary dictionary out of the actor's JSON reply.
        let _ = bytes.send(info);
        Ok(Value::Null)
    }

    pub(super) fn add_magnet(
        &mut self,
        uri: &str,
        origin: Option<lifecycle::SourceOrigin>,
        verified: Option<&storage::orphans::VerifiedPayload>,
    ) -> Result<()> {
        self.add_source(
            normalize_magnet_input(uri)?.into_bytes(),
            true,
            origin,
            verified,
        )
    }

    pub(super) fn add_source(
        &mut self,
        bytes: Vec<u8>,
        magnet: bool,
        origin: Option<lifecycle::SourceOrigin>,
        verified: Option<&storage::orphans::VerifiedPayload>,
    ) -> Result<()> {
        let kind = if origin.is_some() { "content" } else { "" };
        self.reserve_source(bytes, magnet, origin, kind, SourceMode::Download(verified))
            .map(|_| ())
    }

    pub(super) fn adopt_created(
        &mut self,
        data: Vec<u8>,
        stage: &Path,
        external: &str,
        verified: Option<storage::orphans::VerifiedPayload>,
    ) -> Result<()> {
        let id = self.native.inspect(TorrentSource::Torrent(&data))?;
        if self.store.records.iter().any(|r| r.id == id) {
            bail!("This torrent is already in Library; existing files preserved");
        }
        let root = storage::current_root(&self.dir)?;
        self.locks.acquire(&root)?;
        let target = root.join(&id);
        if fs::canonicalize(stage.parent().context("Missing creation directory")?)? != root
            || !stage
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.starts_with(".create-"))
        {
            bail!("Creation location changed; retry");
        }
        reject_symlinks(stage)?;
        let existing = storage::root_for(&self.dir, &id)?;
        let prior = existing.join(&id);
        if let Some(verified) = verified {
            self.locks.acquire(&existing)?;
            verified.recheck(&prior, &data, external)?;
            fs::remove_dir_all(stage)?;
            self.reserve_source(data, false, None, "content", SourceMode::Created)?;
            return Ok(());
        }
        if prior != target {
            bail!("Torrent destination changed; retry")
        }
        storage::orphans::require_vacant(&target)?;
        let before = self.store.clone();
        creation::install_prepared(stage, &target)?;
        let result = (|| -> Result<()> {
            if !external.is_empty() {
                platform_fs::atomic_write(
                    &root.join(format!("{id}.external")),
                    external.as_bytes(),
                )?;
            }
            self.reserve_source(data, false, None, "content", SourceMode::Created)?;
            Ok(())
        })();
        if let Err(error) = result {
            let _ = self.native.remove(&id);
            let _ = fs::remove_dir_all(&target);
            for suffix in storage::orphans::SIDECARS {
                let _ = fs::remove_file(target.with_extension(suffix));
            }
            self.store = before;
            self.failures.remove(&id);
            self.persist_registry()?;
            return Err(error);
        }
        Ok(())
    }

    pub(super) fn pause(&mut self, id: &str) -> Result<()> {
        let mut next = self.store.clone();
        next.records
            .iter_mut()
            .find(|r| r.id == id)
            .context("Transfer not found")?
            .active = false;
        let mut manager = self
            .posts
            .as_ref()
            .filter(|h| h.available())
            .map(|h| h.manager.clone());
        if let Some(manager) = &mut manager {
            manager.suppress(id)?;
        }
        let live = !self.failures.contains_key(id);
        if live {
            // A paused handle can report zero verified pieces at startup.
            // Retain links while the current files are still readable.
            let mut scan = lifecycle::CatalogScan::default();
            self.with_reader(|reader| {
                if let Some(transfer) = reader.view.transfers.iter().find(|t| t.id == id) {
                    scan.inspect(reader, transfer);
                }
            });
            next.retention.catalog_edges(scan.edges)?;
        }
        self.commit_transfer(next, id, manager, |engine| {
            if live {
                engine.native.pause(id)?;
            }
            Ok(())
        })
    }

    pub(super) fn can_resume_metadata(&self, record: &Record, has_metadata: bool) -> bool {
        record.held
            && !record.active
            // A Pin can outlive the subscription that introduced this magnet.
            // Download once is unavailable until metadata has arrived.
            && (!has_metadata
                || record.kind == "owned_catalog"
                || record.post.as_ref().is_some_and(|post| {
                    self.posts.as_ref().is_some_and(|host| {
                        host.manager.followed(post) && !host.manager.suppressed(&record.id)
                    })
                }))
    }

    pub(super) fn resume(&mut self, id: &str) -> Result<()> {
        let r = self.record(id)?.clone();
        let root = storage::root_for(&self.dir, id)?;
        self.locks.acquire(&root)?;
        let recovering = self.failures.contains_key(id);
        if r.held
            && !recovering
            && !self.can_resume_metadata(&r, self.native.info_bytes(id)?.is_some())
        {
            bail!("Download requires approval; use Download once")
        }
        let manager = if let Some(host) = self.posts.as_ref().filter(|h| h.available()) {
            let mut manager = host.manager.clone();
            if !r.held {
                manager.approve_once(id)?;
            } else if let Some(post) = &r.post {
                manager.resume_metadata(id)?;
                if manager.followed(post) {
                    manager.refresh(post, host.now())?;
                }
            }
            Some(manager)
        } else {
            None
        };
        // Include a verified magnet conversion in the same commit as Resume.
        let bytes = if recovering {
            if r.held {
                fs::create_dir_all(&r.path)?;
            }
            reject_symlinks(&r.path)?;
            Some(read_limited(&storage::sidecar(&r, "source")?)?)
        } else {
            None
        };
        let source = bytes
            .as_deref()
            .map(|bytes| self.saved_source(&r, bytes))
            .transpose()?;
        let mut next = self.store.clone();
        let record = next.records.iter_mut().find(|r| r.id == id).unwrap();
        record.active = true;
        if matches!(source, Some(TorrentSource::Torrent(_))) {
            record.magnet = false;
        }
        self.commit_transfer(next, id, manager, |engine| engine.resume_handle(&r, source))
    }

    fn resume_handle(&mut self, r: &Record, source: Option<TorrentSource<'_>>) -> Result<()> {
        let id = &r.id;
        if let Some(source) = source {
            let transfer = AddTransfer {
                id,
                source,
                save_path: r.path.to_str().context("Non-UTF-8 transfer path")?,
                active: true,
                restore: true,
            };
            self.attach_transfer(transfer, r.held, &[], None)?;
            self.failures.remove(id);
        } else if r.held
            || r.seed
            || !self.view.transfers.iter().any(|t| {
                t.id == *id
                    && t.progress == 1.0
                    && t.error.is_empty()
                    && t.files.iter().all(|f| f.ready)
            })
        {
            self.native.resume(id)?;
        }
        Ok(())
    }

    pub(super) fn verified_visible_path(&self, id: &str, index: usize) -> Result<PathBuf> {
        let file = self
            .native
            .file_snapshot(id)?
            .into_iter()
            .flatten()
            .nth(index)
            .context("File not found")?;
        if file.verified != file.length {
            bail!("File is not complete");
        }
        self.verified_path(id, &file)
    }

    pub(super) fn reveal(&self, id: &str, file: Option<usize>) -> Result<()> {
        let r = self.record(id)?;
        let path = if let Some(index) = file {
            let t = self
                .view
                .transfers
                .iter()
                .find(|t| t.id == id)
                .context("Transfer unavailable")?;
            let f = t.files.get(index).context("File not found")?;
            if !f.ready {
                bail!("File is not complete");
            }
            self.verified_visible_path(id, index)?
        } else {
            let external = publishing::files::external(&r.path)?;
            external
                .values()
                .next()
                .and_then(|p| p.parent())
                .map(Path::to_path_buf)
                .unwrap_or_else(|| r.path.clone())
        };
        let canonical = fs::canonicalize(path)?;
        desktop::reveal(&canonical)?;
        Ok(())
    }
}
