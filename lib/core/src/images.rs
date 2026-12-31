use anyhow::{bail, Context, Result};
use feedtorrent_bep::{
    bep49::{EntryKind, Feed, FeedEntry},
    valid_id,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Policy {
    Always,
    Ask,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Preferences {
    #[serde(default)]
    pub automatic: bool,
    #[serde(default)]
    pub posts: BTreeMap<String, Policy>,
}
#[derive(Debug, Deserialize)]
#[serde(tag = "scope", rename_all = "snake_case", deny_unknown_fields)]
pub enum Update {
    Global { automatic: bool },
    Post { id: String, policy: Option<Policy> },
}
impl Preferences {
    pub fn update(&mut self, update: Update) -> Result<()> {
        match update {
            Update::Global { automatic } => self.automatic = automatic,
            Update::Post { id, policy } => {
                let id = id.to_ascii_lowercase();
                if !valid_id(&id) {
                    bail!("Invalid post identifier")
                }
                if let Some(policy) = policy {
                    self.posts.insert(id, policy);
                } else {
                    self.posts.remove(&id);
                }
            }
        }
        Ok(())
    }
}
pub fn relative(path: &str) -> Result<()> {
    if path.is_empty()
        || path.starts_with('/')
        || path.contains([':', '\\'])
        || path.chars().any(char::is_control)
        || path.split('/').any(|p| matches!(p, "" | "." | ".."))
    {
        bail!("Invalid image attachment path")
    }
    Ok(())
}

pub fn mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if bytes.get(4..8) == Some(b"ftyp")
        && bytes
            .get(8..)
            .is_some_and(|b| b.chunks_exact(4).any(|b| b == b"avif" || b == b"avis"))
    {
        Some("image/avif")
    } else {
        None
    }
}

pub fn draft_source<'a>(
    draft: &'a feedtorrent_posts::publishing::Draft,
    page: u64,
    path: &str,
) -> Result<&'a feedtorrent_posts::publishing::SourceFile> {
    relative(path)?;
    let page = draft
        .pages
        .iter()
        .find(|p| p.id == page)
        .context("Page unavailable")?;
    let mut found = page
        .entries
        .iter()
        .filter_map(|e| match e {
            feedtorrent_posts::publishing::Entry::Files {
                files,
                linked: false,
                ..
            } => Some(files),
            _ => None,
        })
        .flatten()
        .filter(|f| f.path.join("/") == path);
    let file = found.next().context("Image attachment not found")?;
    if found.next().is_some() {
        bail!("Ambiguous image attachment")
    }
    Ok(file)
}

/// Indices in physical file order. Compact native snapshots have no padding.
pub fn torrent_source(
    transfers: &[crate::transfer::Transfer],
    id: &str,
    path: &str,
    padding: &[usize],
) -> Result<Option<(usize, String, u64)>> {
    relative(path)?;
    if !valid_id(id) {
        bail!("Invalid torrent identifier");
    }
    let Some(t) = transfers.iter().find(|t| t.id == id) else {
        return Ok(None);
    };
    let prefix = format!("{}/", t.name);
    let mut found = t.files.iter().enumerate().filter(|(index, f)| {
        f.name.strip_prefix(&prefix).unwrap_or(&f.name) == path
            && padding.binary_search(index).is_err()
    });
    let Some((index, file)) = found.next() else {
        if t.files.is_empty() {
            return Ok(None);
        }
        bail!("Image attachment not found");
    };
    if found.next().is_some() {
        bail!("Ambiguous image attachment");
    }
    if t.state == "Checking" || !t.error.is_empty() || !file.ready {
        return Ok(None);
    }
    Ok(Some((index, file.name.clone(), file.length)))
}
pub fn attachment<'a>(catalog: &'a Feed, path: &str) -> Result<&'a FeedEntry> {
    let mut entries = catalog
        .entries()
        .iter()
        .filter(|entry| entry.kind() != EntryKind::Padding && entry.path().join("/") == path);
    let entry = entries.next().context("Image attachment unavailable")?;
    if entries.next().is_some() {
        bail!("Ambiguous image attachment");
    }
    Ok(entry)
}

pub fn verify_attachment(
    info: Option<&[u8]>,
    path: &str,
    reader: impl std::io::Read,
) -> Result<()> {
    if let Some(info) = info {
        if let Ok(catalog) = feedtorrent_bep::bep49::Feed::from_info(info) {
            let entry = attachment(&catalog, path)?;
            if entry.check_sha1(reader)? == Some(false) {
                bail!("Image attachment SHA-1 mismatch");
            }
        }
    }
    Ok(())
}
