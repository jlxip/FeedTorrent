use super::{acquire_install_lock, hash, Journal, Owner, BINARY, OWNER, UPDATE_PREFIX};
use crate::{platform_fs, updates::version, Args};
use anyhow::{bail, Context, Result};
use clap::Parser;
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
};
use windows_sys::Win32::System::Threading::INFINITE;

mod process;
pub use process::{guard_profile, profile_ready};

const HELPER: &str = "--feedtorrent-update-helper";

pub(super) fn stop_probe(pid: u32) -> Result<()> {
    process::stop_probe(pid)
}

fn operation_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn stage_path(executable: &Path, operation: &str) -> Result<PathBuf> {
    if !operation_id(operation) {
        bail!("Invalid update operation");
    }
    Ok(executable.with_file_name(format!("{UPDATE_PREFIX}{operation}")))
}

pub(super) fn real_directory(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() || platform_fs::is_link(&meta) || fs::canonicalize(path)? != path {
        bail!("Invalid update directory: {}", path.display());
    }
    Ok(())
}

fn read_owner(stage: &Path, op: &str) -> Result<Owner> {
    real_directory(stage)?;
    let owner: Owner = serde_json::from_reader(
        platform_fs::read_file(&stage.join("owner.json"))?.take(256 * 1024),
    )?;
    if owner.kind != OWNER || owner.operation != op {
        bail!("This update directory belongs to another operation");
    }
    Ok(owner)
}

pub(super) fn owns(stage: &Path, executable: &Path, owner: &Owner) -> bool {
    stage_path(executable, &owner.operation).is_ok_and(|expected| expected == stage)
        && real_directory(stage).is_ok()
        && platform_fs::read_file(&stage.join("owner.json")).is_ok()
}

fn backup(stage: &Path) -> Result<PathBuf> {
    let previous = stage.join("previous");
    real_directory(&previous)?;
    let path = previous.join(BINARY);
    platform_fs::read_file(&path)?;
    Ok(path)
}

fn rebase_stage(old: &Path, original: &Path, executable: &Path) -> Result<PathBuf> {
    let op = old
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_prefix(UPDATE_PREFIX))
        .context("Invalid original update directory")?;
    let new = stage_path(executable, op)?;
    let mut owner = read_owner(&new, op)?;
    if old != stage_path(original, op)?
        || (owner.executable != original && owner.executable != executable)
    {
        bail!("The relocated directory belongs to another installation");
    }
    owner.executable = executable.to_owned();
    crate::atomic(&new.join("owner.json"), &serde_json::to_vec(&owner)?)?;
    Ok(new)
}

pub(super) fn verify_backup(record: &Journal, executable: &Path) -> Result<()> {
    if record.executable != executable
        || record.stage != stage_path(executable, &record.operation)?
        || record.backup != backup(&record.stage)?
        || read_owner(&record.stage, &record.operation)?.executable != executable
        || hash(&record.backup)? != record.original_hash
    {
        bail!(
            "Cannot verify the previous executable in {}",
            record.stage.display()
        );
    }
    Ok(())
}

// Resolve only direct children of the current installation. The old paths in
// the journal are for validation only, even when the original copy still exists.
pub(super) fn relocate(record: &mut Journal, executable: &Path) -> Result<bool> {
    if record.executable == executable {
        verify_backup(record, executable)?;
        return Ok(false);
    }
    if record.executable.file_name() != executable.file_name()
        || record.stage != stage_path(&record.executable, &record.operation)?
        || record.backup != record.stage.join("previous").join(BINARY)
    {
        bail!("Update did not belong to this installation");
    }
    let stage = stage_path(executable, &record.operation)?;
    let relocated = backup(&stage)?;
    let current = hash(executable)?;
    if hash(&relocated)? != record.original_hash
        || (current != record.original_hash && current != record.hash)
    {
        bail!("Cannot verify the relocated recovery copy");
    }
    rebase_stage(&record.stage, &record.executable, executable)?;
    record.previous = record
        .previous
        .iter()
        .filter_map(|path| rebase_stage(path, &record.executable, executable).ok())
        .collect();
    record.executable = executable.to_owned();
    record.stage = stage;
    record.backup = relocated;
    Ok(true)
}

// The recovery copy is itself the helper. Send the handoff over a private
// pipe, never a command line or a request supplied by the browser.
#[derive(Serialize, Deserialize)]
struct Handoff {
    parent: u32,
    ready: String,
    args: Vec<OsString>,
    journal: PathBuf,
    record: Journal,
}

pub(super) struct Helper(Option<Child>);

