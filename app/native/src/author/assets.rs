use super::*;
use feedtorrent_bep::bep49::{inspect_item, ItemContent, MAX_METAINFO};
use feedtorrent_posts::publishing::{SourceFile, StoredMetainfo};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
static NEVER_CANCEL: AtomicBool = AtomicBool::new(false);
use std::os::unix::fs::OpenOptionsExt;

fn digest_name(name: &str) -> bool {
    name.len() == 64
        && name
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn key(source: &str) -> Result<&str> {
    source
        .strip_prefix("files/")
        .or_else(|| source.strip_prefix("sources/"))
        .filter(|s| digest_name(s))
        .context("Invalid draft asset reference")
}

fn hash_reader(input: &mut File, mut output: Option<(&mut File, &AtomicBool)>) -> Result<String> {
    let mut sha = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        sha.update(&buf[..n]);
        if let Some((output, cancel)) = output.as_mut() {
            if cancel.load(Ordering::Acquire) {
                bail!("Draft copy canceled")
            }
            output.write_all(&buf[..n])?;
        }
    }
    Ok(hex(&sha.finalize()))
}

fn check(path: &Path, size: u64) -> Result<()> {
    let meta = fs::symlink_metadata(path)
        .with_context(|| format!("Missing draft file: {}", path.display()))?;
    if !meta.is_file() || meta.len() != size {
        bail!("Draft file changed: {}", path.display())
    }
    Ok(())
}

pub(super) fn put(folder: &Path, bytes: &[u8]) -> Result<String> {
    let digest = hex(&Sha256::digest(bytes));
    let path = folder.join(&digest);
    if path.try_exists()? {
        check(&path, bytes.len() as u64)?;
        if fs::read(&path)? != bytes {
            bail!("Existing draft asset differs; files preserved")
        }
    } else {
        publishing::save(&path, bytes)?;
    }
    Ok(digest)
}

fn copy(
    folder: &Path,
    source: &Path,
    length: u64,
    expected: Option<&str>,
    cancel: &AtomicBool,
) -> Result<String> {
    let path = creation::source_path(source)?;
    check(&path, length)?;
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| anyhow!("Cannot obtain asset entropy"))?;
    let temp = folder.join(format!(".import-{}", hex(&nonce)));
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)?;
    let result = (|| -> Result<String> {
        let digest = hash_reader(&mut File::open(path)?, Some((&mut output, cancel)))?;
        output.sync_all()?;
        check(&temp, length)?;
        if expected.is_some_and(|s| s != digest) {
            bail!("Restored asset digest mismatch")
        }
        let target = folder.join(&digest);
        if target.try_exists()? {
            check(&target, length)?;
            if hash_reader(&mut File::open(&target)?, None)? != digest {
                bail!("Draft file contents changed; original preserved")
            }
        } else {
            fs::rename(&temp, &target)?;
            transaction::sync(folder)?;
        }
        Ok(digest)
    })();
    let _ = fs::remove_file(temp);
    result
}

pub(super) struct Assets<'a> {
    pub dir: &'a Path,
    pub folder: PathBuf,
    pub staged: &'a BTreeMap<String, PathBuf>,
}

impl Assets<'_> {
    pub(super) fn prepare(&self) -> Result<()> {
        transaction::folder(self.dir, &self.folder)
    }

    fn ensure(&self, source: &str, length: u64) -> Result<()> {
        let digest = key(source)?;
        let file = self.folder.join(digest);
        if let Some(input) = self.staged.get(digest) {
            if file.try_exists()? {
                check(&file, length)?;
                if hash_reader(&mut File::open(creation::source_path(&file)?)?, None)? != digest {
                    bail!("Restored asset conflicts with an existing file")
                }
            } else {
                self.prepare()?;
                copy(&self.folder, input, length, Some(digest), &NEVER_CANCEL)?;
            }
        }
        check(&file, length)
    }

    fn normalize_file(
        &self,
        file: &mut SourceFile,
        managed: bool,
        cancel: &AtomicBool,
    ) -> Result<()> {
        let source = Path::new(&file.source);
        if !source.is_absolute() {
            if key(&file.source)? != file.modified {
                bail!("Invalid draft asset identity");
            }
            return self.ensure(&file.source, file.length);
        }
        if !managed
            && !source.starts_with(self.dir.join("publishing-assets"))
            && !source.starts_with(self.dir.join("posts"))
        {
            return Ok(());
        }
        creation::verify_source(file)?;
        self.prepare()?;
        let digest = copy(&self.folder, source, file.length, None, cancel)?;
        creation::verify_source(file)?;
        file.source = format!("files/{digest}");
        file.modified = digest;
        Ok(())
    }

    pub(super) fn entry(&self, entry: &mut Entry, managed: bool) -> Result<()> {
        match entry {
            Entry::Page { .. } => (),
            Entry::Files { files, copy, .. } => {
                for file in files {
                    self.normalize_file(file, managed || *copy, &NEVER_CANCEL)?;
                }
            }
            Entry::StoredTorrent { data, original, .. } => {
                data.validate()?;
                if key(&data.source)? != data.sha256
                    || original
                        .as_ref()
                        .is_some_and(|f| f.source != data.source || f.modified != data.sha256)
                {
                    bail!("Invalid draft torrent identity")
                }
                self.ensure(&data.source, data.length as u64)?;
            }
            Entry::Torrent {
                name,
                data,
                original,
            } => {
                if data.len() > MAX_METAINFO {
                    bail!("Torrent metadata exceeds 8 MiB")
                }
                let ItemContent::Torrent(t) = inspect_item(data) else {
                    bail!("Invalid .torrent in draft")
                };
                self.prepare()?;
                let sha256 = put(&self.folder, data)?;
                let source = format!("sources/{sha256}");
                let mut original = original.take();
                if let Some(file) = &mut original {
                    file.source = source.clone();
                    file.modified = sha256.clone();
                }
                *entry = Entry::StoredTorrent {
                    name: std::mem::take(name),
                    data: StoredMetainfo {
                        source,
                        length: data.len(),
                        infohash: hex(&t.infohash()),
                        sha256,
                    },
                    original,
                };
            }
        }
        Ok(())
    }

    pub(super) fn draft(&self, draft: &mut Draft, managed: bool) -> Result<()> {
        for entry in draft.pages.iter_mut().flat_map(|p| &mut p.entries) {
            self.entry(entry, managed)?;
        }
        draft.validate()?;
        Ok(())
    }
}

