#![cfg_attr(windows, windows_subsystem = "windows")]

mod author;
mod commands;
mod configuration;
mod content;
mod creation;
mod desktop;
mod dht_gateway;
mod file_imports;
mod images;
mod library;
mod lifecycle;
mod local_http;
mod migration;
mod organization;
mod peers;
mod platform_fs;
mod post_read;
mod post_state;
mod posts;
mod publishing;
mod publishing_keys;
mod removals;
mod resources;
mod source_preview;
mod storage;
mod transfers;
mod updates;
mod webtorrent;
use anyhow::{anyhow, bail, Context, Result};
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderMap, Request, StatusCode},
    middleware::{self, Next},
    response::{
        sse::{Event, KeepAlive},
        IntoResponse, Response, Sse,
    },
    routing::{get, post},
    Json, Router,
};
use clap::Parser;
use commands::{Command, SnapshotUpdate};
use feedtorrent_bep::{
    normalize_magnet_input, valid_id, AddTransfer, TorrentBackend, TorrentSource,
};
use feedtorrent_core::post_settings;
use feedtorrent_libtorrent::LibtorrentBackend;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    convert::Infallible,
    fs::{self, File, OpenOptions},
    io::{BufReader, Write},
    path::{Path, PathBuf},
    sync::{mpsc, Arc},
    time::{Duration, Instant},
};
use tokio::sync::{oneshot, watch};

#[derive(Parser, Debug)]
#[command(version = concat!("v", env!("CARGO_PKG_VERSION")), about = "FeedTorrent local BitTorrent client")]
struct Args {
    #[arg(long)]
    data_dir: Option<PathBuf>,
    #[arg(long)]
    download_dir: Option<PathBuf>,
    /// Web port (8790-8792); defaults to the first available port.
    #[arg(long)]
    http_port: Option<u16>,
    #[arg(long)]
    peer_port: Option<u16>,
    #[arg(long)]
    no_open: bool,
    /// Isolate the network for deterministic integration tests.
    #[arg(long, hide = true)]
    isolated: bool,
    #[arg(long, hide = true)]
    dht_bootstrap: Option<String>,
}
use feedtorrent_core::settings::Settings;
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Record {
    id: String,
    magnet: bool,
    path: PathBuf,
    active: bool,
    #[serde(default = "default_seed")]
    seed: bool,
    #[serde(default)]
    held: bool,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    #[serde(alias = "feed")]
    post: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Store {
    version: u32,
    #[serde(default)]
    layout: storage::Layout,
    settings: Settings,
    #[serde(default)]
    webtorrent_defaults_updated: bool,
    records: Vec<Record>,
    #[serde(default)]
    image_preferences: images::Preferences,
    #[serde(default)]
    retention: lifecycle::Graph,
    #[serde(default)]
    publisher_names: feedtorrent_core::publisher_names::Names,
}
use feedtorrent_core::transfer::{TorrentFile, Transfer};
#[derive(Clone, Debug, Serialize)]
struct Snapshot {
    initial_post: Option<String>,
    application_version: &'static str,
    capabilities: feedtorrent_core::capabilities::Capabilities,
    dht_gateway: dht_gateway::View,
    engine: &'static str,
    image_preferences: images::Preferences,
    publisher_names: BTreeMap<String, String>,
    transfers: Vec<Transfer>,
    library_posts: Vec<library::LibraryPost>,
    settings: Settings,
    dht_nodes: u32,
    listen_port: u16,
    warning: String,
    ready: bool,
    posts: Vec<feedtorrent_posts::PostView>,
    subscriptions: BTreeMap<String, String>,
    editable_posts: Vec<String>,
    post_error: String,
    post_time_ms: u64,
    news_unread: usize,
    news_revision: String,
    publishing: publishing::View,
    organization: organization::View,
    cleanup: Vec<lifecycle::Cleanup>,
    #[serde(skip_serializing_if = "String::is_empty")]
    storage_progress: String,
}
const JOB_CAPACITY: usize = 32;
struct Job {
    command: Command,
    verified: Option<storage::orphans::VerifiedPayload>,
    reply: oneshot::Sender<Result<serde_json::Value>>,
}
// Keep the full job capacity. Jobs and bridge notifications can share a
// single pending signal because the actor checks both queues on waking.
#[derive(Clone)]
struct EngineJobs {
    queue: mpsc::SyncSender<Job>,
    wake: mpsc::SyncSender<()>,
}
impl EngineJobs {
    fn try_send(&self, job: Job) -> Result<(), ()> {
        self.queue.try_send(job).map_err(|_| ())?;
        let _ = self.wake.try_send(());
        Ok(())
    }
    async fn call(&self, command: Command) -> std::result::Result<serde_json::Value, String> {
        let (tx, rx) = oneshot::channel();
        let job = Job {
            command,
            reply: tx,
            verified: None,
        };
        if matches!(
            job.command,
            Command::FinishPostDelete { .. }
                | Command::AbortPostDelete { .. }
                | Command::FailCleanup { .. }
        ) {
            // The intent is already durable. Wait for one slot off the async
            // executor, without resubmitting a command after admission.
            let jobs = self.clone();
            tokio::task::spawn_blocking(move || {
                jobs.queue.send(job).map_err(|_| "Engine stopped")?;
                let _ = jobs.wake.try_send(());
                Ok::<_, &str>(())
            })
            .await
            .map_err(|_| "Engine stopped")??;
        } else {
            self.try_send(job).map_err(|_| "Engine busy or stopped")?;
        }
        rx.await
            .map_err(|_| "Engine stopped".to_string())?
            .map_err(|error| format!("{error:#}"))
    }
}
struct App {
    removals: Arc<removals::Service>,
    source_preview: source_preview::Service,
    post_read: Arc<post_read::Service>,
    updates: Arc<updates::Service>,
    creation: Arc<creation::Service>,
    imports: Arc<file_imports::Service>,
    publishing: publishing::Client,
    jobs: EngineJobs,
    view: watch::Receiver<Snapshot>,
    origin: String,
    host: String,
    token: String,
    session_cookie: String,
}
fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    // These state files also reject unsafe entries at the legacy temporary path.
    let temp = path.with_extension("tmp");
    if fs::symlink_metadata(&temp).is_ok_and(|m| !m.is_file() || platform_fs::is_link(&m)) {
        bail!("Unsafe temporary file: {}", temp.display())
    }
    platform_fs::atomic_write(path, bytes)?;
    Ok(())
}
const MAX_SAVED_STATE_BYTES: usize = 32 * 1024 * 1024;
fn read_limited(path: &Path) -> Result<Vec<u8>> {
    if fs::metadata(path)?.len() > MAX_SAVED_STATE_BYTES as u64 {
        bail!("Saved state exceeds 32 MiB");
    }
    Ok(fs::read(path)?)
}
fn default_seed() -> bool {
    true
}
fn default_store() -> Store {
    Store {
        version: 5,
        layout: Default::default(),
        webtorrent_defaults_updated: true,
        settings: Settings {
            browser_gateways: vec![],
            browser_dht_mode: None,
            dht_gateway: dht_gateway::Config::default(),
            dht_bridge: Default::default(),
            download_dir: "torrents".into(),
            peer_port: 6881,
            seed_by_default: true,
            webtorrent_trackers: webtorrent::default_trackers(),
            webtorrent_stun_server: webtorrent::default_stun(),
        },
        records: vec![],
        image_preferences: images::Preferences::default(),
        retention: lifecycle::Graph::default(),
        publisher_names: Default::default(),
    }
}
#[cfg(test)]
use migration::migrate_store;
fn ensure_directory(path: &Path) -> Result<PathBuf> {
    platform_fs::validate_path(path)?;
    fs::create_dir_all(path).with_context(|| format!("Cannot create {}", path.display()))?;
    Ok(fs::canonicalize(path)?)
}
fn reject_symlinks(path: &Path) -> Result<()> {
    let m = fs::symlink_metadata(path)?;
    if platform_fs::is_link(&m) {
        bail!("Symlink in transfer directory: {}", path.display());
    }
    if m.is_dir() {
        for e in fs::read_dir(path)? {
            reject_symlinks(&e?.path())?;
        }
    }
    Ok(())
}
enum TransferFailure {
    Cleanup,
    Message(String),
}

