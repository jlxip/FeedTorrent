//! Durable drafts without a signing identity, and bounded host-file preparation.
use super::*;
use feedtorrent_posts::publishing::{Draft, SourceFile};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};

pub use feedtorrent_core::creation::DraftView;
use feedtorrent_core::creation::{self as rules, check, Library};
// Only the desktop accepts full backups. A restored draft can reuse both
// its ID and its saved revision. Keep a separate, runtime-only identity.
struct ActiveDrafts {
    library: Library,
    loaded: BTreeMap<String, String>,
    needs_reload: bool,
}
impl ActiveDrafts {
    fn open(dir: &Path) -> Result<Self> {
        let library = author::open_creation(dir)?;
        let mut bytes = [0; 20];
        getrandom::fill(&mut bytes).map_err(|_| anyhow!("Cannot obtain draft entropy"))?;
        let instance = feedtorrent_posts::hex(&bytes);
        let loaded = library
            .drafts
            .keys()
            .map(|id| (id.clone(), instance.clone()))
            .collect();
        Ok(Self {
            library,
            loaded,
            needs_reload: false,
        })
    }
    fn reload(&mut self, dir: &Path) -> Result<()> {
        // The backup has already committed. Never let a late command use the
        // previous state if the installed copy cannot be opened immediately.
        self.needs_reload = true;
        let mut next = Self::open(dir)?;
        // A bound entry can still be in memory after its file was consumed.
        // Preserve the editor only for an unchanged draft that survived import.
        for (id, instance) in &mut next.loaded {
            if self.library.drafts.get(id) == next.library.drafts.get(id) {
                *instance = self.instance(id).to_owned();
            }
        }
        *self = next;
        Ok(())
    }
    // Newly created drafts already have a fresh random ID.
    fn instance<'a>(&'a self, id: &'a str) -> &'a str {
        self.loaded.get(id).map(String::as_str).unwrap_or(id)
    }
    fn check(&self, id: &str, expected: Option<&str>) -> Result<()> {
        if self.library.drafts.contains_key(id) && expected.is_some_and(|s| s != self.instance(id))
        {
            bail!("Draft changed; reload it before continuing");
        }
        Ok(())
    }
    fn view(&self, draft: &DraftView, mut value: Value) -> Value {
        value["instance"] = self.instance(&draft.id).into();
        value
    }
}
pub struct Service {
    pub gate: Arc<tokio::sync::Mutex<()>>,
    path: PathBuf,
    state: Mutex<ActiveDrafts>,
    running: Mutex<BTreeMap<String, Arc<AtomicBool>>>,
    handles: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    exports: Mutex<BTreeMap<String, (PathBuf, Instant)>>,
}
impl Service {
    pub fn prepare_export(self: &Arc<Self>, path: PathBuf) -> Result<String> {
        let mut exports = self
            .exports
            .lock()
            .map_err(|_| anyhow!("Export service stopped"))?;
        exports.retain(|_, (path, time)| {
            if time.elapsed() > Duration::from_secs(300) {
                let _ = fs::remove_file(path);
                false
            } else {
                true
            }
        });
        if exports.len() >= 16 {
            let _ = fs::remove_file(path);
            bail!("Too many pending backup downloads");
        }
        let mut random = [0; 20];
        getrandom::fill(&mut random)
            .map_err(|_| anyhow!("Cannot obtain backup download entropy"))?;
        let token = feedtorrent_posts::hex(&random);
        exports.insert(token.clone(), (path, Instant::now()));
        let owner = Arc::downgrade(self);
        let expired = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(300)).await;
            if let Some(service) = owner.upgrade() {
                if let Ok(mut exports) = service.exports.lock() {
                    if let Some((path, _)) = exports.remove(&expired) {
                        let _ = fs::remove_file(path);
                    }
                }
            }
        });
        Ok(token)
    }
    pub fn take_export(&self, token: &str) -> Result<PathBuf> {
        let (path, time) = self
            .exports
            .lock()
            .map_err(|_| anyhow!("Export service stopped"))?
            .remove(token)
            .context("Backup download expired; export again")?;
        if time.elapsed() > Duration::from_secs(300) {
            let _ = fs::remove_file(path);
            bail!("Backup download expired; export again");
        }
        Ok(path)
    }
    pub fn directory(&self) -> &Path {
        &self.path
    }
    pub fn backups_idle(&self) -> bool {
        self.exports.lock().is_ok_and(|e| e.is_empty())
    }
    pub fn idle(&self) -> bool {
        self.running.lock().is_ok_and(|r| r.is_empty())
    }
    pub fn reload(&self) -> Result<()> {
        if !self.idle() {
            bail!("Wait for torrent creation before importing");
        }
        self.state_guard()?.reload(self.directory())
    }
    pub fn new(dir: &Path) -> Result<Arc<Self>> {
        let state = ActiveDrafts::open(dir)?;
        Ok(Arc::new(Self {
            gate: Arc::default(),
            path: dir.to_owned(),
            state: Mutex::new(state),
            running: Mutex::new(BTreeMap::new()),
            handles: Mutex::new(vec![]),
            exports: Mutex::new(BTreeMap::new()),
        }))
    }
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, ActiveDrafts>> {
        let mut state = self.state_guard()?;
        if state.needs_reload {
            state.reload(self.directory())?;
        }
        Ok(state)
    }
    fn state_guard(&self) -> Result<std::sync::MutexGuard<'_, ActiveDrafts>> {
        self.state
            .lock()
            .map_err(|_| anyhow!("Draft service stopped"))
    }
    fn detail(&self, id: &str) -> Result<Value> {
        let state = self.lock()?;
        let draft = rules::get(&state.library, id)?;
        Ok(state.view(draft, json!(draft)))
    }
    fn change<T>(&self, action: impl FnOnce(&mut Library) -> Result<T>) -> Result<T> {
        let mut state = self.lock()?;
        let mut next = state.library.clone();
        let value = action(&mut next)?;
        author::save_creation(self.directory(), &state.library, &mut next)?;
        state.loaded.retain(|id, _| next.drafts.contains_key(id));
        state.library = next;
        Ok(value)
    }
    fn finish(&self, id: &str, operation: u64, outcome: std::result::Result<String, String>) {
        if let Err(error) = self.change(|s| rules::complete(s, id, operation, outcome.clone())) {
            // Adoption may already have succeeded. The worker is exiting:
            // keep the draft editable and report both results to its caller.
            let result = match outcome {
                Ok(hash) => format!("Torrent {hash} added"),
                Err(reason) => reason,
            };
            let message = format!("{result}. Could not save creation result: {error:#}");
            eprintln!("{message}");
            if let Ok(mut state) = self.lock() {
                let _ = rules::complete(&mut state.library, id, operation, Err(message));
            }
        }
    }
    pub(crate) fn get(&self, id: &str, instance: Option<&str>) -> Result<DraftView> {
        let state = self.lock()?;
        state.check(id, instance)?;
        Ok(rules::get(&state.library, id)?.clone())
    }
    pub(crate) fn import_draft(&self, id: &str, revision: u64, draft: Draft) -> Result<DraftView> {
        self.change(|s| rules::import(s, id, revision, draft))?;
        self.get(id, None)
    }
    fn progress(&self, id: &str, operation: u64, phase: &str, done: u64, total: u64) -> Result<()> {
        let mut state = self.lock()?;
        let d = state
            .library
            .drafts
            .get_mut(id)
            .context("Draft unavailable")?;
        if d.operation != operation {
            bail!("Creation superseded");
        }
        d.phase = phase.into();
        d.done = done;
        d.total = total;
        Ok(())
    }
    pub async fn close(&self) {
        if let Ok(running) = self.running.lock() {
            for c in running.values() {
                c.store(true, Ordering::Release);
            }
        }
        let handles = self
            .handles
            .lock()
            .map(|mut h| std::mem::take(&mut *h))
            .unwrap_or_default();
        for h in handles {
            let _ = h.await;
        }
        if let Ok(mut exports) = self.exports.lock() {
            for (_, (path, _)) in std::mem::take(&mut *exports) {
                let _ = fs::remove_file(path);
            }
        }
    }
}
pub use feedtorrent_core::creation::Action;
#[derive(Deserialize)]
pub struct Request {
    instance: Option<String>,
    #[serde(flatten)]
    action: Action,
}
pub async fn command(
    State(app): State<Arc<App>>,
    Json(Request { action, instance }): Json<Request>,
) -> Response {
    if matches!(
        action,
        Action::CreateTorrent { .. } | Action::BindPost { .. }
    ) && !app.updates.sensitive()
    {
        return api_error(
            StatusCode::CONFLICT,
            "An application update is waiting; finish existing operations or cancel the update",
        );
    }
    match dispatch(app, action, instance.as_deref()).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => api_error(StatusCode::BAD_REQUEST, format!("{e:#}")),
    }
}
#[derive(Deserialize)]
pub struct TorrentQuery {
    id: String,
}
async fn torrent_bytes(app: &App, root: PathBuf, id: String) -> Result<Vec<u8>> {
    let source = root
        .parent()
        .context("Missing transfer root")?
        .join(format!("{id}.source"));
    let data = tokio::task::spawn_blocking(move || read_limited(&source)).await??;
    let magnet = data.starts_with(b"magnet:");
    let data = if magnet {
        // Metadata can be available in the live handle before the next checkpoint.
        let (bytes, info) = oneshot::channel();
        engine_call(
            app,
            Command::ReadMagnetInfo {
                id: id.clone(),
                bytes,
            },
        )
        .await
        .map_err(anyhow::Error::msg)?;
        let mut metainfo = b"d4:info".to_vec();
        metainfo.extend_from_slice(&info.await?);
        metainfo.push(b'e');
        metainfo
    } else {
        data
    };
    tokio::task::spawn_blocking(move || {
        let description = LibtorrentBackend::describe_torrent(&data)?;
        if description.id != id
            || (magnet && (description.is_private || !description.error.is_empty()))
        {
            bail!("Torrent metadata is unavailable");
        }
        Ok(data)
    })
    .await?
}

