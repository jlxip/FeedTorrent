use super::*;
use std::{
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{PathBuf, Prefix},
    ptr::{null, null_mut},
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{
            GetLastError, LocalFree, ERROR_ALREADY_EXISTS, GENERIC_WRITE, INVALID_HANDLE_VALUE,
        },
        Security::{
            Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SetSecurityInfo,
                SDDL_REVISION_1, SE_FILE_OBJECT,
            },
            GetSecurityDescriptorDacl, DACL_SECURITY_INFORMATION,
            PROTECTED_DACL_SECURITY_INFORMATION, SECURITY_ATTRIBUTES,
        },
        Storage::FileSystem::{
            CreateDirectoryW, CreateFileW, GetDiskFreeSpaceExW, GetFileInformationByHandle,
            MoveFileExW, BY_HANDLE_FILE_INFORMATION, CREATE_NEW, FILE_ATTRIBUTE_NORMAL,
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, READ_CONTROL, WRITE_DAC,
        },
        System::{SystemServices::MAXIMUM_ALLOWED, Threading::CreateEventW},
    },
};

fn wide(path: &Path) -> io::Result<Vec<u16>> {
    let mut name: Vec<_> = path.as_os_str().encode_wide().collect();
    if name.contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    name.push(0);
    Ok(name)
}

fn check(success: i32) -> io::Result<()> {
    if success == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(super) fn offline(error: &io::Error) -> bool {
    use windows_sys::Win32::Foundation::{
        ERROR_BAD_NETPATH, ERROR_BAD_NET_NAME, ERROR_DEVICE_NOT_CONNECTED, ERROR_INVALID_DRIVE,
        ERROR_NETWORK_UNREACHABLE, ERROR_NOT_CONNECTED, ERROR_NOT_READY, ERROR_NO_MEDIA_IN_DRIVE,
    };
    matches!(
        error.raw_os_error().map(|n| n as u32),
        Some(
            ERROR_BAD_NETPATH
                | ERROR_BAD_NET_NAME
                | ERROR_DEVICE_NOT_CONNECTED
                | ERROR_INVALID_DRIVE
                | ERROR_NETWORK_UNREACHABLE
                | ERROR_NOT_CONNECTED
                | ERROR_NOT_READY
                | ERROR_NO_MEDIA_IN_DRIVE
        )
    )
}

pub(crate) fn validate_path(path: &Path) -> io::Result<()> {
    for component in path.components() {
        let name = match component {
            Component::Prefix(prefix) => {
                if !path.is_absolute()
                    || matches!(prefix.kind(), Prefix::DeviceNS(_) | Prefix::Verbatim(_))
                {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "Invalid Windows path prefix",
                    ));
                }
                continue;
            }
            Component::Normal(name) => name.to_str().ok_or(io::ErrorKind::InvalidInput)?,
            _ => continue,
        };
        let stem = name
            .split('.')
            .next()
            .unwrap_or("")
            .trim_end()
            .to_ascii_uppercase();
        let device = matches!(
            stem.as_str(),
            "CON" | "NUL" | "AUX" | "PRN" | "CONIN$" | "CONOUT$"
        ) || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|s| s.chars().count() == 1 && "0123456789¹²³".contains(s));
        if device
            || name.ends_with([' ', '.'])
            || name.contains(['<', '>', ':', '"', '/', '\\', '|', '?', '*'])
            || name.chars().any(char::is_control)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("Reserved or ambiguous Windows path component: {name}"),
            ));
        }
    }
    Ok(())
}

// Keep canonical paths for internal identity, but use ordinary paths in the interface.
pub(crate) fn display_path(path: &Path) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path.to_owned();
    };
    if let Some(share) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{share}"))
    } else {
        PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(s))
    }
}

pub(crate) fn comparison_key(path: &Path) -> PathBuf {
    PathBuf::from(display_path(path).to_string_lossy().to_lowercase())
}

pub(crate) fn is_link(meta: &Metadata) -> bool {
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

pub(super) fn no_follow() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    options
}

pub(super) fn open_entry(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    if is_link(&file.metadata()?) {
        return Err(io::Error::other("Reparse points are not supported"));
    }
    Ok(file)
}

fn info(file: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut result = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the live file owns the handle and result is a writable output buffer.
    check(unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut result) })?;
    Ok(result)
}

