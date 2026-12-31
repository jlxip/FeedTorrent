use crate::{
    platform_fs::{self, read_file},
    valid_id,
};
use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, Metadata},
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
};

const JOURNAL: &str = "storage-moves.json";
// Put the payload in place last. An orphan may have none of the sidecars.
const PARTS: [&str; 6] = [
    ".source",
    ".resume",
    ".info",
    ".external",
    ".transfer.json",
    "",
];
type Inodes = [Option<u64>; PARTS.len()];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Movement {
    pub id: String,
    pub from: PathBuf,
    pub to: PathBuf,
}

#[derive(Default, Serialize)]
pub(crate) struct Plan {
    pub bytes: u64,
    pub count: usize,
    pub conflicts: Vec<String>,
    pub cross_volume: bool,
    pub revision: String,
    #[serde(skip)]
    pub transfers: Vec<Movement>,
}

pub(crate) fn available(path: &Path) -> Result<u64> {
    platform_fs::available(path).context("Cannot check free space")
}

fn entry(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !platform_fs::is_link(&meta) && (meta.is_dir() || meta.is_file()) => {
            Ok(Some(meta))
        }
        Ok(_) => bail!("Unsafe torrent entry: {}", path.display()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("Cannot inspect {}", path.display())),
    }
}

fn root(path: &Path) -> Result<(u64, u64)> {
    let meta = fs::symlink_metadata(path)
        .with_context(|| format!("Torrent location unavailable: {}", path.display()))?;
    ensure!(
        meta.is_dir() && !platform_fs::is_link(&meta) && fs::canonicalize(path)? == path,
        "Torrent location changed: {}",
        path.display()
    );
    Ok(platform_fs::path_identity(path, &meta)?)
}

fn destination(path: &Path) -> Result<(PathBuf, PathBuf)> {
    ensure!(!path.as_os_str().is_empty(), "Missing torrent destination");
    platform_fs::validate_path(path)?;
    let path = std::path::absolute(path)?;
    for parent in path.ancestors() {
        if let Some(meta) = entry(parent)? {
            ensure!(meta.is_dir(), "Destination is not a directory");
            let ancestor = fs::canonicalize(parent)?;
            let suffix = path.strip_prefix(parent)?;
            ensure!(
                suffix
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_))),
                "Invalid torrent destination"
            );
            return Ok((
                if suffix.as_os_str().is_empty() {
                    ancestor.clone()
                } else {
                    ancestor.join(suffix)
                },
                ancestor,
            ));
        }
    }
    bail!("Destination unavailable")
}

fn tree_size(path: &Path, device: u64) -> Result<u64> {
    let meta = entry(path)?.context("Torrent entry disappeared")?;
    ensure!(
        platform_fs::path_identity(path, &meta)?.0 == device,
        "Nested mount point: {}",
        path.display()
    );
    if meta.is_file() {
        return Ok(meta.len());
    }
    let mut bytes = 0u64;
    for child in fs::read_dir(path)? {
        bytes = bytes
            .checked_add(tree_size(&child?.path(), device)?)
            .context("Torrent size overflow")?;
    }
    Ok(bytes)
}

fn part(root: &Path, id: &str, suffix: &str) -> PathBuf {
    root.join(format!("{id}{suffix}"))
}

fn protected_sources(root: &Path, paths: &mut BTreeSet<PathBuf>) -> Result<()> {
    for file in fs::read_dir(root)? {
        let file = file?;
        let name = file.file_name();
        if !name
            .to_str()
            .and_then(|n| n.strip_suffix(".external"))
            .is_some_and(valid_id)
            || !file.file_type()?.is_file()
        {
            continue;
        }
        for line in BufReader::new(read_file(&file.path())?).lines() {
            if let Some((_, name)) = line?.split_once('\t') {
                let path = Path::new(name);
                #[cfg(windows)]
                let canonical = fs::canonicalize(path).ok();
                #[cfg(windows)]
                let path = canonical.as_deref().unwrap_or(path);
                paths.insert(path.to_owned());
                for parent in path.ancestors() {
                    if parent
                        .file_name()
                        .and_then(|s| s.to_str())
                        .is_some_and(valid_id)
                    {
                        paths.insert(parent.to_owned());
                    }
                }
            }
        }
    }
    Ok(())
}

