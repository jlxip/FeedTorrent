use crate::*;
use feedtorrent_libtorrent::TorrentDescription;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};

const MAX_METAINFO: u64 = 8 * 1024 * 1024;
pub(crate) const SIDECARS: [&str; 5] = ["source", "info", "resume", "external", "transfer.json"];

// Even when the payload is gone, its original references or resume
// data may still belong to an earlier transfer. Rollback must not
// remove anything that predates this installation.
pub(crate) fn require_vacant(target: &Path) -> Result<()> {
    for path in
        std::iter::once(target.to_owned()).chain(SIDECARS.map(|ext| target.with_extension(ext)))
    {
        match fs::symlink_metadata(path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
            Ok(_) => bail!("Torrent destination exists; files preserved"),
        }
    }
    Ok(())
}

struct Folder<'a> {
    path: &'a Path,
    id: &'a str,
}

struct LocalSource {
    bytes: Vec<u8>,
    magnet: bool,
    metainfo: Option<Arc<[u8]>>,
    description: TorrentDescription,
}

#[derive(Default)]
struct Inventory {
    original_names: bool,
    files: Vec<PathBuf>,
    directories: Vec<PathBuf>,
    bytes: u64,
    name: String,
}

fn describe(id: &str, data: &[u8]) -> Result<TorrentDescription> {
    let desc = LibtorrentBackend::describe_torrent(data)?;
    if desc.id != id {
        bail!("Torrent infohash does not match the folder")
    }
    if !desc.error.is_empty() {
        bail!("{}", desc.error)
    }
    Ok(desc)
}

fn check_directory(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if platform_fs::is_link(&meta) || !meta.is_dir() || fs::canonicalize(path)? != path {
        bail!("Symlink or invalid torrent folder: {}", path.display())
    }
    Ok(())
}

impl<'a> Folder<'a> {
    fn new(path: &'a Path, id: &'a str) -> Result<Self> {
        if !valid_id(id) || path.file_name().and_then(|s| s.to_str()) != Some(id) {
            bail!("Invalid torrent folder")
        }
        check_directory(path)?;
        Ok(Self { path, id })
    }

    fn sidecar(&self, suffix: &str) -> PathBuf {
        self.path.with_extension(suffix)
    }

