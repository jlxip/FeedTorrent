use super::*;
use feedtorrent_core::backup::{validate_manifest, Manifest};

fn restore_source(
    file: &mut SourceFile,
    entries: &Entries,
    used: &mut BTreeSet<String>,
) -> Result<()> {
    let token = file
        .source
        .strip_prefix("archive:")
        .filter(|id| valid_id(id))
        .context("Backup file reference is not self-contained")?;
    let name = format!("assets/{token}");
    let path = entries
        .get(&name)
        .context("Backup is missing a draft asset")?;
    if fs::metadata(path)?.len() != file.length {
        bail!("Backup draft asset length mismatch");
    }
    file.source = path
        .to_str()
        .context("Non-UTF-8 backup staging path")?
        .to_owned();
    file.modified = crate::creation::stamp(path)?;
    used.insert(name);
    Ok(())
}

fn restore_draft(draft: &mut Draft, entries: &Entries, used: &mut BTreeSet<String>) -> Result<()> {
    for entry in draft.pages.iter_mut().flat_map(|p| &mut p.entries) {
        match entry {
            Entry::Files { files, copy, .. } => {
                *copy = true;
                for file in files {
                    restore_source(file, entries, used)?;
                }
            }
            Entry::Torrent {
                data,
                original: Some(file),
                ..
            } => {
                restore_source(file, entries, used)?;
                if read_metainfo(Path::new(&file.source))? != *data {
                    bail!("Legacy backup torrent differs from its original");
                }
            }
            Entry::StoredTorrent { .. } => bail!("Unsupported reference in legacy backup"),
            _ => {}
        }
    }
    Ok(())
}

pub(super) fn decode(header: &[u8], entries: &mut Entries) -> Result<restore::Incoming> {
    let mut manifest: Manifest = serde_json::from_slice(header)?;
    validate_manifest(&manifest)?;
    if manifest.library.vault.is_none() {
        bail!("Missing encrypted key");
    }
    if !manifest.full && (!entries.is_empty() || manifest.creation.is_some()) {
        bail!("Key backup contains unexpected payloads");
    }
    if manifest.version == 2
        && (manifest.creation.is_some() || entries.keys().any(|k| k.starts_with("assets/")))
    {
        bail!("Legacy backup contains unknown assets");
    }
    let mut creation: drafts::Library = manifest
        .creation
        .map(serde_json::from_value)
        .transpose()?
        .unwrap_or_default();
    drafts::validate(&creation)?;
    feedtorrent_core::synchronization::discard_uncertain_baselines(&mut manifest.library);
    let mut used = BTreeSet::new();
    for post in manifest.library.posts.values_mut() {
        let before = post.draft.fingerprint();
        restore_draft(&mut post.draft, entries, &mut used)?;
        post.synchronization
            .rebase(&before, post.draft.fingerprint());
    }
    for draft in creation.drafts.values_mut() {
        if draft.result.is_some() {
            bail!("Unexpected completed draft in backup");
        }
        draft.copy_files = true;
        restore_draft(&mut draft.draft, entries, &mut used)?;
    }
    for name in used {
        entries.remove(&name);
    }
    Ok(restore::Incoming {
        library: manifest.library,
        creation,
        assets: Entries::new(),
    })
}

// Old exports followed nested .torrent files only when their payload had
// also been stored in published/. Never look up a child on the live disk.
pub(super) fn restore_history(lib: &mut Library, packages: &packages::Packages) -> Result<()> {
    for post in lib.posts.values_mut() {
        let mut pending = owned_hashes(post).cloned().collect::<Vec<_>>();
        let mut seen: BTreeSet<_> = pending.iter().cloned().collect();
        while let Some(hash) = pending.pop() {
            let Some(pack) = packages.get(&hash) else {
                continue;
            };
            for (name, path) in &pack.files {
                if !name.last().is_some_and(|s| s.ends_with(".torrent"))
                    || fs::metadata(path)?.len() > MAX_METAINFO
                {
                    continue;
                }
                let bytes = read_metainfo(path)?;
                if let feedtorrent_bep::bep49::ItemContent::Torrent(item) =
                    feedtorrent_bep::bep49::inspect_item(&bytes)
                {
                    let child = hex(&item.infohash());
                    if packages.contains_key(&child) && seen.insert(child.clone()) {
                        post.history.push(child.clone());
                        pending.push(child);
                    }
                }
            }
        }
    }
    Ok(())
}
