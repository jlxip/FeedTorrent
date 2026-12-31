use super::*;
use crate::post_state::TransferState;
use feedtorrent_bep::TorrentMetadataBackend;
pub use feedtorrent_core::retention::*;
use feedtorrent_posts::PostManager;
use std::collections::BTreeSet;

impl Engine {
    pub(crate) fn change_retention<T>(
        &mut self,
        change: impl FnOnce(&mut lifecycle::Graph) -> Result<T>,
    ) -> Result<T> {
        let (next, result) = self.stage_retention(change)?;
        self.commit_records(next, None)?;
        Ok(result)
    }
    fn stage_retention<T>(
        &mut self,
        change: impl FnOnce(&mut Graph) -> Result<T>,
    ) -> Result<(Store, T)> {
        self.locks.open(&self.store)?;
        let mut next = self.store.clone();
        let result = change(&mut next.retention)?;
        next.retention.validate()?;
        Ok((next, result))
    }
    // Update Pin changes and at most one explicitly modified or reopened
    // transfer. Keep the old manifests until the registry accepts the change.
    fn commit_records(&mut self, next: Store, updated: Option<&str>) -> Result<Store> {
        let mut changed = Vec::new();
        let write = (|| {
            for record in &next.records {
                let previous = self.store.retention.pins.contains(&record.id);
                let pinned = next.retention.pins.contains(&record.id);
                let original = if updated == Some(record.id.as_str()) {
                    self.record(&record.id)?
                } else if pinned != previous {
                    record
                } else {
                    continue;
                };
                // A failed directory sync can still leave the new file in place.
                changed.push((original, previous));
                self.persist_owned_manifest(record, pinned)?;
            }
            storage::location::commit_registry(&self.dir, &self.store, &next)
        })();
        if let Err(mut error) = write {
            for (record, previous) in changed {
                if let Err(restore) = self.persist_owned_manifest(record, previous) {
                    error =
                        error.context(format!("Restoring manifest for {}: {restore:#}", record.id));
                }
            }
            return Err(error);
        }
        Ok(std::mem::replace(&mut self.store, next))
    }

    // Only a manual decision can resume a paused transfer. Automatic callers
    // must verify the transfer is active before releasing its payload.
    pub(super) fn allow_payload(&mut self, id: &str, manager: Option<PostManager>) -> Result<()> {
        let mut next = self.store.clone();
        let record = next
            .records
            .iter_mut()
            .find(|r| r.id == id)
            .context("Transfer not found")?;
        record.held = false;
        record.active = true;
        self.commit_transfer(next, id, manager, |engine| {
            engine.native.allow_download(id)?;
            Ok(())
        })
    }

    pub(super) fn commit_transfer(
        &mut self,
        next: Store,
        id: &str,
        manager: Option<PostManager>,
        apply: impl FnOnce(&mut Self) -> Result<()>,
    ) -> Result<()> {
        let before = self.record(id)?;
        let after = next
            .records
            .iter()
            .find(|r| r.id == id)
            .context("Transfer not found")?;
        let old = (before.active != after.active || before.held != after.held)
            .then(|| TransferState::changing(before, after))
            .transpose()?;
        self.commit_posts(manager, old, |engine| {
            let previous = engine.commit_records(next, Some(id))?;
            if let Err(error) = apply(engine) {
                engine.store = previous;
                let registry = engine.persist_registry();
                let manifest = engine.persist_owned_manifest(
                    engine.record(id)?,
                    engine.store.retention.pins.contains(id),
                );
                registry
                    .and(manifest)
                    .with_context(|| format!("Restoring transfer after {error}"))?;
                return Err(error);
            }
            Ok(())
        })
    }
    fn latest_retention(&self) -> Option<Vec<feedtorrent_posts::LatestRetention>> {
        self.posts
            .as_ref()
            .filter(|h| h.available())
            .map(|h| h.manager.latest_retention())
    }