pub async fn torrent_file(
    State(app): State<Arc<App>>,
    axum::extract::Query(query): axum::extract::Query<TorrentQuery>,
) -> Response {
    if !valid_id(&query.id) {
        return api_error(StatusCode::BAD_REQUEST, "Invalid torrent identity");
    }
    let path = app
        .view
        .borrow()
        .transfers
        .iter()
        .find(|t| t.id == query.id)
        .map(|t| PathBuf::from(&t.save_path));
    let Some(root) = path else {
        return api_error(StatusCode::NOT_FOUND, "Torrent unavailable");
    };
    match torrent_bytes(&app, root, query.id).await {
        Ok(bytes) => Response::builder()
            .header(header::CONTENT_TYPE, "application/x-bittorrent")
            .header(
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"torrent.torrent\"",
            )
            .body(Body::from(bytes))
            .unwrap(),
        Err(e) if e.is::<tokio::task::JoinError>() => {
            api_error(StatusCode::INTERNAL_SERVER_ERROR, e)
        }
        Err(e) => api_error(StatusCode::BAD_REQUEST, format!("{e:#}")),
    }
}
async fn dispatch(app: Arc<App>, action: Action, instance: Option<&str>) -> Result<Value> {
    let service = &app.creation;
    let _serial = if matches!(
        &action,
        Action::CreateDraft { .. }
            | Action::SaveDraft { .. }
            | Action::DeleteDraft { .. }
            | Action::CreateTorrent { .. }
    ) {
        Some(service.gate.lock().await)
    } else {
        None
    };
    match action {
        Action::List => {
            let state = service.lock()?;
            let drafts = state
                .library
                .drafts
                .values()
                .map(|d| state.view(d, rules::summary(d)))
                .collect::<Vec<_>>();
            Ok(json!({"drafts":drafts}))
        }
        Action::CreateDraft { profile } => {
            let mut random = [0u8; 20];
            getrandom::fill(&mut random).map_err(|_| anyhow!("Cannot obtain draft entropy"))?;
            let draft = service.change(|s| rules::create(s, random, profile))?;
            service.detail(&draft.id)
        }
        Action::GetDraft { id } => service.detail(&id),
        Action::SaveDraft {
            id,
            revision,
            post,
            copy_files,
            mut draft,
        } => {
            service.lock()?.check(&id, instance)?;
            service.change(|s| {
                check(rules::get(s, &id)?, revision)?;
                if post {
                    crate::file_imports::post_entries(
                        &mut draft,
                        &author::files(service.directory(), &id, false),
                    )?;
                }
                rules::save(s, &id, revision, post, copy_files, draft)
            })?;
            service.detail(&id)
        }
        Action::DeleteDraft {
            id,
            revision,
            expected_result,
        } => {
            service.lock()?.check(&id, instance)?;
            service.change(|s| {
                rules::delete(s, &id, revision, expected_result.as_deref())?;
                Ok(json!({"ok":true}))
            })
        }
        Action::Cancel { id, operation } => {
            // CreateTorrent installs a new operation and its flag under this lock.
            let running = service
                .running
                .lock()
                .map_err(|_| anyhow!("Draft service stopped"))?;
            if service.get(&id, instance)?.operation != operation {
                bail!("Creation superseded");
            }
            if let Some(c) = running.get(&id) {
                c.store(true, Ordering::Release);
            }
            Ok(json!({"ok":true}))
        }
        Action::CreateTorrent { id, revision } => {
            service.lock()?.check(&id, instance)?;
            engine_call(&app, Command::LockStorage)
                .await
                .map_err(anyhow::Error::msg)?;
            let cancel = Arc::new(AtomicBool::new(false));
            let draft = {
                let mut running = service
                    .running
                    .lock()
                    .map_err(|_| anyhow!("Draft service stopped"))?;
                let draft =
                    service.change(|s| rules::preparing(s, &id, revision, running.len()))?;
                running.insert(id.clone(), cancel.clone());
                draft
            };
            let worker = app.clone();
            let handle = tokio::spawn(async move {
                let build = worker.clone();
                let mut input = draft.clone();
                let flag = cancel.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    let root = storage::current_root(build.creation.directory())?;
                    author::materialize(
                        &author::files(build.creation.directory(), &input.id, false),
                        &mut input.draft,
                    )?;
                    let p = prepare_common(
                        &root,
                        build.creation.directory(),
                        &input,
                        &flag,
                        |phase, done, total| {
                            build
                                .creation
                                .progress(&input.id, input.operation, phase, done, total)
                        },
                    )?;
                    let verified = storage::orphans::VerifiedPayload::check(
                        build.creation.directory(),
                        &p,
                        &flag,
                    )
                    .inspect_err(|_| p.discard())?;
                    Ok::<_, anyhow::Error>((p, verified))
                })
                .await;
                let result = match outcome {
                    Ok(Ok((p, verified))) => {
                        if cancel.load(Ordering::Acquire) {
                            p.discard();
                            Err(anyhow!("Creation canceled; draft preserved"))
                        } else {
                            let result = engine_call(
                                &worker,
                                Command::AdoptCreated {
                                    data: p.metainfo.clone(),
                                    stage: p.stage.clone(),
                                    external: p.external.clone(),
                                    verified,
                                },
                            )
                            .await
                            .map_err(anyhow::Error::msg);
                            if result.is_err() {
                                p.discard();
                            }
                            result.map(|_| p.id)
                        }
                    }
                    Ok(Err(e)) => Err(e),
                    Err(e) => Err(e.into()),
                };
                worker
                    .creation
                    .finish(&id, draft.operation, result.map_err(|e| format!("{e:#}")));
                if let Ok(mut running) = worker.creation.running.lock() {
                    if running
                        .get(&id)
                        .is_some_and(|flag| Arc::ptr_eq(flag, &cancel))
                    {
                        running.remove(&id);
                    }
                }
            });
            service
                .handles
                .lock()
                .map_err(|_| anyhow!("Draft service stopped"))?
                .push(handle);
            Ok(json!({"ok":true}))
        }
        Action::BindPost {
            id,
            revision,
            password,
            confirmation,
        } => {
            let guard = service.gate.clone().lock_owned().await;
            let d = service.get(&id, instance)?;
            rules::check_binding(&d, revision)?;
            let worker = app.clone();
            finish_locked(&app.updates.gate, guard, async move {
                let value = worker
                    .publishing
                    .call(publishing::Command::CreateFromDraft {
                        token: id.clone(),
                        profile: d.profile,
                        draft: d.draft,
                        password,
                        confirmation,
                    })
                    .await
                    .map_err(anyhow::Error::msg)?;
                let bound = value["id"]
                    .as_str()
                    .context("Missing publication identity")?
                    .to_owned();
                // The author transaction already consumed the draft on disk.
                let mut state = worker.creation.lock()?;
                rules::bound(&mut state.library, &id, revision, bound)?;
                Ok(value)
            })
            .await?
        }
    }
}
pub fn source_path(path: &Path) -> Result<PathBuf> {
    crate::platform_fs::validate_path(path)?;
    if path
        .as_os_str()
        .to_str()
        .is_none_or(|s| s.chars().any(char::is_control))
    {
        bail!("Source path is not valid UTF-8 or contains control characters");
    }
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    for ancestor in absolute.ancestors() {
        if crate::platform_fs::is_link(&fs::symlink_metadata(ancestor)?) {
            bail!("Source symlinks are not supported: {}", ancestor.display());
        }
    }
    Ok(fs::canonicalize(absolute)?)
}
pub fn stamp(path: &Path) -> Result<String> {
    Ok(fs::metadata(path)?
        .modified()?
        .duration_since(std::time::UNIX_EPOCH)?
        .as_nanos()
        .to_string())
}
pub fn verify_source(f: &SourceFile) -> Result<()> {
    let p = source_path(Path::new(&f.source))?;
    let m = fs::metadata(p)?;
    if !m.is_file() || m.len() != f.length || stamp(Path::new(&f.source))? != f.modified {
        bail!(
            "Source changed or disappeared: {}. Select it again.",
            f.source
        );
    }
    Ok(())
}
pub fn copy_stream(from: &Path, to: &Path, cancel: &AtomicBool) -> Result<()> {
    fs::create_dir_all(to.parent().context("Missing output directory")?)?;
    let input = File::open(from)?;
    let output = OpenOptions::new().create_new(true).write(true).open(to)?;
    let result = copy_contents(input, output, cancel);
    if result.is_err() {
        let _ = fs::remove_file(to);
    }
    result
}
fn copy_contents(mut input: File, mut output: File, cancel: &AtomicBool) -> Result<()> {
    use std::io::Read;
    let mut bytes = [0; 65536];
    loop {
        if cancel.load(Ordering::Acquire) {
            bail!("Creation canceled; draft preserved");
        }
        let n = input.read(&mut bytes)?;
        if n == 0 {
            break;
        }
        output.write_all(&bytes[..n])?;
    }
    output.sync_all()?;
    Ok(())
}
/// Builders keep input order (excluding padding). Libtorrent may shorten or
/// disambiguate components on disk without changing the original metainfo.
pub(super) fn layout(
    metainfo: &[u8],
    lengths: impl Iterator<Item = u64>,
) -> Result<feedtorrent_libtorrent::TorrentDescription> {
    let desc = LibtorrentBackend::describe_torrent(metainfo)?;
    if !desc.error.is_empty() {
        bail!("{}", desc.error);
    }
    if desc.files.iter().map(|file| file.length).ne(lengths) {
        bail!("Constructed torrent file layout differs from its inputs");
    }
    let mut names = std::collections::BTreeSet::new();
    for file in &desc.files {
        platform_fs::validate_member(Path::new(&file.name))?;
        platform_fs::validate_member(Path::new(file.disk_name()))?;
        if !names.insert(&file.name) {
            bail!("Duplicate torrent destination: {}", file.name);
        }
    }
    Ok(desc)
}

