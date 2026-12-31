//! Real host adapter for the portable coordinator. Owns I/O, not protocol rules.
use super::*;
use feedtorrent_bep::{
    bep44::{DhtBackend, DhtError, DhtOptions, DhtOutcome, DhtRequest, DhtRequestId},
    bep50, TorrentMetadataBackend,
};
use feedtorrent_posts::{Action, Description, FileDescription, PostManager, Role, Source, WorkId};
use feedtorrent_pubsub_udp::{Bind, UdpPubSub};
use std::collections::BTreeMap;

// Both the author and the reader can discover a competing signature.
// Read the author's current download at admission, including after Busy.
pub(super) fn start_post_dht(
    native: &mut LibtorrentBackend,
    publication: Option<&watch::Receiver<publishing::View>>,
    request: DhtRequest,
    options: DhtOptions,
) -> Result<DhtRequestId, DhtError> {
    let comparison = match (&request, publication) {
        (DhtRequest::GetMutable(key), Some(view)) => {
            let id = feedtorrent_posts::hex(&key.target());
            view.borrow()
                .posts
                .iter()
                .find(|p| p.id == id)
                .and_then(|p| p.pending_catalog.as_ref())
                .map(|r| {
                    r.verify(key)
                        .map_err(|e| DhtError::InvalidInput(e.to_string()))
                })
                .transpose()?
        }
        _ => None,
    };
    native.start_dht_with_comparison(request, options, comparison)
}

enum Pending {
    Metadata {
        target: String,
    },
    Read {
        catalog: String,
        index: usize,
        length: u64,
    },
}
pub(super) struct PostHost {
    pub manager: PostManager,
    pub error: String,
    udp: Option<UdpPubSub>,
    pending: BTreeMap<WorkId, Pending>,
    lookups: BTreeMap<u64, WorkId>,
    renewals: BTreeMap<u64, (WorkId, bool)>,
    start: Instant,
    disabled: bool,
    scan_after: WorkId,
}
fn description(d: feedtorrent_libtorrent::TorrentDescription) -> Description {
    Description {
        id: d.id,
        name: d.name,
        total: d.total,
        error: d.error,
        files: d
            .files
            .into_iter()
            .map(|f| FileDescription {
                name: f.name,
                length: f.length,
            })
            .collect(),
    }
}
fn inspect_description(data: &[u8]) -> Option<Description> {
    match LibtorrentBackend::describe_torrent(data) {
        Ok(d) => Some(description(d)),
        Err(error)
            if matches!(
                feedtorrent_bep::bep49::inspect_item(data),
                feedtorrent_bep::bep49::ItemContent::Torrent(_)
            ) =>
        {
            Some(Description {
                error: error.to_string(),
                ..Default::default()
            })
        }
        Err(_) => None,
    }
}

#[derive(Default)]
pub(super) struct RecoveryClaims {
    active: BTreeMap<String, Vec<String>>,
    completed: BTreeMap<String, String>,
}

impl RecoveryClaims {
    pub(super) fn from_view(view: &publishing::View) -> Self {
        Self {
            active: view.recovery_ids.clone(),
            completed: view
                .published_roots
                .iter()
                .filter_map(|(id, root)| {
                    let root = root.as_ref()?;
                    view.records
                        .contains_key(id)
                        .then(|| (id.clone(), root.clone()))
                })
                .collect(),
        }
    }
}

// Older private recoveries also claimed a followed root. A newer signed
// head replaces the wanted list, but not the previous reservations. Only
// accept older hashes with an author claim and a compatible registration.
fn legacy_recovery(
    store: &Store,
    post: &str,
    hashes: &std::collections::BTreeSet<String>,
    claims: &RecoveryClaims,
) -> bool {
    let graph = &store.retention;
    let wanted = claims.active.get(post);
    // The author commits its signed catalog before the engine follows it.
    // A restart in between has no remaining recovery job.
    let completed = claims
        .completed
        .get(post)
        .is_some_and(|root| hashes.contains(root));
    if wanted.is_none() && !completed && !graph.jobs.values().any(|job| {
        !job.detached
            && matches!(&job.target, lifecycle::Target::Post { post_kind, id } if post_kind == "own" && id == post)
            && hashes.is_subset(&job.remaining)
    }) {
        return false;
    }
    let owned = graph.roots.get(&format!("own:{post}"));
    !hashes.is_empty()
        && hashes.iter().all(|hash| {
            if wanted.is_some_and(|ids| ids.contains(hash)) {
                return true;
            }
            if !owned.is_some_and(|ids| ids.contains(hash)) {
                return false;
            }
            let Some(record) = store.records.iter().find(|r| &r.id == hash) else {
                return false;
            };
            // Reusing a manual download or draft attachment kept its source.
            // A record from a subscription cannot explain an empty index.
            match (record.kind.as_str(), record.post.as_deref()) {
                ("owned_catalog", Some(owner)) => owner == post,
                ("" | "content", None) => true,
                _ => false,
            }
        })
}

fn restore_manager(dir: &Path, store: &Store, claims: &RecoveryClaims) -> Result<PostManager> {
    let saved = crate::post_state::load_existing(dir)?;
    if let Some(value) = saved.as_ref().and_then(|state| state.checkpoint.as_ref()) {
        let mut manager = PostManager::restore(&serde_json::to_vec(value)?)?;
        manager.restore_retention_edges(&store.retention.edges);
        return Ok(manager);
    }

    let mut legacy = false;
    for (root, hashes) in &store.retention.roots {
        let Some(post) = root.strip_prefix("followed:") else {
            continue;
        };
        if !legacy_recovery(store, post, hashes, claims) {
            bail!("Missing checkpoint for followed posts")
        }
        legacy = true;
    }
    let manager = PostManager::new();
    if legacy {
        // Persist the verified empty list before the last recovery or its
        // pending deletion disappears.
        // A missing file could also have held a real subscription to this post.
        let mut state = saved.context("Missing checkpoint for followed posts")?;
        state.checkpoint = Some(serde_json::from_slice(&manager.checkpoint()?)?);
        state.save(dir)?;
    }
    Ok(manager)
}

