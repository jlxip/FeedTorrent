#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::{open_browser, reveal};

#[cfg(windows)]
mod tray;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;