pub struct Prepared {
    pub id: String,
    pub metainfo: Vec<u8>,
    pub stage: PathBuf,
    pub external: String,
}
impl Prepared {
    fn discard(&self) {
        let _ = fs::remove_dir_all(&self.stage);
    }
}
pub(super) fn install_prepared(stage: &Path, target: &Path) -> Result<()> {
    platform_fs::move_new(&stage.join("payload"), target)?;
    let _ = fs::remove_file(stage.join(".creation-owner"));
    let _ = fs::remove_dir(stage);
    Ok(())
}

// Inline data already belongs to the stage. Its numeric name is private
// until the builder supplies the final layout, just like copied inputs.
fn prepare_sources(stage: &Path, draft: &Draft) -> Result<Vec<SourceFile>> {
    let mut files = Vec::new();
    for input in rules::common_files(draft)? {
        match input {
            rules::CommonFile::Source { file } => files.push(file),
            rules::CommonFile::Inline {
                path: logical,
                data,
            } => {
                let path = stage.join(files.len().to_string());
                platform_fs::atomic_write(&path, &data)?;
                files.push(SourceFile {
                    path: logical,
                    source: path.to_str().context("Non-UTF-8 source")?.into(),
                    length: data.len() as u64,
                    modified: stamp(&path)?,
                });
            }
        }
    }
    Ok(files)
}