impl PostHost {
    pub(super) fn subscription(&self, id: &str) -> Option<String> {
        self.manager
            .subscription_generation(id)
            .map(|generation| format!("{}:{generation}", snapshot_epoch()))
    }
    pub(super) fn check_subscription(&self, id: &str, expected: &str) -> Result<()> {
        if self.subscription(id).as_deref() != Some(expected) {
            return Err(post_settings::Conflict::Subscription.into());
        }
        Ok(())
    }
    pub fn new(dir: &Path, isolated: bool, store: &Store, claims: &RecoveryClaims) -> Self {
        let mut error = String::new();
        let mut disabled = false;
        let mut manager = match restore_manager(dir, store, claims) {
            Ok(manager) => manager,
            Err(e) => {
                error = format!("Post state: {e:#}");
                disabled = true;
                PostManager::new()
            }
        };
        manager.start(0);
        let mut bind = Bind {
            ipv4: Some(if isolated {
                std::net::Ipv4Addr::LOCALHOST
            } else {
                std::net::Ipv4Addr::UNSPECIFIED
            }),
            ipv6: Some(if isolated {
                std::net::Ipv6Addr::LOCALHOST
            } else {
                std::net::Ipv6Addr::UNSPECIFIED
            }),
            port: 0,
            advertised_port: None,
        };
        let udp = match UdpPubSub::bind(bind, Default::default()) {
            Ok(u) => Some(u),
            Err(e) => {
                bind = Bind {
                    ipv4: Some(if isolated {
                        std::net::Ipv4Addr::LOCALHOST
                    } else {
                        std::net::Ipv4Addr::UNSPECIFIED
                    }),
                    ipv6: None,
                    port: 0,
                    advertised_port: None,
                };
                match UdpPubSub::bind(bind, Default::default()) {
                    Ok(u) => Some(u),
                    Err(_) => {
                        error =
                            format!("Live post updates: {e}; periodic DHT checks remain active");
                        None
                    }
                }
            }
        };
        Self {
            manager,
            error,
            udp,
            pending: BTreeMap::new(),
            lookups: BTreeMap::new(),
            renewals: BTreeMap::new(),
            start: Instant::now(),
            disabled,
            scan_after: WorkId(0),
        }
    }
    pub fn available(&self) -> bool {
        !self.disabled
    }
    pub fn now(&self) -> u64 {
        self.start.elapsed().as_millis().min(u64::MAX as u128) as u64
    }
    pub fn persist(&mut self, dir: &Path) -> Result<()> {
        if self.disabled || !self.manager.dirty() {
            return Ok(());
        }
        let checkpoint = Self::checkpoint(&mut self.manager)?;
        let mut state = crate::post_state::load(dir)?;
        state.checkpoint = Some(checkpoint);
        state.save(dir)?;
        self.manager.acknowledge_checkpoint();
        Ok(())
    }
    fn checkpoint(manager: &mut PostManager) -> Result<serde_json::Value> {
        let wall_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_millis()
            .min(u64::MAX as u128) as u64;
        manager.observe_news(wall_ms)?;
        Ok(serde_json::from_slice(&manager.checkpoint()?)?)
    }
    fn can_poll(&mut self, dir: &Path) -> bool {
        if self.disabled {
            return false;
        }
        // Apply backpressure before consuming more records or file data when
        // the previous checkpoint could not be stored.
        if let Err(error) = self.persist(dir) {
            self.error = format!("Post persistence: {error:#}");
            return false;
        }
        if self.error.starts_with("Post persistence:") {
            self.error.clear();
        }
        true
    }
    fn poll_dht(&mut self, e: &mut Engine, now: u64) {
        for reply in e.native.poll_dht_with_observations() {
            let event = reply.event;
            let observation = reply.observation;
            match e.gateway.event(&event) {
                dht_gateway::Completion::Unrelated => {}
                dht_gateway::Completion::Handled => continue,
                dht_gateway::Completion::Published(record) => {
                    self.observe_followed(record, now);
                    continue;
                }
            }
            let mut author = e.publication_client.as_ref();
            if let Some(pair) = reply.fork {
                // A renewal lookup will apply its own conflict backoff below.
                // Any other lookup can invalidate an already queued PUT.
                if !self.renewals.contains_key(&event.id.0) {
                    for branch in pair.iter() {
                        self.manager.check_renewal(branch);
                    }
                }
                if let Some(client) = author.take() {
                    client.observe_verified(Some(&pair), observation.as_ref());
                }
            }
            if e.publication_native
                .as_mut()
                .is_some_and(|bridge| bridge.event(&event, observation.as_ref(), self, author))
            {
                continue;
            }
            // Cancellation retires the reader's work, not the signed evidence.
            let reader = self
                .lookups
                .get(&event.id.0)
                .copied()
                .or_else(|| self.renewals.get(&event.id.0).map(|&(work, _)| work));
            if let Some(client) =
                author.filter(|_| reader.is_some_and(|work| !self.manager.work_is_current(work)))
            {
                let record = observation.as_ref().or(match &event.result {
                    Ok(DhtOutcome::Mutable(record)) => record.as_ref(),
                    _ => None,
                });
                client.observe_verified(None, record);
            }
            if let Some((work, put)) = self.renewals.remove(&event.id.0) {
                use feedtorrent_posts::{RenewalConfirmation, RenewalError};
                let result = event.result.map_err(|e| {
                    if e == feedtorrent_bep::bep44::DhtError::Conflict {
                        RenewalError::Conflict
                    } else {
                        RenewalError::Failed(e.to_string())
                    }
                });
                if put {
                    self.manager.renewal_result(
                        work,
                        result.and_then(|r| match r {
                            DhtOutcome::Stored {
                                target,
                                acknowledged_nodes,
                            } => Ok(RenewalConfirmation {
                                target,
                                acknowledged_nodes,
                            }),
                            _ => Err(RenewalError::Failed("Unexpected DHT confirmation".into())),
                        }),
                        now,
                    );
                } else {
                    self.manager.renewal_lookup_with_observation(
                        work,
                        result.and_then(|r| match r {
                            DhtOutcome::Mutable(r) => Ok(r),
                            _ => Err(RenewalError::Failed(
                                "Unexpected DHT lookup response".into(),
                            )),
                        }),
                        observation,
                        now,
                    );
                }
                continue;
            }
            if let Some(work) = self.lookups.remove(&event.id.0) {
                if let Some(record) = observation {
                    self.manager.lookup_observation(work, record, now);
                }
                let result = match event.result {
                    Ok(DhtOutcome::Mutable(value)) => Ok(value),
                    Ok(_) => Err(feedtorrent_posts::Error("Unexpected DHT response".into())),
                    Err(error) => Err(feedtorrent_posts::Error(error.to_string())),
                };
                self.manager.lookup_result(work, result, now);
            }
        }
    }
    fn live_update(manager: &mut PostManager, event: bep50::Event, now: u64) {
        match event {
            bep50::Event::Updated { topic, record } => {
                let id = feedtorrent_posts::hex(&topic);
                if manager.followed(&id) {
                    if let Err(error) = manager.receive_record(&id, record, now) {
                        manager.notice(&id, error.to_string())
                    }
                }
            }
            bep50::Event::Failure {
                error: bep50::Error::Malformed,
                ..
            } => {}
            bep50::Event::Failure { topic, error, .. } => {
                let id = feedtorrent_posts::hex(&topic);
                if manager.followed(&id) {
                    if matches!(
                        error,
                        bep50::Error::InvalidRecord(
                            feedtorrent_bep::bep44::ValidationError::Conflict
                        )
                    ) {
                        manager.invalidate_renewal(&id);
                    }
                    manager.notice(&id, format!("Live updates: {error}"));
                }
            }
            _ => {}
        }
    }
    pub fn tick(&mut self, e: &mut Engine) {
        if !self.can_poll(&e.dir) {
            // A disabled manager has no checkpoint to retry. The gateway and
            // publisher still need their replies from the shared DHT queue.
            if self.disabled {
                self.poll_dht(e, self.now());
            }
            return;
        }
        let now = self.now();
        if let Some(udp) = &mut self.udp {
            udp.poll(&mut e.native);
            for event in udp.protocol_mut().drain_events() {
                Self::live_update(&mut self.manager, event, now);
            }
            let ids: Vec<_> = self
                .manager
                .subscriptions()
                .map(|p| p.id.to_owned())
                .collect();
            for id in ids {
                if let Ok(target) = feedtorrent_posts::hash(&id) {
                    self.manager
                        .update_peers(&id, udp.protocol().contacts(target).len());
                }
            }
        }
        self.poll_dht(e, now);
        for t in &e.view.transfers {
            if !e.transfer_view_current(std::slice::from_ref(&t.id)) {
                continue;
            }
            self.manager.transfer(
                &t.id,
                t.state.clone(),
                !t.files.is_empty() && t.files.iter().all(|f| f.ready),
            );
        }
        let batch: Vec<_> = self
            .pending
            .keys()
            .filter(|id| **id > self.scan_after)
            .chain(self.pending.keys().filter(|id| **id <= self.scan_after))
            .take(32)
            .copied()
            .collect();
        let mut snapshots = BTreeMap::new();
        for work in batch {
            self.scan_after = work;
            if !self.manager.work_is_current(work) {
                self.pending.remove(&work);
                continue;
            }
            let outcome: Option<Result<()>> = match &self.pending[&work] {
                Pending::Metadata { target } => match e.native.info_bytes(target) {
                    Ok(Some(info)) => Some((|| {
                        let d = e.native.description(target)?;
                        if !d.error.is_empty() {
                            bail!("{}", d.error)
                        }
                        let payload_enabled = !e.record(target)?.held;
                        // Durable original bytes let a restart reconstruct pending
                        // references without depending on an online metadata peer.
                        atomic(&storage::sidecar(e.record(target)?, "info")?, &info)?;
                        self.manager
                            .metadata(work, description(d), info, payload_enabled)?;
                        Ok(())
                    })()),
                    Ok(None) if !e.transfer_view_current(std::slice::from_ref(target)) => None,
                    Ok(None) => {
                        if let Some(t) = e.view.transfers.iter().find(|t| t.id == *target) {
                            if !t.error.is_empty() {
                                Some(Err(anyhow!(t.error.clone())))
                            } else if !t.active {
                                Some(Err(anyhow!("Transfer is paused")))
                            } else {
                                None
                            }
                        } else {
                            None
                        }
                    }
                    Err(error) => Some(Err(anyhow!(error.to_string()))),
                },
                Pending::Read { catalog, .. }
                    if !e.transfer_view_current(std::slice::from_ref(catalog)) =>
                {
                    None
                }
                Pending::Read {
                    catalog,
                    index,
                    length,
                } => {
                    let ready = e
                        .view
                        .transfers
                        .iter()
                        .find(|t| t.id == *catalog)
                        .is_some_and(|t| !t.files.is_empty() && t.files.iter().all(|f| f.ready));
                    if !ready {
                        match e.view.transfers.iter().find(|t| t.id == *catalog) {
                            Some(t) if t.error.is_empty() && t.active => None,
                            Some(t) => Some(Err(anyhow!(if t.error.is_empty() {
                                "Catalog transfer is paused"
                            } else {
                                &t.error
                            }
                            .to_string()))),
                            None => Some(Err(anyhow!("Catalog transfer was removed"))),
                        }
                    } else {
                        Some((|| {
                            if !snapshots.contains_key(catalog) {
                                snapshots.insert(catalog.clone(), e.native.file_snapshot(catalog)?);
                            }
                            let file = snapshots[catalog]
                                .get(*index)
                                .and_then(Option::as_ref)
                                .context("Unknown catalog file")?;
                            if file.length != *length || file.verified != file.length {
                                bail!("Catalog item not verified")
                            }
                            let path = e.verified_path(catalog, file)?;
                            self.manager.item_from_reader(
                                work,
                                File::open(path)?,
                                inspect_description,
                            )?;
                            Ok(())
                        })())
                    }
                }
            };
            if let Some(result) = outcome {
                self.pending.remove(&work);
                if let Err(error) = result {
                    self.manager.fail(work, format!("{error:#}"));
                }
            }
        }
        self.manager.tick(now);
        if let Err(error) = self.persist(&e.dir) {
            self.error = format!("Post persistence: {error:#}");
            return;
        }
        for action in self.manager.drain_actions() {
            let result: Result<()> = match action {
                Action::Relay { post, record } => {
                    if let Some(udp) = &mut self.udp {
                        let now = udp.now();
                        if let Err(error) = udp.protocol_mut().publish(record, now) {
                            self.manager.notice(&post, format!("Live updates: {error}"));
                        }
                    }
                    Ok(())
                }
                Action::Watch { post, key, known } => {
                    if let Some(udp) = &mut self.udp {
                        let now = udp.now();
                        udp.protocol_mut()
                            .subscribe(key, known, now)
                            .map_err(|error| anyhow!(error))
                            .map(|_| ())
                    } else {
                        self.manager
                            .notice(&post, "Live updates unavailable; using DHT checks".into());
                        Ok(())
                    }
                }
                Action::Unwatch { key, .. } => {
                    self.unwatch(key.target());
                    Ok(())
                }
                Action::RenewalLookup { work, key, .. } => {
                    if !self.manager.work_is_current(work) {
                        continue;
                    }
                    // Canceled native requests can still be on the wire. Count
                    // them until their terminal event, even after Unfollow.
                    if self.renewals.len() >= 4 {
                        self.manager.fail(work, "DHT renewal is busy".into());
                        continue;
                    }
                    match start_post_dht(
                        &mut e.native,
                        e.publication_view.as_ref(),
                        DhtRequest::GetMutable(key),
                        DhtOptions {
                            timeout: Duration::from_secs(120),
                        },
                    ) {
                        Ok(id) => {
                            self.renewals.insert(id.0, (work, false));
                        }
                        Err(error) => self.manager.fail(work, error.to_string()),
                    }
                    Ok(())
                }
                Action::RenewalPut { work, post, .. } => {
                    let Some(record) = self.manager.renewal_record(work).filter(|record| {
                        e.publication_view.as_ref().is_none_or(|view| {
                            let view = view.borrow();
                            (!view.error.is_empty()
                                || view
                                    .posts
                                    .iter()
                                    .find(|own| own.id == post)
                                    .is_none_or(|own| own.operation.is_none()))
                                && view
                                    .renewal_floor
                                    .get(&post)
                                    .is_none_or(|floor| (record.sequence() as u64) >= *floor)
                        })
                    }) else {
                        self.manager.cancel(work);
                        continue;
                    };
                    // Canceled native requests can still be on the wire. Count
                    // them until their terminal event, even after Unfollow.
                    if self.renewals.len() >= 4 {
                        self.manager.fail(work, "DHT renewal is busy".into());
                        continue;
                    }
                    match e.native.start_dht(
                        DhtRequest::PutMutable(record),
                        DhtOptions {
                            timeout: Duration::from_secs(180),
                        },
                    ) {
                        Ok(id) => {
                            self.renewals.insert(id.0, (work, true));
                        }
                        Err(error) => self.manager.fail(work, error.to_string()),
                    }
                    Ok(())
                }
                Action::Lookup { work, post: _, key } => {
                    if !self.manager.work_is_current(work) {
                        continue;
                    }
                    match start_post_dht(
                        &mut e.native,
                        e.publication_view.as_ref(),
                        DhtRequest::GetMutable(key),
                        DhtOptions::default(),
                    ) {
                        Ok(id) => {
                            self.lookups.insert(id.0, work);
                            Ok(())
                        }
                        Err(error) => {
                            self.manager.fail(work, error.to_string());
                            Ok(())
                        }
                    }
                }
                Action::Stage {
                    work,
                    post,
                    id,
                    source,
                    role,
                } => {
                    if !self.manager.should_stage(&post, &id, role) {
                        self.manager.cancel(work);
                        continue;
                    }
                    let cached = (role == Role::Catalog)
                        .then(|| e.post_read.as_ref()?.get(&id))
                        .flatten()
                        .filter(|catalog| {
                            self.manager
                                .config(&post)
                                .is_some_and(|config| catalog.reusable(config.automatic_limit))
                        });
                    match e.stage_post_with_cache(&post, &id, source, role, cached.as_deref()) {
                        Ok(()) => {
                            self.pending.insert(work, Pending::Metadata { target: id });
                        }
                        Err(error) => self.manager.fail(work, format!("{error:#}")),
                    }
                    Ok(())
                }
                Action::Read {
                    work,
                    post: _,
                    catalog,
                    index,
                    length,
                } => {
                    self.pending.insert(
                        work,
                        Pending::Read {
                            catalog,
                            index,
                            length,
                        },
                    );
                    Ok(())
                }
                Action::Approve { work, post, id } => {
                    if !self.manager.can_approve(&post, &id) {
                        self.manager.cancel(work);
                        Ok(())
                    } else {
                        let r = (|| {
                            let record = e
                                .store
                                .records
                                .iter()
                                .find(|r| r.id == id)
                                .context("Transfer no longer exists")?;
                            if !record.active {
                                bail!("Transfer is paused")
                            }
                            if record.held {
                                e.allow_payload(&id, None)?;
                            }
                            Ok(())
                        })();
                        match r {
                            Ok(()) => self.manager.approved(work),
                            Err(error) => self.manager.fail(work, format!("{error:#}")),
                        }
                        Ok(())
                    }
                }
            };
            if let Err(error) = result {
                self.error = error.to_string();
            }
        }
    }
    // HTTP storage success is independent of local policy or overlay reachability.
    // The manager checkpoints before dispatching download/relay actions as usual.
    pub(super) fn observe_followed(
        &mut self,
        record: feedtorrent_bep::bep44::MutableRecord,
        now: u64,
    ) {
        let id = feedtorrent_posts::hex(&record.key().target());
        if self.manager.followed(&id) {
            if let Err(error) = self.manager.receive_record(&id, record, now) {
                self.manager.notice(&id, error.to_string());
            }
        }
    }
    pub(super) fn unwatch(&mut self, topic: feedtorrent_bep::bep44::Target) {
        if let Some(udp) = &mut self.udp {
            udp.protocol_mut().unsubscribe(topic);
        }
    }
    pub fn publish_record(&mut self, record: feedtorrent_bep::bep44::MutableRecord) {
        if let Some(udp) = &mut self.udp {
            let now = udp.now();
            if udp
                .protocol_mut()
                .subscribe(record.key().clone(), Some(record.clone()), now)
                .is_ok()
            {
                let _ = udp.protocol_mut().publish(record, now);
            }
        }
    }
    pub fn close(&mut self) {
        if let Some(udp) = &mut self.udp {
            udp.close();
        }
    }
}
impl Engine {
    pub(super) fn verified_path(
        &self,
        id: &str,
        file: &feedtorrent_libtorrent::StorageFile,
    ) -> Result<PathBuf> {
        let root = &self.record(id)?.path;
        if let Some(path) = file.external_source() {
            if publishing::files::external(root)?
                .get(&file.name)
                .map(PathBuf::as_path)
                != Some(path)
            {
                bail!("External source mapping changed");
            }
            return crate::creation::source_path(path);
        }
        let path = root.join(file.disk_name());
        if path.strip_prefix(root).is_err() {
            bail!("Unsafe catalog file path")
        };
        let canonical = fs::canonicalize(&path)?;
        if !canonical.starts_with(fs::canonicalize(root)?) {
            bail!("Unsafe catalog file path")
        };
        if fs::symlink_metadata(&path)?.file_type().is_symlink() {
            bail!("Catalog file is a symlink")
        };
        Ok(canonical)
    }
    fn stage_post_with_cache(
        &mut self,
        post: &str,
        id: &str,
        source: Source,
        role: Role,
        cached: Option<&crate::post_read::Catalog>,
    ) -> Result<()> {
        let (bytes, magnet) = match source {
            Source::Magnet(uri) => (uri.into_bytes(), true),
            Source::Torrent(data) => (data, false),
        };
        let actual = self
            .native
            .inspect(TorrentSource::from_bytes(&bytes, magnet)?)?;
        if actual != id {
            bail!("Post item infohash mismatch")
        }
        self.reserve_source(
            bytes,
            magnet,
            Some(lifecycle::SourceOrigin::Followed { id: post.into() }),
            if role == Role::Catalog {
                "catalog"
            } else {
                "content"
            },
            lifecycle::SourceMode::Followed(cached),
        )?;
        Ok(())
    }
    pub(super) fn bridge_tick(&mut self) {
        if self
            .posts
            .as_mut()
            .is_some_and(|host| host.can_poll(&self.dir))
        {
            self.native.poll_bridge();
        }
    }
    pub(super) fn post_tick(&mut self) {
        if let Some(mut host) = self.posts.take() {
            host.tick(self);
            self.posts = Some(host);
        }
    }
    pub(super) fn persist_posts(&mut self) -> Result<()> {
        if let Some(host) = &mut self.posts {
            host.persist(&self.dir)?
        }
        Ok(())
    }
    // Only the engine actor can replace the manager. Keep its work queue
    // and authorizations intact until storage accepts the entire decision.
    pub(super) fn commit_posts(
        &mut self,
        mut manager: Option<PostManager>,
        previous: Option<crate::post_state::TransferState>,
        apply: impl FnOnce(&mut Self) -> Result<()>,
    ) -> Result<()> {
        let checkpoint = manager
            .as_mut()
            .filter(|m| m.dirty())
            .map(PostHost::checkpoint)
            .transpose()?;
        let dir = self.dir.clone();
        crate::post_state::commit_change(&dir, checkpoint, previous, || apply(self))?;
        if let Some(mut manager) = manager {
            manager.acknowledge_checkpoint();
            self.posts
                .as_mut()
                .expect("prepared by post manager")
                .manager = manager;
        }
        Ok(())
    }
    fn verify_download(&self, id: &str) -> Result<()> {
        let d = self.native.description(id)?;
        if !d.error.is_empty() {
            bail!("{}", d.error)
        }
        if self.record(id)?.kind == "catalog" {
            let f = feedtorrent_bep::bep49::Feed::from_info(&d.info)?;
            f.verify_infohash(feedtorrent_posts::hash(id)?)?;
        }
        Ok(())
    }
    pub(super) fn post_command(&mut self, command: Command) -> Result<()> {
        let host = self.posts.as_mut().context("Post service unavailable")?;
        if host.disabled {
            bail!("Post checkpoint is invalid; original files preserved")
        }
        if let Command::RevealEntry { catalog, index } = command {
            let f = self.native.file_at(&catalog, index)?;
            if f.verified != f.length {
                bail!("File not verified")
            };
            let path = self.verified_path(&catalog, &f)?;
            return crate::desktop::reveal(&path);
        }
        let now = host.now();
        let mut next = host.manager.clone();
        let mut release = None;
        match command {
            Command::FollowPost { uri, config } => {
                let key = feedtorrent_bep::bep46::parse_magnet(&uri)?;
                let id = feedtorrent_posts::hex(&key.target());
                self.store
                    .retention
                    .check_claim(&format!("followed:{id}"))?;
                if !next.followed(&id) {
                    if let Some(view) = &self.publication_view {
                        feedtorrent_core::organization::check_follow(
                            &next,
                            &view.borrow(),
                            &id,
                            &feedtorrent_bep::bep46::format_magnet(&key),
                        )?;
                    }
                    let cached = self.post_read.as_ref().and_then(|cache| cache.record(&uri));
                    next.follow_with_record(&uri, config, now, cached)?;
                }
            }
            Command::ConfigurePost {
                id,
                config,
                subscription,
                expected,
            } => {
                if let Some(token) = subscription {
                    host.check_subscription(&id, &token)?;
                }
                let config = match expected {
                    Some(before) => post_settings::merge(
                        next.config(&id).context("Post not found")?,
                        before,
                        config,
                    )?,
                    None => config,
                };
                next.configure(&id, config)?;
            }
            Command::RefreshPost { id } => next.refresh(&id, now)?,
            Command::OpenCatalog { post, id } => next.open_catalog(&post, &id)?,
            Command::DownloadEntry {
                post,
                catalog,
                index,
            } => {
                let id = next.download_item(&post, &catalog, index)?;
                if self.store.records.iter().any(|r| r.id == id) {
                    release = Some(id);
                }
            }
            Command::ApproveTransfer { id } => {
                next.approve_once(&id)?;
                release = Some(id);
            }
            _ => bail!("Invalid post command"),
        }
        if let Some(id) = release {
            self.verify_download(&id)?;
            self.allow_payload(&id, Some(next))?;
        } else {
            self.commit_posts(Some(next), None, |_| Ok(()))?;
        }
        self.post_tick();
        Ok(())
    }
}