    fn exists(&self, suffix: &str) -> Result<bool> {
        let path = self.sidecar(suffix);
        match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.into()),
            Ok(metadata) if !metadata.is_file() || !platform_fs::single_link(&path, &metadata)? => {
                bail!("Unsafe torrent sidecar: {}", path.display())
            }
            Ok(_) => Ok(true),
        }
    }

    fn metainfo(&self, suffix: &str) -> Result<Option<Vec<u8>>> {
        if !self.exists(suffix)? {
            return Ok(None);
        }
        let path = self.sidecar(suffix);
        if fs::metadata(&path)?.len() > MAX_METAINFO {
            bail!("Torrent metadata exceeds 8 MiB")
        }
        Ok(Some(read_limited(&path)?))
    }

    fn managed(&self) -> Result<bool> {
        self.exists("resume")?;
        self.exists("external")?;
        if !self.exists("transfer.json")? {
            return Ok(false);
        }
        let manifest: super::Manifest =
            serde_json::from_slice(&read_limited(&self.sidecar("transfer.json"))?)?;
        if manifest.version != 1 {
            bail!("Unsupported transfer manifest")
        }
        Ok(true)
    }

    fn source(&self, native: &LibtorrentBackend) -> Result<Option<LocalSource>> {
        let mut source = self.metainfo("source")?;
        let info = self.metainfo("info")?;
        if let Some(bytes) = source.take() {
            if !bytes.starts_with(b"magnet:") {
                let description = describe(self.id, &bytes)?;
                if info.as_ref().is_some_and(|i| i != &description.info) {
                    bail!("Saved torrent metadata conflicts with the original")
                }
                return Ok(Some(LocalSource {
                    description,
                    bytes,
                    magnet: false,
                    metainfo: None,
                }));
            }
            if native.inspect(TorrentSource::from_bytes(&bytes, true)?)? != self.id {
                bail!("Magnet infohash does not match the folder")
            }
            source = Some(bytes);
        }
        self.cached_source(info, source)
    }

    fn cached_source(
        &self,
        info: Option<Vec<u8>>,
        source: Option<Vec<u8>>,
    ) -> Result<Option<LocalSource>> {
        let info = if let Some(info) = info {
            info
        } else if self.exists("resume")? {
            // Old magnet downloads may only have stored the info dict here.
            // Never adopt the saved peers, paths, flags or piece map.
            let resume = read_limited(&self.sidecar("resume"))?;
            let feedtorrent_bep::bep49::ItemContent::Torrent(item) =
                feedtorrent_bep::bep49::inspect_item(&resume)
            else {
                return Ok(None);
            };
            item.info().to_vec()
        } else {
            return Ok(None);
        };
        let mut bytes = b"d4:info".to_vec();
        bytes.extend_from_slice(&info);
        bytes.push(b'e');
        let description = LibtorrentBackend::describe_torrent(&bytes)?;
        if description.id != self.id || description.info != info {
            bail!("Saved infohash does not match the folder")
        }
        // A bare private info dict cannot recover its tracker credentials.
        if description.is_private {
            return Ok(None);
        }
        if !description.error.is_empty() {
            bail!("{}", description.error)
        }
        let (bytes, magnet, metainfo) = match source {
            Some(magnet) => (magnet, true, Some(bytes.into())),
            None => (bytes, false, None),
        };
        Ok(Some(LocalSource {
            bytes,
            magnet,
            metainfo,
            description,
        }))
    }

    fn inventory(&self, desc: Option<&TorrentDescription>) -> Result<Inventory> {
        let mut inventory = Inventory::default();
        let mut expected = BTreeMap::new();
        let mut directories = BTreeSet::new();
        if let Some(d) = desc {
            let external = if self.exists("external")? {
                publishing::files::external(self.path)?
            } else {
                BTreeMap::new()
            };
            let names = publishing::files::PayloadNames::stored(self.path, d, &external)?;
            inventory.original_names = names == publishing::files::PayloadNames::Original;
            for file in &d.files {
                let name = names.member(file);
                platform_fs::validate_member(Path::new(name))?;
                let path = self.path.join(name);
                if !path.starts_with(self.path) {
                    bail!("Invalid torrent member path")
                }
                for parent in path.ancestors().skip(1).take_while(|p| *p != self.path) {
                    directories.insert(parent.to_owned());
                }
                if !external.contains_key(&file.name) {
                    expected.insert(path, file.length);
                }
            }
            expected.insert(self.path.join(format!(".{}.parts", self.id)), u64::MAX);
        }
        let mut pending = vec![self.path.to_owned()];
        while let Some(dir) = pending.pop() {
            for entry in fs::read_dir(&dir)? {
                let entry = entry?;
                let path = entry.path();
                let meta = fs::symlink_metadata(&path)?;
                if platform_fs::is_link(&meta) {
                    bail!("Symlink in torrent folder: {}", path.display())
                }
                if dir == self.path && inventory.name.is_empty() {
                    inventory.name = entry.file_name().to_string_lossy().into_owned();
                }
                if meta.is_dir() {
                    if desc.is_some() && !directories.contains(&path) {
                        bail!("Unexpected folder in torrent: {}", path.display())
                    }
                    inventory.directories.push(path.clone());
                    pending.push(path);
                } else {
                    if !meta.is_file() || !platform_fs::single_link(&path, &meta)? {
                        bail!("Unsafe torrent file: {}", path.display())
                    }
                    if desc.is_some() && expected.get(&path).is_none_or(|len| meta.len() > *len) {
                        bail!("Unexpected file in torrent: {}", path.display())
                    }
                    inventory.bytes = inventory.bytes.saturating_add(meta.len());
                    inventory.files.push(path);
                }
            }
        }
        Ok(inventory)
    }

    fn originals(&self, desc: TorrentDescription) -> Result<Option<Originals>> {
        if !desc.files.iter().any(|f| f.name != f.disk_name())
            || !self.inventory(Some(&desc))?.original_names
        {
            return Ok(None);
        }
        self.external(&desc)?;
        let snapshot = VerifiedPayload::snapshot(self.path, &desc, None)?;
        Ok(Some(Originals { snapshot, desc }))
    }

    fn recheck(
        &self,
        desc: &TorrentDescription,
        verified: Option<&VerifiedPayload>,
    ) -> Result<Inventory> {
        let inventory = self.inventory(Some(desc))?;
        if inventory.original_names != verified.is_some() {
            bail!("Torrent destination changed; retry")
        }
        if let Some(saved) = verified {
            self.external(desc)?;
            if *saved != VerifiedPayload::snapshot(self.path, desc, None)? {
                bail!("Torrent destination changed; retry")
            }
        }
        Ok(inventory)
    }

    fn external(&self, desc: &TorrentDescription) -> Result<()> {
        if self.exists("external")? {
            let mapping = publishing::files::external(self.path)?;
            if mapping.is_empty() {
                bail!("Empty external source mapping")
            }
            for (name, original) in mapping {
                let mut matching = desc.files.iter().filter(|f| f.name == name);
                let file = matching.next().context("Unknown external source")?;
                if matching.next().is_some() {
                    bail!("Ambiguous external source")
                }
                let path = creation::source_path(&original)?;
                let meta = fs::metadata(&path)?;
                if path.starts_with(self.path) || !meta.is_file() || meta.len() != file.length {
                    bail!("External source changed or unavailable: {}", path.display())
                }
            }
        }
        Ok(())
    }

    fn check_delete(&self, store: &Store) -> Result<()> {
        for suffix in SIDECARS {
            self.exists(suffix)?;
        }
        let protected = |path: &Path| {
            path.starts_with(self.path)
                || SIDECARS.iter().any(|suffix| path == self.sidecar(suffix))
        };
        for root in super::roots(store) {
            for entry in fs::read_dir(root)? {
                let entry = entry?;
                let name = entry.file_name();
                let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".external")) else {
                    continue;
                };
                if !valid_id(id) {
                    continue;
                }
                if !entry.file_type()?.is_file() {
                    bail!("Unsafe external source mapping")
                }
                let folder = entry.path().with_extension("");
                if publishing::files::external(&folder)?
                    .values()
                    .any(|original| {
                        protected(original)
                            || fs::canonicalize(original).is_ok_and(|p| protected(&p))
                    })
                {
                    bail!("Torrent files are still used as external originals")
                }
            }
        }
        Ok(())
    }

    fn delete(&self, inventory: Inventory) -> Result<()> {
        // Remove only members we inventoried. A concurrent addition must
        // survive even if it arrives after the last directory scan.
        if self.path.try_exists()? {
            check_directory(self.path)?;
            for file in inventory.files {
                fs::remove_file(file).context("Cannot delete downloaded file")?;
            }
            for dir in inventory.directories.into_iter().rev() {
                fs::remove_dir(dir).context("Cannot delete downloaded folder")?;
            }
            fs::remove_dir(self.path).context("Cannot delete downloaded files")?;
        }
        for suffix in SIDECARS {
            if self.exists(suffix)? {
                fs::remove_file(self.sidecar(suffix))?;
            }
        }
        platform_fs::sync_dir(self.path.parent().context("Missing torrent root")?)?;
        Ok(())
    }
}

