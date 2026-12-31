use super::*;

const JOURNAL: &str = ".author-transaction";
const PLAN: &str = "undo.json";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Undo {
    target: PathBuf,
    previous: bool,
    remove: bool,
    binding: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    asset: Option<(u64, u64)>,
}

fn path(dir: &Path, relative: &Path) -> Result<PathBuf> {
    let mut result = dir.to_owned();
    for part in relative.components() {
        let std::path::Component::Normal(name) = part else {
            bail!("Invalid author transaction path");
        };
        result.push(name);
        if fs::symlink_metadata(&result).is_ok_and(|m| {
            platform_fs::is_link(&m)
                || (m.is_file() && !platform_fs::single_link(&result, &m).unwrap_or(false))
        }) {
            bail!("Unsafe author path: {}", result.display());
        }
    }
    Ok(result)
}

pub(super) fn folder(dir: &Path, target: &Path) -> Result<()> {
    path(dir, target.strip_prefix(dir)?)?;
    platform_fs::private_dir_all(target)?;
    Ok(())
}

pub(super) fn sync(path: &Path) -> Result<()> {
    platform_fs::sync_dir(path)?;
    Ok(())
}

fn checked_target(dir: &Path, relative: &Path, remove: bool) -> Result<PathBuf> {
    let parts: Vec<_> = relative.iter().map(|p| p.to_str().unwrap_or("")).collect();
    match parts.as_slice() {
        ["author.json"] => (),
        ["posts", "drafts", id, "files", name]
            if remove && valid_id(id) && assets::digest_name(name) => {}
        ["posts", id, "post.json" | "recovery.json"]
        | ["posts", id, "draft", "draft.json"]
        | ["posts", "drafts", id, "draft.json" | RETIRED]
            if valid_id(id) => {}
        _ => bail!("Unknown author transaction target"),
    }
    path(dir, relative)
}

// Only newly created, digest-named assets can be installed from the journal.
fn asset_target(dir: &Path, relative: &Path) -> Result<PathBuf> {
    let parts: Vec<_> = relative.iter().map(|p| p.to_str().unwrap_or("")).collect();
    match parts.as_slice() {
        ["posts", "drafts", id, "files", name] | ["posts", id, "draft", "files", name]
            if valid_id(id) && assets::digest_name(name) =>
        {
            path(dir, relative)
        }
        _ => bail!("Unknown author asset target"),
    }
}

fn binding_paths(dir: &Path, token: &str, relative: &Path) -> Result<(PathBuf, PathBuf)> {
    let target = checked_target(dir, relative, false)?;
    if !valid_id(token) || !relative.ends_with("draft/draft.json") {
        bail!("Invalid draft binding");
    }
    let from = files(dir, token, false);
    let to = target.with_file_name("files");
    path(dir, from.strip_prefix(dir)?)?;
    path(dir, to.strip_prefix(dir)?)?;
    Ok((from, to))
}

fn validate_journal(journal: &Path) -> Result<()> {
    for entry in fs::read_dir(journal)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name
            .to_str()
            .context("Unrecognized author transaction file")?;
        let known = name == PLAN
            || name.split_once('.').is_some_and(|(stem, ext)| {
                let number = stem.parse::<usize>().is_ok();
                number && matches!(ext, "new" | "previous")
                    || (stem == "undo" || number)
                        && ext
                            .strip_prefix("tmp-")
                            .is_some_and(|n| n.parse::<u64>().is_ok())
            });
        let metadata = fs::symlink_metadata(entry.path())?;
        if !known
            || !metadata.is_file()
            || platform_fs::is_link(&metadata)
            || !platform_fs::single_link(&entry.path(), &metadata)?
        {
            bail!("Unrecognized author transaction file; data preserved")
        }
    }
    Ok(())
}

