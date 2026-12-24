use super::*;
use crate::platform_fs::{identity, private_dir, sync_dir};
use anyhow::Context as _;
#[cfg(unix)]
use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::{
    collections::BTreeSet,
    os::unix::{
        fs::{OpenOptionsExt, PermissionsExt},
        process::CommandExt,
    },
};
use std::{
    ffi::OsString,
    io::{Read, Seek, SeekFrom},
    process::Stdio,
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt};
#[cfg(any(windows, test))]
mod release_zip;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{guard_profile, profile_ready, run_helper};

#[cfg(unix)]
const BINARY: &str = "feedtorrent";
#[cfg(windows)]
const BINARY: &str = "feedtorrent.exe";
const UPDATE_PREFIX: &str = ".feedtorrent-update-";
pub const MAX_ARCHIVE: u64 = 256 * 1024 * 1024;
const MAX_UNPACKED: u64 = 1024 * 1024 * 1024;
const OWNER: &str = "FeedTorrent application update 1";
pub fn hash_bytes(bytes: &[u8]) -> String {
    feedtorrent_posts::hex(&Sha256::digest(bytes))
}
fn hash(path: &Path) -> Result<String> {
    let mut file = File::open(path)?;
    let mut digest = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        digest.update(&buffer[..n]);
    }
    Ok(feedtorrent_posts::hex(&digest.finalize()))
}
#[derive(Serialize, Deserialize)]
struct Owner {
    kind: String,
    operation: String,
    executable: PathBuf,
}
#[derive(Serialize, Deserialize)]
#[cfg_attr(windows, derive(Clone, PartialEq))]
struct Journal {
    operation: String,
    version: String,
    executable: PathBuf,
    stage: PathBuf,
    backup: PathBuf,
    hash: String,
    status: String,
    #[cfg(unix)]
    previous: Option<PathBuf>,
    // Retire failed attempts together, only after a verified boot.
    #[cfg(windows)]
    previous: Vec<PathBuf>,
    #[cfg(windows)]
    original_hash: String,
}
pub struct Context {
    executable: PathBuf,
    original: Arc<File>,
    identity: (u64, u64),
    args: Vec<OsString>,
    journal: PathBuf,
    port: u16,
}
pub struct Stage {
    path: PathBuf,
    keep: bool,
}
impl Drop for Stage {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}
pub struct Package {
    stage: Stage,
    root: PathBuf,
    version: String,
    hash: String,
}
pub struct Prepared {
    #[cfg(windows)]
    helper: windows::Helper,
    package: Package,
    executable: PathBuf,
    backup: PathBuf,
    original_hash: String,
    #[cfg(unix)]
    args: Vec<OsString>,
    journal: PathBuf,
    record: Journal,
    #[cfg(unix)]
    _lock: File,
}
impl Context {
    pub fn new(dir: &Path, port: u16) -> Result<Self> {
        let executable = fs::canonicalize(std::env::current_exe()?)?;
        let original = File::open(&executable)?;
        let meta = original.metadata()?;
        if !meta.is_file() {
            bail!("The running executable is not a regular file");
        }
        let mut args = Vec::new();
        let mut skip = false;
        for a in std::env::args_os().skip(1) {
            if skip {
                skip = false;
                continue;
            }
            if a == "--http-port" {
                skip = true;
                continue;
            }
            if a.to_str().is_some_and(|s| s.starts_with("--http-port=")) || a == "--no-open" {
                continue;
            }
            args.push(a);
        }
        args.extend([
            "--http-port".into(),
            port.to_string().into(),
            "--no-open".into(),
        ]);
        let state = dir.join("updates");
        crate::platform_fs::private_dir_all(&state)?;
        #[cfg(windows)]
        windows::real_directory(&state)?;
        Ok(Self {
            executable,
            identity: identity(&original)?,
            original: Arc::new(original),
            args,
            journal: state.join("install.json"),
            port,
        })
    }
    pub fn completed(&self) -> Result<Option<Completed>> {
        if !self.journal.try_exists()? {
            return Ok(None);
        }
        let mut j: Journal =
            serde_json::from_reader(crate::platform_fs::read_file(&self.journal)?)?;
        #[cfg(windows)]
        if windows::relocate(&mut j, &self.executable)? {
            crate::atomic(&self.journal, &serde_json::to_vec(&j)?)?;
        }
        if j.executable != self.executable {
            return Ok(None);
        }
        let installed = version(&j.version)? == version(env!("CARGO_PKG_VERSION"))?
            && hash(&self.executable)? == j.hash;
        if installed {
            j.status = "installed".into();
            #[cfg(unix)]
            let previous = j.previous.take().into_iter();
            #[cfg(windows)]
            let previous = std::mem::take(&mut j.previous).into_iter();
            for path in previous.filter(|path| path != &j.stage) {
                remove_owned(&path, &self.executable)?;
            }
            crate::atomic(&self.journal, &serde_json::to_vec(&j)?)?;
        } else if j.status == "installed" {
            // A recorded success is not proof about a subsequently replaced image.
            return Ok(None);
        } else if j.status == "restarting" {
            #[cfg(windows)]
            if hash(&self.executable)? != j.original_hash {
                return Ok(None);
            }
            j.status = "recovered".into();
            crate::atomic(&self.journal, &serde_json::to_vec(&j)?)?;
        }
        Ok(Some(Completed {
            operation: j.operation,
            version: j.version,
            status: j.status,
            recovery: j.backup.display().to_string(),
        }))
    }
    fn stage_path(&self, operation: &str) -> PathBuf {
        self.executable
            .with_file_name(format!("{UPDATE_PREFIX}{operation}"))
    }
    pub fn recovery_path(&self, operation: &str) -> String {
        self.stage_path(operation)
            .join("previous")
            .join(BINARY)
            .display()
            .to_string()
    }
    pub fn stage(&self, operation: &str) -> Result<Stage> {
        let path = self.stage_path(operation);
        private_dir(&path).context(
            "The executable directory is not writable; no privilege escalation is attempted",
        )?;
        Ok(Stage { path, keep: false })
    }
    pub async fn prepare(&self, package: Package, op: &str) -> Result<Prepared> {
        let executable = self.executable.clone();
        let original = self.original.clone();
        let initial_identity = self.identity;
        let journal = self.journal.clone();
        let args = self.args.clone();
        let op = op.to_owned();
        let port = self.port;
        tokio::task::spawn_blocking(move || {
            if hash(&package.root.join(BINARY))? != package.hash {
                bail!("Candidate changed after verification");
            }
            #[cfg(unix)]
            let lock = acquire_install_lock(&executable)?;
            // Keep the original inode open from boot. Copy that inode, never an
            // executable another instance may have installed in the meantime.
            let mut input = original.try_clone()?;
            input.seek(SeekFrom::Start(0))?;
            let previous = package.stage.path.join("previous");
            private_dir(&previous)?;
            let backup = previous.join(BINARY);
            #[cfg(windows)]
            let mut output = crate::platform_fs::private_file(&backup)?;
            #[cfg(unix)]
            let mut output = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o755)
                .open(&backup)?;
            std::io::copy(&mut input, &mut output)?;
            output.sync_all()?;
            drop(output);
            let original_hash = hash(&backup)?;
            let actual = hash(&executable)?;
            if (identity(&File::open(&executable)?)? != initial_identity || actual != original_hash)
                && actual != package.hash
            {
                bail!("The executable changed since startup; restart before updating");
            }
            if crate::platform_fs::is_link(&fs::symlink_metadata(&executable)?) {
                bail!("Executable path became a symbolic link");
            }
            let prior = if journal.try_exists()? {
                let prior: Journal =
                    serde_json::from_reader(crate::platform_fs::read_file(&journal)?)?;
                #[cfg(windows)]
                windows::verify_backup(&prior, &executable)?;
                (prior.executable == executable).then_some(prior)
            } else {
                None
            };
            let owner = Owner {
                kind: OWNER.into(),
                operation: op.clone(),
                executable: executable.clone(),
            };
            crate::atomic(
                &package.stage.path.join("owner.json"),
                &serde_json::to_vec(&owner)?,
            )?;
            let record = Journal {
                operation: op,
                version: package.version.clone(),
                executable: executable.clone(),
                stage: package.stage.path.clone(),
                backup: backup.clone(),
                hash: package.hash.clone(),
                status: "restarting".into(),
                #[cfg(unix)]
                previous: prior.map(|j| j.stage),
                #[cfg(windows)]
                previous: prior
                    .map(|mut j| {
                        j.previous.push(j.stage);
                        j.previous
                    })
                    .unwrap_or_default(),
                #[cfg(windows)]
                original_hash: original_hash.clone(),
            };
            // A restart must reserve the same HTTP port, even when the original
            // process selected a free default port at startup.
            if port == 0 {
                bail!("Cannot restart without the actual HTTP port");
            }
            sync_dir(&previous)?;
            sync_dir(&package.root)?;
            sync_dir(&package.stage.path)?;

            Ok(Prepared {
                #[cfg(windows)]
                helper: windows::Helper::start(&record, &journal, &args)?,
                package,
                executable,
                backup,
                original_hash,
                #[cfg(unix)]
                args,
                journal,
                record,
                #[cfg(unix)]
                _lock: lock,
            })
        })
        .await?
    }
}
fn acquire_install_lock(executable: &Path) -> Result<File> {
    let path = executable.with_file_name(format!(
        "{UPDATE_PREFIX}{}.lock",
        &hash_bytes(executable.as_os_str().as_encoded_bytes())[..16]
    ));
    let mut options = OpenOptions::new();
    options.create(true).truncate(false).read(true).write(true);
    #[cfg(unix)]
    options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    if crate::platform_fs::is_link(&file.metadata()?) {
        bail!("Invalid application update lock");
    }
    file.try_lock()
        .context("Another process is updating this executable")?;
    Ok(file)
}

