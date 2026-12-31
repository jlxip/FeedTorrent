use super::*;
use moves::{Movement, Plan};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Layout {
    pub profile: PathBuf,
    // Only the default sibling travels with a portable installation. It may
    // have become a previous location after the user chose another drive.
    #[cfg(windows)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub portable: Option<PathBuf>,
    pub current: PathBuf,
    pub previous: BTreeSet<PathBuf>,
    pub pending_move: bool,
    #[serde(default)]
    pub detached: BTreeMap<String, PathBuf>,
}

#[derive(Default)]
pub(crate) struct Locks(BTreeMap<PathBuf, platform_fs::DirectoryLock>);
impl Locks {
    // A disconnected location can return while another profile has it
    // locked. Compare the open directory with the path before sidecar writes.
    pub fn holds(&self, root: &Path) -> bool {
        self.0.get(root).is_some_and(|lock| lock.holds(root))
    }

    pub fn acquire(&mut self, root: &Path) -> Result<()> {
        let path = fs::canonicalize(root)?;
        if root != path {
            bail!("Torrent location changed: {}", root.display())
        }
        if self.0.contains_key(&path) {
            if self.holds(&path) {
                return Ok(());
            }
            bail!("Torrent directory was replaced; restart to reopen it")
        }
        let lock = platform_fs::DirectoryLock::acquire(&path)
            .with_context(|| format!("Torrent directory already in use: {}", path.display()))?;
        if !lock.holds(&path) {
            bail!("Torrent directory was replaced; restart to reopen it")
        }
        self.0.insert(path, lock);
        Ok(())
    }
    pub fn open(&mut self, store: &Store) -> Result<()> {
        for root in roots(store) {
            if root.is_dir() {
                self.acquire(&root)?;
            }
        }
        Ok(())
    }
    pub fn retain(&mut self, store: &Store) {
        let keep = roots(store);
        self.0.retain(|p, _| keep.contains(p));
    }
}

pub(crate) fn check_root(dir: &Path, root: &Path) -> Result<()> {
    platform_fs::validate_path(root)?;
    #[cfg(windows)]
    let (dir, root) = (
        &platform_fs::comparison_key(dir),
        &platform_fs::comparison_key(root),
    );
    // A future migration may retire previous/ and the transaction folders.
    // Preserve custom roots such as the historical user/downloads path.
    let reserved = [
        "posts",
        "previous",
        ".format-upgrade",
        ".author-transaction",
        ".post-reading",
        "publishing-assets",
        "updates",
    ];
    if dir.starts_with(root) || reserved.iter().any(|name| root.starts_with(dir.join(name))) {
        bail!("Choose a separate torrent folder")
    }
    Ok(())
}

pub(crate) fn roots(store: &Store) -> Vec<PathBuf> {
    let mut roots = store.layout.previous.clone();
    if store.layout.current.as_os_str().is_empty() {
        let default = PathBuf::from(&store.settings.download_dir);
        roots.insert(fs::canonicalize(&default).unwrap_or(default));
    } else {
        roots.insert(store.layout.current.clone());
    }
    for record in &store.records {
        if let Some(p) = record.path.parent() {
            roots.insert(p.to_owned());
        }
    }
    roots.into_iter().collect()
}

pub(crate) fn write_registry(dir: &Path, store: &Store) -> Result<()> {
    atomic(
        &dir.join("transfers.json"),
        &serde_json::to_vec_pretty(store)?,
    )
    .context("Cannot save transfer registry")
}

// A failed directory sync can follow a successful replacement. Only undo
// the rejected version, and only while the engine holds the storage locks.
pub(crate) fn commit_registry(dir: &Path, previous: &Store, next: &Store) -> Result<()> {
    let Err(mut error) = write_registry(dir, next) else {
        return Ok(());
    };
    if let Ok(saved) = read_registry(dir) {
        let proposed = serde_json::to_value(next)?;
        if proposed != serde_json::to_value(previous)? && proposed == serde_json::to_value(saved)? {
            if let Err(restore) = write_registry(dir, previous) {
                error = error.context(format!("Restoring transfer registry: {restore:#}"));
            }
        }
    }
    Err(error)
}

pub(crate) fn read_registry(dir: &Path) -> Result<Store> {
    if dir.join(CHANGE).try_exists()? {
        bail!("Restart FeedTorrent to resume the pending storage move")
    }
    let file = creation::source_path(&dir.join("transfers.json"))?;
    serde_json::from_reader(BufReader::new(File::open(file)?))
        .context("Cannot read transfer registry; original data was preserved")
}

