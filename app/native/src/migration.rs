use super::*;
use std::collections::BTreeSet;
use storage::{
    location,
    moves::{self, Movement},
    Locks,
};

mod legacy;
#[cfg(windows)]
mod portable;
#[cfg(test)]
mod tests;
pub(crate) use legacy::migrate_store;

const FORMAT: u32 = 1;
const OWNER: &[u8] = b"FeedTorrent storage upgrade 1";
const GENERATION: &str = "generation.json";
const STAGE: &str = ".format-upgrade";
const MARKER: &str = "format.json";
const PREVIOUS: &str = "previous";
const LEGACY_FILES: [&str; 4] = ["creation.json", "publishing.json", "transfers.json", MARKER];

#[derive(Deserialize, Serialize)]
struct Format {
    version: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Upgrade {
    from: u32,
    to: u32,
    moves: Vec<Movement>,
    originals: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Generation {
    from: u32,
    to: u32,
}

fn generation(path: &Path) -> Result<Generation> {
    let path = creation::source_path(&path.join(GENERATION))
        .context("Unrecognized previous storage folder; files preserved")?;
    let generation: Generation = serde_json::from_slice(&read_limited(&path)?)?;
    if generation.from >= generation.to {
        bail!("Invalid previous storage generation; files preserved")
    }
    Ok(generation)
}

fn read_version(dir: &Path) -> Result<u32> {
    if fs::symlink_metadata(dir.join(MARKER))
        .is_ok_and(|m| !m.is_file() || platform_fs::is_link(&m))
    {
        bail!("Invalid storage format marker; files preserved")
    }
    if !dir.join(MARKER).try_exists()? {
        return Ok(0);
    }
    let metadata: Format = serde_json::from_slice(&read_limited(&dir.join(MARKER))?)?;
    if metadata.version > FORMAT {
        bail!("Unsupported storage format {}. Open with a version of FeedTorrent that supports format {} (this client supports {FORMAT}). Data preserved.",metadata.version,metadata.version)
    }
    Ok(metadata.version)
}

fn private_directory(path: &Path) -> Result<()> {
    platform_fs::private_dir(path)?;
    Ok(())
}

pub(crate) fn retained_assets(dir: &Path) -> Result<BTreeSet<String>> {
    let path = dir.join(PREVIOUS).join("retained.json");
    if !path.try_exists()? {
        return Ok(BTreeSet::new());
    }
    Ok(serde_json::from_reader(BufReader::new(
        platform_fs::read_file(&path)?,
    ))?)
}

fn save_moves(dir: &Path, movements: &[Movement]) -> Result<()> {
    platform_fs::atomic_write(&dir.join("movements.json"), &serde_json::to_vec(movements)?)?;
    Ok(())
}

pub(crate) fn record_moves(dir: &Path, movements: &[Movement]) -> Result<()> {
    let root = dir.join(PREVIOUS);
    if !root.is_dir() {
        return Ok(());
    }
    let path = root.join("movements.json");
    let mut list: Vec<Movement> =
        serde_json::from_reader(BufReader::new(platform_fs::read_file(&path)?))?;
    if !list.ends_with(movements) {
        list.extend_from_slice(movements);
        save_moves(&root, &list)?;
    }
    Ok(())
}

fn read_store(dir: &Path, home: &Path) -> Result<Store> {
    let mut store = if dir.join("transfers.json").try_exists()? {
        location::read_registry(dir)?
    } else {
        default_store()
    };
    migrate_store(&mut store, home)?;
    let mut ids = BTreeSet::new();
    for record in &store.records {
        storage::sidecar(record, "source")?;
        if !ids.insert(&record.id) {
            bail!("Duplicate transfer in registry; data preserved")
        }
    }
    Ok(store)
}

fn set_root(dir: &Path, args: &Args, store: &mut Store, legacy: bool) -> Result<()> {
    #[cfg(windows)]
    portable::relocate(dir, store, legacy)?;
    let value = &store.settings.download_dir;
    let first = store.layout.current.as_os_str().is_empty();
    let default = legacy && legacy::previous_default(dir, value)
        || first && !dir.join("transfers.json").exists();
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
    } else if existing || portable || (legacy && !default && args.download_dir.is_none()) {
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

fn sources(dir: &Path, store: &Store) -> Result<Vec<PathBuf>> {
    // The historical relative default belongs to this profile. Resolving it
    // against cwd could move a different profile when --data-dir is used.
    let sources = BTreeSet::from([dir.join("published"), dir.join("downloads")]);
    Ok(sources
        .into_iter()
        .filter(|p| p.is_dir())
        .map(|p| creation::source_path(&p))
        .collect::<Result<BTreeSet<_>>>()?
        .into_iter()
        .filter(|p| *p != store.layout.current)
        .collect())
}

fn plan_moves(
    dir: &Path,
    store: &mut Store,
    previous: &Path,
    locks: &mut Locks,
) -> Result<Vec<Movement>> {
    let defaults = sources(dir, store)?;
    let target = &store.layout.current;
    if dir.join("transfers.json").is_file()
        && !legacy::previous_default(dir, previous.to_str().unwrap_or_default())
        && previous.is_dir()
    {
        let path = creation::source_path(previous)?;
        if path != *target {
            store.layout.previous.insert(path);
        }
    }
    store.layout.previous.extend(defaults.clone());
    locks.open(store)?;
    if defaults.is_empty() || !target.is_dir() {
        store.layout.pending_move = !defaults.is_empty();
        return Ok(vec![]);
    }
    let device = platform_fs::path_identity(target, &fs::metadata(target)?)?.0;
    let same: Vec<_> = defaults
        .iter()
        .filter(|path| {
            fs::metadata(path)
                .and_then(|meta| platform_fs::path_identity(path, &meta))
                .is_ok_and(|(volume, _)| volume == device)
        })
        .cloned()
        .collect();
    let plan = moves::plan(&same, target)?;
    store.layout.pending_move = same.len() != defaults.len() || !plan.conflicts.is_empty();
    if plan.conflicts.is_empty() {
        for path in &same {
            store.layout.previous.remove(path);
        }
    }
    location::rebase(store, &plan.transfers);
    Ok(plan.transfers)
}

fn prepare(
    dir: &Path,
    stage: &Path,
    mut store: Store,
    movements: Vec<Movement>,
    available: u64,
) -> Result<()> {
    let candidate = stage.join("next");
    let prior = stage.join(PREVIOUS);
    private_directory(&candidate)?;
    private_directory(&prior)?;
    if dir.join("author.json").try_exists()? || dir.join("posts").try_exists()? {
        bail!("Existing author data has no supported format marker; files preserved")
    }
    if dir.join(PREVIOUS).try_exists()? {
        generation(&dir.join(PREVIOUS))?;
    }
    let originals = LEGACY_FILES
        .iter()
        .filter(|name| dir.join(name).exists())
        .map(|name| name.to_string())
        .collect::<Vec<_>>();
    let mut needed = 0;
    for name in &originals {
        let path = creation::source_path(&dir.join(name))?;
        needed += fs::metadata(path)?.len();
    }
    for name in ["posts.json", "session.state"] {
        let path = dir.join(name);
        if path.is_file() {
            needed = needed.saturating_add(fs::metadata(creation::source_path(&path)?)?.len());
        }
    }
    if available < needed {
        bail!("Not enough free space to migrate author data; original profile preserved")
    }
    let refs = legacy::author_data(dir, &candidate, available - needed)?;
    platform_fs::atomic_write(
        &prior.join(GENERATION),
        &serde_json::to_vec(&Generation { from: 0, to: 1 })?,
    )?;
    platform_fs::atomic_write(&prior.join("retained.json"), &serde_json::to_vec(&refs)?)?;
    save_moves(&prior, &movements)?;
    for name in ["posts.json", "session.state"] {
        let path = dir.join(name);
        if path.is_file() {
            platform_fs::atomic_write(
                &prior.join(name),
                &fs::read(creation::source_path(&path)?)?,
            )?;
        }
    }
    let sidecars = prior.join("transfers");
    private_directory(&sidecars)?;
    for record in &store.records {
        let base = movements
            .iter()
            .find(|m| m.id == record.id)
            .map(|m| m.from.as_path())
            .or_else(|| record.path.parent())
            .context("Missing previous download root")?;
        let path = base.join(format!("{}.transfer.json", record.id));
        if path.is_file() {
            platform_fs::atomic_write(
                &sidecars.join(path.file_name().unwrap()),
                &read_limited(&creation::source_path(&path)?)?,
            )?;
        }
    }
    location::inventory(&mut store)?;
    for m in &movements {
        if !store.records.iter().any(|r| r.id == m.id) {
            store.layout.detached.insert(m.id.clone(), m.to.clone());
        }
    }
    platform_fs::atomic_write(
        &candidate.join("transfers.json"),
        &serde_json::to_vec_pretty(&store)?,
    )?;
    let reopened = location::read_registry(&candidate)?;
    reopened.retention.validate()?;
    platform_fs::atomic_write(
        &candidate.join(MARKER),
        &serde_json::to_vec(&Format { version: 1 })?,
    )?;
    let upgrade = Upgrade {
        from: 0,
        to: 1,
        moves: movements,
        originals,
    };
    platform_fs::atomic_write(&stage.join("commit.json"), &serde_json::to_vec(&upgrade)?)?;
    platform_fs::sync_dir(dir)?;
    Ok(())
}

fn rename(from: &Path, to: &Path) -> Result<()> {
    if to.try_exists()? {
        bail!(
            "Storage migration conflict at {}; files preserved",
            to.display()
        )
    }
    platform_fs::move_new(from, to)?;
    platform_fs::sync_dir(to.parent().unwrap())?;
    platform_fs::sync_dir(from.parent().unwrap())?;
    Ok(())
}

fn activate(dir: &Path, stage: &Path, locks: &mut Locks) -> Result<()> {
    let plan: Upgrade = serde_json::from_slice(&publishing::read(&stage.join("commit.json"))?)?;
    if (plan.from, plan.to) != (0, 1)
        || plan
            .originals
            .iter()
            .any(|n| !LEGACY_FILES.contains(&n.as_str()))
    {
        bail!("Unsupported migration in progress; original data preserved")
    }
    let candidate = stage.join("next");
    let prior = stage.join(PREVIOUS);
    #[cfg(windows)]
    {
        let active = if candidate.join("transfers.json").try_exists()? {
            &candidate
        } else {
            dir
        };
        if location::read_registry(active)?.layout.profile != dir {
            bail!("Return the profile to its original location to resume the migration. Data preserved.")
        }
    }
    for m in &plan.moves {
        locks.acquire(&m.from)?;
        locks.acquire(&m.to)?;
    }
    moves::execute(dir, &plan.moves, |_| {})?;
    if prior.is_dir() {
        for name in &plan.originals {
            let backup = prior.join(name);
            if !backup.try_exists()? {
                rename(&dir.join(name), &backup)?;
            }
            #[cfg(windows)]
            platform_fs::protect_file(&backup)?;
        }
        for name in ["posts", "author.json", "transfers.json"] {
            let next = candidate.join(name);
            if next.try_exists()? {
                rename(&next, &dir.join(name))?;
            }
        }
        author::load(dir)?;
        author::load_creation(dir)?;
        location::read_registry(dir)?.retention.validate()?;
    }
    confirm(dir, stage, plan.from, plan.to)?;
    moves::finish(dir)
}

// The marker commits the generation. Keeping the old previous folder in
// staging until that point makes rotation restartable across format upgrades.
fn confirm(dir: &Path, stage: &Path, from: u32, to: u32) -> Result<()> {
    let candidate = stage.join("next");
    let prior = stage.join(PREVIOUS);
    let previous = dir.join(PREVIOUS);
    let ready = generation(if prior.is_dir() { &prior } else { &previous })?;
    if (ready.from, ready.to) != (from, to) {
        bail!("Storage generation mismatch; files preserved");
    }
    if prior.is_dir() {
        if previous.try_exists()? {
            generation(&previous)?;
            rename(&previous, &stage.join("retired"))?;
        }
        rename(&prior, &previous)?;
    }
    if candidate.join(MARKER).try_exists()? {
        rename(&candidate.join(MARKER), &dir.join(MARKER))?;
    }
    let active: Format = serde_json::from_slice(&read_limited(&dir.join(MARKER))?)?;
    if active.version != to || !previous.is_dir() {
        bail!("Incomplete storage activation; retry on restart")
    }
    discard_stage(stage)?;
    platform_fs::sync_dir(dir)?;
    Ok(())
}

fn discard_stage(stage: &Path) -> Result<()> {
    // Drop the commit plan only after activation. Keep ownership verifiable
    // until the very last unlink, including during interrupted cleanup.
    if stage.join("commit.json").try_exists()? {
        fs::remove_file(stage.join("commit.json"))?;
        platform_fs::sync_dir(stage)?;
    }
    for entry in fs::read_dir(stage)? {
        let entry = entry?;
        if entry.file_name() == "owner" {
            continue;
        }
        if entry.file_type()?.is_dir() {
            fs::remove_dir_all(entry.path())?;
        } else {
            fs::remove_file(entry.path())?;
        }
    }
    fs::remove_file(stage.join("owner"))?;
    fs::remove_dir(stage)?;
    Ok(())
}

fn resume(dir: &Path, locks: &mut Locks) -> Result<()> {
    let stage = dir.join(STAGE);
    if !stage.try_exists()? {
        return Ok(());
    }
    let meta = fs::symlink_metadata(&stage)?;
    if !meta.is_dir() || platform_fs::is_link(&meta) {
        bail!("Invalid storage staging directory; files preserved")
    }
    if fs::read_dir(&stage)?.next().is_none() {
        fs::remove_dir(&stage)?;
        return Ok(());
    }
    let owner = fs::symlink_metadata(stage.join("owner"))?;
    if !owner.is_file()
        || platform_fs::is_link(&owner)
        || owner.len() != OWNER.len() as u64
        || fs::read(stage.join("owner"))? != OWNER
    {
        bail!("Unrecognized storage staging directory; files preserved")
    }
    if stage.join("commit.json").try_exists()? {
        activate(dir, &stage, locks)
    } else {
        discard_stage(&stage)
    }
}

pub(crate) fn open(dir: &Path, args: &Args, home: &Path) -> Result<(Store, Locks)> {
    let mut locks = Locks::default();
    read_version(dir)?;
    resume(dir, &mut locks)?;
    location::resume(dir, &mut locks)?;
    author::recover(dir)?;
    let version = read_version(dir)?;
    let mut store = read_store(dir, home)?;
    post_state::recover(dir, &mut store)?;
    #[cfg(windows)]
    if version == FORMAT && store.layout.profile != dir {
        portable::protect_manifests(dir)?;
    }
    let old = PathBuf::from(&store.settings.download_dir);
    let legacy = version == 0
        && (LEGACY_FILES.iter().any(|p| dir.join(p).exists())
            || dir.join("published").is_dir()
            || dir.join("downloads").is_dir());
    set_root(dir, args, &mut store, legacy)?;
    locks.open(&store)?;
    if legacy {
        let moves = plan_moves(dir, &mut store, &old, &mut locks)?;
        let stage = dir.join(STAGE);
        private_directory(&stage)?;
        // Until the marker is complete, resume must see an empty stage.
        platform_fs::atomic_write_from(dir, &stage.join("owner"), OWNER)?;
        prepare(dir, &stage, store, moves, moves::available(dir)?)?;
        activate(dir, &stage, &mut locks)?;
        store = read_store(dir, home)?;
    } else if version == 0 {
        if dir.join("posts").try_exists()? || dir.join("author.json").try_exists()? {
            bail!("Missing FeedTorrent storage format marker; data preserved")
        }
        post_state::initialize(dir, &store.layout.current)?;
        platform_fs::atomic_write(
            &dir.join(MARKER),
            &serde_json::to_vec(&Format { version: FORMAT })?,
        )?;
    }
    locks.retain(&store);
    location::inventory(&mut store)?;
    atomic(
        &dir.join("transfers.json"),
        &serde_json::to_vec_pretty(&store)?,
    )?;
    Ok((store, locks))
}