struct Engine {
    gateway: dht_gateway::Gateway,
    refresh_serial: u64,
    // None until a refresh completes. Track subsequent handle replacements
    // so publication checks cannot use their old results.
    stale_transfers: Option<std::collections::BTreeSet<String>>,
    organization: organization::Organization,
    organization_error: String,
    retention_recovery: std::collections::BTreeSet<u64>,
    cleanup_pauses: std::collections::BTreeSet<String>,
    cleanup_check: Option<storage::orphans::PendingCheck>,
    native: LibtorrentBackend,
    publication_native: Option<publishing::Bridge>,
    publication_view: Option<watch::Receiver<publishing::View>>,
    publication_client: Option<publishing::Client>,
    posts: Option<posts::PostHost>,
    post_read: Option<Arc<post_read::Service>>,
    store: Store,
    dir: PathBuf,
    failures: BTreeMap<String, TransferFailure>,
    storage_warning: String,
    storage_interrupted: bool,
    locks: storage::Locks,
    updates: Option<watch::Sender<Snapshot>>,
    view: Snapshot,
}
impl Engine {
    fn persist_registry(&self) -> Result<()> {
        storage::location::write_registry(&self.dir, &self.store)
    }
    fn persist(&self) -> Result<()> {
        self.persist_registry()?;
        self.persist_manifests()
    }
    fn persist_owned_manifest(&self, record: &Record, pinned: bool) -> Result<()> {
        // A disconnected volume may have been mounted by a different profile.
        if record
            .path
            .parent()
            .is_some_and(|root| self.locks.holds(root))
        {
            storage::write_manifest(record, pinned)?;
        }
        Ok(())
    }
    fn persist_manifests(&self) -> Result<()> {
        for record in &self.store.records {
            self.persist_owned_manifest(record, self.store.retention.pins.contains(&record.id))?;
        }
        Ok(())
    }
    fn new(
        args: &Args,
        dir: PathBuf,
        mut store: Store,
        locks: storage::Locks,
        mut gateway: dht_gateway::Gateway,
        claims: posts::RecoveryClaims,
    ) -> Result<Self> {
        if store.layout.current.as_os_str().is_empty() {
            store.layout.current = ensure_directory(Path::new(&store.settings.download_dir))?;
            store.layout.profile = dir.clone();
        }
        gateway.start(&store.settings.dht_gateway);
        let mut native = LibtorrentBackend::new(
            dir.to_str().context("Non-UTF-8 state directory")?,
            store.settings.peer_port,
            args.dht_bootstrap.as_deref().unwrap_or(""),
            args.isolated,
        )?;
        native.configure_webtorrent(
            &store.settings.webtorrent_trackers,
            &store.settings.webtorrent_stun_server,
        )?;
        native.configure_bridge(store.settings.dht_bridge.publication_permission())?;
        let view = Snapshot {
            storage_progress: String::new(),
            initial_post: post_state::load(&dir)?.initial_post,
            application_version: env!("CARGO_PKG_VERSION"),
            capabilities: feedtorrent_core::capabilities::Capabilities::native(),
            dht_gateway: gateway.view.clone(),
            engine: "libtorrent-rasterbar 2.1.2",
            transfers: vec![],
            library_posts: vec![],
            settings: store.settings.clone(),
            image_preferences: store.image_preferences.clone(),
            publisher_names: store.publisher_names.effective(),
            dht_nodes: 0,
            listen_port: 0,
            warning: String::new(),
            ready: false,
            posts: vec![],
            subscriptions: BTreeMap::new(),
            editable_posts: vec![],
            post_error: String::new(),
            post_time_ms: 0,
            news_unread: 0,
            news_revision: String::new(),
            publishing: publishing::View::default(),
            organization: organization::View::default(),
            cleanup: vec![],
        };
        let mut e = Self {
            gateway,
            refresh_serial: 0,
            stale_transfers: None,
            // An unfinished Remove must still commit its post suppression.
            // Leave it attached for FinishPostDelete after the first snapshot.
            retention_recovery: store
                .retention
                .jobs
                .values()
                .filter(|j| j.detached || !matches!(j.target, lifecycle::Target::Torrent { .. }))
                .map(|j| j.id)
                .collect(),
            cleanup_pauses: Default::default(),
            cleanup_check: None,
            organization: organization::Organization::load(&dir)?,
            organization_error: String::new(),
            native,
            publication_native: None,
            publication_view: None,
            publication_client: None,
            posts: Some(posts::PostHost::new(&dir, args.isolated, &store, &claims)),
            post_read: None,
            store,
            dir,
            failures: BTreeMap::new(),
            storage_warning: String::new(),
            storage_interrupted: false,
            locks,
            updates: None,
            view,
        };
        let mut warnings = Vec::new();
        for root in storage::roots(&e.store) {
            if !root.is_dir() {
                warnings.push(format!("Torrent location unavailable: {}", root.display()));
                continue;
            }
            for record in &e.store.records {
                let other = root.join(&record.id);
                if other.is_dir() && !storage::same_location(&other, &record.path) {
                    warnings.push(format!(
                        "Torrent {} conflicts with the registry; files preserved",
                        record.id
                    ));
                }
            }
        }
        e.storage_warning = warnings.join("; ");
        for index in 0..e.store.records.len() {
            e.restore_registered(index);
        }
        e.persist()?;
        // Commit migrations and their detection times before serving the first snapshot.
        if let Err(error) = e.persist_posts() {
            if let Some(host) = &mut e.posts {
                host.error = format!("Post persistence: {error:#}");
            }
        }
        e.refresh()?;
        Ok(e)
    }
    fn pending_deletion(graph: &lifecycle::Graph, id: &str) -> bool {
        graph.jobs.values().any(|job| {
            graph.may_delete(job.id, id)
                || (!job.detached
                    && matches!(&job.target,lifecycle::Target::Torrent{id:target,..} if target==id))
        })
    }
    fn restore_registered(&mut self, index: usize) {
        let record = self.store.records[index].clone();
        if let Err(error) = self.restore_record(&record) {
            self.failures.insert(
                record.id,
                TransferFailure::Message(format!("Restore: {error:#}")),
            );
            // Preserve the intended state on an offline volume. A failed
            // transfer on a mounted volume needs an explicit Resume, even
            // when a post refresh subsequently repairs the native handle.
            if record.path.parent().is_some_and(Path::is_dir) {
                self.store.records[index].active = false;
            }
        }
    }

