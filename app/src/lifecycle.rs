use super::*;
pub use feedtorrent_core::retention::*;
use std::collections::BTreeSet;

impl Engine {
    pub(crate) fn change_retention<T>(
        &mut self,
        change: impl FnOnce(&mut lifecycle::Graph) -> Result<T>,
    ) -> Result<T> {
        let mut next = self.store.clone();
        let result = change(&mut next.retention)?;
        next.retention.validate()?;
        atomic(
            &self.dir.join("transfers.json"),
            &serde_json::to_vec_pretty(&next)?,
        )?;
        self.store = next;
        for record in &self.store.records {
            storage::write_manifest(record, self.store.retention.pins.contains(&record.id))?;
        }
        Ok(result)
    }
    pub(super) fn sync_retention(&mut self) -> Result<()> {
        let Some(view) = self.publication_view.as_ref().map(|v| v.borrow().clone()) else {
            return Ok(());
        };
        let mut stored = BTreeSet::new();
        for hash in view.retention.values().flatten() {
            if self.dir.join("published").join(hash).is_dir() {
                stored.insert(hash.clone());
            }
        }
        let input = feedtorrent_core::retention::ReconcileInput {
            publishing: &view,
            followed: self
                .posts
                .as_ref()
                .map(|h| h.manager.views())
                .unwrap_or_default(),
            records: self
                .store
                .records
                .iter()
                .map(|r| feedtorrent_core::retention::AssetRecord {
                    id: r.id.clone(),
                    kind: r.kind.clone(),
                })
                .collect(),
            stored,
            recovery: self.retention_recovery.iter().copied().collect(),
            latest: self
                .posts
                .as_ref()
                .filter(|h| h.available())
                .map(|h| h.manager.latest_retention()),
            edges: self
                .posts
                .as_ref()
                .map(|h| h.manager.retention_edges())
                .unwrap_or_default(),
            references: self
                .posts
                .as_ref()
                .map(|h| h.manager.retention_references())
                .unwrap_or_default(),
        };
        let next = feedtorrent_core::retention::reconcile(&self.store.retention, input)?;
        if serde_json::to_vec(&next)? != serde_json::to_vec(&self.store.retention)? {
            self.change_retention(|g| {
                *g = next;
                Ok(())
            })?;
        }
        self.retention_recovery.clear();
        Ok(())
    }
}