impl Helper {
    pub(super) fn start(record: &Journal, journal: &Path, args: &[OsString]) -> Result<Self> {
        let (ready, event) = process::new_ready_event()?;
        let bytes = serde_json::to_vec(&Handoff {
            parent: std::process::id(),
            ready,
            args: args.to_owned(),
            journal: journal.to_owned(),
            record: record.clone(),
        })?;
        let mut helper = Self(Some(
            Command::new(&record.backup)
                .arg(HELPER)
                .stdin(Stdio::piped())
                .spawn()
                .context("Cannot start the application update helper")?,
        ));
        let child = helper.0.as_mut().unwrap();
        let pipe = child.stdin.as_mut().unwrap();
        pipe.write_all(&u32::try_from(bytes.len())?.to_le_bytes())?;
        pipe.write_all(&bytes)?;
        if !process::await_ready(&event, child, 30_000)? {
            bail!("Another process is updating this executable or the helper failed to initialize");
        }
        Ok(helper)
    }

    pub(super) fn commit(mut self) -> Result<()> {
        self.0
            .as_mut()
            .unwrap()
            .stdin
            .take()
            .unwrap()
            .write_all(b"!")?;
        self.0.take();
        Ok(())
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            // No commit byte was sent. Reap the helper before Stage removes
            // the temporary directory containing its running image.
            drop(child.stdin.take());
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

pub fn run_helper() -> Result<bool> {
    if std::env::args_os().nth(1).is_none_or(|arg| arg != HELPER) {
        return Ok(false);
    }
    let path = fs::canonicalize(std::env::current_exe()?)?;
    if path.parent().and_then(Path::file_name) != Some("previous".as_ref())
        || std::env::args_os().len() != 2
    {
        bail!("Not an application update helper");
    }
    let mut pipe = std::io::stdin().lock();
    let mut size = [0; 4];
    pipe.read_exact(&mut size)?;
    let len = u32::from_le_bytes(size) as usize;
    if len > 1024 * 1024 {
        bail!("Invalid handoff length");
    }
    let mut bytes = vec![0; len];
    pipe.read_exact(&mut bytes)?;
    let mut launch: Handoff = serde_json::from_slice(&bytes)?;
    let record = &launch.record;
    let parent = process::parent(launch.parent, &record.executable)?;
    let profile = launch.validate(&path)?;
    let _install = acquire_install_lock(&record.executable)?;
    let _startup = process::startup_lock(&profile)?;
    process::notify_ready(&launch.ready)?;
    let mut commit = [0];
    if pipe.read_exact(&mut commit).is_err() || commit != *b"!" {
        return Ok(true);
    }
    process::wait_for_exit(&parent)?;
    drop(parent);
    launch.apply().with_context(|| {
        format!(
            "Windows update failed. Recovery copy: {}. Check profile compatibility before using it.",
            launch.record.backup.display()
        )
    })?;
    Ok(true)
}

impl Handoff {
    fn validate(&self, image: &Path) -> Result<PathBuf> {
        let record = &self.record;
        let exe = &record.executable;
        let args = Args::try_parse_from(
            std::iter::once(exe.as_os_str().to_owned()).chain(self.args.clone()),
        )?;
        let parent = exe.parent().context("Missing application directory")?;
        let profile = fs::canonicalize(args.data_dir.unwrap_or_else(|| parent.join("user")))?;
        real_directory(&profile.join("updates"))?;
        if self.journal != profile.join("updates").join("install.json")
            || record.stage != stage_path(exe, &record.operation)?
            || record.backup != image
            || backup(&record.stage)? != image
            || read_owner(&record.stage, &record.operation)?.executable != *exe
            || hash(image)? != record.original_hash
            || hash(exe)? != record.original_hash
            || !record
                .version
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-_".contains(&c))
            || version(&record.version).is_err()
        {
            bail!("Invalid application update handoff");
        }
        Ok(profile)
    }

    fn launch(&self, ready: &str) -> std::io::Result<Child> {
        Command::new(&self.record.executable)
            .args(&self.args)
            .env(process::READY, ready)
            .stdin(Stdio::null())
            .spawn()
    }

    fn apply(&mut self) -> Result<()> {
        let record = &self.record;
        let saved: Journal = serde_json::from_reader(platform_fs::read_file(&self.journal)?)?;
        if saved != *record {
            bail!("Installation journal changed during restart");
        }
        let root = record
            .stage
            .join(format!("feedtorrent-{}-windows-amd64", record.version));
        real_directory(&root)?;
        let candidate = root.join(BINARY);
        platform_fs::read_file(&candidate)?;
        let released = process::image_released(&record.executable);
        let current = hash(&record.executable)?;
        if (current != record.original_hash && current != record.hash)
            || hash(&candidate)? != record.hash
        {
            bail!("Application executable changed during restart");
        }

        let (ready, event) = process::new_ready_event()?;
        let replace = if current == record.hash {
            Ok(())
        } else {
            released.and_then(|()| platform_fs::replace(&candidate, &record.executable))
        };
        let child = match replace.and_then(|()| self.launch(&ready)) {
            Ok(child) => child,
            Err(error) => {
                self.restore()?;
                let _ = writeln!(
                    std::io::stderr(),
                    "Application update failed: {error}. Restored the previous executable."
                );
                self.launch(&ready)
                    .context("Cannot restart the restored executable")?
            }
        };
        // Creation succeeded. The new process can migrate the profile even
        // before binding HTTP. A later exit must never roll it back.
        if !process::await_ready(&event, &child, INFINITE)? {
            bail!("The new process exited before confirming ownership of its profile");
        }
        Ok(())
    }

    fn restore(&mut self) -> Result<()> {
        let record = &mut self.record;
        let current = hash(&record.executable)?;
        if current != record.original_hash {
            if current != record.hash || hash(&record.backup)? != record.original_hash {
                bail!("Cannot verify application recovery files");
            }
            let restore = record.stage.join("restore.exe");
            let mut file = platform_fs::private_file(&restore)?;
            std::io::copy(&mut platform_fs::read_file(&record.backup)?, &mut file)?;
            file.sync_all()?;
            drop(file);
            if hash(&restore)? != record.original_hash {
                bail!("Recovery copy changed");
            }
            platform_fs::replace(&restore, &record.executable)?;
        }
        record.status = "recovered".into();
        // A failed status write must not prevent launching the intact old
        // image. Its startup also recognizes the original hash in "restarting".
        if let Err(error) = crate::atomic(&self.journal, &serde_json::to_vec(record)?) {
            let _ = writeln!(
                std::io::stderr(),
                "Cannot record executable recovery: {error:#}"
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::updates::random_id;

    #[test]
    fn startup_gate_excludes_another_process_until_profile_ownership() {
        let path = std::env::temp_dir().join(random_id().unwrap());
        platform_fs::private_dir(&path).unwrap();
        let lease = process::startup_lock(&path).unwrap();
        assert_eq!(
            process::startup_lock(&path).unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        drop(lease);
        drop(process::startup_lock(&path).unwrap());
        fs::remove_dir(&path).unwrap();
    }

    #[test]
    fn moving_a_recovered_installation_verifies_its_copy_and_leaves_the_original_alone() {
        let dir = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(random_id().unwrap());
        let executable = dir.join("new").join(BINARY);
        let old = dir.join("old").join(BINARY);
        let operation = random_id().unwrap();
        let stage = stage_path(&executable, &operation).unwrap();
        let source = stage_path(&old, &operation).unwrap();
        let marker = serde_json::to_vec(&Owner {
            kind: OWNER.into(),
            operation: operation.clone(),
            executable: old.clone(),
        })
        .unwrap();
        for path in [&stage, &source] {
            platform_fs::private_dir_all(&path.join("previous")).unwrap();
            fs::write(path.join("owner.json"), &marker).unwrap();
        }
        let copy = stage.join("previous").join(BINARY);
        fs::write(&executable, b"restored").unwrap();
        fs::write(&copy, b"corrupted").unwrap();
        let mut record = Journal {
            operation,
            version: "v99.0.0".into(),
            executable: old,
            backup: source.join("previous").join(BINARY),
            stage: source.clone(),
            hash: "candidate".into(),
            status: "recovered".into(),
            previous: vec![dir.join("unrelated")],
            original_hash: hash(&executable).unwrap(),
        };
        assert!(relocate(&mut record, &executable).is_err());
        assert_eq!(fs::read(stage.join("owner.json")).unwrap(), marker);
        fs::write(&copy, b"restored").unwrap();
        assert!(relocate(&mut record, &executable).unwrap());
        assert_eq!(record.backup, copy);
        verify_backup(&record, &executable).unwrap();
        fs::write(&copy, b"tampered").unwrap();
        assert!(verify_backup(&record, &executable).is_err());
        assert!(record.previous.is_empty());
        assert_eq!(
            read_owner(&stage, &record.operation).unwrap().executable,
            executable
        );
        assert_eq!(fs::read(source.join("owner.json")).unwrap(), marker);
        fs::remove_dir_all(&dir).unwrap();
    }
}
