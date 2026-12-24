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

fn checked_target(dir: &Path, relative: &Path) -> Result<PathBuf> {
    let parts: Vec<_> = relative.iter().map(|p| p.to_str().unwrap_or("")).collect();
    match parts.as_slice() {
        ["author.json"] => (),
        ["posts", id, "post.json" | "recovery.json"]
        | ["posts", id, "draft", "draft.json"]
        | ["posts", "drafts", id, "draft.json"]
            if valid_id(id) => {}
        _ => bail!("Unknown author transaction target"),
    }
    path(dir, relative)
}

fn binding_paths(dir: &Path, token: &str, relative: &Path) -> Result<(PathBuf, PathBuf)> {
    let target = checked_target(dir, relative)?;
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
            let target = checked_target(dir, &step.target)?;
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
}

impl<'a> Transaction<'a> {
    pub fn new(dir: &'a Path) -> Result<Self> {
        recover(dir)?;
        Ok(Self {
            dir,
            journal: dir.join(JOURNAL),
            undo: Vec::new(),
        })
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
        checked_target(self.dir, &target)?;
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
        if self.undo.is_empty() {
            platform_fs::private_dir(&self.journal)?;
            sync(self.dir)?;
        }
        if let Some(bytes) = &data {
            publishing::save(
                &self.journal.join(format!("{}.new", self.undo.len())),
                bytes,
            )?;
        }
        self.undo.push(Undo {
            target,
            previous,
            remove: data.is_none(),
            binding: None,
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
            });
        }
        Ok(())
    }

    fn apply(&self, index: usize, step: &Undo) -> Result<()> {
        let target = checked_target(self.dir, &step.target)?;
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
                publishing::save(&old, &publishing::read(&target)?)?;
            }
        }
        if !step.remove {
            platform_fs::replace(&self.journal.join(format!("{index}.new")), &target)?;
        }
        sync(target.parent().unwrap())?;
        Ok(())
    }

    pub fn commit(self) -> Result<()> {
        if self.undo.is_empty() {
            return Ok(());
        }
        let plan = self.journal.join(PLAN);
        publishing::save(&plan, &serde_json::to_vec(&self.undo)?)?;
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
            let _ = fs::remove_dir_all(self.journal);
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
            publishing::save(&draft, b"draft").unwrap();
            publishing::save(&index, b"old").unwrap();
            let mut tx = Transaction::new(dir).unwrap();
            let manifest = final_path.with_file_name("draft.json");
            let post = dir.join("posts").join(&id).join("post.json");
            tx.write(manifest.clone(), &1).unwrap();
            tx.bind(&token, &id).unwrap();
            tx.write(post.clone(), &2).unwrap();
            tx.write(index.clone(), &3).unwrap();
            assert_eq!(tx.undo.len(), 5);
            let plan = tx.journal.join(PLAN);
            publishing::save(&plan, &serde_json::to_vec(&tx.undo).unwrap()).unwrap();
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
