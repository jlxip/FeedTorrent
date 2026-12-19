use crate::publishing::{self, Library};
use anyhow::{bail, Context, Result};
use feedtorrent_posts::publishing::Draft;
use serde::{Deserialize, Serialize};
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub version: u32,
    pub full: bool,
    pub library: Library,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creation: Option<serde_json::Value>,
}

pub fn export_library(lib: &Library, full: bool) -> Result<Library> {
    if lib.vault.is_none() {
        bail!("No publishing key to export");
    }
    let mut library = lib.clone();
    library.local_records.clear();
    library.recoveries.clear();
    for f in library.posts.values_mut() {
        f.pending = None;
        f.synchronization.adopted_from = None;
        if !full {
            f.synchronization.target = None;
            f.synchronization.baseline = None;
            f.draft = Draft::new(f.title.clone());
            f.pages.clear();
            f.published = None;
            f.history.clear();
        }
    }
    Ok(library)
}
pub fn validate_manifest(manifest: &Manifest) -> Result<()> {
    if !matches!(manifest.version, 2 | 3) {
        bail!("Unsupported backup version");
    }
    if manifest.version == 2
        && manifest.library.posts.values().any(|f| {
            f.draft.pages.iter().any(|p| {
                p.entries
                    .iter()
                    .any(|e| matches!(e, feedtorrent_posts::publishing::Entry::Files { .. }))
            })
        })
    {
        bail!("Legacy backup contains unsupported host file references");
    }
    publishing::validate(&manifest.library)
}
pub fn import_keys(
    current: &Library,
    manifest: Manifest,
    password: &feedtorrent_keys::Password,
) -> Result<Library> {
    validate_manifest(&manifest)?;
    if manifest.full || manifest.creation.is_some() {
        bail!("Use a keys-only FeedTorrent backup");
    }
    let vault = manifest
        .library
        .vault
        .as_ref()
        .context("Missing encrypted key")?;
    drop(vault.unlock(password)?);
    if current
        .vault
        .as_ref()
        .is_some_and(|v| v.public_key != vault.public_key)
    {
        bail!("A different key requires another data directory");
    }
    let mut candidate = current.clone();
    if candidate.vault.is_none() {
        candidate.vault = manifest.library.vault.clone();
    }
    for (id, mut post) in manifest.library.posts {
        if let Some(old) = candidate.posts.get(&id) {
            if serde_json::to_vec(old)? != serde_json::to_vec(&post)? {
                bail!("Backup conflicts with an existing post or draft");
            }
            continue;
        }
        publishing::recover_published_sequence(&mut post)?;
        post.pending = None;
        post.active = false;
        post.state = "Restored; publishing disabled".into();
        post.error.clear();
        candidate.posts.insert(id, post);
    }
    publishing::validate(&candidate)?;
    Ok(candidate)
}