// Verify bytes on a worker. Before adoption or deletion the engine checks the
// destination, mapping, file identities, sizes and timestamps again.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct VerifiedPayload {
    path: PathBuf,
    files: Vec<(PathBuf, (u64, u64), std::time::SystemTime)>,
}

impl VerifiedPayload {
    fn snapshot(path: &Path, desc: &TorrentDescription, external: Option<&str>) -> Result<Self> {
        let folder = Folder::new(path, &desc.id)?;
        folder.managed()?;
        let mapping = publishing::files::external(path)?;
        // Equal contents do not grant permission to keep a different
        // original in use, or turn a requested copy into a reference.
        if let Some(external) = external {
            if mapping != publishing::files::parse_external(external)? {
                bail!("The existing torrent uses different source paths or copy settings")
            }
        }
        let names = publishing::files::PayloadNames::stored(path, desc, &mapping)?;
        let mut files = Vec::with_capacity(desc.files.len());
        for file in &desc.files {
            let name = names.member(file);
            platform_fs::validate_member(Path::new(name))?;
            let source = mapping
                .get(&file.name)
                .cloned()
                .unwrap_or_else(|| path.join(name));
            let original = creation::source_path(&source)?;
            let meta = fs::metadata(&original)?;
            if !meta.is_file() || meta.len() != file.length {
                bail!("Existing torrent file is incomplete: {}", source.display())
            }
            files.push((
                source,
                platform_fs::path_identity(&original, &meta)?,
                meta.modified()?,
            ));
        }
        Ok(Self {
            path: path.to_owned(),
            files,
        })
    }

