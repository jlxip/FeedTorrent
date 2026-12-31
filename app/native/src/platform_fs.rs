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
    private_file, replace, single_link, sync_dir, validate_path,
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
    let file = os::no_follow().read(true).open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || is_link(&meta) {
        return Err(io::Error::other("Not a regular file"));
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
