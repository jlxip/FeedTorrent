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
pub struct Service {
    pub gate: tokio::sync::Mutex<()>,
    path: PathBuf,
    state: Mutex<Library>,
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
        let next = Service::new(self.directory())?;
        *self
            .state
            .lock()
            .map_err(|_| anyhow!("Draft service stopped"))? = std::mem::take(
            &mut *next
                .state
                .lock()
                .map_err(|_| anyhow!("Draft service stopped"))?,
        );
        Ok(())
    }
    pub fn new(dir: &Path) -> Result<Arc<Self>> {
        let mut state = author::load_creation(dir)?;
        rules::recover(&mut state)?;
        Ok(Arc::new(Self {
            gate: tokio::sync::Mutex::new(()),
            path: dir.to_owned(),
            state: Mutex::new(state),
            running: Mutex::new(BTreeMap::new()),
            handles: Mutex::new(vec![]),
            exports: Mutex::new(BTreeMap::new()),
        }))
    }
    fn change<T>(&self, action: impl FnOnce(&mut Library) -> Result<T>) -> Result<T> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| anyhow!("Draft service stopped"))?;
        let mut next = state.clone();
        let value = action(&mut next)?;
        author::save_creation(self.directory(), &state, &mut next)?;
        *state = next;
        Ok(value)
    }
    pub(crate) fn get(&self, id: &str) -> Result<DraftView> {
        self.state
            .lock()
            .map_err(|_| anyhow!("Draft service stopped"))?
            .drafts
            .get(id)
            .cloned()
            .context("Draft unavailable")
    }
    pub(crate) fn import_draft(&self, id: &str, revision: u64, draft: Draft) -> Result<DraftView> {
        self.change(|s| rules::import(s, id, revision, draft))?;
        self.get(id)
    }
    fn progress(&self, id: &str, operation: u64, phase: &str, done: u64, total: u64) -> Result<()> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| anyhow!("Draft service stopped"))?;
        let d = state.drafts.get_mut(id).context("Draft unavailable")?;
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
pub async fn command(State(app): State<Arc<App>>, Json(action): Json<Action>) -> Response {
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
    match dispatch(app, action).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => api_error(StatusCode::BAD_REQUEST, format!("{e:#}")),
    }
}
#[derive(Deserialize)]
pub struct TorrentQuery {
    id: String,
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
    let id = query.id;
    match tokio::task::spawn_blocking(move || -> Result<Vec<u8>> {
        let data = read_limited(
            &root
                .parent()
                .context("Missing transfer root")?
                .join(format!("{id}.source")),
        )?;
        if LibtorrentBackend::describe_torrent(&data)?.id != id {
            bail!("Torrent metadata is unavailable");
        }
        Ok(data)
    })
    .await
    {
        Ok(Ok(bytes)) => Response::builder()
            .header(header::CONTENT_TYPE, "application/x-bittorrent")
            .header(
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"torrent.torrent\"",
            )
            .body(Body::from(bytes))
            .unwrap(),
        Ok(Err(e)) => api_error(StatusCode::BAD_REQUEST, format!("{e:#}")),
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}
async fn dispatch(app: Arc<App>, action: Action) -> Result<Value> {
    let service = &app.creation;
    let _serial = if matches!(
        &action,
        Action::CreateDraft { .. }
            | Action::SaveDraft { .. }
            | Action::DeleteDraft { .. }
            | Action::CreateTorrent { .. }
            | Action::BindPost { .. }
    ) {
        Some(service.gate.lock().await)
    } else {
        None
    };
    match action {
        Action::List => {
            let state = service
                .state
                .lock()
                .map_err(|_| anyhow!("Draft service stopped"))?;
            Ok(rules::list(&state))
        }
        Action::CreateDraft { profile } => service.change(|s| {
            let mut random = [0u8; 20];
            getrandom::fill(&mut random).map_err(|_| anyhow!("Cannot obtain draft entropy"))?;
            Ok(json!(rules::create(s, random, profile)?))
        }),
        Action::GetDraft { id } => Ok(json!(service.get(&id)?)),
        Action::SaveDraft {
            id,
            revision,
            post,
            copy_files,
            mut draft,
        } => {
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
            Ok(json!(service.get(&id)?))
        }
        Action::DeleteDraft { id, revision } => service.change(|s| {
            rules::delete(s, &id, revision)?;
            Ok(json!({"ok":true}))
        }),
        Action::Cancel { id, operation } => {
            let d = service.get(&id)?;
            if d.operation != operation {
                bail!("Creation superseded");
            }
            if let Some(c) = service
                .running
                .lock()
                .map_err(|_| anyhow!("Draft service stopped"))?
                .get(&id)
            {
                c.store(true, Ordering::Release);
            }
            Ok(json!({"ok":true}))
        }
        Action::CreateTorrent { id, revision } => {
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
                    prepare_common(
                        &root,
                        build.creation.directory(),
                        &input,
                        &flag,
                        |phase, done, total| {
                            build
                                .creation
                                .progress(&input.id, input.operation, phase, done, total)
                        },
                    )
                })
                .await;
                let result = match outcome {
                    Ok(Ok(p)) => {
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
                let _ = worker.creation.change(|s| {
                    rules::complete(
                        s,
                        &id,
                        draft.operation,
                        result.map_err(|e| format!("{e:#}")),
                    )
                });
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
            let d = service.get(&id)?;
            check(&d, revision)?;
            if !d.post {
                bail!("Use Create torrent for common torrents");
            }
            let value = app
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
            service.change(|s| rules::bound(s, &id, revision, bound))?;
            Ok(value)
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
    use std::io::Read;
    fs::create_dir_all(to.parent().context("Missing output directory")?)?;
    let mut input = File::open(from)?;
    let mut output = OpenOptions::new().create_new(true).write(true).open(to)?;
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
        publishing::save(
            &stage.join(".creation-owner"),
            fs::canonicalize(owner)?
                .to_str()
                .context("Non-UTF-8 data directory")?
                .as_bytes(),
        )?;
        let mut files = Vec::new();
        for input in rules::common_files(&d.draft)? {
            match input {
                rules::CommonFile::Source { file } => files.push(file),
                rules::CommonFile::Inline {
                    path: logical,
                    data,
                } => {
                    let path = stage
                        .join(".legacy-originals")
                        .join(files.len().to_string());
                    fs::create_dir_all(path.parent().unwrap())?;
                    publishing::save(&path, &data)?;
                    files.push(SourceFile {
                        path: logical,
                        source: path.to_str().context("Non-UTF-8 source")?.into(),
                        length: data.len() as u64,
                        modified: stamp(&path)?,
                    });
                }
            }
        }
        let total = files.iter().try_fold(0u64, |n, f| {
            n.checked_add(f.length).context("Total size overflow")
        })?;
        for f in &files {
            verify_source(f)?;
        }
        let mut inputs = vec![];
        let mut external = String::new();
        let mut copied = 0;
        for f in &files {
            if cancel.load(Ordering::Acquire) {
                bail!("Creation canceled; draft preserved");
            }
            let logical = format!("{title}/{}", f.path.join("/"));
            crate::platform_fs::validate_member(Path::new(&logical))?;
            let source = if d.copy_files
                || Path::new(&f.source).starts_with(&stage)
                || Path::new(&f.source).starts_with(fs::canonicalize(owner)?.join("posts"))
                || Path::new(&f.source)
                    .starts_with(fs::canonicalize(owner)?.join("publishing-assets"))
            {
                let target = stage.join(&logical);
                copy_stream(Path::new(&f.source), &target, cancel)?;
                copied += f.length;
                progress("Copying", copied, total)?;
                target
            } else {
                external.push_str(&format!("{logical}\t{}\n", f.source));
                PathBuf::from(&f.source)
            };
            inputs.push(feedtorrent_libtorrent::creation::Input {
                name: f.path.join("/"),
                source: source.to_str().context("Non-UTF-8 source")?.into(),
                length: f.length,
            });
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
        if stage.join(".legacy-originals").exists() {
            fs::remove_dir_all(stage.join(".legacy-originals"))?;
        }
        let id = LibtorrentBackend::describe_torrent(&metainfo)?.id;
        Ok(Prepared {
            id,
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
