use super::*;
use std::os::unix::{
    ffi::OsStrExt,
    fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
};

pub(crate) fn validate_path(_: &Path) -> io::Result<()> {
    Ok(())
}

pub(crate) fn is_link(meta: &Metadata) -> bool {
    meta.is_symlink()
}

pub(super) fn no_follow() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.custom_flags(libc::O_NOFOLLOW);
    options
}

pub(super) fn open_entry(path: &Path) -> io::Result<File> {
    no_follow().read(true).open(path)
}

pub(crate) fn identity(file: &File) -> io::Result<(u64, u64)> {
    let meta = file.metadata()?;
    Ok((meta.dev(), meta.ino()))
}

pub(crate) fn path_identity(_: &Path, meta: &Metadata) -> io::Result<(u64, u64)> {
    Ok((meta.dev(), meta.ino()))
}

pub(crate) fn single_link(_: &Path, meta: &Metadata) -> io::Result<bool> {
    Ok(meta.nlink() == 1)
}

pub(super) fn single_file(file: &File) -> io::Result<bool> {
    Ok(file.metadata()?.nlink() == 1)
}

pub(crate) fn private_file(path: &Path) -> io::Result<File> {
    let file = no_follow()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    #[cfg(target_os = "macos")]
    {
        let meta = file.metadata()?;
        if !meta.is_file() || meta.nlink() != 1 {
            return Err(io::Error::other("Not a private file"));
        }
        clear_acl(&file)?;
    }
    Ok(file)
}

pub(crate) fn private_dir(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new().mode(0o700).create(path)?;
    #[cfg(target_os = "macos")]
    protect_dir(path)?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn private_dir_all(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create(path)
}

#[cfg(target_os = "macos")]
pub(crate) fn private_dir_all(path: &Path) -> io::Result<()> {
    // Existing ancestors may belong to the user. Clear ACLs only on the
    // components we create, before any private data is written beneath them.
    if path.as_os_str().is_empty() {
        return Ok(());
    }
    match private_dir(path) {
        Ok(()) => return Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            let meta = fs::symlink_metadata(path)?;
            return if meta.is_dir() && !is_link(&meta) {
                Ok(())
            } else {
                Err(e)
            };
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("No parent directory"))?;
    private_dir_all(parent)?;
    match private_dir(path) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            let meta = fs::symlink_metadata(path)?;
            if meta.is_dir() && !is_link(&meta) {
                Ok(())
            } else {
                Err(e)
            }
        }
        result => result,
    }
}

#[cfg(target_os = "macos")]
fn clear_acl(file: &File) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    unsafe extern "C" {
        fn acl_init(count: libc::c_int) -> *mut libc::c_void;
        fn acl_set_fd(fd: libc::c_int, acl: *mut libc::c_void) -> libc::c_int;
        fn acl_free(acl: *mut libc::c_void) -> libc::c_int;
    }
    // Darwin checks extended ACLs before BSD mode bits. An initialized empty
    // ACL removes inherited/explicit entries on this descriptor only.
    // SAFETY: acl_init returns an owned ACL; file remains open during the call.
    let acl = unsafe { acl_init(0) };
    if acl.is_null() {
        return Err(io::Error::last_os_error());
    }
    let result = if unsafe { acl_set_fd(file.as_raw_fd(), acl) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    };
    // SAFETY: release exactly the allocation returned by acl_init.
    unsafe { acl_free(acl) };
    result
}

// Only call this for application-owned directories, never a selected parent.
pub(crate) fn protect_dir(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let directory = open_entry(path)?;
    if !directory.metadata()?.is_dir() {
        return Err(io::Error::other("Not a private directory"));
    }
    directory.set_permissions(fs::Permissions::from_mode(0o700))?;
    #[cfg(target_os = "macos")]
    clear_acl(&directory)?;
    let current = fs::symlink_metadata(path)?;
    if is_link(&current) || identity(&directory)? != path_identity(path, &current)? {
        return Err(io::Error::other("Private directory changed"));
    }
    Ok(())
}