pub(super) fn recover(dir: &Path) -> Result<()> {
    let journal = path(dir, Path::new(JOURNAL))?;
    if !journal.try_exists()? {
        return Ok(());
    }
    validate_journal(&journal)?;
    let plan = journal.join(PLAN);
    if plan.try_exists()? {
        let undo: Vec<Undo> = serde_json::from_slice(&publishing::read(&plan)?)?;
        for (index, step) in undo.iter().enumerate().rev() {
            if let Some(identity) = step.asset {
                if step.previous || step.remove || step.binding.is_some() {
                    bail!("Invalid author asset operation")
                }
                let target = asset_target(dir, &step.target)?;
                // move_new leaves the staged file in place on a conflict.
                if !journal.join(format!("{index}.new")).try_exists()? && target.try_exists()? {
                    assets::remove_added(&target, identity)?;
                    sync(target.parent().unwrap())?;
                }
                continue;
            }
            let target = checked_target(dir, &step.target, step.remove)?;
            if let Some(token) = &step.binding {
                let (from, to) = binding_paths(dir, token, &step.target)?;
                if from.try_exists()? == to.try_exists()? {
                    bail!("Ambiguous draft binding; files preserved")
                }
                if to.try_exists()? {
                    platform_fs::move_new(&to, &from)?;
                    sync(from.parent().unwrap())?;
                    sync(to.parent().unwrap())?;
                }
                continue;
            }
            let previous = journal.join(format!("{index}.previous"));
            if step.previous {
                if previous.try_exists()? {
                    platform_fs::replace(&previous, &target)?;
                }
            } else if !step.remove && target.try_exists()? {
                fs::remove_file(&target)?;
            }
            sync(target.parent().unwrap())?;
        }
        fs::remove_file(plan)?;
        sync(&journal)?;
    }
    fs::remove_dir_all(&journal)?;
    sync(dir)
}

pub(super) struct Transaction<'a> {
    dir: &'a Path,
    journal: PathBuf,
    undo: Vec<Undo>,
    additions: BTreeMap<PathBuf, PathBuf>,
    preparing: bool,
}

// A rejected draft may have prepared several large files before validation
// failed. Once undo.json exists only recovery may discard those files.
impl Drop for Transaction<'_> {
    fn drop(&mut self) {
        if self.preparing
            && matches!(self.journal.join(PLAN).try_exists(), Ok(false))
            && validate_journal(&self.journal).is_ok()
        {
            let _ = fs::remove_dir_all(&self.journal);
        }
    }
}

impl<'a> Transaction<'a> {
    pub fn new(dir: &'a Path) -> Result<Self> {
        recover(dir)?;
        Ok(Self {
            dir,
            journal: dir.join(JOURNAL),
            undo: Vec::new(),
            additions: BTreeMap::new(),
            preparing: false,
        })
    }

    pub fn next_file(&mut self) -> Result<PathBuf> {
        if !self.preparing {
            platform_fs::private_dir(&self.journal)?;
            self.preparing = true;
            sync(self.dir)?;
        }
        Ok(self.journal.join(format!("{}.new", self.undo.len())))
    }

    pub fn asset_path(&self, file: PathBuf) -> PathBuf {
        self.additions.get(&file).cloned().unwrap_or(file)
    }

    pub fn add_asset(&mut self, file: PathBuf) -> Result<()> {
        let target = file.strip_prefix(self.dir)?.to_owned();
        asset_target(self.dir, &target)?;
        let staged = self.next_file()?;
        let identity = platform_fs::identity(&File::open(&staged)?)?;
        self.additions.insert(file, staged);
        self.undo.push(Undo {
            target,
            previous: false,
            remove: false,
            binding: None,
            asset: Some(identity),
        });
        Ok(())
    }

    pub fn write(&mut self, file: PathBuf, value: &impl Serialize) -> Result<()> {
        let data = serde_json::to_vec(value)?;
        if data.len() > MAX_METADATA {
            bail!("Author metadata exceeds 256 MiB");
        }
        self.stage(file, Some(data))
    }

    pub fn remove(&mut self, file: PathBuf) -> Result<()> {
        self.stage(file, None)
    }

    fn stage(&mut self, file: PathBuf, data: Option<Vec<u8>>) -> Result<()> {
        let target = file.strip_prefix(self.dir)?.to_owned();
        checked_target(self.dir, &target, data.is_none())?;
        let previous = file.try_exists()?;
        if !previous && data.is_none() {
            return Ok(());
        }
        if previous && !file.is_file() {
            bail!("Expected an author manifest at {}", file.display());
        }
        if let Some(data) = &data {
            if previous
                && fs::metadata(&file)?.len() == data.len() as u64
                && publishing::read(&file)? == *data
            {
                return Ok(());
            }
            folder(self.dir, file.parent().unwrap())?;
        }
        let staged = self.next_file()?;
        if let Some(bytes) = &data {
            platform_fs::atomic_write(&staged, bytes)?;
        }
        self.undo.push(Undo {
            target,
            previous,
            remove: data.is_none(),
            binding: None,
            asset: None,
        });
        Ok(())
    }