impl Engine {
    pub(super) fn news_read(&mut self, post: &str, sequence: &str) -> Result<()> {
        let host = self.posts.as_mut().context("Post service unavailable")?;
        if host.disabled {
            bail!("Post checkpoint is invalid; original files preserved")
        }
        let Some(undo) = host.manager.mark_news_read(post, sequence)? else {
            return Ok(());
        };
        if let Err(error) = host.persist(&self.dir) {
            host.manager.rollback_news_read(undo);
            // Never acknowledge an unpersisted reading decision. Retry its rollback
            // through the ordinary checkpoint barrier if the disk remains unavailable.
            let _ = host.persist(&self.dir);
            return Err(error);
        }
        Ok(())
    }
    pub(super) fn read_link_targets(
        &self,
        id: &str,
        post: Option<&str>,
        paths: &[String],
    ) -> Result<serde_json::Value> {
        let targets = match post {
            Some(post) => self
                .posts
                .as_ref()
                .context("Post service unavailable")?
                .manager
                .link_targets(post, id, paths)?,
            None => self.with_reader(|reader| reader.link_targets(id, paths))?,
        };
        Ok(serde_json::to_value(targets)?)
    }

    pub(super) fn catalog_body(&self, post: &str, catalog: &str) -> Result<Option<PathBuf>> {
        let host = self.posts.as_ref().context("Post service unavailable")?;
        host.manager.page(post, catalog, 0)?;
        let info = self
            .native
            .info_bytes(catalog)?
            .context("Waiting for catalog metadata")?;
        let parsed = feedtorrent_bep::bep49::Feed::from_info(&info)?;
        let Some(entry) = feedtorrent_core::content::catalog_body_entry(&parsed)? else {
            return Ok(None);
        };
        let t = self
            .view
            .transfers
            .iter()
            .find(|t| t.id == catalog)
            .context("Catalog unavailable")?;
        if t.state == "Checking" || !t.error.is_empty() {
            bail!("Catalog has not been verified")
        }
        let file = self.native.file_at(catalog, entry.index())?;
        if file.verified != file.length || file.length != entry.length() {
            bail!("Markdown is not downloaded and verified")
        }
        Ok(Some(self.verified_path(catalog, &file)?))
    }
}

