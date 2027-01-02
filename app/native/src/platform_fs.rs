use std::{
    fs::{self, File, Metadata, OpenOptions},
    io,
    path::{Component, Path},
};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix as os;
#[cfg(windows)]
mod windows;
pub(crate) use os::{
    available, identity, is_link, move_new, path_identity, private_dir, private_dir_all,
    private_file, protect_dir, replace, single_link, sync_dir, validate_path,
};
#[cfg(windows)]
use windows as os;
#[cfg(windows)]
pub(crate) use windows::{comparison_key, display_path, protect_file};

#[cfg(unix)]
pub(crate) fn display_path(path: &Path) -> &Path {
    path
}

pub(crate) fn location_exists(path: &Path) -> io::Result<bool> {
    #[cfg(unix)]
    {
        path.try_exists()
    }
    #[cfg(windows)]
    {
        match path.try_exists() {
            Err(e) if windows::offline(&e) => Ok(false),
            result => result,
        }
    }
}

pub(crate) fn validate_member(path: &Path) -> io::Result<()> {
    if path.as_os_str().is_empty() || !path.components().all(|c| matches!(c, Component::Normal(_)))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid torrent member path",
        ));
    }
    validate_path(path)
}

pub(crate) struct DirectoryLock {
    directory: File,
    #[cfg(windows)]
    _guard: std::os::windows::io::OwnedHandle,
}

impl DirectoryLock {
    pub(crate) fn acquire(path: &Path) -> io::Result<Self> {
        let directory = os::open_entry(path)?;
        if !directory.metadata()?.is_dir() {
            return Err(io::Error::other("Not a torrent directory"));
        }
        #[cfg(unix)]
        directory.try_lock()?;
        #[cfg(windows)]
        let _guard = windows::lock_root(&directory)?;
        Ok(Self {
            directory,
            #[cfg(windows)]
            _guard,
        })
    }

    pub(crate) fn holds(&self, path: &Path) -> bool {
        fs::symlink_metadata(path).is_ok_and(|meta| {
            meta.is_dir() && !is_link(&meta)
                && matches!((identity(&self.directory), path_identity(path, &meta)), (Ok(a), Ok(b)) if a == b)
        })
    }
}

pub(crate) fn read_file(path: &Path) -> io::Result<File> {
    let mut options = os::no_follow();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Classify special files without waiting for a FIFO writer. Regular
        // files retain ordinary read semantics; reject other types below.
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.read(true).open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || is_link(&meta) {
        return Err(io::Error::other("Not a regular file"));
    }
    Ok(file)
}

pub(crate) fn read_single_file(path: &Path) -> io::Result<File> {
    let file = read_file(path)?;
    if !os::single_file(&file)? {
        return Err(io::Error::other("Not a single-link file"));
    }
    Ok(file)
}

// Keep the name short even for maximum-length catalog entries. A distinct
// numeric stem avoids staging on top of the target and lets the author
// transaction journal recognize interrupted writes.
pub(crate) fn staging_path(dir: &Path, target: &Path, extension: &str) -> std::path::PathBuf {
    let stem = if target.file_stem().is_some_and(|s| s == "0") {
        "1"
    } else {
        "0"
    };
    dir.join(format!("{stem}.{extension}"))
}

pub(crate) fn atomic_write(path: &Path, data: &[u8]) -> io::Result<()> {
    atomic_write_from(
        path.parent()
            .ok_or_else(|| io::Error::other("Missing parent"))?,
        path,
        data,
    )
}

// On Unix a directory can allow replacement without allowing it to be
// opened for syncing. Acquire that handle before exposing the new contents.
fn prepare_sync(dir: &Path) -> io::Result<impl FnOnce() -> io::Result<()> + '_> {
    #[cfg(unix)]
    {
        let handle = File::open(dir)?;
        Ok(move || handle.sync_all())
    }
    #[cfg(windows)]
    {
        Ok(move || sync_dir(dir))
    }
}