    fn saved_source<'a>(&self, record: &Record, bytes: &'a [u8]) -> Result<TorrentSource<'a>> {
        // A publication can replace a magnet with its torrent before the
        // new handle and registry are committed. Only adopt that conversion
        // after checking the stored file against this transfer.
        let source = TorrentSource::from_bytes(bytes, record.magnet && !bytes.starts_with(b"d"))?;
        if self.native.inspect(source)? != record.id {
            bail!("Transfer identity mismatch")
        }
        Ok(source)
    }
    fn restore_record(&mut self, record: &Record) -> Result<()> {
        let source = storage::sidecar(record, "source")?;
        let root = source.parent().context("Missing torrent directory")?;
        if !root.is_dir() || fs::canonicalize(root)? != root {
            bail!("Torrent location unavailable: {}", root.display())
        }
        self.locks.acquire(root)?;
        let bytes = read_limited(&source)?;
        let source = self.saved_source(record, &bytes)?;
        if record.magnet && matches!(source, TorrentSource::Torrent(_)) {
            self.store
                .records
                .iter_mut()
                .find(|r| r.id == record.id)
                .context("Transfer not found")?
                .magnet = false;
        }
        if !record.path.try_exists()? {
            fs::create_dir(&record.path)?;
        } else if !fs::symlink_metadata(&record.path)?.is_dir() {
            // Reject a blocked path before the native session can register
            // a handle. A failed handle would prevent later metadata staging.
            bail!("Invalid torrent directory: {}", record.path.display())
        }
        reject_symlinks(&record.path)?;
        let deferred = record.active && Self::pending_deletion(&self.store.retention, &record.id);
        let transfer = AddTransfer {
            id: &record.id,
            source,
            save_path: record.path.to_str().context("Non-UTF-8 transfer path")?,
            active: record.active && !deferred,
            restore: true,
        };
        self.attach_transfer(transfer, record.held, &[], None)?;
        if deferred {
            self.cleanup_pauses.insert(record.id.clone());
        }
        Ok(())
    }
    fn record(&self, id: &str) -> Result<&Record> {
        self.store
            .records
            .iter()
            .find(|r| r.id == id)
            .ok_or_else(|| anyhow!("Transfer not found"))
    }
    fn set_publisher_name(&mut self, key: &str, name: &str) -> Result<()> {
        let previous = self.store.publisher_names.clone();
        self.store.publisher_names.set(key, name)?;
        if let Err(error) = self.persist_registry() {
            self.store.publisher_names = previous;
            return Err(error);
        }
        self.view.publisher_names = self.store.publisher_names.effective();
        Ok(())
    }

    fn set_image_preferences(
        &mut self,
        update: images::Update,
        subscription: Option<&str>,
        instance: Option<&str>,
        expected: Option<post_settings::ImageSetting>,
    ) -> Result<()> {
        if let images::Update::Post { id, policy } = &update {
            let id = id.to_ascii_lowercase();
            if let Some(token) = subscription {
                self.posts
                    .as_ref()
                    .context("Post service unavailable")?
                    .check_subscription(&id, token)?;
            }
            if instance.is_some() || expected.as_ref().is_some_and(|e| e.owned) {
                let view = self
                    .publication_view
                    .as_ref()
                    .context("Publishing unavailable")?
                    .borrow();
                if !view.error.is_empty() {
                    bail!("{}", view.error);
                }
                if !view.posts.iter().any(|post| {
                    post.id == id
                        && instance
                            .is_none_or(|expected| post.instance.as_deref() == Some(expected))
                }) {
                    return Err(post_settings::Conflict::Subscription.into());
                }
            }
            if let Some(before) = expected {
                before.check(
                    self.store.image_preferences.posts.get(&id).copied(),
                    *policy,
                )?;
            }
        }
        let mut next = self.store.clone();
        next.image_preferences.update(update)?;
        storage::location::commit_registry(&self.dir, &self.store, &next)?;
        self.store = next;
        self.view.image_preferences = self.store.image_preferences.clone();
        Ok(())
    }

    fn configure(
        &mut self,
        mut settings: Settings,
        move_existing: Option<bool>,
        expected: Option<Box<Settings>>,
        move_revision: Option<String>,
    ) -> Result<()> {
        let guarded = expected.is_some();
        if let Some(before) = expected {
            settings = configuration::merge(
                &self.store.settings,
                *before,
                settings,
                move_existing.is_some(),
            )?;
        }
        webtorrent::validate(&mut settings)?;
        // Recheck the plan on the actor before changing any live settings.
        let reviewed = if move_existing == Some(true) && (guarded || move_revision.is_some()) {
            let plan = self.storage_plan(Path::new(&settings.download_dir))?;
            anyhow::ensure!(
                move_revision.as_ref() == Some(&plan.revision),
                "The files to move changed. Review the move again."
            );
            Some(plan)
        } else {
            None
        };
        let prepared = self.gateway.prepare(&settings.dht_gateway)?;
        let previous = self.store.settings.clone();
        self.native.configure_webtorrent(
            &settings.webtorrent_trackers,
            &settings.webtorrent_stun_server,
        )?;
        if let Err(error) = self
            .native
            .configure_bridge(settings.dht_bridge.publication_permission())
        {
            self.native.configure_webtorrent(
                &previous.webtorrent_trackers,
                &previous.webtorrent_stun_server,
            )?;
            self.native
                .configure_bridge(previous.dht_bridge.publication_permission())?;
            return Err(error.into());
        }
        if let Err(error) = self.change_location(settings, move_existing, reviewed) {
            if !self.storage_interrupted {
                self.locks.retain(&self.store);
            }
            self.store.settings = previous;
            self.native.configure_webtorrent(
                &self.store.settings.webtorrent_trackers,
                &self.store.settings.webtorrent_stun_server,
            )?;
            self.native
                .configure_bridge(self.store.settings.dht_bridge.publication_permission())?;
            return Err(error);
        }
        self.gateway.apply(prepared);
        // Keep the accepted form visible even if a different part of refresh fails.
        self.view.settings.clone_from(&self.store.settings);
        Ok(())
    }

    fn sync_organization(&mut self) -> Result<()> {
        let Some(publication) = &self.publication_view else {
            return Ok(());
        };
        let publication = publication.borrow();
        if !publication.error.is_empty() {
            bail!("{}", publication.error);
        }
        if self.posts.as_ref().is_none_or(|h| !h.available()) {
            bail!("Post state unavailable; organization preserved");
        }
        if let Some(host) = self.posts.as_mut() {
            let now = host.now();
            feedtorrent_core::ownership::synchronize(
                &publication,
                &mut host.manager,
                now,
                organization::now_us() / 1000,
            )?;
            host.persist(&self.dir)?;
            if let Some(client) = &self.publication_client {
                let mut revisions = Vec::new();
                for post in &publication.posts {
                    if !host.manager.followed(&post.id) {
                        continue;
                    }
                    if let Some(record) = host
                        .manager
                        .latest_record(&post.id)?
                        .filter(|record| publication.needs_observation(post, record))
                    {
                        revisions.push((post.id.clone(), record));
                    }
                }
                client.observe(revisions);
            }
        }
        let input = feedtorrent_core::migration::organization_inputs(
            self.posts.iter().flat_map(|h| h.manager.subscriptions()),
            &publication,
            organization::now_us(),
        );
        self.organization.sync(&self.dir, input)
    }
    fn publish_view(&mut self, views: &watch::Sender<Snapshot>) {
        if let Err(e) = self.refresh() {
            self.view.warning = format!("Engine: {e:#}");
            // The retained snapshot cannot confirm a subscription change or
            // removal, but the actor's retryable cleanup jobs are still current.
            self.view.cleanup = self.store.retention.jobs.values().cloned().collect();
            if self.view.post_error.is_empty() {
                self.view.post_error.clone_from(&self.view.warning);
            }
        }
        views.send_replace(self.view.clone());
    }
    fn invalidate_transfer_view(&mut self, id: &str) {
        if let Some(stale) = &mut self.stale_transfers {
            stale.insert(id.to_owned());
        }
    }
    fn transfer_view_current(&self, ids: &[String]) -> bool {
        self.stale_transfers
            .as_ref()
            .is_some_and(|stale| stale.is_empty() || ids.iter().all(|id| !stale.contains(id)))
    }
    fn has_new_transfer_view(&self, since: u64, ids: &[String]) -> bool {
        self.refresh_serial != since && self.transfer_view_current(ids)
    }
    fn refresh(&mut self) -> Result<()> {
        // A command can fail to refresh after a successful periodic update
        // that the publication bridge has not seen yet.
        self.stale_transfers = None;
        self.sync_retention()?;
        self.organization_error = self
            .sync_organization()
            .err()
            .map(|e| format!("Post organization: {e:#}"))
            .unwrap_or_default();
        let scopes = self
            .posts
            .as_ref()
            .map(|host| host.manager.replica_scopes())
            .unwrap_or_default();
        self.native.replica_scopes(&scopes)?;
        // A failed deletion can lose its claim when the user pins the
        // transfer again or a post needs it. Reopen only our own detachments.
        let mut changed = false;
        if !self.failures.is_empty() {
            for index in 0..self.store.records.len() {
                let id = &self.store.records[index].id;
                if matches!(self.failures.get(id), Some(TransferFailure::Cleanup))
                    && !Self::pending_deletion(&self.store.retention, id)
                {
                    self.failures.remove(id);
                    self.restore_registered(index);
                    changed = true;
                }
            }
        }
        let native = self.native.snapshot()?;
        let mut warnings = vec![native.warning, self.storage_warning.clone()];
        let mut transfers = Vec::new();
        let by_id: std::collections::BTreeMap<_, _> = native
            .transfers
            .iter()
            .map(|t| (t.id.as_str(), t))
            .collect();
        for record in &mut self.store.records {
            if let Some(t) = by_id.get(record.id.as_str()) {
                if record.active && !t.error.is_empty() {
                    record.active = false;
                    changed = true;
                }
                // Only undo our own startup pause. Resume the handle without
                // granting Download once or changing an explicit Pause.
                if self.cleanup_pauses.contains(&record.id)
                    && (!record.active
                        || !Self::pending_deletion(&self.store.retention, &record.id))
                {
                    self.cleanup_pauses.remove(&record.id);
                    if record.active {
                        if let Err(error) = self.native.resume(&record.id) {
                            warnings.push(format!("Cannot resume {}: {error:#}", record.id));
                            record.active = false;
                            changed = true;
                        }
                    }
                }
                // Completed is an enabled transfer with no network activity.
                // Quiesce libtorrent without changing the application's pause state.
                if record.active
                    && !record.held
                    && !record.seed
                    && t.finished
                    && t.state == "Seeding"
                {
                    self.native.pause(&record.id)?;
                }
            }
        }
        if changed {
            self.persist()?;
        }
        for r in &self.store.records {
            if let Some(n) = by_id.get(r.id.as_str()) {
                let files = n
                    .files
                    .iter()
                    .map(|f| TorrentFile {
                        name: f.name.clone(),
                        length: f.length,
                        verified: f.verified,
                        ready: f.verified == f.length
                            && n.state != "Checking"
                            && n.state != "Error",
                    })
                    .collect();
                let post_error = if r.held {
                    self.posts
                        .as_ref()
                        .and_then(|h| h.manager.validation_error(&r.id))
                        .unwrap_or("")
                } else {
                    ""
                };
                transfers.push(Transfer {
                    is_private: self.native.is_private(&r.id),
                    id: r.id.clone(),
                    name: if n.name.is_empty() {
                        r.id.clone()
                    } else {
                        n.name.clone()
                    },
                    state: if !post_error.is_empty() {
                        "Error".into()
                    } else if r.held
                        && r.active
                        && n.error.is_empty()
                        && !n.files.is_empty()
                        && n.state != "Checking"
                    {
                        self.posts
                            .as_ref()
                            .map_or("Checking", |host| {
                                host.manager.download_authorization(&r.id).waiting_state()
                            })
                            .into()
                    } else if !r.active && n.error.is_empty() {
                        "Paused".into()
                    } else if r.active
                        && !r.seed
                        && n.finished
                        && n.state != "Checking"
                        && n.error.is_empty()
                    {
                        "Completed".into()
                    } else {
                        n.state.clone()
                    },
                    error: if post_error.is_empty() {
                        n.error.clone()
                    } else {
                        post_error.into()
                    },
                    warning: n.warning.clone(),
                    active: r.active,
                    verification_pending: !r.active
                        || matches!(n.state.as_str(), "Checking" | "Paused" | "Error"),
                    verified: n.verified,
                    total: n.total,
                    progress: if n.total > 0 {
                        n.verified as f64 / n.total as f64
                    } else if n.finished {
                        1.0
                    } else {
                        0.0
                    },
                    down: n.down,
                    up: n.up,
                    peers: n.peers,
                    files,
                    save_path: platform_fs::display_path(&r.path).display().to_string(),
                    held: r.held,
                    can_resume: self.can_resume_metadata(r, !n.files.is_empty()),
                    approval_size: if r.held {
                        self.posts
                            .as_ref()
                            .and_then(|h| h.manager.approval_size(&r.id))
                    } else {
                        None
                    },
                    kind: r.kind.clone(),
                    post: r.post.clone(),
                    pinned: false,
                    protected_by: Vec::new(),
                    used_by: Vec::new(),
                });
            } else {
                transfers.push(Transfer {
                    id: r.id.clone(),
                    name: r.id.clone(),
                    state: "Error".into(),
                    error: match self.failures.get(&r.id) {
                        Some(TransferFailure::Cleanup) => "Cleanup pending".into(),
                        Some(TransferFailure::Message(message)) => message.clone(),
                        None => "Transfer unavailable".into(),
                    },
                    save_path: platform_fs::display_path(&r.path).display().to_string(),
                    held: r.held,
                    can_resume: r.held && self.failures.contains_key(&r.id),
                    kind: r.kind.clone(),
                    post: r.post.clone(),
                    pinned: false,
                    protected_by: Vec::new(),
                    used_by: Vec::new(),
                    ..Default::default()
                });
            }
        }
        for transfer in &mut transfers {
            self.store.retention.decorate(transfer);
        }
        let posts = self
            .posts
            .as_ref()
            .map(|h| h.manager.views())
            .unwrap_or_default();
        let subscriptions = self
            .posts
            .as_ref()
            .map(|host| {
                posts
                    .iter()
                    .filter_map(|post| {
                        host.subscription(&post.id)
                            .map(|key| (post.id.clone(), key))
                    })
                    .collect()
            })
            .unwrap_or_default();
        self.view = Snapshot {
            storage_progress: String::new(),
            initial_post: self.view.initial_post.clone(),
            application_version: env!("CARGO_PKG_VERSION"),
            capabilities: feedtorrent_core::capabilities::Capabilities::native(),
            dht_gateway: self.gateway.view.clone(),
            engine: "libtorrent-rasterbar 2.1.2",
            transfers,
            library_posts: vec![],
            settings: self.store.settings.clone(),
            image_preferences: self.store.image_preferences.clone(),
            publisher_names: self.store.publisher_names.effective(),
            dht_nodes: native.dht_nodes,
            listen_port: native.listen_port,
            warning: warnings
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("; "),
            publishing: self
                .publication_view
                .as_ref()
                .map(|v| v.borrow().clone())
                .unwrap_or_default(),
            ready: true,
            editable_posts: vec![],
            subscriptions,
            posts,
            organization: self.organization.view(self.organization_error.clone()),
            cleanup: self.store.retention.jobs.values().cloned().collect(),
            post_time_ms: self.posts.as_ref().map_or(0, |h| h.now()),
            news_unread: self.posts.as_ref().map_or(0, |h| h.manager.news_unread()),
            news_revision: self
                .posts
                .as_ref()
                .map_or_else(String::new, |h| h.manager.news_revision()),
            post_error: self
                .posts
                .as_ref()
                .map(|h| h.error.clone())
                .unwrap_or_default(),
        };
        self.view.editable_posts =
            feedtorrent_core::ownership::editable(&self.view.publishing, &self.view.posts);
        for post in &mut self.view.publishing.posts {
            if let Some(progress) = &mut post.restoration {
                let ids = self.view.publishing.recovery_ids.get(&post.id);
                for transfer in self
                    .view
                    .transfers
                    .iter()
                    .filter(|t| ids.is_some_and(|ids| ids.contains(&t.id)))
                {
                    progress.verified = progress.verified.saturating_add(transfer.verified);
                    progress.total = progress.total.saturating_add(transfer.total);
                }
            }
        }
        self.view.library_posts = library::project(&self.view);
        self.refresh_serial = self.refresh_serial.wrapping_add(1);
        self.stale_transfers = Some(Default::default());
        Ok(())
    }
    fn checkpoint(&mut self) -> Result<()> {
        use feedtorrent_bep::TorrentMetadataBackend;
        for record in &self.store.records {
            if record.magnet && !self.failures.contains_key(&record.id) {
                let info = storage::sidecar(record, "info")?;
                if !info.exists() {
                    if let Ok(Some(bytes)) = self.native.info_bytes(&record.id) {
                        atomic(&info, &bytes)?;
                    }
                }
            }
        }
        self.persist()?;
        let posts = self.persist_posts();
        self.native.checkpoint()?;
        posts?;
        Ok(())
    }
}
fn api_error(status: StatusCode, message: impl ToString) -> Response {
    (
        status,
        Json(serde_json::json!({"error":message.to_string()})),
    )
        .into_response()
}
async fn guard(State(app): State<Arc<App>>, request: Request<Body>, next: Next) -> Response {
    let h = request.headers();
    if h.get(header::HOST).and_then(|v| v.to_str().ok()) != Some(app.host.as_str()) {
        return api_error(StatusCode::FORBIDDEN, "Invalid Host");
    }
    if h.get(header::ORIGIN)
        .is_some_and(|v| v.to_str().ok() != Some(app.origin.as_str()))
    {
        return api_error(StatusCode::FORBIDDEN, "Invalid Origin");
    }
    let api = request.uri().path().starts_with("/api/");
    if api {
        let expected = format!("{}={}", app.session_cookie, app.token);
        let cookie = h
            .get(header::COOKIE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if !cookie.split(';').any(|s| s.trim() == expected) {
            return api_error(
                StatusCode::UNAUTHORIZED,
                "Open FeedTorrent in this browser first",
            );
        }
        if request.method() != axum::http::Method::GET
            && h.get(header::ORIGIN).and_then(|v| v.to_str().ok()) != Some(app.origin.as_str())
        {
            return api_error(StatusCode::FORBIDDEN, "Origin required");
        }
    }
    let path = request.uri().path();
    let tracked = api
        && path != "/api/updates"
        && (request.method() != axum::http::Method::GET || path == "/api/publishing/backup");
    let lease = if tracked {
        match app.updates.gate.acquire() {
            Some(lease) => Some(lease),
            None => {
                return api_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FeedTorrent is restarting for an application update",
                )
            }
        }
    } else {
        None
    };
    let mut response = next.run(request).await;
    if let Some(lease) = lease {
        response = response.map(|body| updates::gate::body(body, lease));
    }
    response
        .headers_mut()
        .insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
}
async fn index(State(app): State<Arc<App>>) -> Response {
    let mut response = (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        include_str!("../../ui/dist/index.html"),
    )
        .into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        format!(
            "{}={}; HttpOnly; SameSite=Strict; Path=/",
            app.session_cookie, app.token
        )
        .parse()
        .unwrap(),
    );
    response.headers_mut().insert(header::CONTENT_SECURITY_POLICY,"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob: data: http: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'".parse().unwrap());
    response
}
#[derive(Serialize)]
struct Observed<T> {
    snapshot_epoch: &'static str,
    snapshot_serial: u64,
    #[serde(flatten)]
    value: T,
}