#[cfg(test)]
pub(crate) use tests::{stage_catalog, with_held_catalog};
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn gateway_publications_follow_local_policy_and_checkpoint_before_relay() {
        use feedtorrent_bep::{
            bep44::Bep44Signer,
            bep46::{format_magnet, TorrentPointer},
        };
        let path = std::env::temp_dir().join(format!(
            "feedtorrent-gateway-publication-{}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        let mut host = PostHost::new(&path, true, &default_store(), &Default::default());
        if let Some(mut udp) = host.udp.take() {
            udp.close();
        }
        let signer = Bep44Signer::from_seed(&[91; 32]);
        let record = |seq, hash| {
            TorrentPointer::sign(&signer, [hash; 20], seq, vec![0, 255])
                .unwrap()
                .record()
                .clone()
        };
        let first = record(1, 1);
        host.observe_followed(first.clone(), 1);
        assert!(
            host.manager.views().is_empty(),
            "unknown PUT must not auto-follow"
        );
        let id = host
            .manager
            .follow(&format_magnet(first.key()), Default::default(), 2)
            .unwrap();
        host.persist(&path).unwrap();
        host.manager.drain_actions();
        host.observe_followed(first.clone(), 3);
        assert_eq!(host.manager.views()[0].sequence.as_deref(), Some("1"));
        assert!(
            host.manager.drain_actions().is_empty(),
            "no download/relay before checkpoint"
        );
        let checkpoint = path.join("posts.json");
        let saved = fs::read(&checkpoint).unwrap();
        fs::remove_file(&checkpoint).unwrap();
        fs::create_dir(&checkpoint).unwrap();
        assert!(host.persist(&path).is_err());
        assert!(host.manager.drain_actions().is_empty());
        fs::remove_dir(&checkpoint).unwrap();
        fs::write(&checkpoint, saved).unwrap();
        host.persist(&path).unwrap();
        let actions = host.manager.drain_actions();
        assert_eq!(
            actions
                .iter()
                .filter(|a| matches!(a, Action::Relay { .. }))
                .count(),
            1
        );
        assert!(
            actions.iter().any(|a| matches!(a, Action::Stage { .. })),
            "local adoption works without UDP"
        );
        host.observe_followed(first, 4);
        host.persist(&path).unwrap();
        assert!(
            !host
                .manager
                .drain_actions()
                .iter()
                .any(|a| matches!(a, Action::Relay { .. })),
            "duplicate must not relay"
        );
        host.observe_followed(record(2, 2), 5);
        host.persist(&path).unwrap();
        host.manager.drain_actions();
        host.observe_followed(record(1, 1), 6);
        host.observe_followed(record(2, 3), 7);
        assert_eq!(host.manager.views()[0].sequence.as_deref(), Some("2"));
        host.manager.unfollow(&id).unwrap();
        host.persist(&path).unwrap();
        host.manager.drain_actions();
        host.observe_followed(record(3, 3), 8);
        assert!(!host.manager.followed(&id));
        assert!(!host.manager.dirty());
        host.close();
        fs::remove_dir_all(path).unwrap();
    }

    pub(crate) fn stage_catalog(engine: &mut Engine, name: &str) -> String {
        use feedtorrent_bep::bep49::{BuildEntry, FeedBuilder};
        let mut b = FeedBuilder::new(name);
        b.entries.push(BuildEntry::file(vec!["note".into()], 3));
        let built = b.build(|_| Ok(std::io::Cursor::new(b"abc"))).unwrap();
        let id = feedtorrent_posts::hex(&built.feed.infohash());
        engine
            .stage_post_with_cache(
                "1111111111111111111111111111111111111111",
                &id,
                Source::Torrent(built.metainfo),
                Role::Catalog,
                None,
            )
            .unwrap();
        id
    }

    pub(crate) fn with_held_catalog<T>(
        case: &str,
        check: impl FnOnce(&mut Engine, String, &Path) -> T,
    ) -> T {
        let dir =
            std::env::temp_dir().join(format!("feedtorrent-{case}-fault-{}", std::process::id()));
        let dir = ensure_directory(&dir).unwrap();
        let args = Args {
            data_dir: Some(dir.clone()),
            download_dir: None,
            http_port: Some(0),
            peer_port: Some(0),
            no_open: true,
            isolated: true,
            dht_bootstrap: None,
        };
        let mut store = default_store();
        store.settings.peer_port = 0;
        store.settings.download_dir = dir.join("downloads").display().to_string();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let gateway = dht_gateway::Gateway::new(runtime.handle().clone());
        let mut engine = Engine::new(
            &args,
            dir.clone(),
            store,
            Default::default(),
            gateway,
            Default::default(),
        )
        .unwrap();
        let id = stage_catalog(&mut engine, "catalog");
        let result = check(&mut engine, id, &dir);
        engine.native.shutdown().unwrap();
        if let Some(h) = &mut engine.posts {
            h.close();
        }
        fs::remove_dir_all(dir).unwrap();
        result
    }

    #[test]
    fn durable_post_removal_closes_live_updates_before_the_next_poll() {
        use feedtorrent_bep::{
            bep44::Bep44Signer,
            bep46::{format_magnet, TorrentPointer},
        };
        for kind in ["followed", "own"] {
            with_held_catalog("remove-live-topic", |engine, _, dir| {
                let record =
                    TorrentPointer::sign(&Bep44Signer::from_seed(&[75; 32]), [42; 20], 0, vec![])
                        .unwrap()
                        .record()
                        .clone();
                let topic = record.key().target();
                let id = feedtorrent_posts::hex(&topic);
                if kind == "followed" {
                    let host = engine.posts.as_mut().unwrap();
                    host.manager
                        .follow(&format_magnet(record.key()), Default::default(), 0)
                        .unwrap();
                    host.persist(dir).unwrap();
                    engine.post_tick();
                }
                let graph = &mut engine.store.retention;
                graph.ensure_root(&format!("{kind}:{id}")).unwrap();
                let job = graph
                    .begin(
                        lifecycle::Target::Post {
                            post_kind: kind.into(),
                            id,
                        },
                        &graph.revision.to_string(),
                    )
                    .unwrap();
                let watching = |e: &Engine| {
                    e.posts
                        .as_ref()
                        .unwrap()
                        .udp
                        .as_ref()
                        .unwrap()
                        .protocol()
                        .is_subscribed(topic)
                };
                if kind == "own" {
                    // A first ACK can precede the refresh that follows our own post.
                    engine.posts.as_mut().unwrap().publish_record(record);
                    engine.publication_view = Some(watch::channel(publishing::View::default()).1);
                } else {
                    let obstacle = dir.join("posts.tmp");
                    fs::create_dir(&obstacle).unwrap();
                    assert!(engine.finish_post_removal(job).is_err());
                    fs::remove_dir(&obstacle).unwrap();
                }
                assert!(watching(engine));
                engine.finish_post_removal(job).unwrap();
                assert!(!watching(engine));
            });
        }
    }

    #[test]
    fn cleanup_retires_the_transfer_even_before_the_next_refresh() {
        use feedtorrent_bep::{
            bep44::Bep44Signer,
            bep46::{format_magnet, TorrentPointer},
        };
        with_held_catalog("retired-poll", |e, id, _| {
            let hash = feedtorrent_posts::hash(&id).unwrap();
            let signer = Bep44Signer::from_seed(&[81; 32]);
            let edition = |hash, version| {
                TorrentPointer::sign(&signer, hash, version, vec![1])
                    .unwrap()
                    .record()
                    .clone()
            };
            let initial = edition(hash, 1);
            let host = e.posts.as_mut().unwrap();
            let m = &mut host.manager;
            let post = m
                .follow(
                    &format_magnet(initial.key()),
                    feedtorrent_posts::Config {
                        mode: feedtorrent_posts::Mode::LatestRecursiveMirror,
                        ..Default::default()
                    },
                    0,
                )
                .unwrap();
            m.acknowledge_checkpoint();
            m.drain_actions();
            m.receive_record(&post, initial, 1).unwrap();
            m.acknowledge_checkpoint();
            for a in m.drain_actions() {
                if let Action::Stage { work, .. } = a {
                    m.cancel(work);
                }
            }
            m.receive_record(&post, edition([5; 20], 2), 2).unwrap();
            m.acknowledge_checkpoint();
            m.drain_actions();
            assert!(!m.should_stage(&post, &id, Role::Catalog));
            assert!(!m.suppressed(&id));
            let g = &mut e.store.retention;
            let revision = g.revision.to_string();
            let target = lifecycle::Target::Post {
                post_kind: "followed".into(),
                id: "1".repeat(40),
            };
            let job = g.begin(target, &revision).unwrap();
            g.detach(job).unwrap();
            assert!(g.jobs[&job].remaining.contains(&id));
            e.refresh().unwrap();
            assert!(e.view.transfers.iter().any(|t| t.id == id));
            for _ in 0..100 {
                e.cleanup_tick();
                if e.record(&id).is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(
                e.record(&id).is_err(),
                "cleanup incomplete, jobs={} warning={}",
                e.store.retention.jobs.len(),
                e.view.warning
            );

            assert!(!e
                .posts
                .as_ref()
                .unwrap()
                .manager
                .should_stage(&post, &id, Role::Catalog));
            e.post_tick();
            assert!(!e
                .posts
                .as_ref()
                .unwrap()
                .manager
                .should_stage(&post, &id, Role::Catalog));
            assert!(e.record(&id).is_err());
        });
    }

    #[test]
    fn renewal_waiting_for_admission_rechecks_the_author_after_its_lookup() {
        use feedtorrent_bep::{
            bep44::Bep44Signer,
            bep46::{format_magnet, TorrentPointer},
        };
        let submitted = with_held_catalog("renewal-order", |engine, _, dir| {
            let host = engine.posts.as_mut().unwrap();
            let signer = Bep44Signer::from_seed(&[91; 32]);
            let mut view = publishing::View::default();
            let mut topics = Vec::new();
            for salt in [1, 2, 3] {
                let old = TorrentPointer::sign(&signer, [1; 20], 1, vec![salt]).unwrap();
                let id = host
                    .manager
                    .follow_with_record(
                        &format_magnet(old.record().key()),
                        Default::default(),
                        0,
                        Some(old.record().clone()),
                    )
                    .unwrap();
                topics.push(old.record().key().target());
                if salt == 1 {
                    view.renewal_floor.insert(id, 9);
                }
            }
            host.persist(dir).unwrap();
            let queries: Vec<_> = host
                .manager
                .drain_actions()
                .into_iter()
                .filter_map(|a| {
                    if let Action::RenewalLookup { work, .. } = a {
                        Some(work)
                    } else {
                        None
                    }
                })
                .collect();
            assert_eq!(queries.len(), 3);
            for query in queries {
                host.manager.renewal_lookup_result(query, Ok(None), 1);
            }
            // BEP 50 reports a verified fork as a Failure, without delivering
            // either branch as an Updated event. A bad signature has no vote.
            use feedtorrent_bep::bep44::ValidationError;
            for (topic, error) in [
                (topics[1], ValidationError::InvalidSignature),
                (topics[2], ValidationError::Conflict),
            ] {
                PostHost::live_update(
                    &mut host.manager,
                    bep50::Event::Failure {
                        topic,
                        peer: None,
                        error: bep50::Error::InvalidRecord(error),
                    },
                    2,
                );
            }
            // The publisher's new view predates the next periodic synchronization.
            engine.publication_view = Some(watch::channel(view).1);
            engine.post_tick();
            let host = engine.posts.as_ref().unwrap();
            host.renewals
                .values()
                .filter(|(_, put)| *put)
                .map(|(work, _)| {
                    host.manager
                        .renewal_record(*work)
                        .unwrap()
                        .key()
                        .salt()
                        .to_vec()
                })
                .collect::<Vec<_>>()
        });
        assert_eq!(submitted, vec![vec![2]]);
    }

    #[test]
    fn renewal_pending_in_the_author_defers_only_while_the_author_can_progress() {
        use feedtorrent_bep::{
            bep44::Bep44Signer,
            bep46::{format_magnet, TorrentPointer},
        };
        for storage_failed in [false, true] {
            let mut submitted =
                with_held_catalog("renewal-author-availability", |engine, _, dir| {
                    let host = engine.posts.as_mut().unwrap();
                    let signer = Bep44Signer::from_seed(&[91; 32]);
                    let mut view = publishing::View::default();
                    let mut topics = Vec::new();
                    for salt in [1, 3, 4, 5] {
                        let old = TorrentPointer::sign(&signer, [1; 20], 1, vec![salt]).unwrap();
                        let id = host
                            .manager
                            .follow_with_record(
                                &format_magnet(old.record().key()),
                                Default::default(),
                                0,
                                Some(old.record().clone()),
                            )
                            .unwrap();
                        topics.push(old.record().key().target());
                        if salt >= 4 {
                            use feedtorrent_core::publishing::{
                                Library, Owned, PageRef, Published,
                            };
                            use feedtorrent_posts::{publishing::Draft, SignedRecord};
                            let root = "01".repeat(20);
                            let pages = BTreeMap::from([(
                                1,
                                PageRef {
                                    hash: root.clone(),
                                    fingerprint: String::new(),
                                },
                            )]);
                            let mut own = Owned {
                                synchronization: Default::default(),
                                id: id.clone(),
                                magnet: format_magnet(old.record().key()),
                                title: "Owned".into(),
                                draft: Draft::new("Owned".into()),
                                revision: 1,
                                published_revision: 1,
                                published_sequence: Some(1),
                                published: Some(Published {
                                    root: root.clone(),
                                    pages: pages.clone(),
                                }),
                                changed_at_us: 0,
                                signed_revision: 1,
                                pages,
                                record: Some(SignedRecord::from_record(old.record())),
                                history: vec![root],
                                active: salt == 4,
                                state: "Published".into(),
                                error: String::new(),
                                pending: None,
                            };
                            if salt == 4 {
                                own.pending =
                                    Some(feedtorrent_core::publishing::pending(&own, 42, true, 0));
                            }
                            let mut library = Library::default();
                            library.posts.insert(id.clone(), own);
                            view.posts.extend(
                                feedtorrent_core::publishing::summary(&library, String::new())
                                    .posts,
                            );
                        }
                        if salt == 1 {
                            view.renewal_floor.insert(id.clone(), 9);
                        }
                    }
                    host.persist(dir).unwrap();
                    let queries: Vec<_> = host
                        .manager
                        .drain_actions()
                        .into_iter()
                        .filter_map(|a| {
                            if let Action::RenewalLookup { work, .. } = a {
                                Some(work)
                            } else {
                                None
                            }
                        })
                        .collect();
                    assert_eq!(queries.len(), 4);
                    for query in queries {
                        host.manager.renewal_lookup_result(query, Ok(None), 1);
                    }
                    // BEP 50 reports a verified fork as a Failure, without delivering
                    // either branch as an Updated event.
                    use feedtorrent_bep::bep44::ValidationError;
                    PostHost::live_update(
                        &mut host.manager,
                        bep50::Event::Failure {
                            topic: topics[1],
                            peer: None,
                            error: bep50::Error::InvalidRecord(ValidationError::Conflict),
                        },
                        2,
                    );
                    if storage_failed {
                        view.error = "Author persistence unavailable".into();
                    }
                    // The publisher's new view predates the next periodic synchronization.
                    engine.publication_view = Some(watch::channel(view).1);
                    engine.post_tick();
                    let host = engine.posts.as_ref().unwrap();
                    host.renewals
                        .values()
                        .filter(|(_, put)| *put)
                        .map(|(work, _)| {
                            host.manager
                                .renewal_record(*work)
                                .unwrap()
                                .key()
                                .salt()
                                .to_vec()
                        })
                        .collect::<Vec<_>>()
                });
            submitted.sort();
            assert_eq!(
                submitted,
                if storage_failed {
                    vec![vec![4], vec![5]]
                } else {
                    vec![vec![5]]
                }
            );
        }
    }

    #[test]
    fn reopening_a_catalog_invalidates_only_views_that_depend_on_it() {
        with_held_catalog("reopened-transfer", |engine, id, _| {
            let other = stage_catalog(engine, "other");
            assert_ne!(other, id);
            let ids = std::slice::from_ref(&id);
            let source = storage::sidecar(engine.record(&id).unwrap(), "source").unwrap();
            let reserve = |engine: &mut Engine| {
                engine
                    .stage_post_with_cache(
                        "1111111111111111111111111111111111111111",
                        &id,
                        Source::Torrent(fs::read(&source).unwrap()),
                        Role::Catalog,
                        None,
                    )
                    .unwrap();
            };
            let before = engine.refresh_serial;
            engine.refresh().unwrap();
            reserve(engine);
            assert!(engine.has_new_transfer_view(before, ids));

            engine.native.remove(&id).unwrap();
            engine
                .failures
                .insert(id.clone(), TransferFailure::Message("Offline".into()));
            engine.refresh().unwrap();
            let offline = engine.refresh_serial;
            assert!(engine.has_new_transfer_view(before, ids));
            reserve(engine);
            assert!(!engine.has_new_transfer_view(before, ids));
            assert!(engine.has_new_transfer_view(before, std::slice::from_ref(&other)));
            assert!(!engine.has_new_transfer_view(before, &[other, id.clone()]));
            engine.refresh().unwrap();
            assert!(engine.has_new_transfer_view(offline, ids));
        });
    }

    #[test]
    fn failed_refresh_invalidates_an_unread_transfer_snapshot() {
        with_held_catalog("unread-transfer", |engine, id, dir| {
            let ids = std::slice::from_ref(&id);
            let before = engine.refresh_serial;
            engine.refresh().unwrap();
            let latest = engine.refresh_serial;
            assert!(engine.has_new_transfer_view(before, ids));
            assert!(!engine.has_new_transfer_view(latest, ids));

            // Detachment requires a registry write on the next refresh.
            engine.native.remove(&id).unwrap();
            let source = storage::sidecar(engine.record(&id).unwrap(), "source").unwrap();
            fs::remove_file(source).unwrap();
            engine.failures.insert(id.clone(), TransferFailure::Cleanup);
            let obstacle = dir.join("transfers.tmp");
            fs::create_dir(&obstacle).unwrap();
            let (views, _) = watch::channel(engine.view.clone());
            engine.publish_view(&views);
            fs::remove_dir(obstacle).unwrap();
            assert!(engine.view.warning.contains("Unsafe temporary file"));
            assert!(!engine.has_new_transfer_view(before, ids));
            assert!(!engine.has_new_transfer_view(latest, ids));

            engine.refresh().unwrap();
            assert!(engine.has_new_transfer_view(latest, ids));
            assert!(engine
                .view
                .transfers
                .iter()
                .any(|t| t.id == id && !t.error.is_empty()));
        });
    }

    #[test]
    fn registry_write_failure_does_not_remove_the_payload_hold() {
        let (rejected, held) = with_held_catalog("approval", |engine, id, dir| {
            let registry = dir.join("transfers.json");
            fs::remove_file(&registry).unwrap();
            fs::create_dir(&registry).unwrap();
            let rejected = engine
                .post_command(Command::ApproveTransfer { id: id.clone() })
                .is_err();
            let held = engine.record(&id).unwrap().held;
            fs::remove_dir(&registry).unwrap();
            engine.persist().unwrap();
            (rejected, held)
        });
        assert!(rejected);
        assert!(
            held,
            "a failed durable authorization must remain held in memory"
        );
    }

    #[test]
    fn a_detached_cleanup_can_be_retried_when_its_warning_cannot_be_saved() {
        with_held_catalog("detached-retry", |engine, id, dir| {
            let target = lifecycle::Target::Torrent {
                id: id.clone(),
                delete_files: false,
            };
            let preview = engine.removal_preview(target.clone(), None, None).unwrap();
            let job = engine
                .change_retention(|g| {
                    let job = g.begin(target, preview["revision"].as_str().unwrap())?;
                    g.detach(job)?;
                    Ok(job)
                })
                .unwrap();
            let obstacle = dir.join("transfers.tmp");
            fs::create_dir(&obstacle).unwrap();
            engine.cleanup_tick();
            // The next snapshot also needs a registry write. An unrelated
            // refresh failure must keep the new Retry action visible.
            engine.publication_view =
                Some(tokio::sync::watch::channel(publishing::View::default()).1);
            let host = engine.posts.as_mut().unwrap();
            let uri="magnet:?xs=urn:btpk:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
            host.manager.follow(uri, Default::default(), 0).unwrap();
            host.persist(dir).unwrap();
            let (views, rx) = tokio::sync::watch::channel(engine.view.clone());
            engine.publish_view(&views);
            fs::remove_dir(&obstacle).unwrap();
            let observed = rx.borrow();
            assert!(!observed.post_error.is_empty() && observed.posts.is_empty());
            assert!(observed
                .cleanup
                .iter()
                .any(|j| j.id == job && j.error.contains("Cleanup pending")));
            engine.retry_cleanup(job).unwrap();
            assert!(engine.record(&id).is_err());
            assert!(storage::location::read_registry(dir)
                .unwrap()
                .retention
                .jobs
                .is_empty());
        });
    }

    #[test]
    fn reopening_a_converted_magnet_checks_the_catalog_and_keeps_the_hold() {
        with_held_catalog("converted-magnet", |e, id, dir| {
            let other = stage_catalog(e, "another");
            let path =
                |e: &Engine, id: &str| storage::sidecar(e.record(id).unwrap(), "source").unwrap();
            let source = path(e, &id);
            let correct = fs::read(&source).unwrap();
            e.native.remove(&id).unwrap();
            e.store
                .records
                .iter_mut()
                .find(|r| r.id == id)
                .unwrap()
                .magnet = true;
            fs::copy(path(e, &other), &source).unwrap();
            e.restore_registered(0);
            assert!(e.failures.contains_key(&id));
            assert!(e.record(&id).unwrap().magnet);
            assert!(e.resume(&id).is_err());
            atomic(&source, &correct).unwrap();
            e.persist().unwrap();
            let manifest = storage::sidecar(e.record(&id).unwrap(), "transfer.json").unwrap();
            let before = fs::read(&manifest).unwrap();
            let obstacle = dir.join("transfers.tmp");
            fs::create_dir(&obstacle).unwrap();
            assert!(e.resume(&id).is_err());
            fs::remove_dir(&obstacle).unwrap();
            assert!(e.record(&id).unwrap().magnet);
            assert_eq!(fs::read(&manifest).unwrap(), before);
            e.resume(&id).unwrap();
            let r = e.record(&id).unwrap();
            assert!(r.held && !r.magnet);
            assert!(!storage::location::read_registry(dir).unwrap().records[0].magnet);
            assert!(!e.failures.contains_key(&id));
        });
    }

    #[test]
    fn rejected_registry_detach_preserves_the_post_permission() {
        with_held_catalog("removal", |engine, id, dir| {
            let target = lifecycle::Target::Torrent {
                id: id.clone(),
                delete_files: false,
            };
            let revision = engine.store.retention.revision.to_string();
            let job = engine
                .change_retention(|g| g.begin(target, &revision))
                .unwrap();
            let obstacle = dir.join("transfers.tmp");
            fs::create_dir(&obstacle).unwrap();
            let result = engine.finish_post_removal(job).unwrap_err();
            let message = result.to_string();
            assert!(engine.fail_cleanup(job, message.clone()).is_err());
            assert_eq!(engine.store.retention.jobs[&job].error, message);
            assert!(crate::storage::location::read_registry(dir)
                .unwrap()
                .retention
                .jobs[&job]
                .error
                .is_empty());
            fs::remove_dir(&obstacle).unwrap();
            engine.cancel_removal(job).unwrap();
            assert!(
                format!("{result:#}").contains("Unsafe temporary file"),
                "{result:#}"
            );
            assert!(engine.store.retention.jobs.is_empty());
            assert!(engine.record(&id).unwrap().active);
            assert!(!engine.posts.as_ref().unwrap().manager.suppressed(&id));
            let checkpoint = crate::post_state::load(dir).unwrap().checkpoint;
            assert!(!checkpoint
                .as_ref()
                .and_then(|v| v.get("suppressed"))
                .and_then(|s| s.as_array())
                .is_some_and(|ids| ids.iter().any(|v| v == &id)));
        });
    }

    #[test]
    fn legacy_private_recovery_can_change_heads_before_the_first_follow() {
        let dir =
            std::env::temp_dir().join(format!("feedtorrent-private-retry-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        crate::post_state::PostState::default().save(&dir).unwrap();
        let mut store = default_store();
        let post = "1".repeat(40);
        let old = "2".repeat(40);
        let current = "3".repeat(40);
        let active = RecoveryClaims {
            active: BTreeMap::from([(post.clone(), vec![current.clone()])]),
            ..Default::default()
        };
        for hash in [&old, &current] {
            store
                .retention
                .claim(&format!("own:{post}"), hash, None)
                .unwrap();
            store
                .retention
                .claim(&format!("followed:{post}"), hash, None)
                .unwrap();
            store.records.push(Record {
                id: hash.clone(),
                magnet: true,
                path: dir.join(hash),
                active: true,
                seed: true,
                held: true,
                kind: "owned_catalog".into(),
                post: Some(post.clone()),
            });
        }
        // A new signed head replaces the wanted list, but both earlier
        // reservations remain in the legacy transfer registry.
        store.records[0].post = None;
        assert!(restore_manager(&dir, &store, &active).is_err());
        // A recovery could reserve a torrent added manually or through
        // a draft. The original source stays on the transfer record.
        let mut reused = store.clone();
        let followed = &reused.retention.roots[&format!("followed:{post}")];
        for kind in ["", "content"] {
            reused.records[0].kind = kind.into();
            reused.records[0].post = None;
            assert!(legacy_recovery(&reused, &post, followed, &active));
            reused.records[0].post = Some(post.clone());
            assert!(!legacy_recovery(&reused, &post, followed, &active));
        }
        store.records[0].post = Some(post);
        assert!(restore_manager(&dir, &store, &RecoveryClaims::default()).is_err());
        assert!(crate::post_state::load(&dir).unwrap().checkpoint.is_none());
        restore_manager(&dir, &store, &active).unwrap();
        assert!(crate::post_state::load(&dir).unwrap().checkpoint.is_some());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn completed_private_recovery_can_precede_the_first_subscription_checkpoint() {
        let dir = std::env::temp_dir().join(format!(
            "feedtorrent-completed-recovery-{}",
            std::process::id()
        ));
        fs::create_dir(&dir).unwrap();
        let post = "1".repeat(40);
        let id = "2".repeat(40);
        let mut store = default_store();
        for kind in ["own", "followed"] {
            store
                .retention
                .claim(&format!("{kind}:{post}"), &id, None)
                .unwrap();
        }
        store.records.push(Record {
            id: id.clone(),
            magnet: true,
            path: dir.join(&id),
            active: true,
            seed: true,
            held: false,
            kind: "owned_catalog".into(),
            post: Some(post.clone()),
        });
        let mut claims = RecoveryClaims::default();
        claims.completed.insert(post.clone(), id.clone());
        assert!(restore_manager(&dir, &store, &claims).is_err());
        crate::post_state::PostState::default().save(&dir).unwrap();
        claims.completed.insert(post.clone(), "3".repeat(40));
        assert!(restore_manager(&dir, &store, &claims).is_err());
        claims.completed.insert(post, id);
        store.records[0].kind = "catalog".into();
        assert!(restore_manager(&dir, &store, &claims).is_err());
        assert!(crate::post_state::load(&dir).unwrap().checkpoint.is_none());
        store.records[0].kind = "owned_catalog".into();
        restore_manager(&dir, &store, &claims).unwrap();
        assert!(crate::post_state::load(&dir).unwrap().checkpoint.is_some());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn legacy_private_deletion_requires_the_saved_index_and_its_catalog() {
        let dir = std::env::temp_dir().join(format!(
            "feedtorrent-private-deletion-{}",
            std::process::id()
        ));
        fs::create_dir(&dir).unwrap();
        let mut store = default_store();
        let post = "1".repeat(40);
        let id = "2".repeat(40);
        let graph = &mut store.retention;
        graph.claim(&format!("own:{post}"), &id, None).unwrap();
        graph.claim(&format!("followed:{post}"), &id, None).unwrap();
        let active = RecoveryClaims {
            active: BTreeMap::from([(post.clone(), vec![id.clone()])]),
            ..Default::default()
        };
        assert!(restore_manager(&dir, &store, &active).is_err());
        assert!(crate::post_state::load_existing(&dir).unwrap().is_none());

        let graph = &mut store.retention;
        graph
            .begin(
                lifecycle::Target::Post {
                    post_kind: "own".into(),
                    id: post.clone(),
                },
                &graph.revision.to_string(),
            )
            .unwrap();
        store.records.push(Record {
            id,
            magnet: false,
            path: dir.clone(),
            active: true,
            seed: true,
            held: true,
            kind: "owned_catalog".into(),
            post: Some(post.clone()),
        });
        let recoveries = RecoveryClaims::default();
        assert!(restore_manager(&dir, &store, &recoveries).is_err());
        crate::post_state::PostState::default().save(&dir).unwrap();
        store.records[0].post = None;
        assert!(restore_manager(&dir, &store, &recoveries).is_err());
        assert!(crate::post_state::load(&dir).unwrap().checkpoint.is_none());
        store.records[0].post = Some(post);
        restore_manager(&dir, &store, &recoveries).unwrap();
        store.retention.jobs.clear();
        restore_manager(&dir, &store, &recoveries).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn completed_unfollow_survives_a_single_checkpoint() {
        let dir =
            std::env::temp_dir().join(format!("feedtorrent-checkpoint-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let mut host = PostHost::new(&dir, true, &default_store(), &Default::default());
        let id=host.manager.follow("magnet:?xs=urn:btpk:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",Default::default(),0).unwrap();
        host.persist(&dir).unwrap();
        host.manager.unfollow(&id).unwrap();
        host.persist(&dir).unwrap();
        let state = crate::post_state::load(&dir).unwrap();
        let restored =
            PostManager::restore(&serde_json::to_vec(&state.checkpoint.unwrap()).unwrap()).unwrap();
        assert!(!restored.followed(&id));
        assert!(!dir.join("feeds.previous.json").exists());
        host.close();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn news_write_failure_keeps_memory_and_disk_unread() {
        let dir =
            std::env::temp_dir().join(format!("feedtorrent-news-fault-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let args = Args {
            data_dir: Some(dir.clone()),
            download_dir: Some(dir.join("downloads")),
            http_port: Some(0),
            peer_port: Some(0),
            no_open: true,
            isolated: true,
            dht_bootstrap: None,
        };
        let mut store = default_store();
        store.settings.peer_port = 0;
        store.settings.download_dir = dir.join("downloads").display().to_string();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let gateway = dht_gateway::Gateway::new(runtime.handle().clone());
        let mut engine = Engine::new(
            &args,
            dir.clone(),
            store,
            Default::default(),
            gateway,
            Default::default(),
        )
        .unwrap();
        let signer = feedtorrent_bep::bep44::Bep44Signer::from_seed(&[29; 32]);
        let pointer =
            feedtorrent_bep::bep46::TorrentPointer::sign(&signer, [8; 20], 1, vec![]).unwrap();
        let uri = feedtorrent_bep::bep46::format_magnet(pointer.record().key());
        let host = engine.posts.as_mut().unwrap();
        let id = host.manager.follow(&uri, Default::default(), 0).unwrap();
        host.manager
            .receive_record(&id, pointer.record().clone(), 0)
            .unwrap();
        let second =
            feedtorrent_bep::bep46::TorrentPointer::sign(&signer, [9; 20], 2, vec![]).unwrap();
        host.manager
            .receive_record(&id, second.record().clone(), 1)
            .unwrap();
        host.persist(&dir).unwrap();
        // A failed atomic replacement leaves both the disk and memory unread.
        fs::create_dir(dir.join("posts.tmp")).unwrap();
        assert!(engine.news_read(&id, "2").is_err());
        assert_eq!(engine.posts.as_ref().unwrap().manager.news_unread(), 1);
        let saved = crate::post_state::load(&dir).unwrap();
        let saved =
            PostManager::restore(&serde_json::to_vec(&saved.checkpoint.unwrap()).unwrap()).unwrap();
        assert_eq!(saved.news_unread(), 1);
        let page = saved.news_page(0, None, true).unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.entries[0].sequence, "2");
        assert!(!page.entries[0].read);
        fs::remove_dir(dir.join("posts.tmp")).unwrap();
        engine.news_read(&id, "2").unwrap();
        assert_eq!(engine.posts.as_ref().unwrap().manager.news_unread(), 0);
        engine.native.shutdown().unwrap();
        engine.posts.as_mut().unwrap().close();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn opaque_files_and_unsupported_empty_catalogs_remain_distinct() {
        assert!(inspect_description(b"an opaque note").is_none());
        use feedtorrent_bep::bep49::{BuildEntry, FeedBuilder};
        let mut b = FeedBuilder::new("empty");
        b.entries.push(BuildEntry::file(vec!["empty".into()], 0));
        let built = b
            .build(|_| Ok(std::io::Cursor::new(Vec::<u8>::new())))
            .unwrap();
        assert!(!inspect_description(&built.metainfo)
            .unwrap()
            .error
            .is_empty());
    }

    #[test]
    fn udp_unavailable_keeps_native_dht_and_transfers_usable() {
        // Exercise a real bind failure, then the same optional-transport path
        // used by PostHost when both native socket attempts are unavailable.
        assert!(UdpPubSub::bind(
            Bind {
                ipv4: Some("192.0.2.1".parse().unwrap()),
                ipv6: None,
                port: 0,
                advertised_port: None
            },
            Default::default()
        )
        .is_err());
        let path = std::env::temp_dir().join(format!("feedtorrent-no-udp-{}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        let args = Args {
            data_dir: Some(path.clone()),
            download_dir: Some(path.join("downloads")),
            http_port: Some(0),
            peer_port: Some(0),
            no_open: true,
            isolated: true,
            dht_bootstrap: None,
        };
        let mut store = default_store();
        store.settings.peer_port = 0;
        store.settings.download_dir = path.join("downloads").display().to_string();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let gateway = dht_gateway::Gateway::new(runtime.handle().clone());
        let mut engine = Engine::new(
            &args,
            path.clone(),
            store,
            Default::default(),
            gateway,
            Default::default(),
        )
        .unwrap();
        let host = engine.posts.as_mut().unwrap();
        if let Some(mut udp) = host.udp.take() {
            udp.close();
        }
        host.manager.follow("magnet:?xs=urn:btpk:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",Default::default(),0).unwrap();
        // Give the native listener time to initialize; no network answers needed.
        for _ in 0..100 {
            engine.posts.as_mut().unwrap().start = Instant::now() - Duration::from_secs(40);
            engine.post_tick();
            if !engine.posts.as_ref().unwrap().lookups.is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let host = engine.posts.as_ref().unwrap();
        assert!(host.udp.is_none());
        assert!(
            !host.lookups.is_empty(),
            "DHT query must still be accepted without UDP PubSub"
        );
        assert_eq!(host.manager.views().len(), 1);
        engine.refresh().unwrap();
        assert!(engine.view.ready);
        engine.native.shutdown().unwrap();
        fs::remove_dir_all(path).unwrap();
    }
}