    pub(super) fn sync_retention(&mut self) -> Result<()> {
        let Some(view) = self.publication_view.as_ref().map(|v| v.borrow().clone()) else {
            return Ok(());
        };
        let mut stored = BTreeSet::new();
        let roots = storage::roots(&self.store);
        for hash in view.retention.values().flatten() {
            if roots.iter().any(|root| root.join(hash).is_dir()) {
                stored.insert(hash.clone());
            }
        }
        let input = feedtorrent_core::retention::ReconcileInput {
            publishing: &view,
            followed: self
                .posts
                .as_ref()
                .map(|h| h.manager.subscriptions().collect())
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
            latest: self.latest_retention(),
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
    fn prepare_post_removal(
        &mut self,
        target: &Target,
        subscription: Option<&str>,
        instance: Option<&str>,
    ) -> Result<()> {
        if let Some(expected) = instance {
            let Target::Post { post_kind, id } = target else {
                bail!("Unexpected post instance")
            };
            let view = self
                .publication_view
                .as_ref()
                .context("Publishing service unavailable")?
                .borrow();
            if post_kind != "own" {
                bail!("Unexpected post instance")
            }
            view.require_instance(id, expected)?;
        }
        if let (Target::Post { id, .. }, Some(expected)) = (target, subscription) {
            self.posts
                .as_ref()
                .context("Post service unavailable")?
                .check_subscription(id, expected)?;
        }
        self.prepare_removal(target)
    }
    pub(super) fn removal_preview(
        &mut self,
        target: lifecycle::Target,
        subscription: Option<&str>,
        instance: Option<&str>,
    ) -> Result<serde_json::Value> {
        self.prepare_post_removal(&target, subscription, instance)?;
        let p = self.store.retention.preview(target)?;
        feedtorrent_core::retention::preview_value(&self.store.retention, &p, &self.view.transfers)
    }
    pub(super) fn begin_removal(
        &mut self,
        target: lifecycle::Target,
        revision: &str,
        subscription: Option<&str>,
        instance: Option<&str>,
    ) -> Result<serde_json::Value> {
        self.prepare_post_removal(&target, subscription, instance)?;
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
        if let Target::Post { post_kind, id } = &pending.target {
            if !pending.detached {
                if post_kind == "own" {
                    let view = self
                        .publication_view
                        .as_ref()
                        .context("Publishing unavailable")?
                        .borrow();
                    if !view.error.is_empty() {
                        bail!("{}", view.error);
                    }
                    if view.posts.iter().any(|post| post.id == *id) {
                        bail!("Post deletion has not committed");
                    }
                }
                let host = self
                    .posts
                    .as_ref()
                    .filter(|host| host.available())
                    .context("Post state is invalid; files preserved")?;
                let topic = if host.manager.followed(id) {
                    let mut manager = host.manager.clone();
                    let key = manager.prepare_unfollow(id)?;
                    self.commit_posts(Some(manager), None, |_| Ok(()))?;
                    Some(key.target())
                } else if post_kind == "own" {
                    // A first PUT can start live updates before the first
                    // refresh that follows the published edition.
                    Some(feedtorrent_posts::hash(id)?)
                } else {
                    None
                };
                if let Some(topic) = topic {
                    self.posts
                        .as_mut()
                        .expect("checked post manager")
                        .unwatch(topic);
                }
            }
        }
        if let Target::Torrent { id, .. } = &pending.target {
            // Older registries can contain an intent without its detachment.
            if !pending.detached {
                self.detach_torrent(id, |_| Ok(job))?;
            }
        } else {
            self.change_retention(|g| g.detach(job))?;
        }
        Ok(self.start_cleanup(job))
    }
    fn detach_torrent(
        &mut self,
        id: &str,
        intent: impl FnOnce(&mut Graph) -> Result<u64>,
    ) -> Result<u64> {
        // Only this actor participates. Commit the intent with detachment
        // so a refused write cannot leave a deletion to replay on restart.
        let (next, job) = self.stage_retention(|graph| {
            let job = intent(graph)?;
            graph.detach(job)?;
            Ok(job)
        })?;
        let detach = |engine: &mut Self| engine.commit_records(next, None).map(drop);
        if let Some(host) = self.posts.as_ref().filter(|h| h.available()) {
            let mut manager = host.manager.clone();
            manager.suppress(id)?;
            manager.removed(id);
            let old = TransferState::Removing {
                id: id.to_owned(),
                job,
            };
            self.commit_posts(Some(manager), Some(old), detach)?;
        } else {
            detach(self)?;
        }
        Ok(job)
    }
    pub(super) fn fail_cleanup(&mut self, job: u64, error: String) -> Result<()> {
        self.change_retention(|g| g.set_error(job, error.clone()))
            .inspect_err(|_| {
                // The Retry button needs this diagnostic even while the
                // registry is unwritable. Do not claim that it was saved.
                let _ = self.store.retention.set_error(job, error);
            })
    }
    fn start_cleanup(&mut self, job: u64) -> serde_json::Value {
        self.cleanup_tick();
        let pending = self.store.retention.jobs.contains_key(&job);
        serde_json::json!({"ok":true,"cleanup_pending":pending,"job":job})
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
        self.prepare_removal(&target)?;
        // Unpin has no separate author or post checkpoint to wait for.
        let job = self.change_retention(|graph| {
            let job = graph.begin(target, revision)?;
            graph.detach(job)?;
            Ok(job)
        })?;
        Ok(self.start_cleanup(job))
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
        self.prepare_removal(&target)?;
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
            let job = self.detach_torrent(id, |graph| graph.begin(target, revision))?;
            self.cleanup_tick();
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
        if self
            .store
            .retention
            .jobs
            .get(&job)
            .is_some_and(|j| !j.detached)
        {
            self.finish_post_removal(job)?;
        } else {
            self.change_retention(|g| g.set_error(job, String::new()))?;
            self.cleanup_tick();
        }
        Ok(())
    }
    fn next_cleanup(&mut self) -> Result<Option<Cleanup>> {
        let latest = self.latest_retention();
        let mut jobs = self
            .store
            .retention
            .jobs
            .values()
            .filter(|j| {
                j.detached
                    && j.error.is_empty()
                    && match &j.target {
                        Target::Post { post_kind, id } if post_kind == "own" => self
                            .publication_view
                            .as_ref()
                            .is_some_and(|v| !v.borrow().busy.contains(id)),
                        Target::Mirror { id } => {
                            self.publication_view
                                .as_ref()
                                .is_some_and(|v| v.borrow().error.is_empty())
                                && latest.iter().flatten().any(|p| &p.post == id && p.collect)
                        }
                        _ => true,
                    }
            })
            .peekable();
        if jobs.peek().is_none() {
            return Ok(None);
        }
        // Scan once per tick. An unreadable root can block a recursive cleanup
        // while a later explicit Remove is still safe.
        let scan = self.with_reader(feedtorrent_core::retention::scan_catalogs);
        let mut graph = self.store.retention.clone();
        let checks = scan.index(&mut graph, latest.as_deref())?;
        let ready = jobs
            .find(|job| {
                if let Err(error) = job.check_catalogs(&graph, &checks) {
                    self.view.warning = format!("Cleanup references: {error:#}");
                    return false;
                }
                true
            })
            .cloned();
        if graph.revision != self.store.retention.revision {
            self.change_retention(|current| {
                *current = graph;
                Ok(())
            })?;
        }
        Ok(ready)
    }

    pub(super) fn cleanup_tick(&mut self) {
        if self.store.retention.jobs.is_empty() {
            storage::orphans::cancel_purge(&mut self.cleanup_check);
            return;
        }
        // The publisher holds this through file installation and its view
        // update. Skip this tick while it writes, keeping the native actor free.
        let storage = self
            .publication_client
            .as_ref()
            .map(|client| client.storage.clone());
        let _storage = match storage.as_ref().map(|storage| storage.try_lock()) {
            Some(Ok(guard)) => Some(guard),
            Some(Err(std::sync::TryLockError::WouldBlock)) => return,
            Some(Err(std::sync::TryLockError::Poisoned(_))) => {
                self.view.warning =
                    "Author storage synchronization stopped; files preserved".into();
                return;
            }
            None => None,
        };
        if let Err(error) = self.sync_retention() {
            self.view.warning = format!("Cleanup references: {error:#}");
            return;
        }
        let job = match self.next_cleanup() {
            Ok(Some(job)) => job,
            Ok(None) => return,
            Err(error) => {
                self.view.warning = format!("Cleanup references: {error:#}");
                return;
            }
        };
        let result = (|| -> Result<()> {
            // A draft can have private files even when there are no transfers.
            // Retain the job across failures and restarts until both are clean.
            if let Target::Post { post_kind, id } = &job.target {
                if post_kind == "own" {
                    let view = self
                        .publication_view
                        .as_ref()
                        .context("Publishing unavailable")?
                        .borrow();
                    if !view.error.is_empty() {
                        bail!("Publishing unavailable; files preserved")
                    }
                    if let Some(warning) = view.cleanup_warnings.get(id) {
                        bail!("{warning}")
                    }
                    let restored = view.posts.iter().any(|post| &post.id == id);
                    drop(view);
                    if restored {
                        // A restore may have committed since this tick indexed owners.
                        if !self
                            .store
                            .retention
                            .roots
                            .contains_key(&format!("own:{id}"))
                        {
                            return Ok(());
                        }
                    } else {
                        author::collect_removed_post(&self.dir, id).context("Draft cleanup")?;
                    }
                }
            }
            let Some(id) = job.remaining.iter().next().cloned() else {
                return self.change_retention(|g| g.finish_empty(job.id));
            };
            if self.publication_view.as_ref().is_some_and(|view| {
                self.store
                    .retention
                    .writer_busy(job.id, &id, &view.borrow().busy)
            }) {
                return Ok(());
            }
            if !self.store.retention.may_delete(job.id, &id) {
                storage::orphans::cancel_purge(&mut self.cleanup_check);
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
            let mut next = self.store.clone();
            if let Some(record) = &record {
                if !valid_id(&id) || record.path.file_name().and_then(|s| s.to_str()) != Some(&id) {
                    bail!("Unsafe deletion path; files preserved")
                }
                let root = storage::root_for(&self.dir, &id)?;
                if root.join(&id) != record.path || !root.is_dir() {
                    bail!("Transfer location changed; files preserved")
                }
                self.locks.acquire(&root)?;
                let verified = if delete_files {
                    let std::task::Poll::Ready(proof) = storage::orphans::check_purge(
                        &self.native,
                        job.id,
                        record,
                        &mut self.cleanup_check,
                    )?
                    else {
                        return Ok(());
                    };
                    proof
                } else {
                    None
                };
                if !self.failures.contains_key(&id) {
                    if record.magnet {
                        if let Some(info) = self.native.info_bytes(&id)? {
                            atomic(&storage::sidecar(record, "info")?, &info)?;
                        }
                    }
                    self.native.remove(&id)?;
                    self.cleanup_pauses.remove(&id);
                    self.failures.insert(id.clone(), TransferFailure::Cleanup);
                }
                if delete_files {
                    storage::orphans::purge(&self.native, &self.store, record, verified)?;
                    next.layout.detached.remove(&id);
                } else {
                    storage::retire_manifest(record)?;
                    if root != next.layout.current {
                        next.layout.previous.insert(root.clone());
                    }
                    next.layout.detached.insert(id.clone(), root);
                }
            }
            next.records.retain(|r| r.id != id);
            next.retention.acknowledge(job.id, &id, true)?;
            atomic(
                &self.dir.join("transfers.json"),
                &serde_json::to_vec_pretty(&next)?,
            )?;
            self.store = next;
            self.failures.remove(&id);
            // The next post tick can run before the next refresh.
            self.invalidate_transfer_view(&id);
            if let Some(host) = &mut self.posts {
                host.manager.removed(&id);
            }
            Ok(())
        })();
        if let Err(error) = result {
            let message = format!("Cleanup pending: {error:#}");
            let _ = self.fail_cleanup(job.id, message.clone());
            self.view.warning = message;
        }
    }
}

pub use feedtorrent_core::retention::SourceOrigin;
// Creation and publication always seed, regardless of the download
// default. Followed and published items start with a payload hold.
#[derive(Clone, Copy)]
pub(super) enum SourceMode<'a> {
    Download(Option<&'a storage::orphans::VerifiedPayload>),
    Created,
    Followed(Option<&'a crate::post_read::Catalog>),
    Publication,
}

impl Engine {
    pub(super) fn reserve_source(
        &mut self,
        mut bytes: Vec<u8>,
        mut magnet: bool,
        origin: Option<SourceOrigin>,
        kind: &str,
        mode: SourceMode<'_>,
    ) -> Result<String> {
        let default_seed = self.store.settings.seed_by_default;
        let (held, seed, cached) = match mode {
            SourceMode::Download(_) => (false, default_seed, None),
            SourceMode::Created => (false, true, None),
            SourceMode::Followed(catalog) => (true, default_seed, catalog),
            SourceMode::Publication => (true, true, None),
        };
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
        let recovering = self.failures.contains_key(&id);
        let mut next = self.store.clone();
        claim.apply(&mut next.retention, &id)?;
        let existing = next.records.iter().any(|r| r.id == id);
        let path = if existing {
            self.record(&id)?.path.clone()
        } else {
            storage::root_for(&self.dir, &id)?.join(&id)
        };
        if recovering && storage::root_for(&self.dir, &id)?.join(&id) != path {
            bail!("Transfer location changed; files preserved")
        }
        self.locks
            .acquire(path.parent().context("Missing torrent root")?)?;
        if let SourceMode::Download(Some(_)) = mode {
            if existing && !recovering || !path.is_dir() {
                bail!("Torrent destination changed; retry")
            }
        }
        let local = if (!existing || recovering)
            && fs::symlink_metadata(&path)
                .is_ok_and(|m| crate::platform_fs::is_link(&m) || m.is_dir())
        {
            storage::orphans::prepare(&self.native, &id, &path, &mut bytes, &mut magnet, mode)?
        } else {
            None
        };
        let manager = if let Some(host) = self
            .posts
            .as_ref()
            .filter(|host| !existing && !held && host.manager.suppressed(&id))
        {
            let mut manager = host.manager.clone();
            manager.approve_once(&id)?;
            Some(manager)
        } else {
            None
        };
        if !existing {
            next.layout.detached.remove(&id);
            next.records.push(Record {
                id: id.clone(),
                magnet,
                path: path.clone(),
                // A re-add must not commit approval until its source and
                // manifest are durable. A cut leaves a paused reservation.
                active: manager.is_none(),
                seed,
                held,
                kind: kind.into(),
                post: match origin {
                    Some(SourceOrigin::Followed { id } | SourceOrigin::Recovery { id, .. }) => {
                        Some(id)
                    }
                    _ => None,
                },
            });
        }
        next.retention.validate()?;
        if existing && !recovering {
            self.commit_records(next, Some(&id))?;
            return Ok(id);
        }
        let old = manager
            .as_ref()
            .map(|_| TransferState::adding(next.records.last().expect("new reservation")))
            .transpose()?;
        self.commit_posts(manager, old, |engine| {
            // The single registry reserves both ownership and the managed path before
            // payload/metadata writes or native download requests can start.
            storage::location::commit_registry(&engine.dir, &engine.store, &next)?;
            let previous = std::mem::replace(&mut engine.store, next);

            // Reopening can repair a failed transfer or replace its error.
            // A duplicate claim above leaves the existing handle unchanged.
            engine.invalidate_transfer_view(&id);
            let result = engine.open_reserved(&id, &bytes, magnet, existing, local, cached);
            if let Err(error) = result {
                // Keep a new reservation repairable. Retrying an existing one
                // must not grant a new Pin or claim when the request fails.
                if existing {
                    engine.store.retention = previous.retention;
                }
                engine
                    .failures
                    .insert(id.clone(), TransferFailure::Message(error.to_string()));
                if let Some(record) = engine.store.records.iter_mut().find(|r| r.id == id) {
                    record.active = false;
                }
                if let Err(restore) = engine.persist() {
                    return Err(error.context(format!("Saving failed reservation: {restore:#}")));
                }
                return Err(error);
            }
            engine.failures.remove(&id);

            Ok(())
        })?;
        Ok(id)
    }

    fn open_reserved(
        &mut self,
        id: &str,
        bytes: &[u8],
        magnet: bool,
        existing: bool,
        local: Option<Arc<[u8]>>,
        cached: Option<&crate::post_read::Catalog>,
    ) -> Result<()> {
        let path = &self.record(id)?.path;
        if !path.is_dir() {
            fs::create_dir(path)?;
        }
        reject_symlinks(path)?;
        atomic(&storage::sidecar(self.record(id)?, "source")?, bytes)?;
        // A failed reservation has no native handle. Repair it with the
        // supplied source, preserving its pause and approval decisions.
        let record = self.store.records.iter_mut().find(|r| r.id == id).unwrap();
        record.magnet = magnet;
        let activate = !existing && !record.active;
        if activate {
            record.active = true;
        }
        storage::write_manifest(record, self.store.retention.pins.contains(id))?;
        if existing {
            self.persist()?;
        } else if activate {
            self.persist_registry()?;
        }
        let record = self.record(id)?.clone();
        let transfer = AddTransfer {
            id,
            source: TorrentSource::from_bytes(bytes, record.magnet)?,
            save_path: record.path.to_str().context("Non-UTF-8 transfer path")?,
            active: record.active,
            restore: existing,
        };
        let metainfo = local.or_else(|| {
            record
                .magnet
                .then(|| self.post_read.as_ref()?.metainfo(id))
                .flatten()
        });
        self.attach_transfer(
            transfer,
            record.held,
            metainfo.as_deref().unwrap_or_default(),
            cached.filter(|_| !existing),
        )?;
        Ok(())
    }
}

impl Engine {
    pub(crate) fn prepare_removal(&mut self, target: &Target) -> Result<()> {
        self.sync_retention()?;
        let scan = self.with_reader(feedtorrent_core::retention::scan_catalogs);
        let latest = self.latest_retention();
        self.change_retention(|graph| scan.index(graph, latest.as_deref())?.check(graph, target))?;
        // A manifest error must be reported before a removal becomes durable.
        self.persist_manifests()
    }
}