pub(crate) fn sync_dir(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

pub(crate) fn replace(from: &Path, to: &Path) -> io::Result<()> {
    fs::rename(from, to)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) fn move_new(from: &Path, to: &Path) -> io::Result<()> {
    let source = std::ffi::CString::new(from.as_os_str().as_bytes())?;
    let target = std::ffi::CString::new(to.as_os_str().as_bytes())?;
    // SAFETY: both paths are NUL terminated and live for the duration of the call.
    #[cfg(target_os = "macos")]
    let result = unsafe { libc::renamex_np(source.as_ptr(), target.as_ptr(), libc::RENAME_EXCL) };
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            source.as_ptr(),
            libc::AT_FDCWD,
            target.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(crate) fn move_new(from: &Path, to: &Path) -> io::Result<()> {
    match fs::symlink_metadata(to) {
        Ok(_) => Err(io::ErrorKind::AlreadyExists.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => fs::rename(from, to),
        Err(e) => Err(e),
    }
}

pub(crate) fn available(path: &Path) -> io::Result<u64> {
    let path = std::ffi::CString::new(path.as_os_str().as_bytes())?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: path is NUL terminated; statvfs initializes stat on success.
    if unsafe { libc::statvfs(path.as_ptr(), stat.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let stat = unsafe { stat.assume_init() };
    let unit = if stat.f_frsize == 0 {
        stat.f_bsize
    } else {
        stat.f_frsize
    };
    let bytes = u128::from(stat.f_bavail) * u128::from(unit);
    Ok(bytes.try_into().unwrap_or(u64::MAX))
}

#[cfg(all(test, target_os = "macos"))]
mod acl_tests {
    use super::*;
    use std::{io::Write, os::unix::fs::PermissionsExt, process::Command};

    struct Fixture(std::path::PathBuf);
    impl Fixture {
        fn new() -> Self {
            let nonce = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir()
                .join(format!("feedtorrent-acl-{}-{nonce}", std::process::id()));
            fs::create_dir(&path).unwrap();
            let fixture = Self(path);
            let output = Command::new("/bin/chmod")
                .args([
                    "+a",
                    "everyone allow read,execute,file_inherit,directory_inherit",
                ])
                .arg(&fixture.0)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            fixture
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn acl(path: &Path) -> String {
        let output = Command::new("/bin/ls")
            .arg("-lde")
            .arg(path)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .skip(1)
            .collect::<Vec<_>>()
            .join("\n")
    }
    fn assert_private(path: &Path, mode: u32) {
        assert!(acl(path).is_empty(), "ACL remains on {}", path.display());
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            mode
        );
    }

    #[test]
    fn private_creation_clears_inherited_acl_and_preserves_existing_parents() {
        let fixture = Fixture::new();
        let parent = &fixture.0;
        let ordinary = parent.join("ordinary");
        fs::write(&ordinary, b"ordinary fixture").unwrap();
        assert!(acl(&ordinary).contains("inherited"));
        let existing = parent.join("existing");
        fs::create_dir(&existing).unwrap();
        let parent_acl = acl(parent);
        let existing_acl = acl(&existing);
        assert!(!parent_acl.is_empty());
        assert!(!existing_acl.is_empty());
        let file = parent.join("private-file");
        let mut handle = private_file(&file).unwrap();
        assert_private(&file, 0o600);
        handle.write_all(b"private fixture").unwrap();
        drop(handle);
        let directory = parent.join("private-dir");
        private_dir(&directory).unwrap();
        assert_private(&directory, 0o700);
        let nested = existing.join("new").join("nested");
        private_dir_all(&nested).unwrap();
        private_dir_all(&nested).unwrap();
        assert_private(nested.parent().unwrap(), 0o700);
        assert_private(&nested, 0o700);
        assert_eq!(acl(parent), parent_acl);
        assert_eq!(acl(&existing), existing_acl);
        assert_eq!(fs::read(file).unwrap(), b"private fixture");
        assert_eq!(fs::read(ordinary).unwrap(), b"ordinary fixture");
    }

    #[test]
    fn managed_root_acl_repair_is_nonrecursive_and_preserves_parent() {
        let fixture = Fixture::new();
        let parent = &fixture.0;
        let root = parent.join("publishing-assets");
        fs::create_dir(&root).unwrap();
        let retained = root.join("retained");
        fs::write(&retained, b"retained fixture").unwrap();
        let parent_acl = acl(parent);
        let retained_acl = acl(&retained);
        assert!(acl(&root).contains("inherited"));
        assert!(retained_acl.contains("inherited"));
        private_dir_all(&root).unwrap();
        assert!(!acl(&root).is_empty());
        protect_dir(&root).unwrap();
        assert_private(&root, 0o700);
        assert_eq!(acl(parent), parent_acl);
        assert_eq!(acl(&retained), retained_acl);
        assert_eq!(fs::read(retained).unwrap(), b"retained fixture");
        let link = parent.join("linked-parent");
        std::os::unix::fs::symlink(parent, &link).unwrap();
        assert!(protect_dir(&link).is_err());
        assert_eq!(acl(parent), parent_acl);
    }
}
