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