fn arrange_payload(
    stage: &Path,
    sources: Vec<PathBuf>,
    desc: &feedtorrent_libtorrent::TorrentDescription,
) -> Result<String> {
    let payload = stage.join("payload");
    fs::create_dir(&payload)?;
    let mut external = String::new();
    for (source, file) in sources.into_iter().zip(&desc.files) {
        if source.starts_with(stage) {
            let target = payload.join(file.disk_name());
            fs::create_dir_all(target.parent().context("Missing output directory")?)?;
            platform_fs::move_new(&source, &target)?;
        } else {
            external.push_str(&format!("{}\t{}\n", file.name, source.display()));
        }
    }
    Ok(external)
}

pub fn prepare_common(
    root: &Path,
    owner: &Path,
    d: &DraftView,
    cancel: &AtomicBool,
    mut progress: impl FnMut(&str, u64, u64) -> Result<()>,
) -> Result<Prepared> {
    let title = &d
        .draft
        .pages
        .iter()
        .find(|p| p.id == d.draft.root)
        .context("Root page unavailable")?
        .title;
    if !root.is_dir() {
        bail!("Torrent folder unavailable")
    }
    let stage = root.join(format!(".create-{}-{}", d.id, d.operation));
    fs::create_dir(&stage)?;
    let result = (|| {
        let owner = fs::canonicalize(owner)?;
        platform_fs::atomic_write(
            &stage.join(".creation-owner"),
            owner
                .to_str()
                .context("Non-UTF-8 data directory")?
                .as_bytes(),
        )?;
        let files = prepare_sources(&stage, &d.draft)?;
        let total = files.iter().try_fold(0u64, |n, f| {
            n.checked_add(f.length).context("Total size overflow")
        })?;
        for f in &files {
            verify_source(f)?;
        }
        let mut inputs = Vec::with_capacity(files.len());
        let mut sources = Vec::with_capacity(files.len());
        let mut copied = 0;
        for (index, f) in files.iter().enumerate() {
            if cancel.load(Ordering::Acquire) {
                bail!("Creation canceled; draft preserved");
            }
            let name = f.path.join("/");
            platform_fs::validate_member(Path::new(&format!("{title}/{name}")))?;
            let original = Path::new(&f.source);
            let source = if original.starts_with(&stage) {
                original.to_owned()
            } else if d.copy_files
                || original.starts_with(owner.join("posts"))
                || original.starts_with(owner.join("publishing-assets"))
            {
                let target = stage.join(index.to_string());
                copy_stream(original, &target, cancel)?;
                target
            } else {
                original.to_owned()
            };
            if source.starts_with(&stage) {
                copied += f.length;
                progress("Copying", copied, total)?;
            }
            inputs.push(feedtorrent_libtorrent::creation::Input {
                name,
                source: source.to_str().context("Non-UTF-8 source")?.into(),
                length: f.length,
            });
            sources.push(source);
        }
        let mut builder = feedtorrent_libtorrent::creation::Builder::new(title, inputs)?;
        let mut done = 0;
        while done < total {
            if cancel.load(Ordering::Acquire) {
                bail!("Creation canceled; draft preserved");
            }
            done = builder.step()?;
            progress("Hashing", done, total)?;
        }
        for f in &files {
            verify_source(f)?;
        }
        let metainfo = feedtorrent_core::metadata::ordinary(&builder.finish()?)?;
        drop(builder);
        let desc = layout(&metainfo, files.iter().map(|f| f.length))?;
        let external = arrange_payload(&stage, sources, &desc)?;
        Ok(Prepared {
            id: desc.id,
            metainfo,
            stage: stage.clone(),
            external,
        })
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&stage);
    }
    result
}
pub fn cleanup_staging(root: &Path, owner: &Path) -> Result<()> {
    let owner = fs::canonicalize(owner)?;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir()
            || !entry
                .file_name()
                .to_str()
                .is_some_and(|s| s.starts_with(".create-"))
        {
            continue;
        }
        let marker = entry.path().join(".creation-owner");
        if fs::symlink_metadata(&marker)
            .is_ok_and(|m| m.is_file() && !crate::platform_fs::is_link(&m) && m.len() < 4096)
            && fs::read(&marker)?
                == owner
                    .to_str()
                    .context("Non-UTF-8 data directory")?
                    .as_bytes()
        {
            fs::remove_dir_all(entry.path())?;
        }
    }
    Ok(())
}

