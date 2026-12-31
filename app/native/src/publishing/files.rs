//! Host filesystem adapters for streamed catalogs and immutable payloads.
use super::*;
use feedtorrent_posts::publishing::{Entry, SourceFile, StreamCatalog, StreamData};
use std::sync::atomic::AtomicBool;
pub(super) struct Package {
    pub metainfo: Vec<u8>,
    pub files: Vec<(Vec<String>, PathBuf)>,
}
// Older publishers placed local payloads directly under their torrent names.
// Pick one complete layout. An old name may itself be another file's new name.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum PayloadNames {
    Current,
    Original,
}
impl PayloadNames {
    pub(crate) fn member(self, file: &feedtorrent_libtorrent::StorageFile) -> &str {
        match self {
            Self::Original => &file.name,
            Self::Current => file.disk_name(),
        }
    }

    pub(crate) fn stored(
        root: &Path,
        desc: &feedtorrent_libtorrent::TorrentDescription,
        external: &BTreeMap<String, PathBuf>,
    ) -> Result<Self> {
        let local = desc
            .files
            .iter()
            .filter(|file| !external.contains_key(&file.name));
        if !local.clone().any(|file| file.name != file.disk_name()) {
            return Ok(Self::Current);
        }
        // Compare actual files. On a case-insensitive volume a
        // partial download of "A" can also satisfy a lookup for "a". A directory
        // such as ".pad" is never evidence for a file with the same name.
        let mut original = BTreeSet::new();
        let mut current = BTreeSet::new();
        for file in local.clone() {
            for (name, paths) in [
                (file.name.as_str(), &mut original),
                (file.disk_name(), &mut current),
            ] {
                platform_fs::validate_member(Path::new(name))?;
                let path = root.join(name);
                if path.is_file() {
                    paths.insert(path.canonicalize()?);
                }
            }
        }
        if original.is_subset(&current) {
            // A surviving original can have the same name as a different
            // file in a partial download. Do not write over known originals.
            let resume = root.with_extension("resume");
            if !original.is_empty()
                && resume.is_file()
                && fs::metadata(&resume)?.len() <= MAX_SAVED_STATE_BYTES as u64
                && desc.saved_original_names(&read(&resume)?)
            {
                bail!("Incomplete legacy catalog; files preserved")
            }
            return Ok(Self::Current);
        }
        if !current.is_subset(&original) {
            bail!("Unexpected file in torrent: conflicting storage layouts");
        }
        // A magnet download never used the old publisher's layout.
        let source = root.with_extension("source");
        if source.is_file() && read(&source)?.starts_with(b"magnet:") {
            bail!("Unexpected file in torrent: original names on magnet download");
        }
        let mut seen = BTreeSet::new();
        for file in local {
            let path = crate::creation::source_path(&root.join(&file.name))?;
            let meta = fs::metadata(&path)?;
            if !meta.is_file()
                || meta.len() != file.length
                || !platform_fs::single_link(&path, &meta)?
                || !seen.insert(path)
            {
                bail!("Incomplete or ambiguous legacy catalog: {}", file.name);
            }
        }
        Ok(Self::Original)
    }
}