impl Engine {
    pub(super) fn removal_preview(
        &mut self,
        target: lifecycle::Target,
    ) -> Result<serde_json::Value> {
        self.sync_retention()?;
        self.scan_retention_catalogs()?;
        let p = self.store.retention.preview(target)?;
        feedtorrent_core::retention::preview_value(&self.store.retention, &p, &self.view.transfers)
    }
    pub(super) fn begin_removal(
        &mut self,
        target: lifecycle::Target,
        revision: &str,
    ) -> Result<serde_json::Value> {
        self.sync_retention()?;
        self.scan_retention_catalogs()?;
        let id = self.change_retention(|g| g.begin(target, revision))?;
        Ok(serde_json::json!({"job":id}))
    }
    pub(super) fn finish_post_removal(&mut self, job: u64) -> Result<serde_json::Value> {
        let pending = self
            .store
            .retention
            .jobs
            .get(&job)
            .context("Cleanup unavailable")?
            .clone();
        if let lifecycle::Target::Post { post_kind, id } = &pending.target {
            if !pending.detached
                && post_kind == "own"
                && self
                    .publication_view
                    .as_ref()
                    .is_some_and(|v| v.borrow().posts.iter().any(|p| p.id == *id))
            {
                bail!("Post deletion has not committed");
            }
            if !pending.detached && self.posts.as_ref().is_some_and(|h| h.manager.followed(id)) {
                let host = self.posts.as_mut().context("Post service unavailable")?;
                if !host.available() {
                    bail!("Post state is invalid; files preserved")
                }
                let previous = host.manager.clone();
                host.manager.unfollow(id)?;
                if let Err(error) = host.persist(&self.dir) {
                    host.manager = previous;
                    let _ = host.persist(&self.dir);
                    return Err(error);
                }
            } else if !pending.detached
                && post_kind == "own"
                && self
                    .publication_view
                    .as_ref()
                    .is_some_and(|v| v.borrow().posts.iter().any(|p| p.id == *id))
            {
                bail!("Post deletion has not committed")
            }
        }
        if let lifecycle::Target::Torrent { id, .. } = &pending.target {
            if !pending.detached {
                if let Some(host) = &mut self.posts {
                    let previous = host.manager.clone();
                    host.manager.suppress(id)?;
                    host.manager.removed(id);
                    if let Err(error) = host.persist(&self.dir) {
                        host.manager = previous;
                        let _ = host.persist(&self.dir);
                        return Err(error);
                    }
                }
            }
        }
        self.change_retention(|g| g.detach(job))?;
        self.cleanup_tick();
        let pending = self.store.retention.jobs.contains_key(&job);
        Ok(serde_json::json!({"ok":true,"cleanup_pending":pending,"job":job}))
    }
    pub(super) fn cancel_removal(&mut self, job: u64) -> Result<serde_json::Value> {
        self.change_retention(|g| g.abort(job))?;
        Ok(serde_json::json!({"ok":true}))
    }
    pub(super) fn set_pin(
        &mut self,
        id: &str,
        pinned: bool,
        revision: Option<&str>,
    ) -> Result<serde_json::Value> {
        self.record(id)?;
        if pinned {
            self.change_retention(|g| g.pin(id))?;
            return Ok(serde_json::json!({"ok":true}));
        }
        let revision = revision.context("Review the Unpin preview before confirming")?;
        let target = lifecycle::Target::Unpin { id: id.into() };
        let job = self.begin_removal(target, revision)?["job"]
            .as_u64()
            .unwrap();
        self.finish_post_removal(job)
    }
    pub(super) fn remove_transfer(
        &mut self,
        id: &str,
        delete_files: bool,
        revision: Option<&str>,
    ) -> Result<()> {
        self.record(id)?;
        let target = lifecycle::Target::Torrent {
            id: id.into(),
            delete_files,
        };
        let revision = revision.context("Reload FeedTorrent and review the deletion preview")?;
        self.sync_retention()?;
        self.scan_retention_catalogs()?;
        if self.store.retention.revision.to_string() != revision {
            bail!("References changed; review the updated deletion preview")
        }
        let pending = self
            .store
            .retention
            .jobs
            .values()
            .find(|j| j.target == target)
            .map(|j| j.id);
        let job = if let Some(job) = pending {
            self.retry_cleanup(job)?;
            job
        } else {
            let job = self.begin_removal(target, revision)?["job"]
                .as_u64()
                .unwrap();
            if let Err(error) = self.finish_post_removal(job) {
                let _ = self.cancel_removal(job);
                return Err(error);
            }
            job
        };
        if let Some(pending) = self.store.retention.jobs.get(&job) {
            if !pending.error.is_empty() {
                bail!("{}", pending.error)
            }
        }
        Ok(())
    }
    pub(super) fn retry_cleanup(&mut self, job: u64) -> Result<()> {
        self.change_retention(|g| g.set_error(job, String::new()))?;
        if self
            .store
            .retention
            .jobs
            .get(&job)
            .is_some_and(|j| !j.detached)
        {
            self.finish_post_removal(job)?;
        } else {
            self.cleanup_tick();
        }
        Ok(())
    }
    pub(super) fn cleanup_tick(&mut self) {
        if self.store.retention.jobs.is_empty() {
            return;
        }
        if let Err(error) = self
            .sync_retention()
            .and_then(|()| self.scan_retention_catalogs())
        {
            self.view.warning = format!("Cleanup references: {error:#}");
            return;
        }
        let Some(job) = self
            .store
            .retention
            .jobs
            .values()
            .find(|j| {
                j.detached
                    && j.error.is_empty()
                    && match &j.target {
                        lifecycle::Target::Mirror { id } => {
                            self.publication_view
                                .as_ref()
                                .is_some_and(|v| v.borrow().error.is_empty())
                                && self.posts.as_ref().is_some_and(|h| {
                                    h.manager
                                        .latest_retention()
                                        .iter()
                                        .any(|p| &p.post == id && p.collect)
                                })
                        }
                        _ => true,
                    }
            })
            .cloned()
        else {
            return;
        };
        let Some(id) = job.remaining.iter().next().cloned() else {
            let _ = self.change_retention(|g| g.finish_empty(job.id));
            return;
        };
        if self.publication_view.as_ref().is_some_and(|view| {
            self.store
                .retention
                .writer_busy(job.id, &id, &view.borrow().busy)
        }) {
            return;
        }
        let result = (|| -> Result<()> {
            if !self.store.retention.may_delete(job.id, &id) {
                if self.store.records.iter().any(|r| r.id == id)
                    && !self
                        .store
                        .retention
                        .used_by(&id)
                        .iter()
                        .any(|root| root.starts_with("own:"))
                {
                    let download_root =
                        ensure_directory(Path::new(&self.store.settings.download_dir))?;
                    self.relocate_transfer(&id, &download_root)?;
                }
                self.change_retention(|g| g.acknowledge(job.id, &id, false))?;
                return Ok(());
            }
            let record = self.store.records.iter().find(|r| r.id == id).cloned();
            let delete_files = !matches!(
                job.target,
                lifecycle::Target::Torrent {
                    delete_files: false,
                    ..
                }
            );
            if let Some(record) = &record {
                if !valid_id(&id) || record.path.file_name().and_then(|s| s.to_str()) != Some(&id) {
                    bail!("Unsafe deletion path; files preserved")
                }
                if !self.failures.contains_key(&id) {
                    self.native.remove(&id)?;
                    self.failures.insert(id.clone(), "Cleanup pending".into());
                }
                if delete_files && record.path.exists() {
                    reject_symlinks(&record.path)?;
                    if fs::canonicalize(&record.path)? != record.path {
                        bail!("Deletion path changed; files preserved")
                    }
                    fs::remove_dir_all(&record.path).context("Cannot delete downloaded files")?;
                }
                for suffix in ["source", "resume", "info", "transfer.json", "external"] {
                    let file = storage::sidecar(record, suffix)?;
                    if file.exists() {
                        reject_symlinks(&file)?;
                        fs::remove_file(file)?;
                    }
                }
            }
            let mut next = self.store.clone();
            next.records.retain(|r| r.id != id);
            next.retention.acknowledge(job.id, &id, true)?;
            atomic(
                &self.dir.join("transfers.json"),
                &serde_json::to_vec_pretty(&next)?,
            )?;
            self.store = next;
            self.failures.remove(&id);
            if let Some(host) = &mut self.posts {
                host.manager.removed(&id);
            }
            Ok(())
        })();
        if let Err(error) = result {
            let message = format!("Cleanup pending: {error:#}");
            let _ = self.change_retention(|g| g.set_error(job.id, message.clone()));
            self.view.warning = message;
        }
    }
}

