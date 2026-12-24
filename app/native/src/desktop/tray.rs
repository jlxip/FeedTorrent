use super::windows::{open_browser, report_error};
use anyhow::{bail, Context, Result};
use std::{
    io,
    os::windows::io::{AsRawHandle, OwnedHandle},
    ptr::{null, null_mut},
    sync::{mpsc, Arc},
    thread::{self, JoinHandle},
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM},
        System::{LibraryLoader::GetModuleHandleW, Threading::SetEvent},
        UI::{Shell::*, WindowsAndMessaging::*},
    },
};

const CALLBACK: u32 = WM_APP + 1;
const ACTION: u32 = WM_APP + 2;
const RESTORE: u32 = WM_APP + 3;
const KEY_SELECT: u32 = NIN_SELECT | 1;
const OPEN: i32 = 1;
const QUIT: i32 = 2;

pub(super) struct Tray {
    window: isize,
    worker: Option<JoinHandle<()>>,
}

impl Tray {
    pub fn start(url: String, quit: Arc<OwnedHandle>) -> Result<Self> {
        // The thread owns the hidden window, its message queue and the icon.
        // Return only once Explorer has accepted the notification.
        let (ready, rx) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("notification area".into())
            .spawn(move || {
                let icon = match Icon::new() {
                    Ok(icon) => icon,
                    Err(error) => {
                        let _ = ready.send(Err(error));
                        return;
                    }
                };
                if ready.send(Ok(icon.0.hWnd as isize)).is_ok() {
                    icon.run(&url);
                    unsafe { SetEvent(quit.as_raw_handle()) };
                }
            })?;
        let window = rx.recv().context("Tray thread exited during startup")??;
        Ok(Self {
            window,
            worker: Some(worker),
        })
    }
}

impl Drop for Tray {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.take() {
            if worker.is_finished()
                || unsafe { PostMessageW(self.window as HWND, WM_CLOSE, 0, 0) != 0 }
            {
                let _ = worker.join();
            }
        }
    }
}

// Forward actions to the outer loop. Shell callbacks can be synchronous and
// reentrant, so the window procedure never borrows Rust state or opens a menu.
unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        CALLBACK => {
            PostMessageW(hwnd, ACTION, wp, lp);
        }
        WM_CLOSE | WM_ENDSESSION if msg == WM_CLOSE || wp != 0 => {
            EndMenu();
            PostQuitMessage(0);
        }
        id if id >= 0xc000 && id == RegisterWindowMessageW(w!("TaskbarCreated")) => {
            PostMessageW(hwnd, RESTORE, 0, 0);
        }
        _ => return DefWindowProcW(hwnd, msg, wp, lp),
    }
    0
}

struct Icon(NOTIFYICONDATAW);

impl Icon {
    fn new() -> Result<Self> {
        // SAFETY: the module and class name live for the process lifetime.
        // A hidden top-level window receives Explorer's TaskbarCreated broadcast.
        unsafe {
            let class = WNDCLASSW {
                lpfnWndProc: Some(window_proc),
                hInstance: GetModuleHandleW(null()),
                lpszClassName: w!("FeedTorrent.NotifyIcon"),
                ..Default::default()
            };
            if RegisterClassW(&class) == 0 {
                return Err(io::Error::last_os_error()).context("Registering tray window");
            }
            let window = CreateWindowExW(
                0,
                class.lpszClassName,
                w!("FeedTorrent"),
                WS_OVERLAPPED,
                0,
                0,
                0,
                0,
                null_mut(),
                null_mut(),
                class.hInstance,
                null(),
            );
            if window.is_null() {
                return Err(io::Error::last_os_error()).context("Creating tray window");
            }
            let mut data = NOTIFYICONDATAW {
                cbSize: size_of::<NOTIFYICONDATAW>() as u32,
                hWnd: window,
                uID: 1,
                uFlags: NIF_ICON | NIF_TIP | NIF_MESSAGE | NIF_SHOWTIP,
                uCallbackMessage: CALLBACK,
                hIcon: feed_icon(class.hInstance),
                ..Default::default()
            };
            data.Anonymous.uVersion = NOTIFYICON_VERSION_4;
            for (dest, c) in data.szTip.iter_mut().zip("FeedTorrent".encode_utf16()) {
                *dest = c;
            }
            let icon = Self(data);
            if icon.0.hIcon.is_null() {
                return Err(io::Error::last_os_error()).context("Creating tray icon");
            }
            icon.add()?;
            Ok(icon)
        }
    }