pub(super) fn paths(dir: &Path, hash: &str) -> Result<Package> {
    let root = package_path(dir, hash)?;
    let catalog_dir = storage::root_for(dir, hash)?;
    let mut metainfo = read(&catalog_dir.join(format!("{hash}.source")))?;
    if metainfo.starts_with(b"magnet:") {
        let info = read_limited(&catalog_dir.join(format!("{hash}.info")))?;
        metainfo = b"d4:info".to_vec();
        metainfo.extend_from_slice(&info);
        metainfo.push(b'e');
    }
    let desc = LibtorrentBackend::describe_torrent(&metainfo)?;
    if desc.id != hash {
        bail!("Catalog identity mismatch");
    }
    let mapping = external(&root)?;
    let names = PayloadNames::stored(&root, &desc, &mapping)?;
    let files = desc
        .files
        .iter()
        .map(|f| {
            platform_fs::validate_member(Path::new(&f.name))?;
            platform_fs::validate_member(Path::new(names.member(f)))?;
            let relative = f
                .name
                .strip_prefix(&format!("{}/", desc.name))
                .unwrap_or(&f.name)
                .split('/')
                .map(str::to_owned)
                .collect::<Vec<_>>();
            let source = mapping
                .get(&f.name)
                .cloned()
                .unwrap_or_else(|| root.join(names.member(f)));
            Ok((relative, source))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(Package { metainfo, files })
}
pub(crate) fn external(root: &Path) -> Result<BTreeMap<String, PathBuf>> {
    let id = root
        .file_name()
        .and_then(|s| s.to_str())
        .context("Invalid transfer root")?;
    let file = root
        .parent()
        .context("Invalid transfer root")?
        .join(format!("{id}.external"));
    if !file.exists() {
        return Ok(BTreeMap::new());
    }
    parse_external(&String::from_utf8(read_limited(&file)?)?)
}

pub(crate) fn parse_external(data: &str) -> Result<BTreeMap<String, PathBuf>> {
    let mut mapping = BTreeMap::new();
    for line in data.lines() {
        let (name, path) = line.split_once('\t').context("Invalid external manifest")?;
        platform_fs::validate_member(Path::new(name))?;
        if name.split('/').any(|p| matches!(p, ".." | "." | ""))
            || !Path::new(path).is_absolute()
            || mapping
                .insert(name.to_owned(), PathBuf::from(path))
                .is_some()
        {
            bail!("Invalid external manifest entry");
        }
    }
    Ok(mapping)
}
pub(super) fn verify(p: &Package) -> Result<()> {
    let desc = LibtorrentBackend::describe_torrent(&p.metainfo)?;
    let inputs = p
        .files
        .iter()
        .map(|(parts, path)| {
            let name = if desc.files.len() == 1 && desc.files[0].name == desc.name {
                desc.name.clone()
            } else {
                format!("{}/{}", desc.name, parts.join("/"))
            };
            Ok(feedtorrent_libtorrent::creation::Input {
                name,
                source: path.to_str().context("Non-UTF-8 payload path")?.into(),
                length: fs::metadata(path)?.len(),
            })
        })
        .collect::<Result<Vec<_>>>()?;
    verify_payload(&p.metainfo, inputs, desc.total, None)
}
pub(crate) fn verify_payload(
    data: &[u8],
    inputs: Vec<feedtorrent_libtorrent::creation::Input>,
    total: u64,
    cancel: Option<&AtomicBool>,
) -> Result<()> {
    let check_cancel = || -> Result<()> {
        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
            bail!("Creation canceled; draft preserved");
        }
        Ok(())
    };
    check_cancel()?;
    let mut verifier = feedtorrent_libtorrent::creation::Builder::verifier(data, inputs)?;
    let mut done = 0;
    while done < total {
        check_cancel()?;
        done = verifier.step()?;
    }
    let _ = verifier.finish()?;
    Ok(())
}
pub(super) fn previous(dir: &Path, page: &PageRef) -> Result<Previous> {
    let package = paths(dir, &page.hash)?;
    Ok(Previous {
        fingerprint: page.fingerprint.clone(),
        dates: dates(&package),
        metainfo: package.metainfo,
    })
}
fn dates(p: &Package) -> Option<feedtorrent_posts::dates::Dates> {
    let path = &p
        .files
        .iter()
        .find(|(p, _)| p == &["metadata", "dates.json"])?
        .1;
    if fs::metadata(path).ok()?.len() > feedtorrent_posts::dates::MAX_BYTES as u64 {
        return None;
    }
    feedtorrent_posts::dates::Dates::parse(&fs::read(path).ok()?)
}
pub(super) fn equal(a: &Path, b: &Path) -> Result<bool> {
    if fs::metadata(a)?.len() != fs::metadata(b)?.len() {
        return Ok(false);
    }
    let mut a = File::open(a)?;
    let mut b = File::open(b)?;
    let mut x = [0; 65536];
    let mut y = [0; 65536];
    loop {
        let n = a.read(&mut x)?;
        if n == 0 {
            return Ok(true);
        }
        b.read_exact(&mut y[..n])?;
        if x[..n] != y[..n] {
            return Ok(false);
        }
    }
}
pub(super) fn catalog_layout<'a>(
    metainfo: &[u8],
    mut inputs: impl Iterator<Item = (&'a [String], u64)>,
) -> Result<feedtorrent_libtorrent::TorrentDescription> {
    let feed = Feed::from_metainfo(metainfo)?;
    let entries = feed
        .entries()
        .iter()
        .filter(|e| e.kind() != EntryKind::Padding);
    for entry in entries.clone() {
        let (path, length) = inputs.next().context("Missing catalog input")?;
        if path != entry.path() || length != entry.length() {
            bail!("Catalog paths or lengths differ from their inputs");
        }
        // A shortened disk name can hide a component the host would have rejected.
        let logical = format!("{}/{}", feed.name(), entry.path().join("/"));
        platform_fs::validate_member(Path::new(&logical))?;
    }
    if inputs.next().is_some() {
        bail!("Unexpected catalog input");
    }
    let desc = crate::creation::layout(metainfo, entries.map(|e| e.length()))?;
    if desc.id != hex(&feed.infohash()) {
        bail!("Catalog identity mismatch");
    }
    Ok(desc)
}

pub(super) fn store_bytes(storage: &Path, target: &Path, data: &[u8]) -> Result<()> {
    if target.exists() {
        if read(target)? != data {
            bail!("Existing catalog file differs; files preserved")
        }
    } else {
        platform_fs::atomic_write_from(storage, target, data)?;
    }
    Ok(())
}

fn copy_atomic(staging: &Path, from: &Path, target: &Path, cancel: &AtomicBool) -> Result<()> {
    if target.exists() {
        if !equal(from, target)? {
            bail!("Existing catalog file differs; files preserved");
        }
        return Ok(());
    }
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|_| anyhow!("Cannot obtain staging entropy"))?;
    let tmp = platform_fs::staging_path(staging, target, &format!("copy-{}", hex(&random)));
    crate::creation::copy_stream(from, &tmp, cancel)?;
    if let Err(error) = platform_fs::move_new(&tmp, target) {
        let _ = fs::remove_file(tmp);
        return Err(error.into());
    }
    Ok(())
}
pub(super) fn store(dir: &Path, c: &StreamCatalog, work: &queue::Work) -> Result<()> {
    let desc = catalog_layout(
        &c.metainfo,
        c.files.iter().map(|file| {
            let length = match &file.data {
                StreamData::Bytes(data) => data.len() as u64,
                StreamData::File { file, .. } => file.length,
            };
            (file.path.as_slice(), length)
        }),
    )?;
    let id = &desc.id;
    let storage = storage::root_for(dir, id)?;
    let root = storage.join(id);
    fs::create_dir_all(&root)?;
    reject_symlinks(&root)?;
    let names = PayloadNames::stored(&root, &desc, &external(&root)?)?;
    let mut external = String::new();
    for (f, file) in c.files.iter().zip(desc.files) {
        work.check()?;
        let name = &file.name;
        let target = root.join(names.member(&file));
        fs::create_dir_all(target.parent().context("Missing catalog directory")?)?;
        match &f.data {
            StreamData::Bytes(bytes) => store_bytes(&storage, &target, bytes)?,
            StreamData::File { file, copy } => {
                crate::creation::verify_source(file)?;
                if *copy
                    || Path::new(&file.source).starts_with(fs::canonicalize(dir)?.join("posts"))
                    || Path::new(&file.source)
                        .starts_with(fs::canonicalize(dir)?.join("publishing-assets"))
                {
                    copy_atomic(&storage, Path::new(&file.source), &target, &work.cancel)?;
                } else {
                    external.push_str(&format!("{name}\t{}\n", file.source));
                }
            }
        }
    }
    if !external.is_empty() {
        platform_fs::atomic_write(&storage.join(format!("{id}.external")), external.as_bytes())?;
    }
    platform_fs::atomic_write(&storage.join(format!("{id}.source")), &c.metainfo)?;
    verify(&paths(dir, id)?)?;
    Ok(())
}
struct CheckedFile<'a> {
    file: File,
    work: &'a queue::Work,
}
impl Read for CheckedFile<'_> {
    fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> {
        self.work.check().map_err(std::io::Error::other)?;
        self.file.read(b)
    }
}
pub(super) fn build(
    dir: &Path,
    pending: &queue::Pending,
    key: &MutableKey,
    previous: &BTreeMap<u64, Previous>,
    previous_root: Option<[u8; 20]>,
    native: &mpsc::SyncSender<NativeTask>,
    work: &queue::Work,
) -> Result<(
    feedtorrent_posts::publishing::StreamPublication,
    Vec<String>,
)> {
    let mut children = Vec::new();
    let mut links = BTreeMap::new();
    for page in &pending.draft.pages {
        for (index, entry) in page.entries.iter().enumerate() {
            if let Entry::Files {
                name,
                files,
                linked: true,
                copy,
            } = entry
            {
                let mut random = [0; 20];
                getrandom::fill(&mut random)
                    .map_err(|_| anyhow!("Cannot obtain torrent entropy"))?;
                let mut draft = Draft::new(name.clone());
                draft.pages[0].entries.push(Entry::Files {
                    name: name.clone(),
                    files: files.clone(),
                    linked: false,
                    copy: *copy,
                });
                let d = crate::creation::DraftView {
                    profile: false,
                    id: hex(&random),
                    draft,
                    revision: 1,
                    post: false,
                    copy_files: *copy,
                    phase: "Draft".into(),
                    error: String::new(),
                    done: 0,
                    total: 0,
                    operation: work.identity().1,
                    result: None,
                };
                let mut p = crate::creation::prepare_common(
                    &storage::current_root(dir)?,
                    dir,
                    &d,
                    &work.cancel,
                    |_, _, _| work.check(),
                )?;
                let outcome: Result<()> = (|| {
                    let prior = storage::root_for(dir, &p.id)?.join(format!("{}.source", p.id));
                    if prior.exists() {
                        let bytes = read(&prior)?;
                        if LibtorrentBackend::describe_torrent(&bytes)?.id != p.id {
                            bail!("Linked torrent source conflicts");
                        }
                        p.metainfo = bytes;
                    }
                    work.call(
                        native,
                        Native::Reserve {
                            post: work.identity().0.into(),
                            operation: work.identity().1,
                            metainfo: p.metainfo.clone(),
                        },
                    )?;
                    let target = package_path(dir, &p.id)?;
                    let fresh = fs::read_dir(&target)?.next().is_none()
                        && !storage::root_for(dir, &p.id)?
                            .join(format!("{}.external", p.id))
                            .exists();
                    if fresh {
                        fs::remove_dir(&target)?;
                        crate::creation::install_prepared(&p.stage, &target)?;
                    } else {
                        fs::remove_dir_all(&p.stage)?;
                    }
                    if fresh && !p.external.is_empty() {
                        platform_fs::atomic_write(
                            &storage::root_for(dir, &p.id)?.join(format!("{}.external", p.id)),
                            p.external.as_bytes(),
                        )?;
                    }
                    work.call(
                        native,
                        Native::Seed(vec![Seed {
                            id: p.id.clone(),
                            metainfo: p.metainfo.clone(),
                            path: target,
                        }]),
                    )?;
                    Ok(())
                })();
                if outcome.is_err() {
                    let _ = fs::remove_dir_all(&p.stage);
                }
                outcome?;
                children.push(p.id);
                links.insert((page.id, index), p.metainfo);
            }
        }
    }
    let publication = pending.draft.build_streaming(
        key,
        previous,
        previous_root,
        pending
            .prepared_at
            .context("Publication has no preparation time")?,
        &links,
        |file: &SourceFile| {
            crate::creation::verify_source(file).map_err(std::io::Error::other)?;
            Ok(CheckedFile {
                file: File::open(&file.source)?,
                work,
            })
        },
    )?;
    Ok((publication, children))
}