// Recovery runs off the manager thread. Its worker pins this post's
// managed files until the verified catalog has been committed or canceled.
pub(crate) fn recover_files(
    dir: &Path,
    id: &str,
    files: &mut [SourceFile],
    cancel: &AtomicBool,
) -> Result<PathBuf> {
    if !valid_id(id) {
        bail!("Invalid recovery identity")
    }
    let assets = Assets {
        dir,
        folder: super::files(dir, id, true),
        staged: &BTreeMap::new(),
    };
    for file in files {
        if cancel.load(Ordering::Acquire) {
            bail!("Post recovery canceled")
        }
        creation::verify_source(file)?;
        assets.normalize_file(file, true, cancel)?;
    }
    Ok(assets.folder)
}

pub(crate) fn torrent(folder: &Path, data: &StoredMetainfo) -> Result<Vec<u8>> {
    data.validate()?;
    let digest = key(&data.source)?;
    let path = creation::source_path(&folder.join(digest))?;
    check(&path, data.length as u64)?;
    let bytes = fs::read(path)?;
    if digest != data.sha256
        || hex(&Sha256::digest(&bytes)) != digest
        || !matches!(inspect_item(&bytes),ItemContent::Torrent(t) if hex(&t.infohash())==data.infohash)
    {
        bail!("Draft torrent changed; select the original file again")
    }
    Ok(bytes)
}

pub(crate) fn resolve(folder: &Path, file: &mut SourceFile) -> Result<()> {
    if Path::new(&file.source).is_absolute() {
        return Ok(());
    }
    let digest = key(&file.source)?;
    let path = creation::source_path(&folder.join(digest))?;
    check(&path, file.length)?;
    let before = creation::stamp(&path)?;
    if digest != file.modified || hash_reader(&mut File::open(&path)?, None)? != digest {
        bail!("Draft file changed: {}", file.path.join("/"))
    }
    file.modified = before;
    file.source = path.to_str().context("Non-UTF-8 author path")?.to_owned();
    creation::verify_source(file)
}

pub(crate) fn materialize(folder: &Path, draft: &mut Draft) -> Result<()> {
    for entry in draft.pages.iter_mut().flat_map(|p| &mut p.entries) {
        match entry {
            Entry::StoredTorrent {
                name,
                data,
                original,
            } => {
                let bytes = torrent(folder, data)?;
                if let Some(file) = original {
                    let path = folder.join(key(&data.source)?);
                    file.source = path.to_str().context("Non-UTF-8 author path")?.to_owned();
                    file.modified = creation::stamp(&path)?;
                }
                *entry = Entry::Torrent {
                    name: std::mem::take(name),
                    data: bytes,
                    original: original.take(),
                };
            }
            Entry::Files { files, .. } => {
                for file in files {
                    resolve(folder, file)?
                }
            }
            _ => (),
        }
    }
    Ok(())
}

pub(super) fn collect(folder: &Path, drafts: &[&Draft]) -> Result<()> {
    if !folder.try_exists()? {
        return Ok(());
    }
    let folder = creation::source_path(folder)?;
    let mut keep = BTreeSet::new();
    for entry in drafts
        .iter()
        .flat_map(|d| &d.pages)
        .flat_map(|p| &p.entries)
    {
        match entry {
            Entry::StoredTorrent { data, .. } => {
                keep.insert(key(&data.source)?);
            }
            Entry::Files { files, .. } => {
                for f in files {
                    if !Path::new(&f.source).is_absolute() {
                        keep.insert(key(&f.source)?);
                    }
                }
            }
            _ => (),
        }
    }
    for file in fs::read_dir(&folder)? {
        let file = file?;
        if let Some(name) = file.file_name().to_str() {
            if digest_name(name) && !keep.contains(name) && file.file_type()?.is_file() {
                fs::remove_file(file.path())?;
            }
        }
    }
    Ok(())
}

pub(super) fn read_pending(folder: &Path, hash: &str, digest: &str) -> Result<Vec<u8>> {
    if !valid_id(hash) || !digest_name(digest) {
        bail!("Invalid recovery reference")
    }
    let path = creation::source_path(&folder.join(digest))?;
    if fs::metadata(&path)?.len() > MAX_METAINFO as u64 {
        bail!("Recovery torrent exceeds 8 MiB")
    }
    let data = fs::read(path)?;
    if hex(&Sha256::digest(&data)) != digest
        || hex(&feedtorrent_bep::bep49::Feed::from_metainfo(&data)?.infohash()) != hash
    {
        bail!("Damaged recovery metainfo")
    }
    Ok(data)
}