pub use feedtorrent_core::retention::SourceOrigin;
impl Engine {
    fn relocate_transfer(&mut self, id: &str, root: &Path) -> Result<()> {
        let record = self.record(id)?.clone();
        if record.path.parent() == Some(root) {
            return Ok(());
        }
        if !self.failures.contains_key(id) {
            self.native.remove(id)?;
        }
        let moved = storage::move_record(&record, root)?;
        *self.store.records.iter_mut().find(|r| r.id == id).unwrap() = moved.clone();
        self.persist()?;
        let source = fs::read(storage::sidecar(&moved, "source")?)?;
        let transfer = AddTransfer {
            id,
            source: TorrentSource::from_bytes(&source, moved.magnet)?,
            save_path: moved.path.to_str().context("Non-UTF-8 transfer path")?,
            active: moved.active,
            restore: true,
        };
        let result = if moved.held {
            self.native.stage(transfer)
        } else {
            self.native.add(transfer)
        };
        if let Err(error) = result {
            self.failures.insert(id.into(), error.to_string());
            return Err(error.into());
        }
        self.failures.remove(id);
        Ok(())
    }

    pub(crate) fn reserve_source(
        &mut self,
        bytes: Vec<u8>,
        magnet: bool,
        origin: Option<SourceOrigin>,
        kind: &str,
        held: bool,
        publishing: bool,
    ) -> Result<String> {
        self.reserve_source_with_catalog(bytes, magnet, origin, kind, (held, publishing), None)
    }

