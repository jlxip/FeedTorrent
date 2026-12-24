use anyhow::{bail, Context, Result};
use std::{path::Path, process::Command};

pub fn open_browser(url: &str) -> Result<()> {
    let program = if cfg!(target_os = "macos") {
        "/usr/bin/open"
    } else {
        "xdg-open"
    };
    Command::new(program)
        .arg(url)
        .spawn()
        .context("Could not open browser")?;
    Ok(())
}

fn file_manager(path: &Path) -> Result<Command> {
    let mut command;
    if cfg!(target_os = "macos") {
        command = Command::new("/usr/bin/open");
        // Open a torrent directory itself. For a single file, reveal the
        // selected item without launching the associated application.
        if !path.is_dir() {
            command.arg("-R");
        }
        command.arg(path);
    } else {
        command = Command::new("xdg-open");
        command.arg(if path.is_dir() {
            path
        } else {
            path.parent().context("File has no parent folder")?
        });
    }
    Ok(command)
}

pub fn reveal(path: &Path) -> Result<()> {
    if !file_manager(path)?
        .status()
        .context("Could not open file manager on the server")?
        .success()
    {
        bail!("File manager could not open this folder on the server");
    }
    Ok(())
}

#[test]
fn opens_the_directory_and_only_reveals_individual_files() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let file = dir.join("Cargo.toml");
    let folder = file_manager(dir).unwrap();
    assert_eq!(folder.get_args().collect::<Vec<_>>(), [dir.as_os_str()]);
    let entry = file_manager(&file).unwrap();
    let expected = if cfg!(target_os = "macos") {
        vec![std::ffi::OsStr::new("-R"), file.as_os_str()]
    } else {
        vec![dir.as_os_str()]
    };
    assert_eq!(entry.get_args().collect::<Vec<_>>(), expected);
}