fn remove_owned(path: &Path, executable: &Path) -> Result<()> {
    let Some(parent) = executable.parent() else {
        return Ok(());
    };
    if path.parent() != Some(parent)
        || !path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.starts_with(UPDATE_PREFIX))
    {
        return Ok(());
    }
    #[cfg(windows)]
    if windows::real_directory(path).is_err() {
        return Ok(());
    }
    let owner: Owner = match crate::platform_fs::read_file(&path.join("owner.json"))
        .ok()
        .and_then(|f| serde_json::from_reader(f.take(256 * 1024)).ok())
    {
        Some(o) => o,
        None => return Ok(()),
    };
    #[cfg(windows)]
    if !windows::owns(path, executable, &owner) {
        return Ok(());
    }
    if owner.kind == OWNER
        && owner.executable == executable
        && !crate::platform_fs::is_link(&fs::symlink_metadata(path)?)
    {
        fs::remove_dir_all(path)?;
    }
    Ok(())
}
#[cfg(unix)]
fn extract_tar(stage_path: &Path, name: &str, archive: &[u8]) -> Result<()> {
    let root = stage_path.join(name);
    let mut tar = tar::Archive::new(GzDecoder::new(archive));
    let mut total = 0u64;
    let mut names = BTreeSet::new();
    let mut files = 0;
    for entry in tar.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let text = path
            .to_str()
            .context("Non-UTF-8 package path")?
            .trim_end_matches('/');
        let parts: Vec<_> = text.split('/').collect();
        if parts.first() != Some(&name)
            || parts
                .iter()
                .any(|p| p.is_empty() || *p == "." || *p == "..")
            || path.is_absolute()
            || !names.insert(text.to_owned())
            || names.len() > 10000
        {
            bail!("Unsafe or duplicate package path");
        }
        let kind = entry.header().entry_type();
        if !kind.is_file() && !kind.is_dir() {
            bail!("Package links and special files are forbidden");
        }
        let size = entry.size();
        total = total.checked_add(size).context("Package size overflow")?;
        if total > MAX_UNPACKED {
            bail!("Unpacked package exceeds 1 GiB");
        }
        if parts.len() > 1
            && !matches!(
                parts[1],
                "feedtorrent" | "BUILD-INFO.json" | "THIRD_PARTY.json" | "licenses"
            )
        {
            bail!("Unexpected package entry");
        }
        if parts.len() > 2 && parts[1] != "licenses" {
            bail!("Invalid package layout");
        }
        let out = stage_path.join(&path);
        if kind.is_dir() {
            if !out.exists() {
                private_dir(&out)?;
            }
            continue;
        }
        if parts.len() == 1 {
            bail!("Package root must be a directory");
        }
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&out)?;
        std::io::copy(&mut entry, &mut file)?;
        file.sync_all()?;
        files += 1;
    }
    if files < 4 || !root.join("licenses").is_dir() {
        bail!("Package licenses or metadata missing");
    }
    Ok(())
}