    pub(super) fn reserve_source_with_catalog(
        &mut self,
        bytes: Vec<u8>,
        magnet: bool,
        origin: Option<SourceOrigin>,
        kind: &str,
        disposition: (bool, bool),
        cached: Option<&crate::post_read::Catalog>,
    ) -> Result<String> {
        let (held, publishing) = disposition;
        if bytes.len() > 8 * 1024 * 1024 {
            bail!("Torrent metadata exceeds 8 MiB")
        }
        let id = self
            .native
            .inspect(TorrentSource::from_bytes(&bytes, magnet)?)?;
        let catalog_reference = if let Some(SourceOrigin::Catalog { parent, index }) = &origin {
            self.with_reader(|reader| reader.reference_source(parent, &id, *index))?;
            true
        } else {
            false
        };
        let claim = {
            let publication = self.publication_view.as_ref().map(|view| view.borrow());
            feedtorrent_core::retention::source_claim(
                &self.store.retention,
                &id,
                origin.as_ref(),
                publication.as_deref(),
                self.posts
                    .as_ref()
                    .is_some_and(|h| h.manager.suppressed(&id)),
                catalog_reference,
                catalog_reference,
            )?
        };
        let root = claim.root().map(str::to_owned);
        let recovering = self.failures.contains_key(&id);
        if publishing && !recovering && self.store.records.iter().any(|r| r.id == id) {
            let published = ensure_directory(&storage::published(&self.dir))?;
            self.relocate_transfer(&id, &published)?;
        }
        let mut next = self.store.clone();
        claim.apply(&mut next.retention, &id)?;
        let existing = next.records.iter().any(|r| r.id == id);
        let path = if existing {
            self.record(&id)?.path.clone()
        } else {
            let base = if publishing {
                ensure_directory(&storage::published(&self.dir))?
            } else {
                ensure_directory(Path::new(&next.settings.download_dir))?
            };
            let path = base.join(&id);
            if path.exists() {
                reject_symlinks(&path)?;
            }
            next.records.push(Record {
                id: id.clone(),
                magnet,
                path: path.clone(),
                active: true,
                seed: publishing || next.settings.seed_by_default,
                held,
                kind: kind.into(),
                post: root
                    .as_ref()
                    .and_then(|r| r.strip_prefix("followed:"))
                    .map(str::to_owned),
            });
            path
        };
        next.retention.validate()?;
        // The single registry reserves both ownership and the managed path before
        // payload/metadata writes or native download requests can start.
        atomic(
            &self.dir.join("transfers.json"),
            &serde_json::to_vec_pretty(&next)?,
        )?;
        self.store = next;
        if existing && !recovering {
            return Ok(id);
        }
        let result = (|| -> Result<()> {
            fs::create_dir_all(&path)?;
            reject_symlinks(&path)?;
            atomic(&storage::sidecar(self.record(&id)?, "source")?, &bytes)?;
            // A failed reservation has no native handle. Repair it with the
            // supplied source, preserving its pause and approval decisions.
            self.store
                .records
                .iter_mut()
                .find(|r| r.id == id)
                .unwrap()
                .magnet = magnet;
            storage::write_manifest(self.record(&id)?, self.store.retention.pins.contains(&id))?;
            if existing {
                if publishing {
                    let published = ensure_directory(&storage::published(&self.dir))?;
                    let moved = storage::move_record(self.record(&id)?, &published)?;
                    *self.store.records.iter_mut().find(|r| r.id == id).unwrap() = moved;
                }
                self.persist()?;
            }
            let record = self.record(&id)?.clone();
            if let Some(catalog) = cached.filter(|_| !existing) {
                catalog.copy_payload(&record.path);
            }
            let transfer = AddTransfer {
                id: &id,
                source: TorrentSource::from_bytes(&bytes, record.magnet)?,
                save_path: record.path.to_str().context("Non-UTF-8 transfer path")?,
                active: record.active,
                restore: existing,
            };
            let metainfo = record
                .magnet
                .then(|| self.post_read.as_ref()?.metainfo(&id))
                .flatten();
            self.native.add_with_metadata(
                transfer,
                record.held,
                metainfo.as_deref().unwrap_or_default(),
            )?;
            Ok(())
        })();
        if let Err(error) = result {
            self.failures.insert(id.clone(), error.to_string());
            if let Some(record) = self.store.records.iter_mut().find(|r| r.id == id) {
                record.active = false;
            }
            self.persist()?;
            return Err(error);
        }
        self.failures.remove(&id);
        Ok(id)
    }
}

impl Engine {
    fn scan_retention_catalogs(&mut self) -> Result<()> {
        let edges = self.with_reader(feedtorrent_core::retention::scan_catalogs);
        self.change_retention(|graph| graph.catalog_edges(edges))
    }
}