fn inventory(base: &Path, id: &str) -> Result<Inodes> {
    let mut result = [None; PARTS.len()];
    for (i, suffix) in PARTS.iter().enumerate() {
        let path = part(base, id, suffix);
        if let Some(meta) = entry(&path)? {
            ensure!(
                meta.is_dir() == suffix.is_empty(),
                "Invalid torrent entry: {}",
                path.display()
            );
            result[i] = Some(platform_fs::path_identity(&path, &meta)?.1);
        }
    }
    Ok(result)
}

impl Movement {
    fn inspect(
        &self,
        protected: &BTreeSet<PathBuf>,
        roots: &BTreeSet<PathBuf>,
    ) -> Result<(Inodes, u64)> {
        ensure!(valid_id(&self.id), "Invalid torrent identifier");
        let from = self.from.join(&self.id);
        let to = self.to.join(&self.id);
        ensure!(
            self.from != self.to
                && !roots
                    .iter()
                    .any(|r| r.starts_with(&from) || r.starts_with(&to)),
            "Overlapping torrent locations"
        );
        ensure!(
            inventory(&self.to, &self.id)?.iter().all(Option::is_none),
            "Destination already contains torrent files or metadata"
        );
        let device = root(&self.from)?.0;
        let entries = inventory(&self.from, &self.id)?;
        ensure!(
            entries[PARTS.len() - 1].is_some(),
            "Missing torrent directory"
        );
        let mut bytes = 0u64;
        for (suffix, ino) in PARTS.iter().zip(entries) {
            if ino.is_some() {
                let path = part(&self.from, &self.id, suffix);
                ensure!(
                    !protected.contains(&path),
                    "Torrent contains an external seeding source"
                );
                bytes = bytes
                    .checked_add(tree_size(&path, device)?)
                    .context("Torrent size overflow")?;
            }
        }
        Ok((entries, bytes))
    }
}