fn snapshot_epoch() -> &'static str {
    static EPOCH: std::sync::LazyLock<String> =
        std::sync::LazyLock::new(|| format!("{}-{}", std::process::id(), organization::now_us()));
    &EPOCH
}

// A reconnect can still deliver a notification observed before a deletion.
// Only a process restart resets the counter. Hold the watch borrow until
// the read has been ordered alongside the other transport and deletion replies.
fn observe<T: Clone>(value: &T) -> Observed<T> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(1);
    Observed {
        snapshot_epoch: snapshot_epoch(),
        snapshot_serial: NEXT.fetch_add(1, Ordering::Relaxed),
        value: value.clone(),
    }
}

async fn snapshot(State(app): State<Arc<App>>) -> Json<Observed<Snapshot>> {
    Json(observe(&*app.view.borrow()))
}
async fn events(State(app): State<Arc<App>>) -> impl IntoResponse {
    let mut rx = app.view.clone();
    let mut update = app.updates.view.clone();
    let stream = async_stream::stream! {
        let initial = observe(&*rx.borrow_and_update());
        yield Ok::<_,Infallible>(Event::default().event("snapshot").json_data(initial).unwrap());
        let initial = { update.borrow_and_update().clone() };
        yield Ok(Event::default().event("application_update").json_data(initial).unwrap());
        loop {
            tokio::select! {
                changed=rx.changed()=>{
                    if changed.is_err(){break;}
                    let value=observe(&*rx.borrow_and_update());
                    yield Ok(Event::default().event("snapshot").json_data(value).unwrap());
                },
                changed=update.changed()=>{
                    if changed.is_err(){break;}
                    let value={update.borrow_and_update().clone()};
                    yield Ok(Event::default().event("application_update").json_data(value).unwrap());
                }
            }
        }
    };
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(10)))
}
// A client can disconnect after the first actor has committed. Keep
// serialization and the update lease through the last actor's acknowledgement.
async fn finish_locked<T: Send + 'static>(
    updates: &Arc<updates::gate::Gate>,
    guard: tokio::sync::OwnedMutexGuard<()>,
    work: impl std::future::Future<Output = T> + Send + 'static,
) -> Result<T> {
    let lease = updates.acquire().context("Application is restarting")?;
    Ok(tokio::spawn(async move {
        let _hold = (lease, guard);
        work.await
    })
    .await?)
}