/// Keep unfinished writes outside directories whose contents are a manifest.
pub(crate) fn atomic_write_from(staging: &Path, path: &Path, data: &[u8]) -> io::Result<()> {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    use std::{
        io::Write,
        sync::atomic::{AtomicU64, Ordering},
    };
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("Missing parent"))?;
    let sync_parent = prepare_sync(parent)?;
    let sync_staging = (staging != parent)
        .then(|| prepare_sync(staging))
        .transpose()?;
    static NEXT: AtomicU64 = AtomicU64::new(1);
    // A previous process may have stopped before replacing the destination.
    let (tmp, mut file) = loop {
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        let tmp = staging_path(staging, path, &format!("tmp-{number}"));
        match private_file(&tmp) {
            Ok(file) => break (tmp, file),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    };
    let result = (|| {
        file.write_all(data)?;
        #[cfg(unix)]
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        file.sync_all()?;
        drop(file);
        replace(&tmp, path)
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    sync_parent()?;
    if let Some(sync) = sync_staging {
        sync()?;
    }
    Ok(())
}

pub(crate) fn append_file(path: &Path, create: bool) -> io::Result<File> {
    if create {
        return private_file(path);
    }
    #[cfg(unix)]
    let file = os::no_follow().append(true).open(path)?;
    #[cfg(windows)]
    let file = {
        use io::Seek;
        // FlushFileBuffers needs write access, not an append-only handle.
        let mut file = os::no_follow().write(true).open(path)?;
        file.seek(io::SeekFrom::End(0))?;
        file
    };
    let meta = file.metadata()?;
    if !meta.is_file() || is_link(&meta) || !single_link(path, &meta)? {
        return Err(io::Error::other("Unsafe partial copy"));
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn regular_reader_rejects_fifo_without_waiting_for_a_writer() {
        use std::{
            ffi::CString,
            os::unix::{ffi::OsStrExt, fs::FileTypeExt},
            process::Command,
            time::{Duration, Instant, SystemTime, UNIX_EPOCH},
        };
        const CHILD_PATH: &str = "FEEDTORRENT_FIFO_READ_FIXTURE";
        if let Some(path) = std::env::var_os(CHILD_PATH) {
            assert!(read_single_file(Path::new(&path)).is_err());
            return;
        }
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("feedtorrent-fifo-{}-{nonce}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("import.json");
        let name = CString::new(path.as_os_str().as_bytes()).unwrap();
        // SAFETY: name is a live NUL-terminated path in our temporary directory.
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        // Bound the entire open in a child so a future blocking regression
        // cannot leave the test process or a background thread stuck.
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "platform_fs::tests::regular_reader_rejects_fifo_without_waiting_for_a_writer",
                "--nocapture",
            ])
            .env(CHILD_PATH, &path)
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break Some(status);
            }
            if Instant::now() >= deadline {
                child.kill().unwrap();
                child.wait().unwrap();
                break None;
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        let preserved = fs::symlink_metadata(&path).unwrap().file_type().is_fifo();
        fs::remove_dir_all(dir).unwrap();
        assert!(
            status.is_some_and(|status| status.success()),
            "FIFO classification did not finish successfully"
        );
        assert!(preserved);
    }

    #[test]
    fn single_file_reader_preserves_bytes_and_rejects_shared_or_symbolic_entries() {
        use std::io::Read;
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "feedtorrent-single-file-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir(&dir).unwrap();
        let original = dir.join("original");
        fs::write(&original, b"ordinary file").unwrap();
        let mut bytes = vec![];
        read_single_file(&original)
            .unwrap()
            .read_to_end(&mut bytes)
            .unwrap();
        assert_eq!(bytes, b"ordinary file");
        let shared = dir.join("shared");
        fs::hard_link(&original, &shared).unwrap();
        assert!(read_single_file(&shared).is_err());
        assert!(read_single_file(&original).is_err());
        #[cfg(unix)]
        {
            let symbolic = dir.join("symbolic");
            std::os::unix::fs::symlink(&original, &symbolic).unwrap();
            assert!(read_single_file(&symbolic).is_err());
        }
        assert_eq!(fs::read(&original).unwrap(), b"ordinary file");
        fs::remove_file(shared).unwrap();
        assert!(read_single_file(&original).is_ok());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn staging_never_reuses_or_extends_a_catalog_filename() {
        for name in ["payload.tmp-1", "0.TMP-1", "1.tmp-1", &"x".repeat(255)] {
            let path = Path::new("catalog").join(name);
            for extension in ["tmp-1", "copy-0123456789abcdef0123456789abcdef"] {
                let staged = staging_path(path.parent().unwrap(), &path, extension);
                let storage = Path::new("storage");
                let temp = staging_path(storage, &storage.join(&path), extension);
                assert_eq!(temp.parent(), Some(storage));
                assert!(!staged.as_os_str().eq_ignore_ascii_case(path.as_os_str()));
                assert!(staged.file_name().unwrap().len() <= 255);
            }
        }
    }
}
