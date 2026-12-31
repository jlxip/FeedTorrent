use anyhow::{bail, Context, Result};
use feedtorrent_posts::publishing::{Draft, Entry, SourceFile};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    pub path: Vec<String>,
    pub size: u64,
}
pub fn safe_path(path: &[String]) -> bool {
    !path.is_empty()
        && path.len() <= 64
        && path.iter().all(|p| {
            !p.is_empty()
                && p != "."
                && p != ".."
                && !p.contains(['/', '\\'])
                && !p.chars().any(char::is_control)
        })
}
pub fn validate(files: &[Input]) -> Result<u64> {
    if files.is_empty() || files.len() > 100_000 {
        bail!("Select between 1 and 100000 files");
    }
    let mut paths = BTreeSet::new();
    let mut total = 0u64;
    for f in files {
        if !safe_path(&f.path) || !paths.insert(f.path.clone()) {
            bail!("Invalid or duplicate relative file path");
        }
        total = total.checked_add(f.size).context("Import size overflow")?;
    }
    for path in &paths {
        for end in 1..path.len() {
            if paths.contains(&path[..end]) {
                bail!("Conflicting file paths");
            }
        }
    }
    Ok(total)
}
pub fn append(draft: &mut Draft, page: u64, files: Vec<SourceFile>) -> Result<()> {
    let page = draft
        .pages
        .iter_mut()
        .find(|p| p.id == page)
        .context("Page unavailable")?;
    let mut existing = BTreeSet::new();
    for entry in &page.entries {
        match entry {
            Entry::Files { files, .. } => existing.extend(files.iter().map(|f| f.path.clone())),
            Entry::StoredTorrent {
                original: Some(f), ..
            }
            | Entry::Torrent {
                original: Some(f), ..
            } => {
                existing.insert(f.path.clone());
            }
            _ => {}
        }
    }
    let mut groups: BTreeMap<String, Vec<SourceFile>> = BTreeMap::new();
    for file in files {
        if !existing.insert(file.path.clone()) {
            bail!("File already selected: {}", file.path.join("/"));
        }
        groups
            .entry(file.path.first().context("Invalid file path")?.clone())
            .or_default()
            .push(file);
    }
    for (name, files) in groups {
        page.entries.push(Entry::Files {
            name,
            files,
            linked: false,
            copy: true,
        });
    }
    Ok(())
}
fn is_torrent(file: &SourceFile) -> bool {
    file.path
        .last()
        .is_some_and(|p| p.to_ascii_lowercase().ends_with(".torrent"))
}

fn current_bytes(draft: &Draft) -> Result<u64> {
    draft.pages.iter().try_fold(0u64, |total, page| {
        let meta = page
            .entries
            .iter()
            .filter_map(|e| match e {
                Entry::Torrent { data, .. } => Some(data.len() as u64),
                Entry::StoredTorrent { data, .. } => Some(data.length as u64),
                _ => None,
            })
            .sum::<u64>();
        total
            .checked_add(page.body.len() as u64)
            .and_then(|n| n.checked_add(meta))
            .context("Draft content exceeds 32 MiB")
    })
}

fn add_torrent(bytes: &mut u64, file: &SourceFile) -> Result<()> {
    if file.length > 8 * 1024 * 1024 {
        bail!("Torrent metadata exceeds 8 MiB: {}", file.path.join("/"));
    }
    *bytes = bytes
        .checked_add(file.length)
        .context("Draft content exceeds 32 MiB")?;
    if *bytes > feedtorrent_posts::publishing::MAX_DRAFT_BYTES as u64 {
        bail!("Draft content exceeds 32 MiB");
    }
    Ok(())
}

/// Return the prefix a host may need to buffer before calling post_entries.
/// Validate the resulting page size only after decoding the files in order.
pub fn post_sources(draft: &Draft) -> Result<Vec<&SourceFile>> {
    let mut bytes = current_bytes(draft)?;
    let mut sources = Vec::new();
    for entry in draft.pages.iter().flat_map(|page| &page.entries) {
        let Entry::Files { files, .. } = entry else {
            continue;
        };
        for file in files.iter().filter(|file| is_torrent(file)) {
            if let Err(error) = add_torrent(&mut bytes, file) {
                // Check the earlier files first. The decoder applies this
                // limit again before reading the oversized file.
                return if sources.is_empty() {
                    Err(error)
                } else {
                    Ok(sources)
                };
            }
            sources.push(file);
        }
    }
    Ok(sources)
}

pub fn post_entries(
    draft: &mut Draft,
    mut read: impl FnMut(&SourceFile) -> Result<Vec<u8>>,
) -> Result<()> {
    let mut bytes = current_bytes(draft)?;
    for page in &mut draft.pages {
        let mut entries = Vec::new();
        for entry in &page.entries {
            if let Entry::Files {
                name,
                files,
                linked,
                copy,
            } = entry
            {
                let mut ordinary = Vec::new();
                for file in files {
                    if is_torrent(file) {
                        add_torrent(&mut bytes, file)?;
                        let data = read(file)?;
                        if data.len() as u64 != file.length {
                            bail!("Metainfo source changed");
                        }
                        if !matches!(
                            feedtorrent_bep::bep49::inspect_item(&data),
                            feedtorrent_bep::bep49::ItemContent::Torrent(_)
                        ) {
                            bail!("Invalid .torrent: {}", file.path.join("/"));
                        }
                        entries.push(Entry::Torrent {
                            name: file.path.last().unwrap().clone(),
                            data,
                            original: Some(file.clone()),
                        });
                    } else {
                        ordinary.push(file.clone());
                    }
                }
                if !ordinary.is_empty() {
                    entries.push(Entry::Files {
                        name: name.clone(),
                        files: ordinary,
                        linked: *linked,
                        copy: *copy,
                    });
                }
            } else {
                entries.push(entry.clone());
            }
        }
        page.entries = entries;
    }
    draft.validate()?;
    Ok(())
}