pub(crate) fn locations(dir: &Path) -> Result<Vec<PathBuf>> {
    Ok(roots(&read_registry(dir)?))
}

fn available(path: &Path) -> Result<PathBuf> {
    if !path.is_dir() || fs::canonicalize(path)? != path {
        bail!("Torrent location unavailable: {}", path.display());
    }
    Ok(path.to_owned())
}

pub(crate) fn current_root(dir: &Path) -> Result<PathBuf> {
    available(&read_registry(dir)?.layout.current)
}

pub(crate) fn root_for(dir: &Path, id: &str) -> Result<PathBuf> {
    if !valid_id(id) {
        bail!("Invalid torrent identity")
    }
    #[cfg(test)]
    if !dir.join("transfers.json").exists() {
        return Ok(dir.join("published"));
    }
    let store = read_registry(dir)?;
    if let Some(record) = store.records.iter().find(|r| r.id == id) {
        return available(record.path.parent().context("Missing torrent root")?);
    }
    let mut found = None;
    if let Some(root) = store.layout.detached.get(id) {
        if !root.is_dir() {
            return available(root);
        }
    }
    for root in roots(&store) {
        if platform_fs::location_exists(&root.join(id))?
            || platform_fs::location_exists(&root.join(format!("{id}.source")))?
        {
            if found.is_some() {
                bail!("Torrent {id} exists in multiple locations; review the copies first")
            }
            found = Some(root);
        }
    }
    available(found.as_deref().unwrap_or(&store.layout.current))
}

pub(crate) fn inventory(store: &mut Store) -> Result<()> {
    let active: BTreeSet<_> = store.records.iter().map(|r| r.id.as_str()).collect();
    store
        .layout
        .detached
        .retain(|id, root| !active.contains(id.as_str()) && !root.is_dir());
    for root in roots(store) {
        if !root.is_dir() {
            continue;
        }
        for entry in fs::read_dir(&root)? {
            let entry = entry?;
            let Some(name) = entry
                .file_name()
                .to_str()
                .filter(|s| valid_id(s))
                .map(str::to_owned)
            else {
                continue;
            };
            if !active.contains(name.as_str()) && entry.file_type()?.is_dir() {
                store.layout.detached.insert(name, root.clone());
            }
        }
    }
    Ok(())
}

