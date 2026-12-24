use super::tray::Tray;
use anyhow::{bail, Context, Result};
use std::{
    ffi::OsStr,
    io::{self, Write},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Component, Path, Prefix},
    ptr::{null, null_mut},
    sync::Arc,
};
use windows_sys::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{GetLastError, ERROR_ALREADY_EXISTS},
        Storage::FileSystem::{GetFileType, FILE_TYPE_DISK, FILE_TYPE_PIPE},
        System::{
            Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED},
            Console::{
                AttachConsole, GetConsoleWindow, GetStdHandle, ATTACH_PARENT_PROCESS,
                STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
            },
            Threading::{CreateEventW, SetEvent, WaitForSingleObject, INFINITE},
        },
        UI::{
            Shell::{SHOpenFolderAndSelectItems, SHParseDisplayName, ShellExecuteW},
            WindowsAndMessaging::{GetShellWindow, MessageBoxW, MB_ICONERROR, SW_SHOWNORMAL},
        },
    },
};

fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain([0]).collect()
}

fn redirected(handle: u32) -> bool {
    // SAFETY: GetFileType also accepts invalid or missing standard handles.
    matches!(
        unsafe { GetFileType(GetStdHandle(handle)) },
        FILE_TYPE_PIPE | FILE_TYPE_DISK
    )
}

pub fn init_console() {
    // The GUI subsystem avoids a console on double-click. Leave redirected
    // handles alone, including the pipes used by --version and update probes.
    if ![STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE]
        .into_iter()
        .any(redirected)
    {
        unsafe { AttachConsole(ATTACH_PARENT_PROCESS) };
    }
}

fn terminal() -> bool {
    redirected(STD_ERROR_HANDLE) || unsafe { !GetConsoleWindow().is_null() }
}

pub fn report_error(error: &str) {
    let _ = writeln!(io::stderr(), "{error}");
    if !terminal()
        && !std::env::args_os().any(|arg| arg == "--isolated")
        && unsafe { !GetShellWindow().is_null() }
    {
        let message = wide(OsStr::new(error));
        unsafe {
            MessageBoxW(
                null_mut(),
                message.as_ptr(),
                w!("FeedTorrent"),
                MB_ICONERROR,
            )
        };
    }
}

fn shell(action: impl FnOnce() -> Result<()>) -> Result<()> {
    // Shell extensions run on the calling thread. Balance both S_OK and S_FALSE.
    let hr = unsafe { CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32) };
    if hr < 0 {
        bail!("Could not initialize Windows Shell ({hr:#x})");
    }
    let result = action();
    unsafe { CoUninitialize() };
    result
}