    fn add(&self) -> Result<()> {
        // Version 4 reports both pointer and keyboard activation.
        unsafe {
            if Shell_NotifyIconW(NIM_ADD, &self.0) == 0
                || Shell_NotifyIconW(NIM_SETVERSION, &self.0) == 0
            {
                bail!("Explorer could not show the FeedTorrent icon");
            }
        }
        Ok(())
    }

    fn run(&self, url: &str) {
        let mut message = MSG::default();
        // SAFETY: only this thread owns the window. GetMessageW writes a
        // complete MSG on success; WM_QUIT and errors both end the loop.
        while unsafe { GetMessageW(&mut message, null_mut(), 0, 0) } > 0 {
            if message.hwnd == self.0.hWnd && message.message == RESTORE {
                if let Err(error) = self.add() {
                    report_error(&error.to_string());
                }
            } else if message.hwnd == self.0.hWnd && message.message == ACTION {
                let command = match message.lParam as u16 as u32 {
                    NIN_SELECT | KEY_SELECT => OPEN,
                    WM_CONTEXTMENU => self.menu(message.wParam),
                    _ => continue,
                };
                match command {
                    OPEN => {
                        if let Err(error) = open_browser(url) {
                            report_error(&format!("{error:#}"));
                        }
                    }
                    QUIT => break,
                    _ => unsafe {
                        Shell_NotifyIconW(NIM_SETFOCUS, &self.0);
                    },
                }
            } else {
                unsafe {
                    TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
            }
        }
    }

    fn menu(&self, position: WPARAM) -> i32 {
        // The v4 notification carries signed screen coordinates, including
        // monitors to the left of the primary display.
        let x = position as i16 as i32;
        let y = (position >> 16) as i16 as i32;
        unsafe {
            let menu = CreatePopupMenu();
            if menu.is_null() {
                return 0;
            }
            AppendMenuW(menu, MF_STRING, OPEN as usize, w!("Open"));
            AppendMenuW(menu, MF_STRING, QUIT as usize, w!("Quit"));
            SetMenuDefaultItem(menu, OPEN as u32, 0);
            SetForegroundWindow(self.0.hWnd);
            let selected = TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
                x,
                y,
                0,
                self.0.hWnd,
                null(),
            );
            PostMessageW(self.0.hWnd, WM_NULL, 0, 0);
            DestroyMenu(menu);
            selected
        }
    }
}

impl Drop for Icon {
    fn drop(&mut self) {
        unsafe {
            Shell_NotifyIconW(NIM_DELETE, &self.0);
            DestroyIcon(self.0.hIcon);
            DestroyWindow(self.0.hWnd);
            UnregisterClassW(w!("FeedTorrent.NotifyIcon"), GetModuleHandleW(null()));
        }
    }
}

// The RSS glyph from app/ui/library.ts on an opaque tile for light and dark
// taskbars. Both masks are embedded in the executable, independent of the CWD.
fn feed_icon(instance: HINSTANCE) -> HICON {
    let mut mask = [0u8; 128];
    let mut pixels = [0u32; 32 * 32];
    for (i, pixel) in pixels.iter_mut().enumerate() {
        let x = (i % 32) as i32;
        let y = (i / 32) as i32;
        let corner = (x - x.clamp(6, 25)).pow(2) + (y - y.clamp(6, 25)).pow(2);
        if corner > 36 {
            mask[i / 8] |= 0x80 >> (i % 8);
            continue;
        }
        let radius = (x - 5).pow(2) + (y - 26).pow(2);
        let wave = x >= 5 && y <= 26 && matches!(radius, 81..=169 | 361..=529);
        let dot = (x - 8).pow(2) + (y - 23).pow(2) <= 9;
        *pixel = if wave || dot { 0xffffffff } else { 0xffdf560d };
    }
    // SAFETY: 32 rows of 32 mask bits and 32 rows of 32 BGRA pixels.
    unsafe {
        CreateIcon(
            instance,
            32,
            32,
            1,
            32,
            mask.as_ptr(),
            pixels.as_ptr().cast(),
        )
    }
}