async fn engine_call(
    app: &App,
    command: Command,
) -> std::result::Result<serde_json::Value, String> {
    app.jobs.call(command).await
}
async fn command(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    payload: std::result::Result<Json<Command>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_none_or(|v| !v.starts_with("application/json"))
    {
        return api_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Expected application/json",
        );
    }
    let command = match payload {
        Ok(Json(c)) => c,
        Err(e) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                format!(
                    "Reload FeedTorrent to update this client: {}",
                    e.body_text()
                ),
            )
        }
    };
    if let Command::InspectSource { uri } = &command {
        if let Ok(key) = feedtorrent_bep::bep46::parse_magnet(uri) {
            return Json(serde_json::json!({"ok":true,"kind":"post","magnet":feedtorrent_bep::bep46::format_magnet(&key),"id":feedtorrent_posts::hex(&key.target())})).into_response();
        }
    }
    if matches!(command, Command::RecoverProfile) {
        return match app.publishing.recover_profile().await {
            Ok(value) => Json(value).into_response(),
            Err(error) => api_error(StatusCode::BAD_REQUEST, error),
        };
    }
    if let Command::PreparePostEdit { instance, .. } = &command {
        let instance = instance.clone();
        return match engine_call(&app, command).await {
            Ok(source) => match serde_json::from_value::<publishing::Command>(
                serde_json::json!({"action":"prepare_edit","magnet":source["magnet"],"title":source["title"],"record":source["record"]}),
            ) {
                Ok(command) => match app.publishing.call_for(command, instance).await {
                    Ok(value) => Json(value).into_response(),
                    Err(error) => api_error(StatusCode::BAD_REQUEST, error),
                },
                Err(error) => api_error(StatusCode::BAD_REQUEST, error),
            },
            Err(error) => api_error(StatusCode::BAD_REQUEST, error),
        };
    }
    if matches!(command, Command::FollowPost { .. }) {
        // The publishing worker shares the last navigation slot with the engine.
        // Hold the turn through the engine's reply, even after a disconnect.
        let guard = app.publishing.admission.clone().lock_owned().await;
        return finish_locked(
            &app.updates.gate,
            guard,
            execute_command(app.clone(), command),
        )
        .await
        .unwrap_or_else(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, e));
    }
    match removals::Request::try_from(command) {
        Ok(request) => {
            let guard = app.removals.lock().await;
            let work = app.clone();
            finish_locked(&app.updates.gate, guard, async move {
                match work.removals.execute(request).await {
                    Ok(removals::Outcome::Complete(value)) => Json(observe(&value)).into_response(),
                    Ok(removals::Outcome::RetryCleanup { id }) => {
                        execute_command(work, Command::RetryCleanup { id }).await
                    }
                    Err(error) => api_error(StatusCode::BAD_REQUEST, error),
                }
            })
            .await
            .unwrap_or_else(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, e))
        }
        Err(command) => execute_command(app, command).await,
    }
}

