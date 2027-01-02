use super::*;
use std::collections::BTreeSet;
use storage::{location, Locks};

#[cfg(windows)]
mod portable;
#[cfg(test)]
mod tests;

const FORMAT: u32 = 1;
const MARKER: &str = "format.json";

#[derive(Serialize, Deserialize)]
struct Format {
    version: u32,
}

fn is_new(dir: &Path) -> Result<bool> {
    if dir.join(".format-upgrade").try_exists()? {
        bail!("Unfinished storage upgrade. Open with the original version. Data preserved.")
    }
    if fs::symlink_metadata(dir.join(MARKER))
        .is_ok_and(|m| !m.is_file() || platform_fs::is_link(&m))
    {
        bail!("Invalid storage format marker; files preserved")
    }
    if !dir.join(MARKER).try_exists()? {
        for name in [
            "transfers.json",
            "creation.json",
            "publishing.json",
            "author.json",
            "posts",
            "downloads",
            "published",
        ] {
            if dir.join(name).try_exists()? {
                bail!("Unsupported or missing FeedTorrent storage format. Data preserved.")
            }
        }
        return Ok(true);
    }
    let metadata: Format = serde_json::from_slice(&read_limited(&dir.join(MARKER))?)?;
    if metadata.version != FORMAT {
        bail!("Unsupported storage format {}. Open with a version of FeedTorrent that supports format {} (this client supports {FORMAT}). Data preserved.",metadata.version,metadata.version)
    }
    Ok(false)
}

fn read_store(dir: &Path) -> Result<Store> {
    let store = if dir.join("transfers.json").try_exists()? {
        location::read_registry(dir)?
    } else {
        default_store()
    };
    if store.version != 5 {
        bail!(
            "Unsupported transfer registry version {}. Data preserved.",
            store.version
        )
    }
    store.retention.validate()?;
    let mut ids = BTreeSet::new();
    for record in &store.records {
        storage::sidecar(record, "source")?;
        if !ids.insert(&record.id) {
            bail!("Duplicate transfer in registry; data preserved")
        }
    }
    Ok(store)
}

fn set_root(dir: &Path, args: &Args, store: &mut Store) -> Result<()> {
    #[cfg(windows)]
    portable::relocate(dir, store)?;
    let value = &store.settings.download_dir;
    let first = store.layout.current.as_os_str().is_empty();
    let default = first && !dir.join("transfers.json").exists();
    let setting = if let Some(path) = &args.download_dir {
        path.clone()
    } else if default && (cfg!(windows) || args.data_dir.is_some()) {
        dir.with_file_name("torrents")
    } else if default {
        PathBuf::from("torrents")
    } else {
        PathBuf::from(value)
    };
    if setting.as_os_str().is_empty() {
        bail!("Torrent folder cannot be empty")
    }
    let old = &store.layout.current;
    let portable = cfg!(unix)
        && !first
        && !storage::same_location(&store.layout.profile, dir)
        && *old == store.layout.profile.with_file_name("torrents")
        && args.download_dir.is_none();
    let setting = if portable && setting.is_absolute() {
        dir.with_file_name("torrents")
    } else {
        setting
    };
    platform_fs::validate_path(&setting)?;
    let absolute = std::path::absolute(&setting)?;
    #[cfg(windows)]
    let absolute = portable::known_location(store, &absolute).unwrap_or(absolute);
    location::check_root(dir, &absolute)?;
    let existing = store
        .records
        .iter()
        .any(|r| r.path.parent() == Some(&absolute))
        || old == &absolute
        || (cfg!(windows) && store.layout.previous.contains(&absolute));
    let root = if platform_fs::location_exists(&setting)? {
        if platform_fs::is_link(&fs::symlink_metadata(&setting)?) || !setting.is_dir() {
            bail!("Invalid torrent folder: {}", setting.display())
        }
        fs::canonicalize(&setting)?
    } else if existing || portable {
        absolute
    } else {
        ensure_directory(&setting)?
    };
    location::check_root(dir, &root)?;
    if portable {
        for record in &mut store.records {
            if record.path.parent() == Some(old) {
                record.path = root.join(&record.id);
            }
        }
        for path in store.layout.detached.values_mut() {
            if path == old {
                *path = root.clone();
            }
        }
    } else if !first && old != &root {
        store.layout.previous.insert(old.clone());
    }
    store.layout.profile = dir.to_owned();
    store.layout.current = root.clone();
    store.layout.previous.remove(&root);
    #[cfg(windows)]
    if default && args.download_dir.is_none() {
        store.layout.portable = Some(root.clone());
    }
    #[cfg(windows)]
    let setting = if store.layout.portable.as_ref() == Some(&root) && args.download_dir.is_none() {
        platform_fs::display_path(&root)
    } else {
        setting
    };
    store.settings.download_dir = setting
        .to_str()
        .context("Non-UTF-8 torrent directory")?
        .to_owned();
    Ok(())
}

pub(crate) fn open(dir: &Path, args: &Args) -> Result<(Store, Locks)> {
    let new = is_new(dir)?;
    let mut locks = Locks::default();
    location::resume(dir, &mut locks)?;
    author::recover(dir)?;
    let mut store = read_store(dir)?;
    post_state::recover(dir, &mut store)?;
    #[cfg(windows)]
    if !new && store.layout.profile != dir {
        portable::protect_manifests(dir)?;
    }
    set_root(dir, args, &mut store)?;
    locks.open(&store)?;
    if new {
        post_state::initialize(dir, &store.layout.current)?;
        platform_fs::atomic_write(
            &dir.join(MARKER),
            &serde_json::to_vec(&Format { version: FORMAT })?,
        )?;
    }
    location::inventory(&mut store)?;
    location::write_registry(dir, &store)?;
    Ok((store, locks))
}
