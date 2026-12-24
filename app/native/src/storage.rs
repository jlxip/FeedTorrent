use super::*;
use std::collections::BTreeSet;
pub(crate) mod location;
pub(crate) mod moves;
pub(crate) mod orphans;
pub(crate) use location::{current_root, locations, root_for, roots, Layout, Locks};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: u32,
    magnet: bool,
    active: bool,
    seed: bool,
    held: bool,
    kind: String,
    post: Option<String>,
    #[serde(default)]
    pinned: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    retired: bool,
}

pub(super) struct Discovered {
    pub record: Record,
    pub pinned: bool,
}

// Relative/absolute spellings of an existing directory are not conflicting
// copies. Failed resolution must never make two unrelated paths equivalent.
pub(super) fn same_location(left: &Path, right: &Path) -> bool {
    left == right
        || matches!((fs::canonicalize(left), fs::canonicalize(right)),
            (Ok(left), Ok(right)) if left == right)
}

pub(super) fn sidecar(record: &Record, suffix: &str) -> Result<PathBuf> {
    if !valid_id(&record.id) || record.path.file_name().and_then(|s| s.to_str()) != Some(&record.id)
    {
        bail!("Invalid transfer path")
    }
    let root = record.path.parent().context("Transfer has no root")?;
    Ok(root.join(format!("{}.{suffix}", record.id)))
}

pub(super) fn write_manifest(record: &Record, pinned: bool) -> Result<()> {
    if !record.path.parent().is_some_and(Path::is_dir) {
        return Ok(());
    }
    manifest(record, pinned, false)
}
pub(crate) fn retire_manifest(record: &Record) -> Result<()> {
    manifest(record, false, true)
}
fn manifest(record: &Record, pinned: bool, retired: bool) -> Result<()> {
    let path = sidecar(record, "transfer.json")?;
    let manifest = Manifest {
        version: 1,
        magnet: record.magnet,
        active: !retired && record.active,
        seed: record.seed,
        held: record.held,
        kind: record.kind.clone(),
        post: record.post.clone(),
        pinned,
        retired,
    };
    let bytes = serde_json::to_vec_pretty(&manifest)?;
    if path.is_file()
        && fs::symlink_metadata(&path)?.is_file()
        && fs::metadata(&path)?.len() == bytes.len() as u64
        && fs::read(&path)? == bytes
    {
        return Ok(());
    }
    atomic(&path, &bytes)
}

pub(super) fn discover(root: &Path) -> Result<(Vec<Discovered>, Vec<String>)> {
    if !root.exists() {
        return Ok((vec![], vec![]));
    }
    if platform_fs::is_link(&fs::symlink_metadata(root)?) {
        bail!("Symlink in torrent root")
    }
    let mut records = vec![];
    let mut errors = vec![];
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(id) = name.strip_suffix(".transfer.json") else {
            if valid_id(name)
                && entry.file_type()?.is_dir()
                && !root.join(format!("{name}.transfer.json")).exists()
            {
                errors.push(format!("Torrent {name} has no recovery manifest"));
            }
            continue;
        };
        let record = (|| -> Result<Option<Discovered>> {
            if !valid_id(id) || !entry.file_type()?.is_file() {
                bail!("Invalid transfer manifest")
            }
            let path = root.join(id);
            if !path.is_dir() || !root.join(format!("{id}.source")).is_file() {
                bail!("Incomplete transfer backup")
            }
            reject_symlinks(&path)?;
            let manifest: Manifest = serde_json::from_slice(&read_limited(&entry.path())?)?;
            if manifest.version != 1 {
                bail!("Unsupported transfer manifest")
            }
            if manifest.retired {
                return Ok(None);
            }
            Ok(Some(Discovered {
                record: Record {
                    id: id.into(),
                    magnet: manifest.magnet,
                    path,
                    active: manifest.active,
                    seed: manifest.seed,
                    held: manifest.held,
                    kind: manifest.kind,
                    post: manifest.post,
                },
                pinned: manifest.pinned,
            }))
        })();
        match record {
            Ok(Some(record)) => records.push(record),
            Ok(None) => (),
            Err(error) => errors.push(format!("Torrent {id}: {error:#}")),
        }
    }
    Ok((records, errors))
}