async fn execute_command(app: Arc<App>, command: Command) -> Response {
    let _storage = if matches!(
        &command,
        Command::Configure {
            move_existing: Some(true),
            ..
        } | Command::StorageDelete { .. }
            | Command::StorageRecover { .. }
    ) {
        let guard = app.creation.gate.lock().await;
        if !app.creation.idle() || !app.imports.idle() || !app.updates.sensitive() {
            return api_error(
                StatusCode::CONFLICT,
                "Wait for creation, imports and updates to finish",
            );
        }
        Some(guard)
    } else {
        None
    };
    let include_settings = matches!(
        &command,
        Command::Configure {
            include_settings: true,
            ..
        } | Command::SetImagePreferences {
            include_settings: true,
            ..
        }
    );
    let read_body = matches!(&command, Command::ReadCatalogBody { .. });
    let read_content = matches!(&command, Command::ReadContent { .. });
    let (tx, rx) = oneshot::channel();
    if app
        .jobs
        .try_send(Job {
            command,
            reply: tx,
            verified: None,
        })
        .is_err()
    {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Engine busy or stopped; retry shortly",
        );
    }
    match rx.await {
        Ok(Ok(mut result)) => {
            if include_settings {
                // Other windows can write before this reply is delivered. Use the same
                // observation order as GET and SSE without requiring another full read.
                let view = app.view.borrow();
                result["settings"] = serde_json::json!(&view.settings);
                result["automatic"] = serde_json::json!(view.image_preferences.automatic);
                return Json(observe(&result)).into_response();
            }
            if read_content {
                let path = result
                    .as_object_mut()
                    .and_then(|v| v.remove("body_path"))
                    .and_then(|v| v.as_str().map(PathBuf::from));
                if let Some(path) = path {
                    match app.publishing.read_body(path).await {
                        Ok(body) => result["body"] = body["body"].clone(),
                        Err(error) => {
                            result["body_state"] = serde_json::json!("error");
                            result["body_error"] = serde_json::json!(error);
                        }
                    }
                }
                return Json(result).into_response();
            }
            if read_body {
                let Some(path) = result.get("path").and_then(|p| p.as_str()) else {
                    return Json(serde_json::json!({"body":null})).into_response();
                };
                return match app.publishing.read_body(PathBuf::from(path)).await {
                    Ok(v) => Json(v).into_response(),
                    Err(e) => api_error(StatusCode::BAD_REQUEST, e),
                };
            }
            Json(result).into_response()
        }
        Ok(Err(e)) => {
            if let Some(conflict) = e.downcast_ref::<post_settings::Conflict>() {
                let status = if matches!(conflict, post_settings::Conflict::Subscription) {
                    StatusCode::BAD_REQUEST
                } else {
                    StatusCode::CONFLICT
                };
                (status,Json(serde_json::json!({"error":conflict.to_string(),"settings_conflict":conflict}))).into_response()
            } else if let Some(conflict) = e.downcast_ref::<configuration::Conflict>() {
                conflict.response()
            } else {
                api_error(StatusCode::BAD_REQUEST, format!("{e:#}"))
            }
        }
        Err(_) => api_error(StatusCode::SERVICE_UNAVAILABLE, "Engine stopped"),
    }
}
async fn asset(axum::extract::Path(name): axum::extract::Path<String>) -> Response {
    let (content_type, bytes): (&str, &[u8]) = match name.as_str() {
        "peers.js" => ("text/javascript", include_bytes!("../../ui/dist/peers.js")),
        "draft.js" => ("text/javascript", include_bytes!("../../ui/dist/draft.js")),
        "draft-tracker.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/draft-tracker.js"),
        ),
        "creation.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/creation.js"),
        ),
        "actions.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/actions.js"),
        ),
        "file-imports.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/file-imports.js"),
        ),
        "settings.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../ui/dist/settings.js"),
        ),
        "storage.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/storage.js"),
        ),
        "updates.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../ui/dist/updates.js"),
        ),
        "capabilities.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/capabilities.js"),
        ),
        "initial-post.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/initial-post.js"),
        ),
        "services.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/services.js"),
        ),
        "source-preview.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/source-preview.js"),
        ),
        "magnet-url.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/magnet-url.js"),
        ),
        "main.js" => ("text/javascript", include_bytes!("../../ui/dist/main.js")),
        "publisher.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/publisher.js"),
        ),
        "publishing.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/publishing.js"),
        ),
        "images.js" => ("text/javascript", include_bytes!("../../ui/dist/images.js")),
        "markdown.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/markdown.js"),
        ),
        "organization.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/organization.js"),
        ),
        "posts.js" => ("text/javascript", include_bytes!("../../ui/dist/posts.js")),
        "post-read.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/post-read.js"),
        ),
        "post-version.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/post-version.js"),
        ),
        "news.js" => ("text/javascript", include_bytes!("../../ui/dist/news.js")),
        "library.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/library.js"),
        ),
        "content.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/content.js"),
        ),
        "reader.js" => ("text/javascript", include_bytes!("../../ui/dist/reader.js")),
        "reader-settings.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/reader-settings.js"),
        ),
        "types.js" => ("text/javascript", include_bytes!("../../ui/dist/types.js")),
        "app.css" => ("text/css", include_bytes!("../../ui/dist/app.css")),
        "basecoat.css" => ("text/css", include_bytes!("../../ui/dist/basecoat.css")),
        "basecoat-runtime.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/basecoat-runtime.js"),
        ),
        "basecoat-tabs.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/basecoat-tabs.js"),
        ),
        "basecoat-dropdown-menu.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/basecoat-dropdown-menu.js"),
        ),
        "basecoat-sidebar.js" => (
            "text/javascript",
            include_bytes!("../../ui/dist/basecoat-sidebar.js"),
        ),
        "theme.js" => ("text/javascript", include_bytes!("../../ui/dist/theme.js")),
        "lucide.js" => ("text/javascript", include_bytes!("../../ui/dist/lucide.js")),
        "BASECOAT-LICENSE.md" => (
            "text/plain",
            include_bytes!("../../ui/vendor/BASECOAT-LICENSE.md"),
        ),
        "LUCIDE-LICENSE" => (
            "text/plain",
            include_bytes!("../../ui/vendor/LUCIDE-LICENSE"),
        ),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    ([(header::CONTENT_TYPE, content_type)], bytes).into_response()
}
#[cfg(windows)]
fn main() -> std::process::ExitCode {
    let result = updates::run_helper().and_then(|handled| {
        if handled {
            return Ok(());
        }
        desktop::init_console();
        run()
    });
    if let Err(error) = result {
        desktop::report_error(&format!("{error:#}"));
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}

#[cfg(not(windows))]
fn main() -> Result<()> {
    run()
}

fn default_profile() -> Result<PathBuf> {
    #[cfg(windows)]
    let base = std::env::current_exe()?
        .parent()
        .context("Missing executable folder")?
        .to_owned();
    #[cfg(not(windows))]
    let base = std::env::current_dir()?;
    Ok(base.join("user"))
}

#[tokio::main]
async fn run() -> Result<()> {
    let args = Args::parse();
    let no_open = args.no_open;
    let update_isolated = args.isolated;
    let preview_bootstrap = args.dht_bootstrap.clone().unwrap_or_default();
    let http_ports = local_http::ports(args.http_port, args.isolated)?;
    resources::prepare()?;
    #[cfg(not(windows))]
    let home = PathBuf::from(std::env::var_os("HOME").context("HOME is unset")?);
    let profile = match &args.data_dir {
        Some(path) => path.clone(),
        None => default_profile()?,
    };
    #[cfg(windows)]
    {
        platform_fs::validate_path(&profile)?;
        platform_fs::private_dir_all(&profile)?;
    }
    let dir = ensure_directory(&profile)?;
    // Only the legacy reader needs the former Downloads/FeedTorrent default.
    #[cfg(windows)]
    let home = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| dir.clone());
    #[cfg(windows)]
    updates::guard_profile(&dir)?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("instance.lock"))?;
    lock.try_lock()
        .context("FeedTorrent is already running with this data directory")?;
    #[cfg(windows)]
    updates::profile_ready()?;
    let (mut store, locks) = migration::open(&dir, &args, &home)?;
    if let Some(port) = args.peer_port {
        store.settings.peer_port = port;
    }
    let listener = local_http::bind(&http_ports).await?;
    let address = listener.local_addr()?;
    let origin = format!("http://{address}");
    let first = Snapshot {
        storage_progress: String::new(),
        initial_post: None,
        application_version: env!("CARGO_PKG_VERSION"),
        capabilities: feedtorrent_core::capabilities::Capabilities::native(),
        dht_gateway: dht_gateway::View::default(),
        engine: "libtorrent-rasterbar 2.1.2",
        transfers: vec![],
        library_posts: vec![],
        settings: store.settings.clone(),
        image_preferences: store.image_preferences.clone(),
        publisher_names: store.publisher_names.effective(),
        dht_nodes: 0,
        listen_port: 0,
        warning: String::new(),
        ready: false,
        posts: vec![],
        subscriptions: BTreeMap::new(),
        editable_posts: vec![],
        post_error: String::new(),
        post_time_ms: 0,
        news_unread: 0,
        news_revision: String::new(),
        publishing: publishing::View::default(),
        organization: organization::View::default(),
        cleanup: vec![],
    };
    for root in storage::roots(&store) {
        if root.is_dir() {
            creation::cleanup_staging(&root, &dir)?;
        }
    }
    let creation = creation::Service::new(&dir)?;
    let (publication_tx, publication_rx) = mpsc::sync_channel(16);
    let (publishing, publishing_thread) =
        publishing::start(&dir, publication_tx, &store.retention)?;
    let publication_view = publishing.view.clone();
    let publication_client = publishing.clone();
    let (views, view) = watch::channel(first);
    let (queue, receiver) = mpsc::sync_channel::<Job>(JOB_CAPACITY);
    let (wake, ready) = mpsc::sync_channel(1);
    let jobs = EngineJobs {
        queue,
        wake: wake.clone(),
    };
    let (init_tx, init_rx) = oneshot::channel();
    let (stop, stopping) = mpsc::channel();
    let gateway = dht_gateway::Gateway::new(tokio::runtime::Handle::current());
    let post_read = Arc::new(post_read::Service::new(&dir)?);
    let engine_post_read = post_read.clone();
    let closing = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let engine_closing = closing.clone();
    let thread = std::thread::spawn(move || -> Result<()> {
        let claims = posts::RecoveryClaims::from_view(&publication_view.borrow());
        let mut engine =
            match Engine::new(&args, dir, store, locks, gateway, claims).and_then(|mut engine| {
                engine.updates = Some(views.clone());
                engine.native.set_bridge_wake(wake)?;
                engine.post_read = Some(engine_post_read);
                engine.publication_native = Some(publishing::Bridge::new(publication_rx));
                engine.publication_view = Some(publication_view);
                engine.publication_client = Some(publication_client);
                engine.restore_author()?;
                engine.refresh()?;
                Ok(engine)
            }) {
                Ok(e) => e,
                Err(e) => {
                    let _ = init_tx.send(Err(format!("{e:#}")));
                    return Err(e);
                }
            };
        views.send_replace(engine.view.clone());
        let _ = init_tx.send(Ok(()));
        let mut checkpoint = Instant::now();
        let mut refresh = Instant::now();
        let interval = Duration::from_millis(200);
        let mut tick = Instant::now();
        let mut checks = storage::orphans::Requests::default();
        loop {
            if stopping.try_recv().is_ok() {
                break;
            }
            let closing = engine_closing.load(std::sync::atomic::Ordering::Acquire);
            let job = if let Some(job) = checks.ready(closing) {
                Ok(job)
            } else {
                match receiver.try_recv() {
                    Err(mpsc::TryRecvError::Empty) => {
                        let _ = ready.recv_timeout(interval.saturating_sub(tick.elapsed()));
                        receiver.try_recv()
                    }
                    next => next,
                }
            };
            if engine.storage_interrupted {
                // A partially moved payload belongs to the durable relocation
                // journal. No further callbacks may write the old registry.
                match job {
                    Ok(job) => {
                        let _ = job.reply.send(Err(anyhow!(engine.storage_warning.clone())));
                    }
                    Err(mpsc::TryRecvError::Disconnected) => break,
                    Err(mpsc::TryRecvError::Empty) => (),
                }
                tick = Instant::now();
                continue;
            }
            match job {
                Ok(job) => {
                    let _ = ready.try_recv();
                    if let Some(job) = checks.prepare(&mut engine, job, closing) {
                        let (update, result) = engine.dispatch(job.command, job.verified.as_ref());
                        if engine.storage_interrupted {
                            engine.publication_native = None;
                            engine.view.storage_progress.clear();
                            engine.view.warning = engine.storage_warning.clone();
                            views.send_replace(engine.view.clone());
                            let _ = job.reply.send(result);
                            continue;
                        }
                        if update == SnapshotUpdate::Refresh {
                            engine.publish_view(&views);
                        }
                        let _ = job.reply.send(result);
                    }
                }
                Err(mpsc::TryRecvError::Disconnected) => break,
                Err(mpsc::TryRecvError::Empty) if tick.elapsed() < interval => {
                    // Early bridge work must not postpone or multiply maintenance.
                    engine.bridge_tick();
                    continue;
                }
                Err(mpsc::TryRecvError::Empty) => {}
            }
            if let Some(mut bridge) = engine.publication_native.take() {
                bridge.tick(&mut engine);
                engine.publication_native = Some(bridge);
            }
            engine.post_tick();
            engine.gateway.tick(&mut engine.native);
            engine.cleanup_tick();
            if refresh.elapsed() >= Duration::from_secs(1) {
                engine.publish_view(&views);
                refresh = Instant::now();
            }
            if checkpoint.elapsed() >= Duration::from_secs(30) {
                if let Err(e) = engine.checkpoint() {
                    engine.view.warning = format!("Persistence: {e:#}");
                    views.send_replace(engine.view.clone());
                }
                checkpoint = Instant::now();
            }
            tick = Instant::now();
        }
        drop(checks);
        engine.cleanup_check = None;
        engine.gateway.stop();
        if !engine.storage_interrupted {
            engine.persist()?;
        }
        let post_result = engine.persist_posts();
        if let Some(host) = &mut engine.posts {
            host.close();
        }
        engine.native.shutdown()?;
        post_result?;
        Ok(())
    });
    init_rx.await?.map_err(anyhow::Error::msg)?;
    let mut token = [0_u8; 32];
    getrandom::fill(&mut token).map_err(|e| anyhow!("Cannot create session token: {e}"))?;
    let token = token.iter().map(|b| format!("{b:02x}")).collect();
    let updates = updates::Service::new(creation.directory(), update_isolated, address.port())?;
    let mut restarting = updates.restart();
    let app = Arc::new(App {
        removals: Arc::new(removals::Service::new(
            jobs.clone(),
            publishing.clone(),
            view.clone(),
        )),
        source_preview: source_preview::Service::new(
            update_isolated,
            preview_bootstrap,
            closing.clone(),
        ),
        post_read,
        updates: updates.clone(),
        imports: file_imports::Service::new(creation.directory())?,
        creation: creation.clone(),
        publishing: publishing.clone(),
        jobs,
        view,
        origin: origin.clone(),
        host: address.to_string(),
        session_cookie: format!("ft_session_{}", address.port()),
        token,
    });
    let imports_owner = Arc::downgrade(&app);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            let Some(app) = imports_owner.upgrade() else {
                break;
            };
            if let Err(error) = app.imports.cleanup(&app).await {
                eprintln!("Import cleanup: {error:#}");
            }
        }
    });
    let recovery = app.clone();
    let pending = recovery.view.borrow().cleanup.clone();
    tokio::spawn(async move {
        recovery.removals.recover(pending).await;
    });
    let removals = app.removals.clone();
    let router = Router::new()
        .route("/", get(index))
        .route("/{name}", get(asset))
        .route("/api/updates", get(updates::view).post(updates::command))
        .route("/api/snapshot", get(snapshot))
        .route("/api/image", get(images::resource))
        .route("/api/events", get(events))
        .route("/api/source-preview", post(source_preview::resolve))
        .route("/api/post-read", post(post_read::execute))
        .route("/api/post-read/{id}", get(post_read::asset))
        .route("/api/post-read/progress/{token}", get(post_read::progress))
        .route(
            "/api/source-preview/{token}",
            axum::routing::delete(source_preview::cancel),
        )
        .route(
            "/api/commands",
            post(command).layer(DefaultBodyLimit::max(32 * 1024 * 1024 + 1024)),
        )
        .route(
            "/api/creation",
            post(creation::command).layer(DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .route("/api/file-imports", post(file_imports::start))
        .route(
            "/api/file-imports/{id}/{index}",
            axum::routing::put(file_imports::upload).layer(DefaultBodyLimit::disable()),
        )
        .route("/api/file-imports/{id}/commit", post(file_imports::commit))
        .route(
            "/api/file-imports/{id}",
            axum::routing::delete(file_imports::cancel),
        )
        .route("/api/torrent", get(creation::torrent_file))
        .route(
            "/api/publishing",
            post(publishing::http::command).layer(DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .route("/api/publishing/backup", get(publishing::http::export))
        .route(
            "/api/publishing/import",
            post(publishing::http::import).layer(DefaultBodyLimit::disable()),
        )
        .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(app.clone(), guard))
        .with_state(app);
    updates.start(update_isolated);
    let url = format!("{origin}/");
    #[cfg(windows)]
    let mut session = desktop::start(&url, update_isolated, no_open)?;
    println!("FeedTorrent {url}");
    if !no_open {
        if let Err(error) = desktop::open_browser(&url) {
            #[cfg(windows)]
            desktop::report_error(&format!("{error:#}\n{url}"));
            #[cfg(not(windows))]
            eprintln!("{error:#}");
        }
    }
    let update_restart = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let restart_reason = update_restart.clone();
    let closing_updates = updates.clone();
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            #[cfg(unix)]
            {
                let mut terminate =
                    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                        .expect("signal handler");
                let restart = tokio::select! {_=tokio::signal::ctrl_c()=>false,_=terminate.recv()=>false,_=restarting.changed()=>true};
                restart_reason.store(restart,std::sync::atomic::Ordering::SeqCst);
            }
            #[cfg(windows)]
            {
                let restart = tokio::select! {
                    Ok(()) = tokio::signal::ctrl_c() => false,
                    _ = session.quit() => false,
                    result = restarting.changed() => result.is_ok() && *restarting.borrow(),
                };
                restart_reason.store(restart, std::sync::atomic::Ordering::SeqCst);
            }
            closing.store(true, std::sync::atomic::Ordering::Release);
            closing_updates.shutdown();
            // Disconnected clients can still have an accepted write in flight.
            let _removals = removals.lock().await;
            let _drafts = creation.gate.lock().await;
            creation.close().await;
            let _ = stop.send(());
        })
        .await?;
    updates.shutdown();
    publishing.stop();
    thread
        .join()
        .map_err(|_| anyhow!("Engine thread panicked"))??;
    publishing_thread
        .join()
        .map_err(|_| anyhow!("Publishing worker panicked"))?;
    #[cfg(not(windows))]
    drop(lock);
    if let Some(prepared) = updates.take_prepared() {
        if update_restart.load(std::sync::atomic::Ordering::SeqCst) {
            prepared.apply_and_exec()?;
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn accepted_deletions_wait_for_their_last_command_without_replaying_it() {
        use std::{
            future::Future,
            task::{Context, Waker},
        };
        for command in [
            Command::AbortPostDelete { job: 17 },
            Command::FinishPostDelete { job: 17 },
            Command::FailCleanup {
                job: 17,
                error: "busy".into(),
            },
        ] {
            let (queue, requests) = mpsc::sync_channel(1);
            let (wake, ready) = mpsc::sync_channel(1);
            queue
                .send(Job {
                    command: Command::TakeInitialPost,
                    verified: None,
                    reply: oneshot::channel().0,
                })
                .unwrap();
            let engine = EngineJobs { queue, wake };
            let begin = Command::BeginPostDelete {
                target: lifecycle::Target::Post {
                    post_kind: "own".into(),
                    id: "a".repeat(40),
                },
                instance: None,
                subscription: None,
                revision: "1".into(),
            };
            let mut cx = Context::from_waker(Waker::noop());
            assert!(matches!(
                Box::pin(engine.call(begin)).as_mut().poll(&mut cx),
                std::task::Poll::Ready(Err(_))
            ));
            let expected = std::mem::discriminant(&command);
            let mut finish = Box::pin(engine.call(command));
            assert!(finish.as_mut().poll(&mut cx).is_pending());
            assert!(matches!(
                requests.try_recv().unwrap().command,
                Command::TakeInitialPost
            ));
            let actor = std::thread::spawn(move || {
                ready.recv_timeout(Duration::from_secs(5)).unwrap();
                let next = requests.try_recv().unwrap();
                assert_eq!(std::mem::discriminant(&next.command), expected);
                next.reply
                    .send(Err(anyhow::anyhow!("terminal failure")))
                    .unwrap();
                requests
            });
            assert_eq!(finish.await.unwrap_err(), "terminal failure");
            let requests = actor.join().unwrap();
            assert!(requests.try_recv().is_err());
            drop(requests);
            assert!(engine
                .call(Command::AbortPostDelete { job: 18 })
                .await
                .is_err());
        }
    }

    #[tokio::test]
    async fn disconnect_does_not_release_a_write_or_let_an_update_overtake_it() {
        let gate = Arc::new(updates::gate::Gate::default());
        let serial = Arc::new(tokio::sync::Mutex::new(()));
        let guard = serial.clone().lock_owned().await;
        let (entered, start) = oneshot::channel();
        let (finish, release) = oneshot::channel();
        let updates = gate.clone();
        let request = tokio::spawn(async move {
            finish_locked(&updates, guard, async move {
                entered.send(()).unwrap();
                release.await.unwrap();
            })
            .await
            .unwrap()
        });
        start.await.unwrap();
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        gate.waiting(true);
        assert!(serial.try_lock().is_err());
        assert!(!gate.begin_apply());
        finish.send(()).unwrap();
        let _done = serial.lock().await;
        assert!(gate.begin_apply());
    }

    #[test]
    fn default_and_one_time_registry_migration() {
        let home = Path::new("/fixture-home");
        let mut store = default_store();
        assert_eq!(store.version, 5);
        assert_eq!(store.settings.download_dir, "torrents");
        assert!(store.settings.seed_by_default);
        let legacy: Settings =
            serde_json::from_str(r#"{"download_dir":"downloads","peer_port":6881}"#).unwrap();
        assert!(legacy.seed_by_default);
        store.version = 1;
        store.settings.download_dir = home.join("Downloads/FeedTorrent").display().to_string();
        store.records.push(Record {
            id: "1".repeat(40),
            magnet: true,
            path: PathBuf::from("/existing/payload"),
            active: false,
            seed: true,
            held: false,
            kind: String::new(),
            post: None,
        });
        migrate_store(&mut store, home).unwrap();
        assert_eq!(store.settings.download_dir, "user/downloads");
        assert_eq!(store.records[0].path, Path::new("/existing/payload"));
        store.settings.download_dir = home.join("Downloads/FeedTorrent").display().to_string();
        migrate_store(&mut store, home).unwrap();
        assert!(store
            .settings
            .download_dir
            .ends_with("Downloads/FeedTorrent"));
        store.version = 1;
        store.settings.download_dir = "/custom".into();
        migrate_store(&mut store, home).unwrap();
        assert_eq!(store.settings.download_dir, "/custom");
        store.version = 99;
        assert!(migrate_store(&mut store, home).is_err());
    }
    #[test]
    fn saved_tracker_defaults_migrate_once_for_existing_seeds() {
        let home = Path::new("/fixture-home");
        let defaults = webtorrent::default_trackers();
        let old = &defaults[..3];
        let mut saved = serde_json::json!(default_store());
        saved
            .as_object_mut()
            .unwrap()
            .remove("webtorrent_defaults_updated");
        saved["settings"]["webtorrent_trackers"] = serde_json::json!(old);
        saved["settings"]["dht_bridge"] = serde_json::json!("read_only");
        let mut store: Store = serde_json::from_value(saved).unwrap();
        migrate_store(&mut store, home).unwrap();
        assert_eq!(store.settings.webtorrent_trackers, defaults);
        assert_eq!(
            store.settings.dht_bridge.publication_permission(),
            Some(false)
        );

        store.settings.webtorrent_trackers = old.to_vec();
        let mut reopened: Store =
            serde_json::from_slice(&serde_json::to_vec(&store).unwrap()).unwrap();
        migrate_store(&mut reopened, home).unwrap();
        assert_eq!(reopened.settings.webtorrent_trackers, old);
    }
    #[test]
    fn identifiers_and_commands_are_strict() {
        assert!(valid_id("56f31e2d486209003454e245d11561cd252be30f"));
        assert!(!valid_id("../../x"));
        let legacy: Record =
            serde_json::from_str(r#"{"id":"x","magnet":true,"path":"/legacy","active":true}"#)
                .unwrap();
        assert!(legacy.seed);
        assert!(serde_json::from_str::<Command>(r#"{"type":"remove","id":"x"}"#).is_ok());
        assert!(
            serde_json::from_str::<Command>(r#"{"type":"remove","id":"x","path":"/tmp"}"#).is_err()
        );
    }
}