pub(crate) fn rebase(store: &mut Store, movements: &[Movement]) {
    for movement in movements {
        if let Some(record) = store
            .records
            .iter_mut()
            .find(|r| r.id == movement.id && r.path.parent() == Some(movement.from.as_path()))
        {
            record.path = movement.to.join(&movement.id);
        }
        if let Some(detached) = store.layout.detached.get_mut(&movement.id) {
            *detached = movement.to.clone();
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Relocation {
    version: u32,
    moves: Vec<Movement>,
    candidate: Store,
}

const CHANGE: &str = "storage-change.json";
pub(crate) fn resume(dir: &Path, locks: &mut Locks) -> Result<()> {
    let path = dir.join(CHANGE);
    if !path.try_exists()? {
        return moves::finish(dir);
    }
    let change: Relocation =
        serde_json::from_reader(BufReader::new(platform_fs::read_file(&path)?))?;
    if change.version != 1
        || change.candidate.version != 5
        || change.candidate.layout.profile != dir
    {
        bail!("Unsupported or displaced storage change. Return the profile to its original location and reconnect both drives to resume. Data preserved.")
    }
    for m in &change.moves {
        locks.acquire(&m.from)?;
        locks.acquire(&m.to)?;
    }
    change.commit(dir, |_| {})?;
    Ok(())
}

impl Relocation {
    fn commit(&self, dir: &Path, progress: impl FnMut(&str)) -> Result<()> {
        moves::execute(dir, &self.moves, progress)?;
        crate::migration::record_moves(dir, &self.moves)?;
        write_registry(dir, &self.candidate)?;
        fs::remove_file(dir.join(CHANGE))?;
        platform_fs::sync_dir(dir)?;
        moves::finish(dir)
    }
}

impl Engine {
    pub(crate) fn storage_list(&mut self) -> Result<serde_json::Value> {
        self.locks.open(&self.store)?;
        let locations = roots(&self.store);
        let unavailable = locations
            .iter()
            .filter(|p| !p.is_dir())
            .map(|p| platform_fs::display_path(p))
            .collect::<Vec<_>>();
        let locations = locations
            .iter()
            .map(|p| platform_fs::display_path(p))
            .collect::<Vec<_>>();
        let orphans = self.orphan_list()?;
        Ok(
            serde_json::json!({"locations":locations,"unavailable":unavailable,"pending_move":self.store.layout.pending_move,"orphans":orphans}),
        )
    }

    pub(crate) fn storage_plan(&self, path: &Path) -> Result<Plan> {
        if path.as_os_str().is_empty() {
            bail!("Torrent folder cannot be empty")
        }
        platform_fs::validate_path(path)?;
        let target = std::path::absolute(path)?;
        check_root(&self.dir, &target)?;
        moves::plan(&roots(&self.store), path)
    }

    pub(crate) fn change_location(
        &mut self,
        settings: Settings,
        move_existing: Option<bool>,
        reviewed: Option<Plan>,
    ) -> Result<()> {
        let changed = settings.download_dir != self.store.settings.download_dir;
        if !changed && move_existing.is_none() {
            let mut next = self.store.clone();
            next.settings = settings;
            write_registry(&self.dir, &next)?;
            self.store = next;
            return Ok(());
        }
        let target = PathBuf::from(&settings.download_dir);
        let plan = match reviewed {
            Some(plan) => plan,
            None => self.storage_plan(&target)?,
        };
        if move_existing == Some(true) && !plan.conflicts.is_empty() {
            bail!("Cannot move torrents: {}", plan.conflicts.join("; "))
        }
        let root = ensure_directory(&target)?;
        check_root(&self.dir, &root)?;
        self.locks.acquire(&root)?;
        let mut candidate = self.store.clone();
        candidate.settings = settings;
        candidate.layout.previous.extend(roots(&self.store));
        candidate.layout.previous.remove(&root);
        candidate.layout.current = root.clone();
        candidate.layout.pending_move = false;
        inventory(&mut candidate)?;
        if move_existing != Some(true) || plan.transfers.is_empty() {
            write_registry(&self.dir, &candidate)?;
            self.store = candidate;
            return Ok(());
        }
        if self.publication_view.as_ref().is_some_and(|p| {
            let view = p.borrow();
            !view.busy.is_empty() || view.posts.iter().any(|post| post.operation.is_some())
        }) || !self.store.retention.jobs.is_empty()
        {
            bail!("Wait for publications and cleanup to finish before moving torrents")
        }
        self.locks.open(&self.store)?;
        self.native.checkpoint()?;
        let ids: Vec<_> = plan
            .transfers
            .iter()
            .filter_map(|m| {
                self.store
                    .records
                    .iter()
                    .find(|r| r.id == m.id && r.path.parent() == Some(&m.from))
                    .map(|r| r.id.clone())
            })
            .collect();
        candidate.layout.previous.clear();
        #[cfg(windows)]
        if candidate.layout.portable.as_ref() != Some(&root) {
            candidate.layout.portable = None;
        }
        rebase(&mut candidate, &plan.transfers);
        let change = Relocation {
            version: 1,
            moves: plan.transfers,
            candidate,
        };
        let path = self.dir.join(CHANGE);
        if path.try_exists()? {
            bail!("Restart FeedTorrent to resume the pending storage move")
        }
        let mut started = false;
        let result = (|| -> Result<()> {
            for id in &ids {
                if !self.failures.contains_key(id) {
                    self.native.remove(id)?;
                    self.failures.insert(
                        id.clone(),
                        TransferFailure::Message("Moving torrent".into()),
                    );
                }
            }
            atomic(&path, &serde_json::to_vec(&change)?)?;
            started = true;
            let updates = self.updates.clone();
            change.commit(&self.dir, |message| {
                if let Some(sender) = &updates {
                    sender.send_modify(|s| s.storage_progress = message.to_owned());
                }
            })?;
            self.store = change.candidate;
            self.locks.retain(&self.store);
            Ok(())
        })();
        if result.is_err() && (started || path.try_exists().unwrap_or(true)) {
            self.storage_interrupted = true;
            self.storage_warning =
                "Move interrupted. Reconnect both locations and restart FeedTorrent to resume."
                    .into();
            return result;
        }
        for id in ids {
            if !self.failures.contains_key(&id) {
                continue;
            }
            let record = self.record(&id)?.clone();
            match self.restore_record(&record) {
                Ok(()) => {
                    self.failures.remove(&id);
                }
                Err(error) => {
                    self.failures
                        .insert(id, TransferFailure::Message(format!("Restore: {error:#}")));
                }
            }
        }
        result
    }
}