pub(crate) fn identity(file: &File) -> io::Result<(u64, u64)> {
    let info = info(file)?;
    Ok((
        u64::from(info.dwVolumeSerialNumber),
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}

pub(crate) fn path_identity(path: &Path, _: &Metadata) -> io::Result<(u64, u64)> {
    identity(&open_entry(path)?)
}

pub(crate) fn single_link(path: &Path, _: &Metadata) -> io::Result<bool> {
    Ok(info(&open_entry(path)?)?.nNumberOfLinks == 1)
}

pub(super) fn single_file(file: &File) -> io::Result<bool> {
    Ok(info(file)?.nNumberOfLinks == 1)
}

// The event's existence is the lock. A handle can move between threads, and
// the kernel removes the object on the last close, even after a crash.
pub(super) fn lock_root(directory: &File) -> io::Result<OwnedHandle> {
    let (volume, index) = identity(directory)?;
    let name = wide(Path::new(&format!(
        r"Global\FeedTorrent-Torrents-{volume:x}-{index:x}"
    )))?;
    // SAFETY: name is NUL terminated. Do not lose the creation status to another API call.
    let handle = unsafe { CreateEventW(null(), 1, 0, name.as_ptr()) };
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    let existing = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    // SAFETY: CreateEventW returned one owned kernel handle, including on collision.
    let guard = unsafe { OwnedHandle::from_raw_handle(handle) };
    if existing {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    Ok(guard)
}

pub(crate) fn available(path: &Path) -> io::Result<u64> {
    let path = wide(path)?;
    let mut free = 0;
    // SAFETY: path is NUL terminated and free points to a writable u64.
    check(unsafe { GetDiskFreeSpaceExW(path.as_ptr(), &mut free, null_mut(), null_mut()) })?;
    Ok(free)
}

// Create private objects with a protected DACL from the first byte. Do not
// change permissions on user-selected directories that already exist.
fn private<T>(create: impl FnOnce(&SECURITY_ATTRIBUTES) -> io::Result<T>) -> io::Result<T> {
    let mut attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        ..Default::default()
    };
    // SAFETY: the constant is terminated, and the allocated descriptor stays live
    // through the synchronous create call. OW = owner rights, SY = local system.
    check(unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            w!("D:P(A;OICI;FA;;;OW)(A;OICI;FA;;;SY)"),
            SDDL_REVISION_1,
            &mut attributes.lpSecurityDescriptor,
            null_mut(),
        )
    })?;
    let result = create(&attributes);
    // SAFETY: the conversion API allocated this descriptor with LocalAlloc.
    unsafe { LocalFree(attributes.lpSecurityDescriptor) };
    result
}

// Renaming a legacy manifest preserves its old ACL. Copying an installation
// can instead inherit the destination's ACL. Only protect the profile's own
// single-link manifests, through the same handle that was inspected.
pub(crate) fn protect_file(path: &Path) -> anyhow::Result<()> {
    use anyhow::Context;
    set_private_acl(path, false).with_context(|| {
        format!(
            "Cannot protect {}. Use a folder where you can change file permissions.",
            display_path(path).display()
        )
    })
}

// Only application-owned directories may have their existing ACL replaced.
pub(crate) fn protect_dir(path: &Path) -> io::Result<()> {
    set_private_acl(path, true)
}

