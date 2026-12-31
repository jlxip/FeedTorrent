use super::*;

pub(super) type Packages = BTreeMap<String, files::Package>;

pub(super) fn validate(entries: &mut Entries) -> Result<Packages> {
    let ids = entries
        .keys()
        .filter_map(|path| {
            path.strip_prefix("catalogs/")?
                .strip_suffix("/source")
                .map(str::to_owned)
        })
        .collect::<Vec<_>>();
    let mut packages = Packages::new();
    for hash in ids {
        let path = entries
            .remove(&format!("catalogs/{hash}/source"))
            .context("Missing catalog source")?;
        let metainfo = read_metainfo(&path)?;
        let desc = LibtorrentBackend::describe_torrent(&metainfo)?;
        if desc.id != hash || !desc.error.is_empty() {
            bail!("Invalid published torrent: {hash}");
        }
        let mut files = vec![];
        let mut names = BTreeSet::new();
        for (i, file) in desc.files.iter().enumerate() {
            platform_fs::validate_member(Path::new(&file.name))?;
            let name = file.name.split('/').map(str::to_owned).collect::<Vec<_>>();
            if !feedtorrent_core::imports::safe_path(&name) || !names.insert(&file.name) {
                bail!("Unsafe or duplicate published file path");
            }
            let payload = entries
                .remove(&format!("catalogs/{hash}/file-{i}"))
                .with_context(|| format!("Backup is missing {hash}/{}", file.name))?;
            if fs::metadata(&payload)?.len() != file.length {
                bail!("Backup file size mismatch: {hash}/{}", file.name);
            }
            let parts = file
                .name
                .strip_prefix(&format!("{}/", desc.name))
                .unwrap_or(&file.name)
                .split('/')
                .map(str::to_owned)
                .collect();
            files.push((parts, payload));
        }
        let pack = files::Package { metainfo, files };
        files::verify(&pack).with_context(|| format!("Damaged published torrent {hash}"))?;
        packages.insert(hash, pack);
    }
    Ok(packages)
}

pub(super) struct Install {
    created: Vec<PathBuf>,
    pub committed: bool,
}
impl Drop for Install {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        for path in self.created.iter().rev() {
            if fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()) {
                let _ = fs::remove_dir_all(path);
            } else {
                let _ = fs::remove_file(path);
            }
        }
    }
}

fn exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if platform_fs::is_link(&meta) => bail!("Unsafe destination: {}", path.display()),
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn available(record: &Record) -> Result<bool> {
    let existing = exists(&record.path)?;
    for suffix in ["source", "transfer.json", "resume", "info", "external"] {
        if exists(&storage::sidecar(record, suffix)?)? && !existing {
            bail!("Backup conflicts with existing metadata for {}", record.id);
        }
    }
    Ok(!existing)
}

fn check_existing(dir: &Path, hash: &str, pack: &files::Package) -> Result<()> {
    let old = files::paths(dir, hash)?;
    if old.metainfo != pack.metainfo || old.files.len() != pack.files.len() {
        bail!("Backup conflicts with an existing catalog: {hash}");
    }
    for ((a, x), (b, y)) in old.files.iter().zip(&pack.files) {
        if a != b || !files::equal(x, y)? {
            bail!("Backup conflicts with an existing file in {hash}");
        }
    }
    Ok(())
}

fn prepare(record: &Record, pack: &mut files::Package) -> Result<Scratch> {
    let dir = record.path.parent().context("Missing torrent root")?;
    let staging = scratch(dir)?;
    let desc = LibtorrentBackend::describe_torrent(&pack.metainfo)?;
    let mut copied = false;
    for ((_, source), file) in pack.files.iter_mut().zip(&desc.files) {
        platform_fs::validate_member(Path::new(file.disk_name()))?;
        let target = staging.0.join(file.disk_name());
        fs::create_dir_all(target.parent().context("Missing payload parent")?)?;
        if exists(&target)? {
            bail!("Duplicate file in backup: {}", file.name);
        }
        if let Err(error) = platform_fs::move_new(source.as_path(), &target) {
            if error.kind() != io::ErrorKind::CrossesDevices {
                return Err(error.into());
            }
            if !copied && desc.total > storage::moves::available(dir)? {
                bail!("Not enough space to restore {}", record.id);
            }
            let mut output = create(&target)?;
            if io::copy(&mut File::open(source.as_path())?, &mut output)? != file.length {
                bail!("Incomplete restored file: {}", file.name);
            }
            output.sync_all()?;
            copied = true;
        }
        platform_fs::sync_dir(target.parent().unwrap())?;
        *source = target;
    }
    if copied {
        files::verify(pack)?;
    }
    platform_fs::sync_dir(&staging.0)?;
    Ok(staging)
}

pub(super) fn install(dir: &Path, packages: Packages) -> Result<Install> {
    let mut pending = vec![];
    for (hash, mut pack) in packages {
        let record = Record {
            path: package_path(dir, &hash)?,
            id: hash,
            magnet: false,
            active: true,
            seed: true,
            held: false,
            kind: "owned_catalog".into(),
            post: None,
        };
        if !available(&record)? {
            check_existing(dir, &record.id, &pack)?;
            continue;
        }
        let temp = prepare(&record, &mut pack)?;
        pending.push((record, pack.metainfo, temp));
    }
    let mut install = Install {
        created: vec![],
        committed: false,
    };
    for (record, metainfo, temp) in pending {
        if !available(&record)? {
            bail!("Backup destination changed: {}", record.id);
        }
        platform_fs::move_new(&temp.0, &record.path)?;
        install.created.push(record.path.clone());
        let source = storage::sidecar(&record, "source")?;
        let mut output = create(&source)?;
        install.created.push(source);
        output.write_all(&metainfo)?;
        output.sync_all()?;
        let manifest = storage::sidecar(&record, "transfer.json")?;
        install.created.push(manifest);
        storage::write_manifest(&record, false)?;
    }
    Ok(install)
}
