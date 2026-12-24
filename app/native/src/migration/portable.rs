use super::*;

pub(super) fn protect_manifests(dir: &Path) -> Result<()> {
    let author = dir.join("author.json");
    if author.try_exists()? {
        platform_fs::protect_file(&author)?;
    }
    let previous = dir.join(PREVIOUS);
    if previous.join(GENERATION).try_exists()? {
        generation(&previous)?;
        for name in LEGACY_FILES {
            let path = previous.join(name);
            if path.try_exists()? {
                platform_fs::protect_file(&path)?;
            }
        }
    }
    Ok(())
}

// Windows exposes both drive-letter paths and their extended equivalents.
// A disconnected drive cannot be canonicalized; keep the registered spelling
// so it remains unavailable instead of creating a replacement directory.
pub(super) fn known_location(store: &Store, path: &Path) -> Option<PathBuf> {
    let key = platform_fs::comparison_key(path);
    std::iter::once(&store.layout.current)
        .chain(&store.layout.previous)
        .find(|root| platform_fs::comparison_key(root) == key)
        .cloned()
}

pub(super) fn relocate(dir: &Path, store: &mut Store, legacy: bool) -> Result<()> {
    let layout = &mut store.layout;
    let sibling = layout.portable.clone();
    if let Some(old) = &sibling {
        if !layout.profile.is_absolute()
            || old.parent() != layout.profile.parent()
            || !old
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.eq_ignore_ascii_case("torrents"))
        {
            bail!("Invalid portable torrent location; data preserved")
        }
    }

    // Rebase the managed root before any lookup, even when the source
    // installation still exists. Do not follow old paths into that copy.
    let mut resolved = BTreeMap::<PathBuf, PathBuf>::new();
    let mut resolve = |root: &Path| -> Result<PathBuf> {
        if let Some(path) = resolved.get(root) {
            return Ok(path.clone());
        }
        let path = if sibling.as_deref() == Some(root) && layout.profile != dir {
            dir.with_file_name("torrents")
        } else if legacy && root == Path::new("user/downloads") {
            dir.join("downloads")
        } else if legacy && root == Path::new("user/published") {
            dir.join("published")
        } else {
            root.to_owned()
        };
        platform_fs::validate_path(&path)?;
        let canonical = if path.is_dir() {
            creation::source_path(&path)?
        } else {
            std::path::absolute(&path)?
        };
        resolved.insert(root.to_owned(), canonical.clone());
        Ok(canonical)
    };
    if !layout.current.as_os_str().is_empty() {
        let active = sibling.as_ref() == Some(&layout.current);
        layout.current = resolve(&layout.current)?;
        if active {
            store.settings.download_dir = platform_fs::display_path(&layout.current)
                .to_str()
                .context("Non-UTF-8 torrent directory")?
                .to_owned();
        }
    }
    if let Some(old) = &sibling {
        layout.portable = Some(resolve(old)?);
    }
    layout.previous = layout
        .previous
        .iter()
        .map(|p| resolve(p))
        .collect::<Result<_>>()?;
    for root in layout.detached.values_mut() {
        *root = resolve(root)?;
    }
    for record in &mut store.records {
        let root = record.path.parent().context("Missing torrent root")?;
        record.path = resolve(root)?.join(&record.id);
    }
    Ok(())
}