fn set_private_acl(path: &Path, directory: bool) -> io::Result<()> {
    // SetSecurityInfo documents MAXIMUM_ALLOWED handles as non-propagating:
    // https://learn.microsoft.com/windows/win32/api/aclapi/nf-aclapi-setsecurityinfo
    // Use this for directories so changing one checked object cannot change
    // unexamined children. Files still request only their required rights.
    let file = no_follow()
        .custom_flags(
            FILE_FLAG_OPEN_REPARSE_POINT
                | if directory {
                    FILE_FLAG_BACKUP_SEMANTICS
                } else {
                    0
                },
        )
        .access_mode(if directory {
            MAXIMUM_ALLOWED
        } else {
            FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC
        })
        .share_mode(FILE_SHARE_READ)
        .open(path)?;
    let meta = file.metadata()?;
    if is_link(&meta)
        || if directory {
            !meta.is_dir()
        } else {
            !meta.is_file() || info(&file)?.nNumberOfLinks != 1
        }
    {
        return Err(io::Error::other("Unsafe private object"));
    }
    private(|attributes| {
        let (mut present, mut acl, mut defaulted) = (0, null_mut(), 0);
        // SAFETY: private keeps the descriptor and its DACL alive for this call.
        check(unsafe {
            GetSecurityDescriptorDacl(
                attributes.lpSecurityDescriptor,
                &mut present,
                &mut acl,
                &mut defaulted,
            )
        })?;
        if present == 0 || acl.is_null() {
            return Err(io::Error::other("Missing private ACL"));
        }
        // SAFETY: the live handle identifies the checked object. SetSecurityInfo
        // fails if MAXIMUM_ALLOWED did not grant WRITE_DAC; that error propagates.
        // Owner and group are unchanged.
        let error = unsafe {
            SetSecurityInfo(
                file.as_raw_handle(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                acl,
                null(),
            )
        };
        if error != 0 {
            return Err(io::Error::from_raw_os_error(error as i32));
        }
        Ok(())
    })
}

pub(crate) fn private_file(path: &Path) -> io::Result<File> {
    let name = wide(path)?;
    private(|attributes| {
        // SAFETY: name and descriptor stay live for the call. CREATE_NEW cannot
        // follow an existing destination or truncate an unrelated file.
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                attributes,
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the new file handle is owned exclusively by the returned File.
        Ok(unsafe { File::from_raw_handle(handle) })
    })
}

pub(crate) fn private_dir(path: &Path) -> io::Result<()> {
    let name = wide(path)?;
    // SAFETY: name and descriptor are valid for this synchronous call.
    private(|attributes| check(unsafe { CreateDirectoryW(name.as_ptr(), attributes) }))
}

pub(crate) fn private_dir_all(path: &Path) -> io::Result<()> {
    if path.as_os_str().is_empty() {
        return Ok(());
    }
    if path.is_dir() {
        for parent in path.ancestors().filter(|p| !p.as_os_str().is_empty()) {
            if is_link(&fs::symlink_metadata(parent)?) {
                return Err(io::Error::other("Reparse point in private directory path"));
            }
        }
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        private_dir_all(parent)?;
    }
    match private_dir(path) {
        Err(e)
            if e.kind() == io::ErrorKind::AlreadyExists
                && fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !is_link(&m)) =>
        {
            Ok(())
        }
        result => result,
    }
}

// Directory handles do not support Unix fsync. Every saved file is flushed
// before its write-through rename, with no cross-device copy fallback.
pub(crate) fn sync_dir(path: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() || is_link(&meta) {
        return Err(io::Error::other("Storage directory changed"));
    }
    Ok(())
}

fn rename(from: &Path, to: &Path, flags: u32) -> io::Result<()> {
    let from = wide(from)?;
    let to = wide(to)?;
    // SAFETY: both paths are NUL terminated and live for the duration of the call.
    check(unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH | flags) })
}

pub(crate) fn replace(from: &Path, to: &Path) -> io::Result<()> {
    rename(from, to, MOVEFILE_REPLACE_EXISTING)
}

pub(crate) fn move_new(from: &Path, to: &Path) -> io::Result<()> {
    rename(from, to, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_devices_streams_and_ambiguous_names_without_banning_long_normal_paths() {
        for name in [
            r"aux",
            r"COM1.txt",
            r"sub\con .txt",
            "foo.",
            "foo ",
            "x:stream",
            r"folder\LPT³.txt",
            r"\\.\pipe\hidden",
            r"\\?\GLOBALROOT\Device",
            r"C:relative",
            r"C:\folder\NUL.mp4",
            r"C:\user\bad?name",
        ] {
            assert!(validate_path(Path::new(name)).is_err(), "{name}");
        }
        let base = Path::new(r"\\?\C:\pruebas\Vídeos 2026");
        validate_path(base).unwrap();
        assert_eq!(display_path(base), Path::new(r"C:\pruebas\Vídeos 2026"));
        validate_member(Path::new("sub/COM10.txt")).unwrap();
        assert!(validate_member(Path::new(r"sub\..\other")).is_err());
        assert!(validate_member(Path::new(r"\outside")).is_err());
        assert!(validate_member(base).is_err());
        assert_eq!(
            display_path(Path::new(r"\\?\UNC\server\folder\file")),
            Path::new(r"\\server\folder\file")
        );
    }
}