    pub(crate) fn check(
        dir: &Path,
        prepared: &creation::Prepared,
        cancel: &AtomicBool,
    ) -> Result<Option<Self>> {
        let id = &prepared.id;
        let path = storage::root_for(dir, id)?.join(id);
        if !path.is_dir() {
            return Ok(None);
        }
        if storage::location::read_registry(dir)?
            .records
            .iter()
            .any(|r| r.id == *id)
        {
            bail!("This torrent is already in Library; existing files preserved")
        }
        Self::verify(&path, prepared, cancel)
            .map(Some)
            .context("Cannot reuse the existing torrent. Files and draft preserved")
    }

    fn verify(path: &Path, prepared: &creation::Prepared, cancel: &AtomicBool) -> Result<Self> {
        let desc = describe(&prepared.id, &prepared.metainfo)?;
        let saved = Self::snapshot(path, &desc, Some(&prepared.external))?;
        saved.verify_contents(&desc, &prepared.metainfo, cancel)?;
        Ok(saved)
    }

    fn verify_contents(
        &self,
        desc: &TorrentDescription,
        data: &[u8],
        cancel: &AtomicBool,
    ) -> Result<()> {
        let inputs = desc
            .files
            .iter()
            .zip(&self.files)
            .map(|(f, (p, ..))| {
                Ok(feedtorrent_libtorrent::creation::Input {
                    name: f.name.clone(),
                    source: p.to_str().context("Non-UTF-8 payload path")?.into(),
                    length: f.length,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        publishing::files::verify_payload(data, inputs, desc.total, Some(cancel))
    }

    pub(crate) fn recheck(self, path: &Path, data: &[u8], external: &str) -> Result<()> {
        let desc = LibtorrentBackend::describe_torrent(data)?;
        if self != Self::snapshot(path, &desc, Some(external))? {
            bail!("Torrent destination changed; retry")
        }
        Ok(())
    }
}

// An old publisher could leave a complete set of files under names that
// now look like unrelated extras. Verify the entire set before adopting it
// from Storage or giving cleanup permission to delete those names.
#[derive(Debug)]
struct Originals {
    snapshot: VerifiedPayload,
    desc: TorrentDescription,
}

impl Originals {
    fn verify(self, cancel: &AtomicBool) -> Result<VerifiedPayload> {
        let data = [b"d4:info".as_slice(), &self.desc.info, b"e"].concat();
        self.snapshot
            .verify_contents(&self.desc, &data, cancel)
            .context("Unexpected file in torrent: original contents differ")?;
        Ok(self.snapshot)
    }
}

// The actor keeps ownership of the request and its reply. No reservation,
// manifest write or handle removal may precede successful verification.
pub(crate) struct PendingCheck {
    path: PathBuf,
    job: Option<u64>,
    cancel: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<Result<VerifiedPayload>>>,
}

impl PendingCheck {
    fn start(job: Option<u64>, work: Originals) -> Result<Self> {
        let path = work.snapshot.path.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = cancel.clone();
        let worker = std::thread::Builder::new().spawn(move || work.verify(&flag))?;
        Ok(Self {
            job,
            path,
            cancel,
            worker: Some(worker),
        })
    }

    fn cancel(&self) {
        self.cancel.store(true, Ordering::Release);
    }

    fn finished(&self) -> bool {
        self.worker.as_ref().unwrap().is_finished()
    }

    fn finish(mut self) -> Result<VerifiedPayload> {
        self.worker
            .take()
            .unwrap()
            .join()
            .map_err(|_| anyhow!("Payload check stopped"))?
    }
}

impl Drop for PendingCheck {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.take() {
            self.cancel();
            let _ = worker.join();
        }
    }
}

#[derive(Default)]
pub(crate) struct Requests(Vec<(Job, PendingCheck)>);

impl Requests {
    pub(crate) fn ready(&mut self, closing: bool) -> Option<Job> {
        // Keep canceled workers in their slots until it is safe to join.
        for (job, check) in &self.0 {
            if closing || job.reply.is_closed() {
                check.cancel();
            }
        }
        if closing {
            self.0.clear();
            return None;
        }
        let pos = self.0.iter().position(|(_, check)| check.finished())?;
        let (mut job, check) = self.0.swap_remove(pos);
        if job.reply.is_closed() {
            return None;
        }
        match check.finish() {
            Ok(verified) => {
                job.verified = Some(verified);
                Some(job)
            }
            Err(error) => {
                let _ = job.reply.send(Err(error));
                None
            }
        }
    }

    pub(crate) fn prepare(&mut self, engine: &mut Engine, job: Job, closing: bool) -> Option<Job> {
        if job.verified.is_some() {
            return Some(job);
        }
        let work = match engine.inspect_payload(&job.command) {
            Ok(None) => return Some(job),
            Ok(Some(work)) => work,
            Err(error) => {
                let _ = job.reply.send(Err(error));
                return None;
            }
        };
        // A closed reply reports service unavailability, not a bad request.
        if !closing && self.0.len() < JOB_CAPACITY && !job.reply.is_closed() {
            if let Ok(check) = PendingCheck::start(None, work) {
                self.0.push((job, check));
            }
        }
        None
    }
}

pub(crate) fn prepare(
    native: &LibtorrentBackend,
    id: &str,
    path: &Path,
    bytes: &mut Vec<u8>,
    magnet: &mut bool,
    mode: lifecycle::SourceMode<'_>,
) -> Result<Option<Arc<[u8]>>> {
    let folder = Folder::new(path, id)?;
    folder.managed()?;
    let (description, metainfo) = match folder.source(native)? {
        Some(local) if *magnet || local.bytes == *bytes => {
            if !local.magnet {
                *bytes = local.bytes;
                *magnet = false;
            }
            (Some(local.description), local.metainfo)
        }
        _ if !*magnet => (Some(describe(id, bytes)?), None),
        _ => (None, None),
    };
    let inventory = match (description.as_ref(), mode) {
        (Some(desc), lifecycle::SourceMode::Download(proof)) => folder.recheck(desc, proof)?,
        (None, lifecycle::SourceMode::Download(Some(_))) => {
            bail!("Torrent destination changed; retry")
        }
        _ => folder.inventory(description.as_ref())?,
    };
    if let Some(desc) = description {
        folder.external(&desc)?;
    } else if folder.exists("external")? || !inventory.name.is_empty() {
        bail!("Missing metadata. Select the original .torrent to verify these files")
    }
    Ok(metainfo)
}

pub(crate) fn cancel_purge(pending: &mut Option<PendingCheck>) {
    if let Some(check) = pending {
        check.cancel();
        if check.finished() {
            *pending = None;
        }
    }
}

// A registered transfer already has a durable cleanup job. Keep its handle
// attached until the check finishes and retention still permits deletion.
pub(crate) fn check_purge(
    native: &LibtorrentBackend,
    job: u64,
    record: &Record,
    pending: &mut Option<PendingCheck>,
) -> Result<std::task::Poll<Option<VerifiedPayload>>> {
    use std::task::Poll;
    if let Some(check) = pending.as_ref() {
        let current = check.job == Some(job)
            && check.path == record.path
            && !check.cancel.load(Ordering::Acquire);
        if !current {
            check.cancel();
        }
        if !check.finished() {
            return Ok(Poll::Pending);
        }
        let check = pending.take().unwrap();
        if current {
            return Ok(Poll::Ready(Some(check.finish()?)));
        }
    }
    if record.magnet || !record.path.try_exists()? {
        return Ok(Poll::Ready(None));
    }
    let folder = Folder::new(&record.path, &record.id)?;
    if let Some(source) = folder.source(native)? {
        if let Some(work) = folder.originals(source.description)? {
            *pending = Some(PendingCheck::start(Some(job), work)?);
            return Ok(Poll::Pending);
        }
    }
    Ok(Poll::Ready(None))
}

pub(crate) fn purge(
    native: &LibtorrentBackend,
    store: &Store,
    record: &Record,
    verified: Option<VerifiedPayload>,
) -> Result<()> {
    let folder = Folder {
        path: &record.path,
        id: &record.id,
    };
    check_directory(record.path.parent().context("Missing torrent root")?)?;
    let inventory = match fs::symlink_metadata(&record.path) {
        Ok(_) => {
            check_directory(&record.path)?;
            folder.managed()?;
            if let Some(source) = folder.source(native)? {
                folder.recheck(&source.description, verified.as_ref())?
            } else {
                let inventory = folder.inventory(None)?;
                if verified.is_some() || !inventory.name.is_empty() {
                    bail!("Cannot identify torrent files; files preserved")
                }
                inventory
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && verified.is_none() => {
            Inventory::default()
        }
        Err(e) => return Err(e.into()),
    };
    folder.check_delete(store)?;
    folder.delete(inventory)
}

impl Engine {
    fn orphan_path(&mut self, id: &str) -> Result<PathBuf> {
        if !valid_id(id) {
            bail!("Invalid torrent identifier")
        }
        if self.store.records.iter().any(|r| r.id == id) {
            bail!("This torrent is already in Library")
        }
        if self
            .store
            .retention
            .jobs
            .values()
            .any(|j| j.remaining.contains(id))
        {
            bail!("Cleanup pending; files preserved")
        }
        let root = super::root_for(&self.dir, id)?;
        self.locks.acquire(&root)?;
        let path = root.join(id);
        check_directory(&path)?;
        Ok(path)
    }

    fn orphan_removable(&self, id: &str) -> bool {
        let graph = &self.store.retention;
        graph.protected_by(id).is_empty()
            && graph.used_by(id).is_empty()
            && self.posts.as_ref().is_some_and(|host| host.available())
            && self.publication_view.as_ref().is_some_and(|view| {
                let view = view.borrow();
                view.error.is_empty()
                    && view.busy.is_empty()
                    && !view.retention.values().any(|ids| ids.contains(id))
                    && !view.entries.values().any(|ids| ids.contains(id))
                    && !view.recovery_ids.values().flatten().any(|h| h == id)
            })
    }

    pub(crate) fn orphan_list(&mut self) -> Result<Value> {
        let mut updated = self.store.clone();
        super::location::inventory(&mut updated)?;
        if updated.layout.detached != self.store.layout.detached {
            atomic(
                &self.dir.join("transfers.json"),
                &serde_json::to_vec_pretty(&updated)?,
            )?;
            self.store = updated;
        }
        let mut found = BTreeMap::<String, BTreeSet<PathBuf>>::new();
        for root in super::roots(&self.store) {
            if !root.is_dir() {
                continue;
            }
            check_directory(&root)?;
            for entry in fs::read_dir(root)? {
                let entry = entry?;
                let name = entry.file_name();
                let Some(id) = name.to_str().filter(|s| valid_id(s)) else {
                    continue;
                };
                if !entry.file_type()?.is_dir() {
                    continue;
                }
                found.entry(id.to_owned()).or_default().insert(entry.path());
            }
        }
        let active: BTreeMap<_, _> = self
            .store
            .records
            .iter()
            .map(|r| (r.id.as_str(), r.path.as_path()))
            .collect();
        let mut rows = vec![];
        for (id, paths) in found {
            let registered = active.get(id.as_str());
            let conflict = paths.len() > 1 || registered.is_some();
            for path in paths {
                if registered.is_some_and(|p| super::same_location(p, &path)) {
                    continue;
                }
                let mut name = String::new();
                let mut size = 0;
                let mut can_delete = false;
                let result = (|| -> Result<&'static str> {
                    let folder = Folder::new(&path, &id)?;
                    let managed = folder.managed()?;
                    let source = folder.source(&self.native)?;
                    if let Some(source) = &source {
                        name = source.description.name.clone();
                        size = source.description.total;
                        folder.external(&source.description)?;
                        folder.inventory(Some(&source.description))?;
                    } else {
                        let inventory = folder.inventory(None)?;
                        name = inventory.name;
                        size = inventory.bytes;
                    }
                    if conflict {
                        bail!("Conflicting copies; files preserved")
                    }
                    if self
                        .store
                        .retention
                        .jobs
                        .values()
                        .any(|j| j.remaining.contains(&id))
                    {
                        bail!("Cleanup pending")
                    }
                    if source.is_none() {
                        return Ok("Missing metadata");
                    }
                    can_delete = managed && self.orphan_removable(&id);
                    Ok("Ready")
                })();
                rows.push(json!({
                    "id": id, "name": name, "size": size, "path": platform_fs::display_path(&path),
                    "can_delete": can_delete, "can_recover": result.is_ok(), "can_open": !conflict,
                    "status": result.map(str::to_owned).unwrap_or_else(|error| format!("{error:#}")),
                }));
            }
        }
        Ok(Value::Array(rows))
    }

    fn inspect_payload(&mut self, command: &Command) -> Result<Option<Originals>> {
        let (path, id, data) = match command {
            Command::StorageRecover { id, data } => {
                (self.orphan_path(id)?, id.clone(), data.as_deref())
            }
            Command::StorageDelete { id } => (self.orphan_path(id)?, id.clone(), None),
            Command::AddTorrent { data, .. } => {
                let id = self.native.inspect(TorrentSource::Torrent(data))?;
                let Some(path) = self.existing_payload(&id)? else {
                    return Ok(None);
                };
                (path, id, Some(data.as_slice()))
            }
            Command::AddMagnet { uri, .. } => {
                let id = self
                    .native
                    .inspect(TorrentSource::Magnet(&normalize_magnet_input(uri)?))?;
                let Some(path) = self.existing_payload(&id)? else {
                    return Ok(None);
                };
                (path, id, None)
            }
            _ => return Ok(None),
        };
        let folder = Folder::new(&path, &id)?;
        let desc = if let Some(bytes) = data {
            describe(&id, bytes)?
        } else if let Some(local) = folder.source(&self.native)? {
            local.description
        } else {
            return Ok(None);
        };
        folder.originals(desc)
    }

    fn existing_payload(&mut self, id: &str) -> Result<Option<PathBuf>> {
        if self.store.records.iter().any(|r| r.id == id) && !self.failures.contains_key(id) {
            return Ok(None);
        }
        let root = super::root_for(&self.dir, id)?;
        let path = root.join(id);
        if !path.is_dir() {
            return Ok(None);
        }
        self.locks.acquire(&root)?;
        Ok(Some(path))
    }

    pub(crate) fn recover_orphan(
        &mut self,
        id: &str,
        data: Option<Vec<u8>>,
        verified: Option<&VerifiedPayload>,
    ) -> Result<Value> {
        let path = self.orphan_path(id)?;
        let (bytes, magnet) = if let Some(bytes) = data {
            describe(id, &bytes)?;
            (bytes, false)
        } else {
            let local = Folder::new(&path, id)?
                .source(&self.native)?
                .context("Missing metadata. Select the original .torrent")?;
            (local.bytes, local.magnet)
        };
        self.reserve_source(
            bytes,
            magnet,
            None,
            "content",
            lifecycle::SourceMode::Download(verified),
        )?;
        Ok(json!({"ok": true, "id": id}))
    }

    pub(crate) fn open_orphan(&mut self, id: &str) -> Result<Value> {
        desktop::reveal(&self.orphan_path(id)?)?;
        Ok(json!({"ok": true}))
    }

    pub(crate) fn delete_orphan(
        &mut self,
        id: &str,
        verified: Option<&VerifiedPayload>,
    ) -> Result<Value> {
        self.orphan_path(id)?;
        self.prepare_removal(&feedtorrent_core::retention::Target::Nothing)?;
        let path = self.orphan_path(id)?;
        let folder = Folder::new(&path, id)?;
        if !folder.managed()? || !self.orphan_removable(id) {
            bail!("Torrent is unmanaged or still in use; files preserved")
        }
        let local = folder
            .source(&self.native)?
            .context("Missing metadata; files preserved")?;
        folder.external(&local.description)?;
        let inventory = folder.recheck(&local.description, verified)?;
        folder.check_delete(&self.store)?;
        folder.delete(inventory)?;
        if self.store.layout.detached.remove(id).is_some() {
            self.persist_registry()?;
        }
        Ok(json!({"ok": true}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use std::fs::hard_link as link;
    #[cfg(unix)]
    use std::os::unix::fs::symlink as link;

    const TORRENT: &[u8] =
        b"d4:infod6:lengthi1e4:name1:x12:piece lengthi16384e6:pieces20:00000000000000000000ee";

    struct Fixture {
        root: PathBuf,
        path: PathBuf,
        desc: TorrentDescription,
    }

    impl Fixture {
        fn new() -> Self {
            let mut random = [0; 16];
            getrandom::fill(&mut random).unwrap();
            let root = std::env::temp_dir().canonicalize().unwrap().join(format!(
                "feedtorrent-orphans-{}",
                feedtorrent_posts::hex(&random)
            ));
            fs::create_dir(&root).unwrap();
            let desc = LibtorrentBackend::describe_torrent(TORRENT).unwrap();
            let path = root.join(&desc.id);
            fs::create_dir(&path).unwrap();
            Self { root, path, desc }
        }
        fn folder(&self) -> Folder<'_> {
            Folder::new(&self.path, &self.desc.id).unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn legacy_info_recovers_only_matching_metadata() {
        let f = Fixture::new();
        let folder = f.folder();
        assert!(!folder.managed().unwrap());
        assert!(folder.cached_source(None, None).unwrap().is_none());
        let mut resume = TORRENT.to_vec();
        resume.pop();
        resume.extend_from_slice(b"5:peers6:unused9:save_path4:/tmpe");
        fs::write(folder.sidecar("resume"), &resume).unwrap();
        let recovered = folder.cached_source(None, None).unwrap().unwrap();
        assert_eq!(recovered.bytes, TORRENT);
        assert!(!recovered.magnet);
        let magnet = format!("magnet:?xt=urn:btih:{}", f.desc.id).into_bytes();
        let recovered = folder
            .cached_source(Some(f.desc.info.clone()), Some(magnet.clone()))
            .unwrap()
            .unwrap();
        assert_eq!(recovered.bytes, magnet);
        assert_eq!(recovered.metainfo.as_deref(), Some(TORRENT));
        assert!(recovered.magnet);
        let mut wrong = f.desc.info.clone();
        let index = wrong.iter().position(|byte| *byte == b'x').unwrap();
        wrong[index] = b'y';
        assert!(folder.cached_source(Some(wrong), None).is_err());
        assert!(describe(&"1".repeat(40), TORRENT).is_err());
        assert_eq!(fs::read(folder.sidecar("resume")).unwrap(), resume);
    }

    #[test]
    fn preserves_ambiguous_payloads_and_sidecars() {
        let f = Fixture::new();
        let folder = f.folder();
        let scan = || folder.inventory(Some(&f.desc));
        assert_eq!(scan().unwrap().bytes, 0);
        fs::write(f.path.join("x"), b"x").unwrap();
        assert_eq!(scan().unwrap().bytes, 1);
        let extra = f.path.join("notes");
        fs::write(&extra, b"preserve").unwrap();
        assert!(scan().is_err());
        assert_eq!(fs::read(&extra).unwrap(), b"preserve");
        fs::remove_file(extra).unwrap();
        let original = f.root.join("outside");
        fs::write(&original, b"x").unwrap();
        fs::remove_file(f.path.join("x")).unwrap();
        link(&original, f.path.join("x")).unwrap();
        assert!(scan().is_err());
        link(&original, folder.sidecar("source")).unwrap();
        assert!(folder.metainfo("source").is_err());
        fs::write(folder.sidecar("transfer.json"), br#"{"version":99}"#).unwrap();
        assert!(folder.managed().is_err());
        assert_eq!(fs::read(original).unwrap(), b"x");
    }

    #[test]
    fn deletion_does_not_remove_files_created_after_inventory() {
        let f = Fixture::new();
        let folder = f.folder();
        let inventory = folder.inventory(Some(&f.desc)).unwrap();
        let extra = f.path.join("notes");
        fs::write(&extra, b"preserve").unwrap();
        assert!(folder.delete(inventory).is_err());
        assert_eq!(fs::read(&extra).unwrap(), b"preserve");
    }

    #[test]
    fn external_original_is_not_part_of_the_deletion() {
        let f = Fixture::new();
        let folder = f.folder();
        let original = f.root.join("original");
        fs::write(&original, b"x").unwrap();
        fs::write(
            folder.sidecar("external"),
            format!("x\t{}\n", original.display()),
        )
        .unwrap();
        folder.external(&f.desc).unwrap();
        fs::write(f.path.join("x"), b"y").unwrap();
        assert!(folder.inventory(Some(&f.desc)).is_err());
        fs::remove_file(f.path.join("x")).unwrap();
        let inventory = folder.inventory(Some(&f.desc)).unwrap();
        folder.delete(inventory).unwrap();
        assert_eq!(fs::read(original).unwrap(), b"x");
        assert!(!f.path.exists());
        assert!(!folder.sidecar("external").exists());
    }
}