    pub fn bind(&mut self, token: &str, id: &str) -> Result<()> {
        let target = PathBuf::from("posts").join(id).join("draft/draft.json");
        let (from, to) = binding_paths(self.dir, token, &target)?;
        self.remove(from.with_file_name("draft.json"))?;
        if from.try_exists()? {
            if to.try_exists()? {
                bail!("Bound draft files already exist; originals preserved");
            }
            self.undo.push(Undo {
                target,
                previous: false,
                remove: false,
                binding: Some(token.into()),
                asset: None,
            });
        }
        Ok(())
    }

    fn apply(&self, index: usize, step: &Undo) -> Result<()> {
        if step.asset.is_some() {
            let target = asset_target(self.dir, &step.target)?;
            platform_fs::move_new(&self.journal.join(format!("{index}.new")), &target)?;
            // Each file is already durable in the journal. Flush consecutive
            // moves together, before installing a manifest or changing folders.
            let same_folder = self.undo.get(index + 1).is_some_and(|next| {
                next.asset.is_some() && next.target.parent() == step.target.parent()
            });
            if !same_folder {
                sync(target.parent().unwrap())?;
                sync(&self.journal)?;
            }
            return Ok(());
        }
        let target = checked_target(self.dir, &step.target, step.remove)?;
        if let Some(token) = &step.binding {
            let (from, to) = binding_paths(self.dir, token, &step.target)?;
            platform_fs::move_new(&from, &to)?;
            sync(from.parent().unwrap())?;
            sync(to.parent().unwrap())?;
            return Ok(());
        }
        if step.previous {
            let old = self.journal.join(format!("{index}.previous"));
            if step.remove {
                platform_fs::move_new(&target, &old)?;
                sync(&self.journal)?;
            } else {
                // Readers must see either the old or the new manifest.
                platform_fs::atomic_write(&old, &publishing::read(&target)?)?;
            }
        }
        if !step.remove {
            platform_fs::replace(&self.journal.join(format!("{index}.new")), &target)?;
        }
        sync(target.parent().unwrap())?;
        Ok(())
    }