pub fn unpack(stage: Stage, archive: Vec<u8>, offer: &Offer) -> Result<Package> {
    let name = format!("feedtorrent-{}-{}", offer.version, offer.target);
    let root = stage.path.join(&name);
    #[cfg(unix)]
    extract_tar(&stage.path, &name, &archive)?;
    #[cfg(windows)]
    release_zip::extract(&stage.path, &name, &archive)?;
    for file in ["BUILD-INFO.json", "THIRD_PARTY.json"] {
        if fs::metadata(root.join(file))?.len() > 8 * 1024 * 1024 {
            bail!("Package metadata too large");
        }
    }
    #[cfg(windows)]
    {
        let notices: Vec<serde_json::Value> =
            serde_json::from_slice(&fs::read(root.join("THIRD_PARTY.json"))?)?;
        if notices.is_empty()
            || notices
                .iter()
                .any(|entry| entry["name"].as_str().is_none_or(str::is_empty))
        {
            bail!("Missing third-party metadata");
        }
        release_zip::verify_executable(crate::platform_fs::read_file(&root.join(BINARY))?)?;
    }
    let info: serde_json::Value = serde_json::from_slice(&fs::read(root.join("BUILD-INFO.json"))?)?;
    let binary = root.join(BINARY);
    let digest = hash(&binary)?;
    #[cfg(windows)]
    {
        let hex = |key: &str, len| {
            info[key].as_str().is_some_and(|s| {
                s.len() == len
                    && s.bytes()
                        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            })
        };
        if info["license"] != "GPL-3.0-only" || !hex("commit", 40) || !hex("source_sha256", 64) {
            bail!("Invalid Windows build provenance");
        }
    }
    if info["version"] != format!("v{}", offer.version.trim_start_matches('v'))
        || info["tag"] != offer.version
        || info["target"] != offer.target
        || info["binary_sha256"] != digest
        || info["dirty"] != false
    {
        bail!("Package build information does not match the release");
    }
    #[cfg(unix)]
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o755))?;
    Ok(Package {
        stage,
        root,
        version: offer.version.clone(),
        hash: digest,
    })
}
pub async fn probe(package: &Package, client: &Client) -> Result<()> {
    let binary = package.root.join(BINARY);
    let mut version_child = tokio::process::Command::new(&binary)
        .arg("--version")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("Candidate cannot execute on this host")?;
    let mut stdout = version_child.stdout.take().unwrap().take(1025);
    let mut bytes = Vec::new();
    tokio::time::timeout(Duration::from_secs(10), stdout.read_to_end(&mut bytes)).await??;
    let status = tokio::time::timeout(Duration::from_secs(10), version_child.wait()).await??;
    if bytes.len() > 1024
        || !status.success()
        || String::from_utf8(bytes)?.trim()
            != format!("feedtorrent v{}", package.version.trim_start_matches('v'))
    {
        bail!("Candidate --version does not match the selected release");
    }
    let scratch = package.stage.path.join("probe");
    private_dir(&scratch)?;
    let mut child = tokio::process::Command::new(&binary)
        .args([
            "--no-open",
            "--isolated",
            "--peer-port",
            "0",
            "--http-port",
            "0",
            "--data-dir",
        ])
        .arg(scratch.join("data"))
        .arg("--download-dir")
        .arg(scratch.join("downloads"))
        .current_dir(&scratch)
        .env_remove("FEEDTORRENT_UPDATE_TEST_ORIGIN")
        .env_remove("FEEDTORRENT_UPDATE_TEST_CA")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut output = tokio::io::BufReader::new(child.stdout.take().unwrap());
    let ready = async {
        let mut count = 0;
        let origin = loop {
            let mut bytes = Vec::new();
            let n = (&mut output)
                .take(8193)
                .read_until(b'\n', &mut bytes)
                .await?;
            if n == 0 || n > 8192 || count > 64 {
                bail!("Candidate did not report its local HTTP address");
            }
            count += 1;
            if let Some(raw) = std::str::from_utf8(&bytes)?
                .trim()
                .strip_prefix("FeedTorrent ")
            {
                let u = Url::parse(raw)?;
                if u.scheme() != "http"
                    || u.host_str() != Some("127.0.0.1")
                    || u.port().is_none()
                    || u.path() != "/"
                    || u.query().is_some()
                    || u.fragment().is_some()
                    || !u.username().is_empty()
                {
                    bail!("Invalid candidate HTTP address");
                }
                break u;
            }
        };
        let root = client
            .get(origin.clone())
            .send()
            .await?
            .error_for_status()?;
        let cookie = root
            .headers()
            .get(header::SET_COOKIE)
            .context("Candidate did not establish a session")?
            .to_str()?
            .split(';')
            .next()
            .unwrap()
            .to_owned();
        let response = client
            .get(origin.join("api/snapshot")?)
            .header(header::COOKIE, cookie)
            .send()
            .await?
            .error_for_status()?;
        let value: serde_json::Value =
            serde_json::from_slice(&bounded(response, 8 * 1024 * 1024, |_, _| {}).await?)?;
        if value["ready"] != true {
            bail!("Candidate API is not ready");
        }
        Ok::<_, anyhow::Error>(())
    };
    let result = tokio::time::timeout(Duration::from_secs(60), ready)
        .await
        .context("Candidate startup probe timed out")
        .and_then(|r| r);
    if let Some(id) = child.id() {
        #[cfg(windows)]
        if let Err(e) = windows::stop_probe(id) {
            let _ = child.kill().await;
            result?;
            return Err(e);
        }
        #[cfg(unix)]
        unsafe {
            libc::kill(id as i32, libc::SIGTERM);
        }
    }
    let stopped = tokio::time::timeout(Duration::from_secs(30), child.wait()).await;
    match stopped {
        Ok(Ok(status)) if status.success() => {}
        _ => {
            let _ = child.kill().await;
            bail!("Candidate did not stop cleanly after its isolated probe");
        }
    }
    result?;
    fs::remove_dir_all(scratch)?;
    Ok(())
}
impl Prepared {
    pub fn apply_and_exec(mut self) -> Result<()> {
        self.package.stage.keep = true;
        let candidate = self.package.root.join(BINARY);
        if hash(&candidate)? != self.package.hash {
            bail!(
                "Verified candidate changed before replacement. Previous copy: {}",
                self.backup.display()
            );
        }
        let actual = hash(&self.executable)?;
        if actual != self.original_hash && actual != self.package.hash {
            bail!(
                "Executable changed before replacement. Previous copy: {}",
                self.backup.display()
            );
        }
        crate::atomic(&self.journal, &serde_json::to_vec(&self.record)?)?;
        #[cfg(windows)]
        {
            self.helper.commit()
        }
        #[cfg(unix)]
        {
            self.replace_and_exec(candidate, actual)
        }
    }
    #[cfg(unix)]
    fn replace_and_exec(self, candidate: PathBuf, actual: String) -> Result<()> {
        let replace = actual != self.package.hash;
        if replace {
            if let Err(error) = fs::rename(&candidate, &self.executable) {
                return self.recover(error.into());
            }
            if let Err(error) = sync_dir(self.executable.parent().unwrap()) {
                return self.recover(error.into());
            }
        }
        let error = std::process::Command::new(&self.executable)
            .args(&self.args)
            .exec();
        self.recover(error.into())
    }
    #[cfg(unix)]
    fn recover(mut self, error: anyhow::Error) -> Result<()> {
        // Copy, then rename: retain the verified previous copy for manual recovery.
        if hash(&self.backup)? != self.original_hash {
            bail!(
                "Previous executable changed; recovery copy: {}",
                self.backup.display()
            );
        }
        let restore = self.package.stage.path.join("restore");
        fs::copy(&self.backup, &restore).context("Cannot stage executable recovery")?;
        File::open(&restore)?.sync_all()?;
        fs::rename(&restore, &self.executable).context("Cannot restore previous executable")?;
        sync_dir(self.executable.parent().unwrap())?;
        self.record.status = "recovered".into();
        crate::atomic(&self.journal, &serde_json::to_vec(&self.record)?)?;
        eprintln!("Application update failed: {error:#}. Restored the previous executable.");
        let failed = std::process::Command::new(&self.executable)
            .args(&self.args)
            .exec();
        bail!(
            "Cannot restart recovered executable: {failed}. Previous copy: {}",
            self.backup.display()
        )
    }
}