fn execute(verb: PCWSTR, target: &[u16]) -> Result<()> {
    // SAFETY: callers supply constant verbs and NUL-terminated UTF-16 targets.
    let result = unsafe {
        ShellExecuteW(
            null_mut(),
            verb,
            target.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize <= 32 {
        bail!(
            "Windows Shell failed to open the item ({})",
            result as isize
        );
    }
    Ok(())
}

pub fn open_browser(url: &str) -> Result<()> {
    shell(|| execute(w!("open"), &wide(OsStr::new(url)))).context("Could not open browser")
}

fn shell_path(path: &Path) -> Vec<u16> {
    // canonicalize returns verbatim paths. Explorer expects a drive or UNC path.
    let mut name = wide(path.as_os_str());
    if let Some(Component::Prefix(prefix)) = path.components().next() {
        match prefix.kind() {
            Prefix::VerbatimDisk(_) => {
                name.drain(..4);
            }
            Prefix::VerbatimUNC(..) => {
                name.drain(2..8);
            }
            _ => {}
        }
    }
    name
}

pub fn reveal(path: &Path) -> Result<()> {
    let name = shell_path(path);
    shell(|| {
        if path.is_dir() {
            return execute(w!("explore"), &name);
        }
        // A zero child count selects the item in its parent. Never invoke
        // a downloaded file or build an Explorer command line from its name.
        let mut item = null_mut();
        let hr = unsafe { SHParseDisplayName(name.as_ptr(), null_mut(), &mut item, 0, null_mut()) };
        if hr < 0 || item.is_null() {
            bail!("Explorer could not locate the file ({hr:#x})");
        }
        let hr = unsafe { SHOpenFolderAndSelectItems(item, 0, null(), 0) };
        unsafe { CoTaskMemFree(item.cast()) };
        if hr < 0 {
            bail!("Explorer could not reveal the file ({hr:#x})");
        }
        Ok(())
    })
}

pub struct Session {
    quit: Arc<OwnedHandle>,
    _tray: Option<Tray>,
}

pub fn start(url: &str, isolated: bool, no_open: bool) -> Result<Session> {
    // Test runners cannot use SIGTERM here. The same-IP RTC fixture also
    // exercises the normal network settings with its own local tracker.
    let test = isolated
        || (no_open
            && std::env::var_os("FEEDTORRENT_TEST_QUIT").as_deref() == Some(OsStr::new("1")));
    let name = test.then(|| {
        wide(OsStr::new(&format!(
            "Local\\FeedTorrent-Isolated-Quit-{}",
            std::process::id()
        )))
    });
    let event = unsafe {
        CreateEventW(
            null(),
            1,
            0,
            name.as_ref().map_or(null(), |value| value.as_ptr()),
        )
    };
    if event.is_null() {
        return Err(io::Error::last_os_error()).context("Creating shutdown event");
    }
    let existing = test && unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    // SAFETY: CreateEventW returned a new handle owned by this process.
    let event = unsafe { OwnedHandle::from_raw_handle(event) };
    if existing {
        bail!("Isolated shutdown event already exists");
    }
    let quit = Arc::new(event);
    let tray = if (test && no_open) || unsafe { GetShellWindow().is_null() } {
        None
    } else {
        match Tray::start(url.to_owned(), quit.clone()) {
            Ok(tray) => Some(tray),
            Err(error) if no_open || isolated || terminal() => {
                let _ = writeln!(io::stderr(), "Notification area unavailable: {error:#}");
                None
            }
            Err(error) => return Err(error),
        }
    };
    Ok(Session { quit, _tray: tray })
}

impl Session {
    pub async fn quit(&mut self) {
        let event = self.quit.clone();
        let _ = tokio::task::spawn_blocking(move || unsafe {
            WaitForSingleObject(event.as_raw_handle(), INFINITE)
        })
        .await;
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        // Release the blocking wait even when Ctrl+C or an update won select!.
        unsafe { SetEvent(self.quit.as_raw_handle()) };
    }
}

#[test]
fn shell_paths_preserve_unicode_and_unc_roots() {
    for (input, expected) in [
        (r"\\?\C:\dos vías\φ.txt", r"C:\dos vías\φ.txt"),
        (r"\\?\UNC\server\share\資料", r"\\server\share\資料"),
        (r"C:\portable", r"C:\portable"),
    ] {
        assert_eq!(shell_path(Path::new(input)), wide(OsStr::new(expected)));
    }
}

#[tokio::test]
async fn isolated_quit_is_ready_at_start_and_released_at_shutdown() {
    use windows_sys::Win32::System::Threading::{OpenEventW, EVENT_MODIFY_STATE};

    let mut session = start("http://127.0.0.1/", true, true).unwrap();
    let name = wide(OsStr::new(&format!(
        "Local\\FeedTorrent-Isolated-Quit-{}",
        std::process::id()
    )));
    let handle = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr()) };
    assert!(!handle.is_null());
    let signal = unsafe { OwnedHandle::from_raw_handle(handle) };
    assert_ne!(unsafe { SetEvent(signal.as_raw_handle()) }, 0);
    drop(signal);
    tokio::time::timeout(std::time::Duration::from_secs(5), session.quit())
        .await
        .unwrap();
    drop(session);
    assert!(unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr()) }.is_null());
}