#[test]
fn failed_reload_cannot_expose_an_old_binding_to_late_cleanup() -> Result<()> {
    let dir = crate::ensure_directory(&std::env::temp_dir().join(format!(
        "feedtorrent-creation-reload-{}-{}",
        std::process::id(),
        crate::organization::now_us()
    )))?;
    let service = Service::new(&dir)?;
    let d = service.change(|state| rules::create(state, [2; 20], false))?;
    let previous = service.lock()?.instance(&d.id).to_owned();
    let path = dir.join("posts/drafts").join(&d.id).join("draft.json");
    let restored = fs::read(&path)?;
    // Binding consumed the file. The backup reinstalls it with the original
    // revision, but opening the restored generation fails once.
    fs::remove_file(&path)?;
    rules::bound(
        &mut service.lock()?.library,
        &d.id,
        d.revision,
        "56".repeat(20),
    )?;
    fs::write(&path, b"{")?;
    let failed = service.reload().is_err();
    let unavailable = service.get(&d.id, None).is_err();
    fs::write(&path, restored)?;
    let stale = service.get(&d.id, Some(&previous));
    let live = service.get(&d.id, None);
    fs::remove_dir_all(dir)?;
    assert!(failed);
    assert!(unavailable);
    assert!(stale.is_err());
    assert!(live? == d);
    Ok(())
}

