use super::*;
use feedtorrent_core::{creation as drafts, publishing::Library};
use feedtorrent_posts::publishing::Entry;

pub(crate) fn migrate_store(store: &mut Store, home: &Path) -> Result<()> {
    match store.version {
        1 => {
            if Path::new(&store.settings.download_dir) == home.join("Downloads/FeedTorrent") {
                store.settings.download_dir = "user/downloads".into();
            }
        }
        2..=5 => (),
        v => bail!("Unsupported transfer registry version {v}; data preserved"),
    }
    store.version = 5;
    store
        .settings
        .migrate_trackers(&mut store.webtorrent_defaults_updated);
    store.retention.validate()?;
    Ok(())
}

pub(super) fn previous_default(dir: &Path, value: &str) -> bool {
    Path::new(value) == Path::new("user/downloads")
        || storage::same_location(Path::new(value), &dir.join("downloads"))
}

fn mark_managed(entry: &mut Entry, dir: &Path, retained: &mut BTreeSet<PathBuf>) -> Result<()> {
    let owned = dir.join("publishing-assets");
    match entry {
        Entry::Files { files, copy, .. } => {
            let mut imported = false;
            for file in files.iter() {
                let path = Path::new(&file.source);
                if path.starts_with(&owned) {
                    imported = true;
                    retained.insert(path.to_owned());
                }
            }
            if imported {
                *copy = true;
            }
        }
        Entry::Torrent {
            original: Some(file),
            ..
        } if Path::new(&file.source).starts_with(&owned) => {
            retained.insert(PathBuf::from(&file.source));
        }
        Entry::StoredTorrent { .. } => bail!("Unexpected browser reference in legacy profile"),
        _ => (),
    }
    Ok(())
}

// Author-created linked torrents used to live alongside the catalogs. An
// arbitrary .torrent listed in the catalog did not imply ownership of its payload.
fn linked_history(dir: &Path, p: &mut publishing::Owned) -> Result<()> {
    let root = dir.join("published");
    if !root.is_dir() {
        return Ok(());
    }
    let mut children = BTreeSet::new();
    for hash in p
        .history
        .iter()
        .chain(p.pages.values().map(|page| &page.hash))
    {
        let path = root.join(format!("{hash}.source"));
        if !path.is_file() {
            continue;
        }
        let data = read_limited(&creation::source_path(&path)?)?;
        let Ok(feed) = feedtorrent_bep::bep49::Feed::from_metainfo(&data) else {
            continue;
        };
        if feedtorrent_posts::hex(&feed.infohash()) != *hash {
            bail!("Legacy catalog identity mismatch")
        }
        for entry in feed.entries() {
            if !entry
                .path()
                .last()
                .is_some_and(|s| s.to_ascii_lowercase().ends_with(".torrent"))
            {
                continue;
            }
            let path = entry
                .path()
                .iter()
                .fold(root.join(hash).join(feed.name()), |path, name| {
                    path.join(name)
                });
            if !path.is_file() || fs::metadata(&path)?.len() > 8 * 1024 * 1024 {
                continue;
            }
            let bytes = read_limited(&creation::source_path(&path)?)?;
            if let feedtorrent_bep::bep49::ItemContent::Torrent(t) =
                feedtorrent_bep::bep49::inspect_item(&bytes)
            {
                let id = feedtorrent_posts::hex(&t.infohash());
                if root.join(&id).is_dir() && root.join(format!("{id}.source")).is_file() {
                    children.insert(id);
                }
            }
        }
    }
    for id in children {
        if !p.history.contains(&id) {
            p.history.push(id);
        }
    }
    Ok(())
}

pub(super) fn author_data(
    dir: &Path,
    candidate: &Path,
    available: u64,
) -> Result<BTreeSet<PathBuf>> {
    let mut library: Library = read_or_default(dir, "publishing.json")?;
    let mut creation: drafts::Library = read_or_default(dir, "creation.json")?;
    publishing::validate(&library)?;
    drafts::recover(&mut creation)?;
    feedtorrent_core::synchronization::discard_uncertain_baselines(&mut library);
    feedtorrent_core::publishing::recover(&mut library, crate::organization::now_us() / 1000)?;
    let mut retained = BTreeSet::new();
    for post in library.posts.values_mut() {
        linked_history(dir, post)?;
        // Promoting a legacy import to a managed file changes the copy
        // flag before the asset writer rebases the source paths.
        let before = (!post.synchronization.is_empty()
            && post
                .draft
                .pages
                .iter()
                .flat_map(|p| &p.entries)
                .any(|e| matches!(e, Entry::Files { copy: false, .. })))
        .then(|| post.draft.fingerprint());
        for draft in
            std::iter::once(&mut post.draft).chain(post.pending.iter_mut().map(|op| &mut op.draft))
        {
            for entry in draft.pages.iter_mut().flat_map(|p| &mut p.entries) {
                mark_managed(entry, dir, &mut retained)?;
            }
        }
        if let Some(before) = before {
            post.synchronization
                .rebase(&before, post.draft.fingerprint());
        }
    }
    for job in library.recoveries.values_mut() {
        for entry in job.entries_mut() {
            mark_managed(entry, dir, &mut retained)?;
        }
    }
    for draft in creation.drafts.values_mut() {
        for entry in draft.draft.pages.iter_mut().flat_map(|p| &mut p.entries) {
            mark_managed(entry, dir, &mut retained)?;
        }
    }
    let mut managed = BTreeMap::new();
    for draft in library
        .posts
        .values()
        .flat_map(|post| {
            std::iter::once(&post.draft).chain(post.pending.iter().map(|job| &job.draft))
        })
        .chain(creation.drafts.values().map(|view| &view.draft))
    {
        for entry in draft.pages.iter().flat_map(|page| &page.entries) {
            if let Entry::Files {
                files, copy: true, ..
            } = entry
            {
                for file in files {
                    managed.insert(&file.source, file.length);
                }
            }
        }
    }
    if managed.values().copied().fold(0u64, u64::saturating_add) > available {
        bail!("Not enough free space for managed draft files; original profile preserved")
    }
    author::install(candidate, &mut library, &mut creation, &BTreeMap::new())?;
    let restored = author::load(candidate)?;
    let drafts = author::load_creation(candidate)?;
    creation
        .drafts
        .retain(|_, d| d.result.is_none() || d.phase != "Bound");
    if serde_json::to_vec(&restored)? != serde_json::to_vec(&library)?
        || serde_json::to_vec(&drafts)? != serde_json::to_vec(&creation)?
    {
        bail!("Converted author metadata differs; original profile preserved")
    }
    Ok(retained)
}

fn read_or_default<T: serde::de::DeserializeOwned + Default>(dir: &Path, name: &str) -> Result<T> {
    let path = dir.join(name);
    if !path.try_exists()? {
        return Ok(T::default());
    }
    let path = creation::source_path(&path)?;
    serde_json::from_slice(&publishing::read(&path)?)
        .with_context(|| format!("Cannot decode {name}; original data preserved"))
}