pub(crate) fn plan(sources: &[PathBuf], target: &Path) -> Result<Plan> {
    let (to, existing) = destination(target)?;
    let device = root(&existing)?.0;
    let mut result = Plan::default();
    let mut ids = BTreeMap::<String, BTreeSet<PathBuf>>::new();
    let mut protected = BTreeSet::new();
    let mut roots = BTreeSet::from([to.clone()]);
    if existing == to {
        protected_sources(&to, &mut protected)?;
    }
    for source in sources {
        if !entry(source)?.is_some_and(|m| m.is_dir()) {
            result.conflicts.push(format!(
                "Torrent location unavailable: {}",
                source.display()
            ));
            continue;
        }
        let from = fs::canonicalize(source)?;
        if !roots.insert(from.clone()) {
            continue;
        }
        protected_sources(&from, &mut protected)?;
        for item in fs::read_dir(&from)? {
            let Ok(name) = item?.file_name().into_string() else {
                continue;
            };
            if let Some(id) = PARTS
                .iter()
                .find_map(|s| name.strip_suffix(*s).filter(|id| valid_id(id)))
            {
                ids.entry(id.to_owned()).or_default().insert(from.clone());
            }
        }
    }
    let mut required = 0u64;
    for (id, locations) in ids {
        if locations.len() != 1 {
            result
                .conflicts
                .push(format!("Torrent {id} exists in multiple locations"));
            continue;
        }
        let from = locations.into_iter().next().unwrap();
        let movement = Movement {
            id,
            from,
            to: to.clone(),
        };
        match movement.inspect(&protected, &roots) {
            Ok((_, bytes)) => {
                result.bytes = result
                    .bytes
                    .checked_add(bytes)
                    .context("Storage size overflow")?;
                if root(&movement.from)?.0 != device {
                    required += bytes;
                    result.cross_volume = true;
                }
                result.transfers.push(movement);
            }
            Err(error) => result
                .conflicts
                .push(format!("Torrent {}: {error:#}", movement.id)),
        }
    }
    result.count = result.transfers.len();
    // The ordered list names the torrents and their canonical source and destination.
    // Download progress and resume data can change the byte estimate during review.
    use sha2::{Digest, Sha256};
    let reviewed = serde_json::to_vec(&(result.cross_volume, &result.transfers))?;
    result.revision = feedtorrent_posts::hex(&Sha256::digest(reviewed));
    if required > 0 && required > available(&existing)? {
        result
            .conflicts
            .push(format!("Insufficient free space for {required} bytes"));
    }
    Ok(result)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Transfer {
    movement: Movement,
    from: (u64, u64),
    to: (u64, u64),
    original: Inodes,
    staged: Option<Inodes>,
}

#[derive(Serialize, Deserialize, PartialEq)]
enum Phase {
    Copy,
    Install,
    Release,
    Finished,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    version: u32,
    token: String,
    phase: Phase,
    transfers: Vec<Transfer>,
}

fn sync(dir: &Path) -> Result<()> {
    platform_fs::sync_dir(dir)?;
    Ok(())
}

fn journal(dir: &Path) -> Result<Option<Journal>> {
    let path = dir.join(JOURNAL);
    if entry(&path)?.is_none() {
        return Ok(None);
    }
    let state: Journal = serde_json::from_reader(BufReader::new(read_file(&path)?))?;
    ensure!(
        state.version == 1 && valid_id(&state.token) && !state.transfers.is_empty(),
        "Unsupported storage move journal"
    );
    let mut ids = BTreeSet::new();
    for t in &state.transfers {
        let m = &t.movement;
        ensure!(
            valid_id(&m.id)
                && ids.insert(&m.id)
                && m.from.is_absolute()
                && m.to.is_absolute()
                && m.from != m.to
                && t.original[PARTS.len() - 1].is_some()
                && (t.from.0 == t.to.0 || t.staged.is_some()),
            "Invalid storage move journal"
        );
    }
    Ok(Some(state))
}

#[cfg(test)]
fn pending(dir: &Path) -> Result<Vec<Movement>> {
    Ok(journal(dir)?
        .into_iter()
        .flat_map(|j| j.transfers)
        .map(|t| t.movement)
        .collect())
}

pub(crate) fn execute(dir: &Path, moves: &[Movement], progress: impl FnMut(&str)) -> Result<()> {
    if let Some(mut j) = journal(dir)? {
        ensure!(
            j.transfers.iter().map(|t| &t.movement).eq(moves),
            "Complete the previous storage move first"
        );
        return j.run(dir, progress);
    }
    if moves.is_empty() {
        return Ok(());
    }
    let mut state = Journal::prepare(dir, moves)?;
    state.save(dir)?;
    state.run(dir, progress)
}

// Keep the verified identities until the outer registry transaction
// commits. A crash in that window must never adopt an unrelated directory.
pub(crate) fn finish(dir: &Path) -> Result<()> {
    if let Some(j) = journal(dir)? {
        ensure!(
            j.phase == Phase::Finished,
            "Uncommitted storage move; files preserved"
        );
        fs::remove_file(dir.join(JOURNAL))?;
        sync(dir)?;
    }
    Ok(())
}

#[cfg(test)]
fn resume(dir: &Path, progress: impl FnMut(&str)) -> Result<()> {
    if let Some(mut j) = journal(dir)? {
        j.run(dir, progress)?;
    }
    finish(dir)
}

impl Journal {
    fn prepare(dir: &Path, moves: &[Movement]) -> Result<Self> {
        let mut token = [0; 20];
        getrandom::fill(&mut token)
            .map_err(|_| anyhow::anyhow!("Cannot obtain move identifier"))?;
        let token = feedtorrent_posts::hex(&token);
        let mut ids = BTreeSet::new();
        let mut required = BTreeMap::<u64, u64>::new();
        let mut transfers = Vec::new();
        let dir = fs::canonicalize(dir)?;
        let mut protected = BTreeSet::new();
        let roots: BTreeSet<_> = moves
            .iter()
            .flat_map(|m| [m.from.clone(), m.to.clone()])
            .collect();
        for path in &roots {
            root(path)?;
            protected_sources(path, &mut protected)?;
        }
        for movement in moves {
            let from = root(&movement.from)?;
            let to = root(&movement.to)?;
            ensure!(
                ids.insert(&movement.id),
                "Multiple copies of torrent {}",
                movement.id
            );
            let (original, bytes) = movement
                .inspect(&protected, &roots)
                .with_context(|| format!("Cannot move {}", movement.id))?;
            ensure!(
                !dir.starts_with(movement.from.join(&movement.id)),
                "Cannot move the data directory"
            );
            let mut staged = None;
            if from.0 != to.0 {
                let need = required.entry(to.0).or_default();
                *need = need.checked_add(bytes).context("Storage size overflow")?;
                ensure!(
                    *need <= available(&movement.to)?,
                    "Insufficient free space for {need} bytes"
                );
                ensure!(
                    entry(&stage(&movement.to, &token))?.is_none(),
                    "Storage staging conflict"
                );
                staged = Some([None; PARTS.len()]);
            }
            transfers.push(Transfer {
                movement: movement.clone(),
                from,
                to,
                original,
                staged,
            });
        }
        Ok(Self {
            version: 1,
            token,
            phase: if required.is_empty() {
                Phase::Install
            } else {
                Phase::Copy
            },
            transfers,
        })
    }

    fn save(&self, dir: &Path) -> Result<()> {
        platform_fs::atomic_write(&dir.join(JOURNAL), &serde_json::to_vec(self)?)?;
        Ok(())
    }

    fn run(&mut self, dir: &Path, mut progress: impl FnMut(&str)) -> Result<()> {
        let count = self.transfers.len();
        for t in &self.transfers {
            ensure!(
                root(&t.movement.from)? == t.from && root(&t.movement.to)? == t.to,
                "Torrent location changed during move; files preserved"
            );
        }
        if self.phase == Phase::Copy {
            for (i, t) in self.transfers.iter_mut().enumerate() {
                if t.staged.is_some() {
                    progress(&format!("Copying torrent {} of {count}", i + 1));
                    let path = stage(&t.movement.to, &self.token);
                    create_or_resume(&path)?;
                    t.copy(&path, &mut progress)
                        .with_context(|| format!("Cannot copy torrent {}", t.movement.id))?;
                }
            }
            self.phase = Phase::Install;
            self.save(dir)?;
        }
        if self.phase == Phase::Install {
            for (i, t) in self.transfers.iter().enumerate() {
                progress(&format!("Moving torrent {} of {count}", i + 1));
                t.install(&self.token)
                    .with_context(|| format!("Cannot install torrent {}", t.movement.id))?;
            }
            // Only a durable installation of the entire batch can release originals.
            self.phase = Phase::Release;
            self.save(dir)?;
        }
        for t in &self.transfers {
            let m = &t.movement;
            ensure!(
                inventory(&m.to, &m.id)? == t.staged.unwrap_or(t.original),
                "Destination changed; originals preserved"
            );
        }
        if self.phase == Phase::Finished {
            for t in &self.transfers {
                let m = &t.movement;
                ensure!(
                    inventory(&m.from, &m.id)?.iter().all(Option::is_none),
                    "Source changed after storage move; files preserved"
                );
            }
            return Ok(());
        }
        for (i, t) in self.transfers.iter().enumerate() {
            if t.staged.is_some() {
                progress(&format!("Checking torrent {} of {count}", i + 1));
                let m = &t.movement;
                t.release(&mut progress)
                    .with_context(|| format!("Cannot release source for torrent {}", m.id))?;
                let temp = stage(&m.to, &self.token);
                if entry(&temp)?.is_some() {
                    fs::remove_dir(&temp)?;
                    sync(&m.to)?;
                }
            }
        }
        self.phase = Phase::Finished;
        self.save(dir)
    }
}

fn stage(to: &Path, token: &str) -> PathBuf {
    to.join(format!(".feedtorrent-move-{token}"))
}

fn create_or_resume(path: &Path) -> Result<()> {
    if let Some(meta) = entry(path)? {
        ensure!(meta.is_dir(), "Invalid staging directory");
    } else {
        platform_fs::private_dir(path)?;
        sync(path.parent().context("Missing staging parent")?)?;
    }
    Ok(())
}

impl Transfer {
    fn copy(&mut self, temp: &Path, progress: &mut impl FnMut(&str)) -> Result<()> {
        let m = &self.movement;
        ensure!(
            inventory(&m.from, &m.id)? == self.original,
            "Torrent source changed"
        );
        for (suffix, ino) in PARTS.iter().zip(self.original) {
            if ino.is_some() {
                let from = part(&m.from, &m.id, suffix);
                let to = part(temp, &m.id, suffix);
                mirror(&from, &to, Action::Copy, progress)?;
                mirror(&from, &to, Action::Verify, progress)?;
            }
        }
        sync(temp)?;
        let staged = inventory(temp, &m.id)?;
        ensure!(
            staged.map(|i| i.is_some()) == self.original.map(|i| i.is_some()),
            "Unexpected staged metadata"
        );
        self.staged = Some(staged);
        Ok(())
    }

    fn install(&self, token: &str) -> Result<()> {
        let m = &self.movement;
        let temp = stage(&m.to, token);
        let base = if self.staged.is_some() {
            &temp
        } else {
            &m.from
        };
        root(base)?;
        let source = inventory(base, &m.id)?;
        let target = inventory(&m.to, &m.id)?;
        for (i, expected) in self.staged.unwrap_or(self.original).iter().enumerate() {
            // Resume a crash between individual renames, never adopt an unrelated copy.
            ensure!(
                source[i].is_none() && target[i] == *expected
                    || target[i].is_none() && source[i] == *expected,
                "Conflicting or missing torrent entry {}{}",
                m.id,
                PARTS[i]
            );
        }
        for (suffix, ino) in PARTS.iter().zip(source) {
            if ino.is_some() {
                let path = part(base, &m.id, suffix);
                tree_size(&path, self.to.0)?;
                platform_fs::move_new(&path, &part(&m.to, &m.id, suffix))
                    .with_context(|| format!("Cannot move {}", path.display()))?;
            }
        }
        sync(&m.to)?;
        sync(base)
    }

    fn release(&self, progress: &mut impl FnMut(&str)) -> Result<()> {
        let m = &self.movement;
        let remaining = inventory(&m.from, &m.id)?;
        for (i, suffix) in PARTS.iter().enumerate() {
            if remaining[i].is_some() {
                ensure!(
                    remaining[i] == self.original[i],
                    "Original changed during storage move"
                );
                let path = part(&m.from, &m.id, suffix);
                tree_size(&path, self.from.0)?;
                mirror(
                    &path,
                    &part(&m.to, &m.id, suffix),
                    Action::Release,
                    progress,
                )?;
            }
        }
        sync(&m.from)
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Action {
    Copy,
    Verify,
    Release,
}

fn mirror(from: &Path, to: &Path, action: Action, progress: &mut impl FnMut(&str)) -> Result<()> {
    let source = entry(from)?.context("Missing source file")?;
    if source.is_dir() {
        if action == Action::Copy {
            create_or_resume(to)?;
        }
        ensure!(
            entry(to)?.is_some_and(|m| m.is_dir()),
            "Missing torrent directory"
        );
        let mut count = 0usize;
        for child in fs::read_dir(from)? {
            let child = child?;
            mirror(&child.path(), &to.join(child.file_name()), action, progress)?;
            count += 1;
        }
        match action {
            Action::Copy => sync(to)?,
            Action::Verify => {
                let size = fs::read_dir(to)?.try_fold(0, |n, child| child.map(|_| n + 1))?;
                ensure!(size == count, "Torrent copy differs");
            }
            Action::Release => fs::remove_dir(from)?,
        }
        return Ok(());
    }

    mirror_file(from, to, &source, action, progress)
}

fn mirror_file(
    from: &Path,
    to: &Path,
    source: &Metadata,
    action: Action,
    progress: &mut impl FnMut(&str),
) -> Result<()> {
    let source_id = platform_fs::path_identity(from, source)?;
    let mut input = read_file(from)?;
    ensure!(
        platform_fs::identity(&input)? == source_id,
        "Torrent source changed"
    );
    let len = source.len();
    let mut total = 0;
    let mut a = [0; 65536];
    let mut b = [0; 65536];
    // After an interruption append only to an exact prefix of the same file.
    let prior = entry(to)?;
    let mut copy_id = None;
    if let Some(meta) = &prior {
        ensure!(
            meta.is_file() && platform_fs::single_link(to, meta)? && meta.len() <= len,
            "Invalid torrent copy"
        );
        let mut output = read_file(to)?;
        let expected = platform_fs::path_identity(to, meta)?;
        ensure!(
            platform_fs::identity(&output)? == expected,
            "Torrent copy changed"
        );
        copy_id = Some(expected);
        while total < meta.len() {
            let n = (meta.len() - total).min(a.len() as u64) as usize;
            input.read_exact(&mut a[..n])?;
            output.read_exact(&mut b[..n])?;
            ensure!(a[..n] == b[..n], "Torrent copy differs: {}", to.display());
            total += n as u64;
            if total.is_multiple_of(64 * 1024 * 1024) {
                progress(&format!("Checking {total} of {len} bytes"));
            }
        }
    }
    if action == Action::Copy {
        let mut output = platform_fs::append_file(to, prior.is_none())?;
        if let Some(expected) = copy_id {
            ensure!(
                platform_fs::identity(&output)? == expected && output.metadata()?.len() == total,
                "Partial torrent copy changed"
            );
        }
        while total < len {
            let n = (len - total).min(a.len() as u64) as usize;
            input.read_exact(&mut a[..n])?;
            output.write_all(&a[..n])?;
            total += n as u64;
            if total.is_multiple_of(64 * 1024 * 1024) {
                progress(&format!("Copying {total} of {len} bytes"));
            }
        }
        output.sync_all()?;
    } else {
        let copy = prior.context("Missing torrent copy")?;
        ensure!(total == len, "Truncated torrent copy");
        for (path, before, expected) in [
            (from, source, source_id),
            (to, &copy, copy_id.context("Missing torrent copy identity")?),
        ] {
            let after = fs::symlink_metadata(path)?;
            ensure!(
                !platform_fs::is_link(&after)
                    && platform_fs::path_identity(path, &after)? == expected
                    && after.len() == len
                    && after.modified()? == before.modified()?,
                "Torrent file changed while checking: {}",
                path.display()
            );
        }
        if action == Action::Release {
            fs::remove_file(from)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;

    const A: &str = "0123456789012345678901234567890123456789";
    const B: &str = "1123456789012345678901234567890123456789";

    struct Fixture {
        dir: PathBuf,
        from: PathBuf,
        to: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            let mut random = [0; 8];
            getrandom::fill(&mut random).unwrap();
            let dir = fs::canonicalize(std::env::temp_dir())
                .unwrap()
                .join(format!(
                    "feedtorrent-move-{}",
                    feedtorrent_posts::hex(&random)
                ));
            fs::create_dir(&dir).unwrap();
            let from = dir.join("old");
            let to = dir.join("new");
            fs::create_dir_all(from.join(A).join("Ubuntu")).unwrap();
            fs::create_dir(&to).unwrap();
            fs::write(from.join(A).join("Ubuntu/test.iso"), vec![42; 150_000]).unwrap();
            fs::write(from.join(format!("{A}.source")), b"torrent").unwrap();
            Self { dir, from, to }
        }
        fn plan(&self) -> Plan {
            plan(std::slice::from_ref(&self.from), &self.to).unwrap()
        }
        fn interrupted_copy(&self) -> (Journal, PathBuf) {
            let mut state = Journal::prepare(&self.dir, &self.plan().transfers).unwrap();
            // Exercise the copy path even on machines with only one filesystem.
            state.transfers[0].staged = Some([None; PARTS.len()]);
            state.phase = Phase::Copy;
            state.save(&self.dir).unwrap();
            let temp = stage(&self.to, &state.token);
            fs::create_dir_all(temp.join(A).join("Ubuntu")).unwrap();
            (state, temp)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn move_revision_tracks_the_torrents_and_paths_even_when_counts_match() {
        let f = Fixture::new();
        let initial = f.plan();
        fs::write(f.from.join(format!("{A}.resume")), b"new resume data").unwrap();
        assert_ne!(initial.bytes, f.plan().bytes);
        assert_eq!(initial.revision, f.plan().revision);
        let other = f.dir.join("elsewhere");
        assert_ne!(
            initial.revision,
            plan(std::slice::from_ref(&f.from), &other)
                .unwrap()
                .revision
        );
        fs::rename(&f.from, &other).unwrap();
        let relocated = plan(std::slice::from_ref(&other), &f.to).unwrap();
        assert_eq!(initial.count, relocated.count);
        assert_ne!(initial.revision, relocated.revision);
        fs::write(other.join(A).join("Ubuntu/test.iso"), vec![42; 175_000]).unwrap();
        let same_torrent = plan(std::slice::from_ref(&other), &f.to).unwrap();
        assert_ne!(relocated.bytes, same_torrent.bytes);
        assert_eq!(relocated.revision, same_torrent.revision);
        fs::create_dir(other.join(B)).unwrap();
        assert_ne!(
            relocated.revision,
            plan(std::slice::from_ref(&other), &f.to).unwrap().revision
        );
        fs::remove_dir(other.join(B)).unwrap();
        for suffix in PARTS {
            let path = part(&other, A, suffix);
            if path.exists() {
                fs::rename(path, part(&other, B, suffix)).unwrap();
            }
        }
        let replacement = plan(&[other], &f.to).unwrap();
        assert_eq!(replacement.count, same_torrent.count);
        assert_eq!(replacement.bytes, same_torrent.bytes);
        assert_ne!(replacement.revision, same_torrent.revision);
    }

    #[test]
    fn moves_known_sidecars_and_orphans_without_touching_originals() {
        let f = Fixture::new();
        fs::create_dir(f.from.join(B)).unwrap();
        let original = f.dir.join("external");
        fs::write(&original, b"independent").unwrap();
        let external = format!("Ubuntu/original\t{}\n", original.display());
        fs::write(f.from.join(format!("{A}.external")), &external).unwrap();
        fs::write(f.from.join("unrelated"), b"keep").unwrap();
        let future = f.to.join("not-created");
        let preview = plan(std::slice::from_ref(&f.from), &future).unwrap();
        assert_eq!(preview.count, 2);
        assert!(preview.conflicts.is_empty());
        assert!(!future.exists());
        let moves = f.plan();
        assert_eq!(moves.bytes, 150_007 + external.len() as u64);
        assert!(!moves.cross_volume);
        execute(&f.dir, &moves.transfers, |_| {}).unwrap();
        assert_eq!(pending(&f.dir).unwrap(), moves.transfers);
        // Power cut after install but before the registry can commit.
        fs::rename(f.to.join(B), f.to.join("saved")).unwrap();
        fs::create_dir(f.to.join(B)).unwrap();
        assert!(execute(&f.dir, &moves.transfers, |_| {}).is_err());
        fs::remove_dir(f.to.join(B)).unwrap();
        fs::rename(f.to.join("saved"), f.to.join(B)).unwrap();
        execute(&f.dir, &moves.transfers, |_| {}).unwrap();
        finish(&f.dir).unwrap();
        assert!(pending(&f.dir).unwrap().is_empty());
        assert_eq!(fs::read(original).unwrap(), b"independent");
        assert_eq!(fs::read(f.from.join("unrelated")).unwrap(), b"keep");
        assert_eq!(
            fs::read_to_string(f.to.join(format!("{A}.external"))).unwrap(),
            external
        );
        assert!(f.to.join(B).is_dir());
        assert!(!f.from.join(A).exists());
        assert_eq!(
            fs::read(f.to.join(A).join("Ubuntu/test.iso")).unwrap(),
            vec![42; 150_000]
        );
    }

    #[test]
    fn refuses_ambiguous_destinations_unsafe_entries_and_external_dependencies() {
        let f = Fixture::new();
        let moves = f.plan().transfers;
        let foreign = f.to.join(format!("{A}.source"));
        fs::write(&foreign, b"occupied").unwrap();
        assert_eq!(f.plan().conflicts.len(), 1);
        assert!(execute(&f.dir, &moves, |_| {}).is_err());
        assert_eq!(fs::read(&foreign).unwrap(), b"occupied");
        fs::remove_file(foreign).unwrap();
        #[cfg(unix)]
        {
            let link = f.from.join(A).join("link");
            symlink(&f.dir, &link).unwrap();
            assert_eq!(f.plan().conflicts.len(), 1);
            assert!(execute(&f.dir, &moves, |_| {}).is_err());
            fs::remove_file(link).unwrap();
        }
        fs::create_dir(f.from.join(B)).unwrap();
        fs::write(
            f.from.join(format!("{B}.external")),
            format!(
                "test\t{}\n",
                f.from.join(A).join("Ubuntu/test.iso").display()
            ),
        )
        .unwrap();
        assert_eq!(f.plan().conflicts.len(), 1);
        assert!(execute(&f.dir, &moves, |_| {}).is_err());
        assert!(pending(&f.dir).unwrap().is_empty());
        assert!(f.from.join(A).is_dir());
    }

    #[test]
    fn rejects_nested_roots_and_disconnected_volumes() {
        let f = Fixture::new();
        let other = f.from.join(A).join("nested");
        fs::create_dir_all(other.join(B)).unwrap();
        let conflicts = plan(&[f.from.clone(), other], &f.to).unwrap().conflicts;
        assert_eq!(conflicts.len(), 1);
        let moves = f.plan().transfers;
        Journal::prepare(&f.dir, &moves)
            .unwrap()
            .save(&f.dir)
            .unwrap();
        let offline = f.dir.join("offline");
        fs::rename(&f.to, &offline).unwrap();
        assert!(resume(&f.dir, |_| {}).is_err());
        assert!(!f.to.exists());
        fs::create_dir(&f.to).unwrap();
        assert!(resume(&f.dir, |_| {}).is_err());
        assert!(f.from.join(A).is_dir());
        fs::remove_dir(&f.to).unwrap();
        fs::rename(offline, &f.to).unwrap();
        resume(&f.dir, |_| {}).unwrap();
        assert!(f.to.join(A).join("nested").join(B).is_dir());
    }

    #[test]
    fn resumes_after_partial_install_and_rejects_replaced_destination() {
        let f = Fixture::new();
        let moves = f.plan().transfers;
        let state = Journal::prepare(&f.dir, &moves).unwrap();
        state.save(&f.dir).unwrap();
        let source = format!("{A}.source");
        fs::rename(f.from.join(&source), f.to.join(&source)).unwrap();
        fs::create_dir(f.to.join(A)).unwrap();
        assert!(resume(&f.dir, |_| {}).is_err());
        assert_eq!(pending(&f.dir).unwrap(), moves);
        assert!(f.from.join(A).is_dir());
        fs::remove_dir(f.to.join(A)).unwrap();
        resume(&f.dir, |_| {}).unwrap();
        resume(&f.dir, |_| {}).unwrap();
        assert!(pending(&f.dir).unwrap().is_empty());
        assert!(!f.from.join(A).exists());
        assert_eq!(fs::read(f.to.join(source)).unwrap(), b"torrent");
    }

    #[test]
    fn resumes_verified_prefix_but_keeps_originals_on_copy_mismatch() {
        let f = Fixture::new();
        let (_, temp) = f.interrupted_copy();
        let file = Path::new(A).join("Ubuntu/test.iso");
        fs::write(temp.join(&file), vec![41; 80_000]).unwrap();
        assert!(resume(&f.dir, |_| {}).is_err());
        assert!(f.from.join(&file).exists());
        assert!(!f.to.join(&file).exists());
        fs::write(temp.join(&file), vec![42; 80_000]).unwrap();
        resume(&f.dir, |_| {}).unwrap();
        assert_eq!(fs::read(f.to.join(file)).unwrap(), vec![42; 150_000]);
        assert!(!f.from.join(A).exists());
        assert!(!temp.exists());
    }

    #[test]
    fn release_is_resumable_and_detects_a_changed_copy() {
        let f = Fixture::new();
        let (mut state, temp) = f.interrupted_copy();
        state.transfers[0].copy(&temp, &mut |_| {}).unwrap();
        state.transfers[0].install(&state.token).unwrap();
        state.phase = Phase::Release;
        state.save(&f.dir).unwrap();
        fs::remove_file(f.from.join(format!("{A}.source"))).unwrap();
        let file = Path::new(A).join("Ubuntu/test.iso");
        fs::write(f.to.join(&file), vec![40; 150_000]).unwrap();
        assert!(resume(&f.dir, |_| {}).is_err());
        assert_eq!(fs::read(f.from.join(&file)).unwrap(), vec![42; 150_000]);
        fs::write(f.to.join(&file), vec![42; 150_000]).unwrap();
        resume(&f.dir, |_| {}).unwrap();
        assert!(!f.from.join(A).exists());
        assert!(pending(&f.dir).unwrap().is_empty());
    }
}