    pub fn commit(mut self) -> Result<()> {
        if self.undo.is_empty() {
            return Ok(());
        }
        let plan = self.journal.join(PLAN);
        let bytes = serde_json::to_vec(&self.undo)?;
        if bytes.len() > MAX_METADATA {
            bail!("Author recovery plan exceeds 256 MiB")
        }
        platform_fs::atomic_write(&plan, &bytes)?;
        self.preparing = false;
        let result = (|| -> Result<()> {
            for (index, step) in self.undo.iter().enumerate() {
                self.apply(index, step)?;
            }
            fs::remove_file(plan)?;
            Ok(())
        })();
        if let Err(error) = result {
            recover(self.dir)
                .context("Author update failed; restart to restore previous metadata")?;
            return Err(error);
        }
        // Once the undo marker is gone the new generation owns the references.
        if sync(&self.journal).is_ok() && validate_journal(&self.journal).is_ok() {
            let _ = fs::remove_dir_all(&self.journal);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use std::fs::hard_link as link;
    #[cfg(unix)]
    use std::os::unix::fs::symlink as link;

    struct Directory(PathBuf);
    impl Directory {
        fn new() -> Self {
            let mut random = [0; 16];
            getrandom::fill(&mut random).unwrap();
            let dir = fs::canonicalize(std::env::temp_dir())
                .unwrap()
                .join(format!("feedtorrent-author-{}", hex(&random)));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Directory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn rejected_draft_does_not_install_its_first_attachment() -> Result<()> {
        use feedtorrent_posts::publishing::StoredMetainfo;
        let root = Directory::new();
        let dir = &root.0;
        let mut old = drafts::Library::default();
        let mut d = drafts::create(&mut old, [42; 20], false)?;
        save_creation(dir, &drafts::Library::default(), &mut old)?;
        let folder = files(dir, &d.id, false);
        let manifest = folder.with_file_name("draft.json");
        let before = fs::read(&manifest)?;
        let good=Entry::Torrent{name:"x.torrent".into(),original:None,data:b"d4:infod6:lengthi1e4:name1:x12:piece lengthi16384e6:pieces20:00000000000000000000ee".to_vec()};
        let missing = Entry::StoredTorrent {
            name: "missing.torrent".into(),
            original: None,
            data: StoredMetainfo {
                source: format!("sources/{}", "ab".repeat(32)),
                length: 120,
                infohash: "cd".repeat(20),
                sha256: "ab".repeat(32),
            },
        };
        d.draft.pages[0].entries = vec![good, missing];
        let mut edited = old.clone();
        drafts::save(&mut edited, &d.id, d.revision, true, true, d.draft.clone())?;
        let error = save_creation(dir, &old, &mut edited).unwrap_err();
        assert!(format!("{error:#}").contains("Missing draft file"));
        assert_eq!(fs::read(&manifest)?, before);
        assert!(!folder.try_exists()? || fs::read_dir(&folder)?.next().is_none());
        assert!(!dir.join(JOURNAL).try_exists()?);
        d.draft.pages[0].entries.pop();
        let mut retry = old.clone();
        drafts::save(&mut retry, &d.id, d.revision, true, true, d.draft)?;
        save_creation(dir, &old, &mut retry)?;
        assert_eq!(fs::read_dir(folder)?.count(), 1);
        assert!(load_creation(dir)?.drafts == retry.drafts);
        Ok(())
    }

    #[test]
    fn asset_installation_rolls_back_with_its_manifest() -> Result<()> {
        for cut in 0..=4 {
            let root = Directory::new();
            let dir = &root.0;
            let source = files(dir, &"ab".repeat(20), false);
            folder(dir, &source)?;
            let manifest = source.with_file_name("draft.json");
            fs::write(&manifest, b"1")?;
            let mut tx = Transaction::new(dir)?;
            let digest = assets::put(&mut tx, &source, b"contents")?;
            assert_eq!(assets::put(&mut tx, &source, b"contents")?, digest);
            let first = source.join(digest);
            let second = source.join(assets::put(&mut tx, &source, b"other")?);
            tx.write(manifest.clone(), &2)?;
            assert_eq!(tx.undo.len(), 3);
            let plan = tx.journal.join(PLAN);
            platform_fs::atomic_write(&plan, &serde_json::to_vec(&tx.undo)?)?;
            for (i, step) in tx.undo.iter().enumerate().take(cut) {
                tx.apply(i, step)?;
            }
            if cut == 4 {
                fs::remove_file(plan)?;
            }
            recover(dir)?;
            assert_eq!(fs::read(manifest)?, if cut == 4 { b"2" } else { b"1" });
            assert_eq!(first.try_exists()?, cut == 4);
            assert_eq!(second.try_exists()?, cut == 4);
        }
        Ok(())
    }

    #[test]
    fn arriving_file_is_never_replaced_or_collected_on_conflict() -> Result<()> {
        let root = Directory::new();
        let dir = &root.0;
        let source = files(dir, &"ab".repeat(20), true);
        folder(dir, &source)?;
        let mut tx = Transaction::new(dir)?;
        let a = source.join(assets::put(&mut tx, &source, b"first")?);
        let b = source.join(assets::put(&mut tx, &source, b"second")?);
        fs::write(&b, b"original")?;
        assert!(tx.commit().is_err());
        assert!(!a.try_exists()?);
        assert_eq!(fs::read(b)?, b"original");
        assert!(!dir.join(JOURNAL).try_exists()?);
        Ok(())
    }

    #[test]
    fn recovery_keeps_changed_asset_and_undo_until_repaired() -> Result<()> {
        let root = Directory::new();
        let dir = &root.0;
        let source = files(dir, &"ab".repeat(20), true);
        folder(dir, &source)?;
        let mut tx = Transaction::new(dir)?;
        let target = source.join(assets::put(&mut tx, &source, b"first")?);
        let plan = tx.journal.join(PLAN);
        platform_fs::atomic_write(&plan, &serde_json::to_vec(&tx.undo)?)?;
        tx.apply(0, &tx.undo[0])?;
        fs::write(&target, b"other")?;
        assert!(recover(dir).is_err());
        assert_eq!(fs::read(&target)?, b"other");
        assert!(plan.exists());
        fs::write(&target, b"first")?;
        recover(dir)?;
        assert!(!target.try_exists()?);
        Ok(())
    }

    #[test]
    fn recovery_accepts_interrupted_manifest_writes() {
        let root = Directory::new();
        let mut tx = Transaction::new(&root.0).unwrap();
        tx.write(root.0.join("author.json"), &1).unwrap();
        let plan = tx.journal.join(PLAN);
        fs::write(plan.with_extension("tmp-7"), b"interrupted").unwrap();
        fs::write(
            platform_fs::staging_path(&tx.journal, &plan, "tmp-8"),
            b"interrupted",
        )
        .unwrap();
        recover(&root.0).unwrap();
        assert!(!tx.journal.exists());
    }

    #[test]
    fn interrupted_draft_removal_restores_managed_files_with_the_manifest() {
        for cut in 0..=4 {
            let root = Directory::new();
            let dir = &root.0;
            let source = files(dir, &"ab".repeat(20), false);
            folder(dir, &source).unwrap();
            let manifest = source.with_file_name("draft.json");
            let first = source.join("12".repeat(32));
            let second = source.join("34".repeat(32));
            let other = source.join("notes");
            for path in [&manifest, &first, &second, &other] {
                fs::write(path, b"keep").unwrap();
            }
            let mut tx = Transaction::new(dir).unwrap();
            assert!(tx.remove(other.clone()).is_err());
            assert!(tx.write(first.clone(), &1).is_err());
            tx.remove(manifest.clone()).unwrap();
            assets::unused(&source, &[], |file| tx.remove(file)).unwrap();
            assert_eq!(tx.undo.len(), 3);
            let plan = tx.journal.join(PLAN);
            platform_fs::atomic_write(&plan, &serde_json::to_vec(&tx.undo).unwrap()).unwrap();
            for (i, step) in tx.undo.iter().take(cut).enumerate() {
                tx.apply(i, step).unwrap();
            }
            let committed = cut > tx.undo.len();
            if committed {
                fs::remove_file(plan).unwrap();
            }
            recover(dir).unwrap();
            assert_eq!(fs::read(other).unwrap(), b"keep");
            for path in [manifest, first, second] {
                if committed {
                    assert!(!path.exists());
                } else {
                    assert_eq!(fs::read(path).unwrap(), b"keep");
                }
            }
        }
    }

    #[test]
    fn interrupted_binding_preserves_one_draft_and_the_same_binary() {
        for cut in 0..=6 {
            let root = Directory::new();
            let dir = &root.0;
            let (token, id) = ("ab".repeat(20), "cd".repeat(20));
            let original = files(dir, &token, false);
            let final_path = files(dir, &id, true);
            folder(dir, &original).unwrap();
            let input = original.join("payload");
            fs::write(&input, b"unchanged").unwrap();
            let inode = platform_fs::identity(&File::open(&input).unwrap()).unwrap();
            let draft = original.with_file_name("draft.json");
            let index = dir.join("author.json");
            platform_fs::atomic_write(&draft, b"draft").unwrap();
            platform_fs::atomic_write(&index, b"old").unwrap();
            let mut tx = Transaction::new(dir).unwrap();
            let manifest = final_path.with_file_name("draft.json");
            let post = dir.join("posts").join(&id).join("post.json");
            tx.write(manifest.clone(), &1).unwrap();
            tx.bind(&token, &id).unwrap();
            tx.write(post.clone(), &2).unwrap();
            tx.write(index.clone(), &3).unwrap();
            assert_eq!(tx.undo.len(), 5);
            let plan = tx.journal.join(PLAN);
            platform_fs::atomic_write(&plan, &serde_json::to_vec(&tx.undo).unwrap()).unwrap();
            for (i, step) in tx.undo.iter().take(cut).enumerate() {
                tx.apply(i, step).unwrap();
            }
            if cut > tx.undo.len() {
                fs::remove_file(plan).unwrap();
            }
            recover(dir).unwrap();
            recover(dir).unwrap();
            let complete = cut == 6;
            assert_eq!(manifest.exists(), complete);
            assert_eq!(post.exists(), complete);
            assert_eq!(draft.exists(), !complete);
            assert_eq!(original.exists(), !complete);
            assert_eq!(final_path.exists(), complete);
            assert_eq!(
                fs::read_to_string(index).unwrap(),
                if complete { "3" } else { "old" }
            );
            let kept = if complete {
                final_path.join("payload")
            } else {
                input
            };
            assert_eq!(
                platform_fs::identity(&File::open(&kept).unwrap()).unwrap(),
                inode
            );
            assert_eq!(fs::read(kept).unwrap(), b"unchanged");
            assert!(!tx.journal.exists());
        }
    }

    #[test]
    fn bad_journal_or_link_never_removes_an_unrelated_file() {
        let root = Directory::new();
        let dir = &root.0;
        let outside = dir.join("outside");
        fs::write(&outside, b"keep").unwrap();
        let mut tx = Transaction::new(dir).unwrap();
        link(&outside, dir.join("author.json")).unwrap();
        assert!(tx.write(dir.join("author.json"), &1).is_err());
        let journal = dir.join(JOURNAL);
        fs::create_dir(&journal).unwrap();
        fs::write(journal.join("mine"), b"private").unwrap();
        assert!(recover(dir).is_err());
        assert_eq!(fs::read(journal.join("mine")).unwrap(), b"private");
        fs::remove_file(journal.join("mine")).unwrap();
        link(&outside, journal.join(PLAN)).unwrap();
        assert!(recover(dir).is_err());
        assert_eq!(fs::read(outside).unwrap(), b"keep");
    }
}
