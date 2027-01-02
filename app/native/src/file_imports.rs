//! Browser uploads are staged independently of navigation and committed by revision.
use super::*;
use axum::extract::Path as RoutePath;
use feedtorrent_posts::publishing::{Draft, SourceFile};
use serde_json::{json, Value};
use std::io::Read;
use std::{collections::BTreeSet, sync::Mutex};
mod cancellation;
use cancellation::Cancellation;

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
    cancel: Cancellation,
}
struct UploadFile(PathBuf);
impl UploadFile {
    fn new(directory: &Path, index: usize) -> Result<(Self, File)> {
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| anyhow!("Cannot obtain upload entropy"))?;
        let path = directory.join(format!("{index}-{}.part", feedtorrent_posts::hex(&random)));
        let file = platform_fs::private_file(&path)?;
        Ok((Self(path), file))
    }
}
impl Drop for UploadFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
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
        platform_fs::private_dir_all(&root)?;
        platform_fs::protect_dir(&root)?;
        let service = Arc::new(Self {
            root: fs::canonicalize(root)?,
            jobs: Mutex::new(BTreeMap::new()),
        });
        // A valid manifest for this exact directory owns the whole reserved
        // batch subtree for collection. It does not authorize changing security
        // descriptors of shared/external objects; privacy repair checks entries.
        for entry in fs::read_dir(&service.root)? {
            let path = entry?.path();
            if let Some(m) = service.owned(&path) {
                #[cfg(windows)]
                if m.committed {
                    service.protect_retained(&path, &m)?;
                }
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
        // Start is bounded by the 32 MiB API body limit. Persisting adds only
        // these server fields; include their JSON size so edge-size inputs fit.
        let directory = self.root.parent()?.to_str()?;
        let extra =
            serde_json::to_vec(&json!({"directory": directory, "committed": false})).ok()?;
        let limit = MAX_SAVED_STATE_BYTES.checked_add(extra.len())? as u64;
        let file = platform_fs::read_single_file(&path.join("import.json")).ok()?;
        if file.metadata().ok()?.len() > limit {
            return None;
        }
        let m: Manifest = serde_json::from_reader(BufReader::new(file.take(limit + 1))).ok()?;
        (m.directory == directory).then_some(m)
    }
    #[cfg(windows)]
    fn protect_retained(&self, path: &Path, manifest: &Manifest) -> Result<()> {
        // These are the only retained payload names created from this manifest.
        // Never recurse into, or change ACLs on, unrecognized entries.
        platform_fs::protect_dir(path)?;
        platform_fs::protect_file(&path.join("import.json"))?;
        for index in 0..manifest.files.len() {
            let file = path.join(index.to_string());
            match fs::symlink_metadata(&file) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error.into()),
                Ok(_) => platform_fs::protect_file(&file).with_context(|| {
                    format!("Cannot protect retained import {}", file.display())
                })?,
            }
        }
        Ok(())
    }
    pub fn idle(&self) -> bool {
        self.jobs.lock().is_ok_and(|jobs| jobs.is_empty())
    }
    fn batch_directory(&self, id: &str) -> Result<PathBuf> {
        let path = self.root.join(format!("import-{id}"));
        platform_fs::private_dir(&path)?;
        Ok(path)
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
                    job.cancel.cancel();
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
        // External mappings and saved backups may still point at an import.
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
        let retained = app.creation.directory().join("previous/retained.json");
        if retained.try_exists()? {
            let file = platform_fs::read_file(&retained)?;
            references.extend(serde_json::from_reader::<_, BTreeSet<String>>(
                BufReader::new(file),
            )?);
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
            let path = app.imports.batch_directory(&id)?;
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
                    cancel: Cancellation::new(),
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
            use tokio::io::AsyncWriteExt;
            let job = app.imports.job(&id)?;
            let mut batch = job.batch.lock().await;
            if job.cancel.is_cancelled() || batch.manifest.committed {
                bail!("Import cancelled or committed");
            }
            let f = batch
                .manifest
                .files
                .get(index)
                .context("Unknown import file")?;
            let size = f.size;
            // Each attempt owns a private file; a retry never truncates an
            // earlier attempt or exposes bytes through inherited permissions.
            let (staged, file) = UploadFile::new(&batch.path, index)?;
            let result = async {
                let mut output = tokio::fs::File::from_std(file);
                let mut count = 0u64;
                while let Some(frame) = job.cancel.next_frame(&mut body).await? {
                    if job.cancel.is_cancelled() {
                        bail!("Import cancelled");
                    }
                    if let Ok(bytes) = frame.into_data() {
                        count = count
                            .checked_add(bytes.len() as u64)
                            .context("File size overflow")?;
                        if count > size {
                            bail!("Upload exceeds declared size");
                        }
                        output.write_all(&bytes).await?;
                        // Tokio may queue the write. Drain it before another
                        // cancellable body wait can release this staging file.
                        output.flush().await?;
                    }
                }
                if count != size || job.cancel.is_cancelled() {
                    bail!("Incomplete or cancelled upload");
                }
                output.sync_all().await?;
                drop(output);
                platform_fs::replace(&staged.0, &batch.path.join(index.to_string()))?;
                Ok::<_, anyhow::Error>(())
            }
            .await;
            batch.touched = Instant::now();
            result?;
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
            if job.cancel.is_cancelled() || batch.manifest.committed {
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
            if job.cancel.is_cancelled() {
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
            job.cancel.cancel();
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
    #[cfg(windows)]
    fn assert_private_acl(path: &Path) {
        let output = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                r#"
                $ErrorActionPreference = 'Stop'
                $path = $env:FT_TEST_PRIVATE_PATH
                $access = [Security.AccessControl.AccessControlSections]::Access
                $acl = if ([IO.Directory]::Exists($path)) {
                    [IO.Directory]::GetAccessControl($path, $access)
                } else {
                    [IO.File]::GetAccessControl($path, $access)
                }
                $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
                $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
                $allowed = @($me, 'S-1-3-4', 'S-1-5-18')
                if (!$acl.AreAccessRulesProtected -or !$rules.Count) { throw 'Missing private DACL' }
                foreach ($rule in $rules) {
                    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) {
                        throw 'Non-private import ACL'
                    }
                }
                "#,
            ])
            .env("FT_TEST_PRIVATE_PATH", platform_fs::display_path(path))
            .output()
            .expect("Inspect Windows import ACL with PowerShell .NET");
        assert!(
            output.status.success(),
            "Private import ACL for {}: {}",
            path.display(),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn upload_staging_is_private_and_retries_replace_only_completed_files() {
        let mut random = [0; 20];
        getrandom::fill(&mut random).unwrap();
        let dir = std::env::temp_dir().join(format!(
            "feedtorrent-import-private-{}",
            feedtorrent_posts::hex(&random)
        ));
        fs::create_dir(&dir).unwrap();
        let service = Service::new(&dir).unwrap();
        let batch = service.batch_directory(&"a".repeat(40)).unwrap();
        let final_path = batch.join("0");
        let (first, mut output) = UploadFile::new(&batch, 0).unwrap();
        output.write_all(b"first").unwrap();
        output.sync_all().unwrap();
        drop(output);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for path in [&service.root, &batch] {
                assert_eq!(
                    fs::metadata(path).unwrap().permissions().mode() & 0o777,
                    0o700
                );
            }
            assert_eq!(
                fs::metadata(&first.0).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        #[cfg(windows)]
        for path in [&service.root, &batch, &first.0] {
            assert_private_acl(path);
        }
        platform_fs::replace(&first.0, &final_path).unwrap();
        let (retry, mut output) = UploadFile::new(&batch, 0).unwrap();
        assert_ne!(first.0, retry.0);
        output.write_all(b"retry").unwrap();
        output.sync_all().unwrap();
        drop(output);
        assert_eq!(fs::read(&final_path).unwrap(), b"first");
        platform_fs::replace(&retry.0, &final_path).unwrap();
        drop(first);
        drop(retry);
        assert_eq!(fs::read(&final_path).unwrap(), b"retry");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&final_path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        #[cfg(windows)]
        assert_private_acl(&final_path);
        let (interrupted, output) = UploadFile::new(&batch, 0).unwrap();
        let interrupted_path = interrupted.0.clone();
        drop(output);
        drop(interrupted);
        assert!(!interrupted_path.exists());
        assert_eq!(fs::read(&final_path).unwrap(), b"retry");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn existing_import_root_restricts_inherited_file_acl_and_preserves_parent() {
        let mut random = [0; 20];
        getrandom::fill(&mut random).unwrap();
        let dir = std::env::temp_dir().join(format!(
            "feedtorrent-import-legacy-acl-{}",
            feedtorrent_posts::hex(&random)
        ));
        fs::create_dir(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        let root = dir.join("publishing-assets");
        let batch = root.join(format!("import-{}", "a".repeat(40)));
        let retained = batch.join("0");
        let explicit = batch.join("1");
        let unowned = batch.join("unowned");
        let external = dir.join("external");
        let acl = |script: &str| {
            let output = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", script])
                .env("FT_TEST_PARENT", platform_fs::display_path(&dir))
                .env("FT_TEST_RETAINED", platform_fs::display_path(&retained))
                .env("FT_TEST_EXPLICIT", platform_fs::display_path(&explicit))
                .env("FT_TEST_UNOWNED", platform_fs::display_path(&unowned))
                .env("FT_TEST_EXTERNAL", platform_fs::display_path(&external))
                .output()
                .expect("Inspect retained import ACL with PowerShell .NET");
            assert!(
                output.status.success(),
                "Retained import ACL: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            output.stdout
        };
        acl(r#"
            $ErrorActionPreference = 'Stop'
            $acl = [Security.AccessControl.DirectorySecurity]::new()
            $acl.SetAccessRuleProtection($true, $false)
            $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
            $propagate = [Security.AccessControl.PropagationFlags]::None
            $allow = [Security.AccessControl.AccessControlType]::Allow
            $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
            foreach ($value in @($me, 'S-1-5-18')) {
                $sid = [Security.Principal.SecurityIdentifier]::new($value)
                $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
                    $sid, [Security.AccessControl.FileSystemRights]::FullControl, $inherit, $propagate, $allow))
            }
            $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
                $users, [Security.AccessControl.FileSystemRights]::ReadAndExecute, $inherit, $propagate, $allow))
            [IO.Directory]::SetAccessControl($env:FT_TEST_PARENT, $acl)
        "#);
        fs::create_dir(&root).unwrap();
        fs::create_dir(&batch).unwrap();
        fs::write(&retained, b"retained draft input").unwrap();
        fs::write(&explicit, b"explicit draft input").unwrap();
        fs::create_dir(&unowned).unwrap();
        fs::write(&external, b"unowned bytes").unwrap();
        fs::hard_link(&external, unowned.join("0")).unwrap();
        acl(r#"
            $ErrorActionPreference = 'Stop'
            $file = [IO.File]::GetAccessControl($env:FT_TEST_EXPLICIT)
            $file.SetAccessRuleProtection($true, $true)
            [IO.File]::SetAccessControl($env:FT_TEST_EXPLICIT, $file)
        "#);
        manifest_save(&Batch {
            manifest: Manifest {
                owner: Owner {
                    kind: "creation".into(),
                    id: "b".repeat(40),
                    instance: None,
                },
                page: 1,
                revision: 1,
                files: vec![
                    Input {
                        path: vec!["retained.bin".into()],
                        size: 20,
                    },
                    Input {
                        path: vec!["explicit.bin".into()],
                        size: 20,
                    },
                ],
                directory: dir.to_str().unwrap().into(),
                committed: true,
            },
            path: batch.clone(),
            uploaded: BTreeSet::new(),
            touched: Instant::now(),
        })
        .unwrap();
        let parent_before = acl(r#"
            $ErrorActionPreference = 'Stop'
            $access = [Security.AccessControl.AccessControlSections]::Access
            $file = [IO.File]::GetAccessControl($env:FT_TEST_RETAINED, $access)
            $rules = $file.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
            $inheritedRead = @($rules | Where-Object {
                $_.IsInherited -and $_.AccessControlType -eq 'Allow' -and
                $_.IdentityReference.Value -eq 'S-1-5-32-545' -and
                ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadData)
            })
            if ($file.AreAccessRulesProtected -or !$inheritedRead.Count) { throw 'Expected inherited Users read permission' }
            $file = [IO.File]::GetAccessControl($env:FT_TEST_EXPLICIT, $access)
            $rules = $file.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
            $explicitRead = @($rules | Where-Object {
                !$_.IsInherited -and $_.AccessControlType -eq 'Allow' -and
                $_.IdentityReference.Value -eq 'S-1-5-32-545' -and
                ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadData)
            })
            if (!$file.AreAccessRulesProtected -or !$explicitRead.Count) { throw 'Expected explicit Users read permission' }
            $sections = $access -bor [Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Group
            foreach ($path in @($env:FT_TEST_PARENT, $env:FT_TEST_UNOWNED)) {
                [IO.Directory]::GetAccessControl($path, $sections).GetSecurityDescriptorSddlForm($sections)
            }
            [IO.File]::GetAccessControl($env:FT_TEST_EXTERNAL, $sections).GetSecurityDescriptorSddlForm($sections)
        "#);
        let service = Service::new(&dir).unwrap();
        service
            .collect_confirmed(&BTreeSet::from([retained.to_str().unwrap().to_owned()]))
            .unwrap();
        assert_private_acl(&root);
        assert_private_acl(&batch);
        assert_private_acl(&batch.join("import.json"));
        assert_private_acl(&explicit);
        let parent_after = acl(r#"
            $ErrorActionPreference = 'Stop'
            $access = [Security.AccessControl.AccessControlSections]::Access
            $file = [IO.File]::GetAccessControl($env:FT_TEST_RETAINED, $access)
            $rules = $file.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
            $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
            $allowed = @($me, 'S-1-3-4', 'S-1-5-18')
            if (!$rules.Count) { throw 'Missing retained file DACL' }
            foreach ($rule in $rules) {
                if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) {
                    throw 'Non-private retained import ACL'
                }
            }
            $sections = $access -bor [Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Group
            foreach ($path in @($env:FT_TEST_PARENT, $env:FT_TEST_UNOWNED)) {
                [IO.Directory]::GetAccessControl($path, $sections).GetSecurityDescriptorSddlForm($sections)
            }
            [IO.File]::GetAccessControl($env:FT_TEST_EXTERNAL, $sections).GetSecurityDescriptorSddlForm($sections)
        "#);
        assert_eq!(parent_before, parent_after);
        assert_eq!(fs::read(&retained).unwrap(), b"retained draft input");
        assert_eq!(fs::read(&explicit).unwrap(), b"explicit draft input");
        assert_eq!(fs::read(&external).unwrap(), b"unowned bytes");
        assert_eq!(fs::read(unowned.join("0")).unwrap(), b"unowned bytes");
        // A declared shared file cannot be relabeled as private either.
        fs::hard_link(&external, batch.join("2")).unwrap();
        let mut manifest = service.owned(&batch).unwrap();
        manifest.files.push(Input {
            path: vec!["shared.bin".into()],
            size: 13,
        });
        platform_fs::atomic_write(
            &batch.join("import.json"),
            &serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        assert!(Service::new(&dir).is_err());
        let unchanged = acl(r#"
            $ErrorActionPreference = 'Stop'
            $sections = [Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Group
            foreach ($path in @($env:FT_TEST_PARENT, $env:FT_TEST_UNOWNED)) {
                [IO.Directory]::GetAccessControl($path, $sections).GetSecurityDescriptorSddlForm($sections)
            }
            [IO.File]::GetAccessControl($env:FT_TEST_EXTERNAL, $sections).GetSecurityDescriptorSddlForm($sections)
        "#);
        assert_eq!(parent_before, unchanged);
        assert_eq!(fs::read(&external).unwrap(), b"unowned bytes");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn manifest_read_budget_accepts_its_boundary_and_preserves_oversized_input() {
        let mut random = [0; 20];
        getrandom::fill(&mut random).unwrap();
        let dir = std::env::temp_dir().join(format!(
            "feedtorrent-import-limit-{}",
            feedtorrent_posts::hex(&random)
        ));
        let service = Service::new(&dir).unwrap();
        let batch = service.batch_directory(&"a".repeat(40)).unwrap();
        let directory = service.root.parent().unwrap().to_str().unwrap();
        let bytes = serde_json::to_vec(&Manifest {
            owner: Owner {
                kind: "creation".into(),
                id: "b".repeat(40),
                instance: None,
            },
            page: 1,
            revision: 1,
            files: vec![],
            directory: directory.into(),
            committed: true,
        })
        .unwrap();
        // The API body plus the two fields added by persistence is the contract.
        let limit = MAX_SAVED_STATE_BYTES as u64
            + serde_json::to_vec(&json!({"directory": directory, "committed": false}))
                .unwrap()
                .len() as u64;
        let path = batch.join("import.json");
        let mut output = File::create(&path).unwrap();
        output.write_all(&bytes).unwrap();
        std::io::copy(
            &mut std::io::repeat(b' ').take(limit - bytes.len() as u64),
            &mut output,
        )
        .unwrap();
        drop(output);
        assert!(service.owned(&batch).is_some());
        let mut output = OpenOptions::new().append(true).open(&path).unwrap();
        output.write_all(b" ").unwrap();
        drop(output);
        // Still valid JSON, now exactly one byte over the permitted file size.
        assert!(service.owned(&batch).is_none());
        assert_eq!(fs::metadata(&path).unwrap().len(), limit + 1);
        let mut input = File::open(&path).unwrap();
        let mut prefix = vec![0; bytes.len()];
        input.read_exact(&mut prefix).unwrap();
        assert_eq!(prefix, bytes);
        let mut count = 0;
        let mut buffer = [0; 8192];
        loop {
            let size = input.read(&mut buffer).unwrap();
            if size == 0 {
                break;
            }
            assert!(buffer[..size].iter().all(|byte| *byte == b' '));
            count += size as u64;
        }
        assert_eq!(count, limit + 1 - bytes.len() as u64);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ownership_requires_a_regular_single_link_manifest() {
        let mut random = [0; 20];
        getrandom::fill(&mut random).unwrap();
        let dir = std::env::temp_dir().join(format!(
            "feedtorrent-import-owner-{}",
            feedtorrent_posts::hex(&random)
        ));
        let service = Service::new(&dir).unwrap();
        let path = service.root.join(format!("import-{}", "a".repeat(40)));
        fs::create_dir(&path).unwrap();
        let bytes = serde_json::to_vec(&Manifest {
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
        })
        .unwrap();
        let outside = dir.join("saved-manifest");
        fs::write(&outside, &bytes).unwrap();
        let manifest = path.join("import.json");
        fs::hard_link(&outside, &manifest).unwrap();
        assert!(service.owned(&path).is_none());
        Service::new(&dir).unwrap();
        assert!(path.exists());
        fs::remove_file(&manifest).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &manifest).unwrap();
            assert!(service.owned(&path).is_none());
            Service::new(&dir).unwrap();
            assert!(path.exists());
            fs::remove_file(&manifest).unwrap();
        }
        assert_eq!(fs::read(&outside).unwrap(), bytes);
        fs::write(&manifest, &bytes).unwrap();
        assert!(service.owned(&path).is_some());
        Service::new(&dir).unwrap();
        assert!(!path.exists());
        assert_eq!(fs::read(&outside).unwrap(), bytes);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn existing_import_root_protects_retained_files_without_changing_parent() {
        use std::os::unix::fs::PermissionsExt;
        let mut random = [0; 20];
        getrandom::fill(&mut random).unwrap();
        let dir = std::env::temp_dir().join(format!(
            "feedtorrent-import-legacy-{}",
            feedtorrent_posts::hex(&random)
        ));
        fs::create_dir(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        let root = dir.join("publishing-assets");
        fs::create_dir(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        let path = root.join(format!("import-{}", "a".repeat(40)));
        fs::create_dir(&path).unwrap();
        let retained = path.join("0");
        fs::write(&retained, b"retained draft input").unwrap();
        fs::set_permissions(&retained, fs::Permissions::from_mode(0o644)).unwrap();
        manifest_save(&Batch {
            manifest: Manifest {
                owner: Owner {
                    kind: "creation".into(),
                    id: "b".repeat(40),
                    instance: None,
                },
                page: 1,
                revision: 1,
                files: vec![],
                directory: dir.to_str().unwrap().into(),
                committed: true,
            },
            path,
            uploaded: BTreeSet::new(),
            touched: Instant::now(),
        })
        .unwrap();
        let service = Service::new(&dir).unwrap();
        service
            .collect_confirmed(&BTreeSet::from([retained.to_str().unwrap().to_owned()]))
            .unwrap();
        assert_eq!(
            fs::metadata(&root).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert_eq!(
            fs::metadata(&retained).unwrap().permissions().mode() & 0o777,
            0o644
        );
        assert_eq!(fs::read(&retained).unwrap(), b"retained draft input");
        fs::remove_dir_all(dir).unwrap();
    }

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
            cancel: Cancellation::new(),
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