#[test]
fn failed_result_write_reports_adoption_and_releases_the_draft() -> Result<()> {
    let dir = crate::ensure_directory(&std::env::temp_dir().join(format!(
        "feedtorrent-creation-result-{}-{}",
        std::process::id(),
        crate::organization::now_us()
    )))?;
    let service = Service::new(&dir)?;
    let input = service.change(|s| {
        let d = rules::create(s, [1; 20], false)?;
        let saved = rules::save(s, &d.id, d.revision, false, true, d.draft)?;
        rules::preparing(s, &saved.id, saved.revision, 0)
    })?;
    service.progress(&input.id, input.operation, "Hashing", 1, 1)?;
    let journal = dir.join(".author-transaction");
    fs::create_dir_all(&journal)?;
    let occupied = journal.join("occupied");
    fs::write(&occupied, b"preserve")?;
    let hash = "ab".repeat(20);
    service.finish(&input.id, input.operation, Ok(hash.clone()));
    let after = service.get(&input.id, None)?;
    let marker = fs::read(&occupied)?;
    fs::remove_dir_all(dir)?;
    assert_eq!(marker, b"preserve");
    assert_eq!(after.phase, "Draft");
    assert!(after.error.contains(&hash));
    assert!(after.draft == input.draft);
    check(&after, input.revision)
}