impl Engine {
    pub(crate) fn restore_author(&mut self) -> Result<()> {
        let Some(view) = self.publication_view.as_ref() else {
            return Ok(());
        };
        let known: BTreeSet<_> = view
            .borrow()
            .retention
            .values()
            .flatten()
            .filter(|id| !self.store.records.iter().any(|r| &r.id == *id))
            .cloned()
            .collect();
        if known.is_empty() {
            return Ok(());
        }
        let mut changed = false;
        for root in roots(&self.store) {
            if !root.is_dir() {
                continue;
            }
            let (items, _) = discover(&root)?;
            for item in items {
                let record = item.record;
                if !known.contains(&record.id)
                    || record.kind != "owned_catalog"
                    || !root_for(&self.dir, &record.id).is_ok_and(|base| base == root)
                    || self.store.records.iter().any(|r| r.id == record.id)
                {
                    continue;
                }
                if let Err(error) = self.restore_record(&record) {
                    self.failures
                        .insert(record.id.clone(), format!("Restore: {error:#}"));
                }
                self.store.retention.register_asset(&record.id)?;
                if item.pinned {
                    self.store.retention.pin(&record.id)?;
                }
                self.store.layout.detached.remove(&record.id);
                self.store.records.push(record);
                changed = true;
            }
        }
        if changed {
            self.persist()?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_roots_use_the_same_restorable_layout_and_moves_preserve_bytes() {
        let dir = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("feedtorrent-storage-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let downloads = dir.join("downloads");
        let published = dir.join("published");
        let id = "0123456789012345678901234567890123456789";
        fs::create_dir_all(downloads.join(id).join("Document")).unwrap();
        fs::write(downloads.join(id).join("Document/body.md"), b"post bytes").unwrap();
        let record = Record {
            id: id.into(),
            magnet: false,
            path: downloads.join(id),
            active: true,
            seed: true,
            held: false,
            kind: "owned_catalog".into(),
            post: None,
        };
        fs::write(sidecar(&record, "source").unwrap(), b"metainfo").unwrap();
        fs::write(sidecar(&record, "resume").unwrap(), b"resume").unwrap();
        write_manifest(&record, false).unwrap();
        let (found, errors) = discover(&downloads).unwrap();
        assert!(errors.is_empty());
        assert_eq!(found.len(), 1);
        assert!(!found[0].pinned);
        let plan = moves::plan(std::slice::from_ref(&downloads), &published).unwrap();
        assert_eq!(plan.transfers.len(), 1);
        ensure_directory(&published).unwrap();
        moves::execute(&dir, &plan.transfers, |_| {}).unwrap();
        let moved = Record {
            path: published.join(id),
            ..found[0].record.clone()
        };
        let (found, errors) = discover(&published).unwrap();
        assert!(errors.is_empty());
        assert_eq!(found[0].record.path, moved.path);
        assert_eq!(
            fs::read(moved.path.join("Document/body.md")).unwrap(),
            b"post bytes"
        );
        assert_eq!(
            fs::read(sidecar(&moved, "source").unwrap()).unwrap(),
            b"metainfo"
        );
        assert_eq!(
            fs::read(sidecar(&moved, "resume").unwrap()).unwrap(),
            b"resume"
        );
        assert!(!record.path.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn incomplete_and_conflicting_copies_do_not_overwrite_files() {
        let dir = std::env::temp_dir().join(format!(
            "feedtorrent-storage-incomplete-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let downloads = dir.join("downloads");
        let published = dir.join("published");
        let id = "0123456789012345678901234567890123456789";
        fs::create_dir_all(downloads.join(id)).unwrap();
        fs::create_dir_all(&published).unwrap();
        let (found, errors) = discover(&downloads).unwrap();
        assert!(found.is_empty());
        assert_eq!(errors.len(), 1);
        let record = Record {
            id: id.into(),
            magnet: false,
            path: downloads.join(id),
            active: true,
            seed: true,
            held: false,
            kind: String::new(),
            post: None,
        };
        fs::write(sidecar(&record, "source").unwrap(), b"source").unwrap();
        write_manifest(&record, true).unwrap();
        assert!(discover(&downloads).unwrap().0[0].pinned);
        fs::write(published.join(format!("{id}.source")), b"conflict").unwrap();
        assert!(!moves::plan(&[downloads], &published)
            .unwrap()
            .conflicts
            .is_empty());
        assert!(record.path.exists());
        assert_eq!(
            fs::read(published.join(format!("{id}.source"))).unwrap(),
            b"conflict"
        );
        fs::remove_dir_all(dir).unwrap();
    }
}
