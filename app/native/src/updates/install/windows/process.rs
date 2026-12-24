use crate::{platform_fs, updates::random_id};
use anyhow::{bail, Context, Result};
use std::{
    ffi::OsString,
    fs, io,
    os::windows::{
        ffi::OsStringExt,
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle},
    },
    path::{Path, PathBuf},
    process::Child,
    ptr::null,
    sync::Mutex,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{
        GetLastError, ERROR_ALREADY_EXISTS, ERROR_SHARING_VIOLATION, WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    System::Threading::{
        CreateEventW, OpenEventW, OpenProcess, QueryFullProcessImageNameW, SetEvent,
        WaitForMultipleObjects, WaitForSingleObject, EVENT_MODIFY_STATE, INFINITE,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    },
};

pub(super) const READY: &str = "FEEDTORRENT_UPDATE_READY_EVENT";
const READY_PREFIX: &str = r"Local\FeedTorrent-Ready-";

fn owned(handle: RawHandle) -> io::Result<OwnedHandle> {
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: CreateEventW, OpenEventW and OpenProcess each transfer one
    // owned kernel handle to the caller on success.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn create(name: &str) -> io::Result<OwnedHandle> {
    let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
    // SAFETY: name is NUL terminated. Preserve the status before any other call.
    let handle = unsafe { CreateEventW(null(), 1, 0, wide.as_ptr()) };
    let exists = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    let event = owned(handle)?;
    if exists {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    Ok(event)
}

fn open(name: &str) -> io::Result<OwnedHandle> {
    let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
    // SAFETY: name is NUL terminated; request only permission to signal.
    owned(unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, wide.as_ptr()) })
}

fn signal(event: &OwnedHandle) -> io::Result<()> {
    // SAFETY: the event stays open for this call.
    if unsafe { SetEvent(event.as_raw_handle()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(super) fn stop_probe(pid: u32) -> Result<()> {
    signal(&open(&format!(r"Local\FeedTorrent-Isolated-Quit-{pid}"))?)?;
    Ok(())
}

pub(super) fn new_ready_event() -> Result<(String, OwnedHandle)> {
    let name = format!("{READY_PREFIX}{}", random_id()?);
    let handle = create(&name)?;
    Ok((name, handle))
}

fn ready_event(name: &str) -> Result<OwnedHandle> {
    if !name
        .strip_prefix(READY_PREFIX)
        .is_some_and(super::operation_id)
    {
        bail!("Invalid restart event");
    }
    Ok(open(name)?)
}

pub(super) fn notify_ready(name: &str) -> Result<()> {
    signal(&ready_event(name)?)?;
    Ok(())
}

pub(super) fn await_ready(event: &OwnedHandle, child: &Child, timeout: u32) -> Result<bool> {
    let handles = [event.as_raw_handle(), child.as_raw_handle()];
    // SAFETY: handles contains two live waitable objects for the entire call.
    match unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, timeout) } {
        WAIT_OBJECT_0 => Ok(true),
        n if n == WAIT_OBJECT_0 + 1 => Ok(false),
        WAIT_TIMEOUT => bail!("Timed out waiting for the update helper"),
        _ => Err(io::Error::last_os_error().into()),
    }
}

pub(super) fn parent(pid: u32, executable: &Path) -> Result<OwnedHandle> {
    // SAFETY: the process is still alive and waiting for our acknowledgement.
    // Once opened, the handle remains tied to that process despite PID reuse.
    let handle = owned(unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    })?;
    let mut buffer = vec![0u16; 32_768];
    let mut len = buffer.len() as u32;
    // SAFETY: len is the capacity in UTF-16 code units; the vector is writable.
    if unsafe {
        QueryFullProcessImageNameW(handle.as_raw_handle(), 0, buffer.as_mut_ptr(), &mut len)
    } == 0
    {
        return Err(io::Error::last_os_error().into());
    }
    let path = PathBuf::from(OsString::from_wide(&buffer[..len as usize]));
    if fs::canonicalize(path)? != executable {
        bail!("Unexpected application process");
    }
    Ok(handle)
}

pub(super) fn wait_for_exit(parent: &OwnedHandle) -> Result<()> {
    // SAFETY: parent is an open process handle with PROCESS_SYNCHRONIZE.
    if unsafe { WaitForSingleObject(parent.as_raw_handle(), INFINITE) } != WAIT_OBJECT_0 {
        return Err(io::Error::last_os_error().into());
    }
    Ok(())
}

// Process termination can be signaled while the old image is still open.
// Wait only for this sharing violation, before checking hashes and replacing once.
pub(super) fn image_released(path: &Path) -> io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match fs::OpenOptions::new().read(true).share_mode(0).open(path) {
            Err(e)
                if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32)
                    && Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(25))
            }
            result => return result.map(drop),
        }
    }
}

// Keep the startup gate closed while acquiring instance.lock. The helper
// acquires the same gate before acknowledging the old instance, and keeps it
// until the relaunched process owns instance.lock or has already exited.
pub(super) fn startup_lock(dir: &Path) -> io::Result<OwnedHandle> {
    let (volume, index) = platform_fs::path_identity(dir, &fs::symlink_metadata(dir)?)?;
    create(&format!(r"Global\FeedTorrent-Startup-{volume:x}-{index:x}"))
}

enum Startup {
    Normal(OwnedHandle),
    Restart(OwnedHandle),
}

static STARTUP: Mutex<Option<Startup>> = Mutex::new(None);

pub fn guard_profile(dir: &Path) -> Result<()> {
    let gate = match std::env::var(READY) {
        Ok(name) => {
            // The token is private to this launch and must not reach probes.
            std::env::remove_var(READY);
            Startup::Restart(ready_event(&name)?)
        }
        Err(_) => Startup::Normal(
            startup_lock(dir).context("Another process is starting or updating this profile")?,
        ),
    };
    *STARTUP.lock().unwrap() = Some(gate);
    Ok(())
}

pub fn profile_ready() -> Result<()> {
    match STARTUP.lock().unwrap().take() {
        Some(Startup::Restart(event)) => signal(&event)?,
        Some(Startup::Normal(guard)) => drop(guard),
        None => bail!("Missing application startup guard"),
    }
    Ok(())
}
