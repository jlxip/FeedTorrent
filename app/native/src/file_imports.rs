//! Browser uploads are staged independently of navigation and committed by revision.
use super::*;
use axum::extract::Path as RoutePath;
use feedtorrent_posts::publishing::{Draft, SourceFile};
use serde_json::{json, Value};
use std::io::Read;
use std::{
    collections::BTreeSet,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Owner {
    kind: String,
    id: String,
    #[serde(skip_serializing)]
    instance: Option<String>,
}
use feedtorrent_core::imports::Input;
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    owner: Owner,
    page: u64,
    revision: u64,
    files: Vec<Input>,
    directory: String,
    committed: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Start {
    owner: Owner,
    page: u64,
    revision: u64,
    files: Vec<Input>,
}
struct Batch {
    manifest: Manifest,
    path: PathBuf,
    uploaded: BTreeSet<usize>,
    touched: Instant,
}
struct Job {
    batch: Arc<tokio::sync::Mutex<Batch>>,
    cancel: AtomicBool,
}
pub struct Service {
    root: PathBuf,
    jobs: Mutex<BTreeMap<String, Arc<Job>>>,
}
fn manifest_save(batch: &Batch) -> Result<()> {
    platform_fs::atomic_write(
        &batch.path.join("import.json"),
        &serde_json::to_vec(&batch.manifest)?,
    )?;
    Ok(())
}
impl Service {
    pub fn new(dir: &Path) -> Result<Arc<Self>> {
        let root = dir.join("publishing-assets");
        fs::create_dir_all(&root)?;
        let service = Arc::new(Self {
            root: fs::canonicalize(root)?,
            jobs: Mutex::new(BTreeMap::new()),
        });
        // Only manifests created for this exact data directory authorize deletion.
        for entry in fs::read_dir(&service.root)? {
            let path = entry?.path();
            if let Some(m) = service.owned(&path) {
                if !m.committed {
                    fs::remove_dir_all(path)?;
                }
            }
        }
        Ok(service)
    }
    fn owned(&self, path: &Path) -> Option<Manifest> {
        if crate::platform_fs::is_link(&fs::symlink_metadata(path).ok()?) || !path.is_dir() {
            return None;
        }
        let name = path.file_name()?.to_str()?.strip_prefix("import-")?;
        if !valid_id(name) {
            return None;
        }
        let m: Manifest = serde_json::from_slice(&fs::read(path.join("import.json")).ok()?).ok()?;
        (m.directory == self.root.parent()?.to_str()?).then_some(m)
    }
    pub fn idle(&self) -> bool {
        self.jobs.lock().is_ok_and(|jobs| jobs.is_empty())
    }
    fn job(&self, id: &str) -> Result<Arc<Job>> {
        self.jobs
            .lock()
            .map_err(|_| anyhow!("Import service stopped"))?
            .get(id)
            .cloned()
            .context("Import expired or cancelled")
    }
    fn expire(&self, now: Instant) -> Result<()> {
        let jobs = self
            .jobs
            .lock()
            .map_err(|_| anyhow!("Import service stopped"))?
            .clone();
        for (id, job) in jobs {
            // Upload and commit hold this lease; never expire an active request.
            if let Ok(batch) = job.batch.try_lock() {
                if now.saturating_duration_since(batch.touched) > Duration::from_secs(1800) {
                    job.cancel.store(true, Ordering::Release);
                    // A job cloned just before commit can outlive its map entry.
                    // Committed bytes are collected only by the reference scan.
                    if !batch.manifest.committed {
                        fs::remove_dir_all(&batch.path)?;
                    }
                    self.jobs
                        .lock()
                        .map_err(|_| anyhow!("Import service stopped"))?
                        .remove(&id);
                }
            }
        }
        Ok(())
    }
    pub async fn cleanup(&self, app: &App) -> Result<()> {
        self.expire(Instant::now())?;
        // Backups and creation commits share this barrier. Workers
        // retain their inputs independently, so defer collection while any runs.
        let _serial = app.creation.gate.lock().await;
        if !app.creation.idle()
            || !app.publishing.view.borrow().busy.is_empty()
            || app
                .publishing
                .view
                .borrow()
                .posts
                .iter()
                .any(|p| p.operation.is_some())
        {
            return Ok(());
        }
        if !app.publishing.view.borrow().error.is_empty() {
            return Ok(());
        }
        let mut references = BTreeSet::new();
        // Pre-migration external mappings may still point at an import.
        use std::io::BufRead;
        for root in storage::locations(app.creation.directory())? {
            if !root.is_dir() {
                return Ok(());
            }
            for entry in fs::read_dir(root)? {
                let entry = entry?;
                let path = entry.path();
                if path.extension().is_some_and(|x| x == "external") && entry.file_type()?.is_file()
                {
                    for line in BufReader::new(File::open(path)?).lines() {
                        if let Some((_, source)) = line?.split_once('\t') {
                            references.insert(source.to_owned());
                        }
                    }
                }
            }
        }
        if app.creation.directory().join("previous").is_dir() {
            references.extend(crate::migration::retained_assets(app.creation.directory())?);
        }
        self.collect_confirmed(&references)
    }
    fn collect_confirmed(&self, references: &BTreeSet<String>) -> Result<()> {
        let live: BTreeSet<_> = self
            .jobs
            .lock()
            .map_err(|_| anyhow!("Import service stopped"))?
            .keys()
            .cloned()
            .collect();
        for entry in fs::read_dir(&self.root)? {
            let path = entry?.path();
            if let Some(m) = self.owned(&path) {
                let id = path
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .trim_start_matches("import-");
                if !m.committed || live.contains(id) {
                    continue;
                }
                if !references.iter().any(|r| Path::new(r).starts_with(&path)) {
                    fs::remove_dir_all(path)?;
                }
            }
        }
        Ok(())
    }
}
async fn draft(app: &App, owner: &Owner, revision: u64) -> Result<(Draft, bool)> {
    if !valid_id(&owner.id) {
        bail!("Invalid import owner");
    }
    match owner.kind.as_str() {
        "creation" => {
            let d = app.creation.get(&owner.id, owner.instance.as_deref())?;
            if d.revision != revision
                || d.result.is_some()
                || !matches!(d.phase.as_str(), "Draft" | "Created" | "Bound")
            {
                bail!("Draft changed; select files again");
            }
            Ok((d.draft, d.post))
        }
        "own" => {
            let v = app
                .publishing
                .call_for(
                    publishing::Command::GetPost {
                        id: owner.id.clone(),
                    },
                    owner.instance.clone(),
                )
                .await
                .map_err(anyhow::Error::msg)?;
            if v["revision"].as_u64() != Some(revision) {
                bail!("Draft changed; select files again");
            }
            Ok((serde_json::from_value(v["draft"].clone())?, true))
        }
        _ => bail!("Invalid import owner"),
    }
}
fn response(result: Result<Value>) -> Response {
    match result {
        Ok(v) => Json(v).into_response(),
        Err(e) => api_error(StatusCode::BAD_REQUEST, format!("{e:#}")),
    }
}
pub async fn start(State(app): State<Arc<App>>, Json(input): Json<Start>) -> Response {
    response(
        async {
            if !app.updates.sensitive() {
                bail!("An application update is waiting; cancel it before starting another import");
            }
            app.imports.cleanup(&app).await?;
            let total = feedtorrent_core::imports::validate(&input.files)?;
            let (d, _) = draft(&app, &input.owner, input.revision).await?;
            if !d.pages.iter().any(|p| p.id == input.page) {
                bail!("Page unavailable");
            }
            let mut random = [0; 20];
            getrandom::fill(&mut random).map_err(|_| anyhow!("Cannot obtain import entropy"))?;
            let id = feedtorrent_posts::hex(&random);
            let path = app.imports.root.join(format!("import-{id}"));
            let manifest = Manifest {
                owner: input.owner,
                page: input.page,
                revision: input.revision,
                files: input.files,
                directory: app
                    .imports
                    .root
                    .parent()
                    .unwrap()
                    .to_str()
                    .context("Non-UTF-8 data directory")?
                    .into(),
                committed: false,
            };
            let mut jobs = app
                .imports
                .jobs
                .lock()
                .map_err(|_| anyhow!("Import service stopped"))?;
            if jobs.len() >= 16 {
                bail!("Too many unfinished imports");
            }
            fs::create_dir(&path)?;
            let batch = Batch {
                manifest,
                path: path.clone(),
                uploaded: BTreeSet::new(),
                touched: Instant::now(),
            };
            if let Err(e) = manifest_save(&batch) {
                let _ = fs::remove_dir_all(path);
                return Err(e);
            }
            jobs.insert(
                id.clone(),
                Arc::new(Job {
                    batch: Arc::new(tokio::sync::Mutex::new(batch)),
                    cancel: AtomicBool::new(false),
                }),
            );
            Ok(json!({"id":id,"total":total}))
        }
        .await,
    )
}
pub async fn upload(
    State(app): State<Arc<App>>,
    RoutePath((id, index)): RoutePath<(String, usize)>,
    mut body: Body,
) -> Response {
    response(
        async {
            use axum::body::HttpBody;
            use tokio::io::AsyncWriteExt;
            let job = app.imports.job(&id)?;
            let mut batch = job.batch.lock().await;
            if job.cancel.load(Ordering::Acquire) || batch.manifest.committed {
                bail!("Import cancelled or committed");
            }
            let f = batch
                .manifest
                .files
                .get(index)
                .context("Unknown import file")?;
            let size = f.size;
            let path = batch.path.join(format!("{index}.part"));
            let result = async {
                let mut output = tokio::fs::OpenOptions::new()
                    .create(true)
                    .truncate(true)
                    .write(true)
                    .open(&path)
                    .await?;
                let mut count = 0u64;
                while let Some(frame) =
                    std::future::poll_fn(|cx| std::pin::Pin::new(&mut body).poll_frame(cx)).await
                {
                    if job.cancel.load(Ordering::Acquire) {
                        bail!("Import cancelled");
                    }
                    if let Ok(bytes) = frame?.into_data() {
                        count = count
                            .checked_add(bytes.len() as u64)
                            .context("File size overflow")?;
                        if count > size {
                            bail!("Upload exceeds declared size");
                        }
                        output.write_all(&bytes).await?;
                    }
                }
                if count != size || job.cancel.load(Ordering::Acquire) {
                    bail!("Incomplete or cancelled upload");
                }
                output.sync_all().await?;
                drop(output);
                tokio::fs::rename(&path, batch.path.join(index.to_string())).await?;
                Ok::<_, anyhow::Error>(())
            }
            .await;
            batch.touched = Instant::now();
            if let Err(e) = result {
                let _ = fs::remove_file(path);
                return Err(e);
            }
            batch.uploaded.insert(index);
            Ok(json!({"ok":true}))
        }
        .await,
    )
}
/// Conversion happens on a cloned draft; invalid metainfo cannot partially save.
pub(crate) fn post_entries(draft: &mut Draft, folder: &Path) -> Result<()> {
    feedtorrent_core::imports::post_entries(draft, |input| {
        let mut resolved = input.clone();
        author::resolve(folder, &mut resolved)?;
        let file = &resolved;
        creation::verify_source(file)?;
        let mut data = Vec::new();
        File::open(&file.source)?
            .take(8 * 1024 * 1024 + 1)
            .read_to_end(&mut data)?;
        creation::verify_source(file)?;
        Ok(data)
    })
}
pub async fn commit(State(app): State<Arc<App>>, RoutePath(id): RoutePath<String>) -> Response {
    response(
        async {
            let job = app.imports.job(&id)?;
            let mut batch = job.batch.clone().lock_owned().await;
            let guard = app.creation.gate.clone().lock_owned().await;
            if job.cancel.load(Ordering::Acquire) || batch.manifest.committed {
                bail!("Import cancelled or committed");
            }
            if batch.uploaded.len() != batch.manifest.files.len() {
                bail!("Import still has missing files");
            }
            let m = batch.manifest.clone();
            let (mut d, post) = draft(&app, &m.owner, m.revision).await?;
            let mut selected = Vec::new();
            for (index, f) in m.files.iter().enumerate() {
                let path = batch.path.join(index.to_string());
                let source = SourceFile {
                    path: f.path.clone(),
                    source: path.to_str().context("Non-UTF-8 import path")?.into(),
                    length: f.size,
                    modified: creation::stamp(&path)?,
                };
                creation::verify_source(&source)?;
                selected.push(source);
            }
            feedtorrent_core::imports::append(&mut d, m.page, selected)?;
            if post {
                post_entries(
                    &mut d,
                    &author::files(app.creation.directory(), &m.owner.id, m.owner.kind == "own"),
                )?;
            }
            d.validate()?;
            if job.cancel.load(Ordering::Acquire) {
                bail!("Import cancelled");
            }
            // Once the manifest is committed, finish the actor call and reconcile
            // the batch even if the client disconnects before SaveDraft replies.
            let worker = app.clone();
            finish_locked(&app.updates.gate, guard, async move {
                // Ownership becomes durable before publishing references. On a crash the
                // unreferenced batch is collectible, while a committed draft always wins.
                batch.manifest.committed = true;
                if let Err(e) = manifest_save(&batch) {
                    batch.manifest.committed = false;
                    return Err(e);
                }
                let saved = if m.owner.kind == "creation" {
                    worker
                        .creation
                        .import_draft(&m.owner.id, m.revision, d.clone())
                        .map(|v| json!({"revision":v.revision,"draft":v.draft}))
                } else {
                    worker
                        .publishing
                        .call_for(
                            publishing::Command::SaveDraft {
                                id: m.owner.id.clone(),
                                revision: m.revision,
                                draft: d,
                            },
                            m.owner.instance.clone(),
                        )
                        .await
                        .map_err(anyhow::Error::msg)
                };
                match saved {
                    Ok(v) => {
                        let _ = fs::remove_dir_all(&batch.path);
                        worker
                            .imports
                            .jobs
                            .lock()
                            .map_err(|_| anyhow!("Import service stopped"))?
                            .remove(&id);
                        Ok(v)
                    }
                    Err(e) => {
                        batch.manifest.committed = false;
                        manifest_save(&batch)?;
                        Err(e)
                    }
                }
            })
            .await?
        }
        .await,
    )
}
pub async fn cancel(State(app): State<Arc<App>>, RoutePath(id): RoutePath<String>) -> Response {
    response(
        async {
            let job = app.imports.job(&id)?;
            job.cancel.store(true, Ordering::Release);
            let batch = job.batch.lock().await;
            if !batch.manifest.committed {
                fs::remove_dir_all(&batch.path)?;
            }
            app.imports
                .jobs
                .lock()
                .map_err(|_| anyhow!("Import service stopped"))?
                .remove(&id);
            Ok(json!({"ok":true}))
        }
        .await,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn cleanup_protects_active_uploads_references_and_unowned_assets() {
        let mut random = [0; 20];
        getrandom::fill(&mut random).unwrap();
        let dir = std::env::temp_dir().join(format!(
            "feedtorrent-import-{}",
            feedtorrent_posts::hex(&random)
        ));
        let service = Service::new(&dir).unwrap();
        let id = "a".repeat(40);
        let path = service.root.join(format!("import-{id}"));
        fs::create_dir(&path).unwrap();
        let touched = Instant::now();
        let expired = touched + Duration::from_secs(1801);
        let batch = Batch {
            manifest: Manifest {
                owner: Owner {
                    kind: "creation".into(),
                    id: "b".repeat(40),
                    instance: None,
                },
                page: 1,
                revision: 1,
                files: vec![],
                directory: service.root.parent().unwrap().to_str().unwrap().into(),
                committed: false,
            },
            path: path.clone(),
            uploaded: BTreeSet::new(),
            touched,
        };
        manifest_save(&batch).unwrap();
        let job = Arc::new(Job {
            batch: Arc::new(tokio::sync::Mutex::new(batch)),
            cancel: AtomicBool::new(false),
        });
        service.jobs.lock().unwrap().insert(id.clone(), job.clone());
        service.expire(touched + Duration::from_secs(1800)).unwrap();
        assert!(!service.idle());
        let lease = job.batch.lock().await;
        service.expire(expired).unwrap();
        assert!(path.exists());
        drop(lease);
        service.expire(expired).unwrap();
        assert!(!path.exists());
        assert!(service.idle());
        fs::create_dir(&path).unwrap();
        let mut batch = job.batch.lock().await;
        batch.manifest.committed = true;
        manifest_save(&batch).unwrap();
        drop(batch);
        service.jobs.lock().unwrap().insert(id.clone(), job.clone());
        service.expire(expired).unwrap();
        assert!(path.exists());
        assert!(service.idle());
        let unknown = service.root.join("unowned");
        fs::create_dir(&unknown).unwrap();
        service
            .collect_confirmed(&BTreeSet::from([path.join("0").display().to_string()]))
            .unwrap();
        assert!(path.exists());
        service.collect_confirmed(&BTreeSet::new()).unwrap();
        assert!(!path.exists());
        assert!(unknown.exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
