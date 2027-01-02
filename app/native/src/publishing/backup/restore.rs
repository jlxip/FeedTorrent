use super::*;

struct Staging {
    dir: Scratch,
    remaining: u64,
    files: Entries,
}

impl Staging {
    fn add(&mut self, name: String, size: u64, input: impl Read, legacy: bool) -> Result<()> {
        let limit = if name == archive::MANIFEST {
            if legacy {
                MAX_LIBRARY as u64
            } else {
                archive::MAX_KEYS
            }
        } else if let Some(key) = name.strip_prefix("assets/") {
            if !(if legacy {
                valid_id(key)
            } else {
                digest_name(key)
            }) {
                bail!("Invalid backup asset name");
            }
            u64::MAX
        } else if let Some((id, file)) = name
            .strip_prefix("catalogs/")
            .and_then(|s| s.split_once('/'))
        {
            if !valid_id(id) {
                bail!("Invalid backup catalog identifier");
            }
            if file == "source" {
                MAX_METAINFO
            } else if file
                .strip_prefix("file-")
                .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            {
                u64::MAX
            } else {
                bail!("Invalid backup catalog entry");
            }
        } else if !legacy
            && name
                .strip_prefix("posts/")
                .or_else(|| name.strip_prefix("drafts/"))
                .and_then(|s| s.strip_suffix(".json"))
                .is_some_and(valid_id)
        {
            MAX_LIBRARY as u64
        } else {
            bail!("Unsafe or unknown backup path");
        };
        if self.files.len() >= MAX_ENTRIES || self.files.contains_key(&name) {
            bail!("Too many or duplicate backup entries");
        }
        if size > limit {
            bail!("Backup metadata exceeds limit: {name}");
        }
        self.remaining = self
            .remaining
            .checked_sub(size)
            .context("Not enough disk space to restore backup")?;
        let path = self.dir.0.join(self.files.len().to_string());
        let mut output = create(&path)?;
        if let Some(hash) = name.strip_prefix("assets/").filter(|_| !legacy) {
            if copy_checked(input, &mut output, size)? != hash {
                bail!("Backup asset checksum mismatch: {hash}");
            }
        } else if io::copy(&mut input.take(size.saturating_add(1)), &mut output)? != size {
            bail!("Backup entry size mismatch: {name}");
        }
        output.sync_all()?;
        self.files.insert(name, path);
        Ok(())
    }

    fn unpack(&mut self, mut input: impl Read + Seek) -> Result<bool> {
        let mut prefix = [0; 4];
        input.read_exact(&mut prefix).context("Incomplete backup")?;
        input.rewind()?;
        if prefix == *b"PK\x03\x04" {
            let mut reader = archive::checked_zip(input, MAX_ENTRIES)?;
            for i in 0..reader.len() {
                let file = reader.by_index(i)?;
                self.add(file.name()?.into_owned(), file.size(), file, false)?;
            }
            Ok(false)
        } else {
            for entry in tar::Archive::new(input).entries()? {
                let entry = entry?;
                if !entry.header().entry_type().is_file() {
                    bail!("Backup may contain only regular files");
                }
                let name = std::str::from_utf8(&entry.path_bytes())?.to_owned();
                self.add(name, entry.size(), entry, true)?;
            }
            Ok(true)
        }
    }

    fn metadata(&mut self, name: &str) -> Result<Vec<u8>> {
        read(
            &self
                .files
                .remove(name)
                .with_context(|| format!("Missing backup metadata: {name}"))?,
        )
    }
}

pub(super) struct Incoming {
    pub library: Library,
    pub creation: drafts::Library,
    pub assets: Entries,
}

fn check_draft(draft: &Draft, files: &Entries, assets: &mut Entries) -> Result<()> {
    draft.validate()?;
    let mut asset = |digest: &str, length: u64| -> Result<PathBuf> {
        if !digest_name(digest) {
            bail!("Invalid backup asset reference");
        }
        let path = files
            .get(&format!("assets/{digest}"))
            .with_context(|| format!("Missing draft asset {digest}"))?;
        if fs::metadata(path)?.len() != length {
            bail!("Backup draft asset length mismatch");
        }
        assets.insert(digest.to_owned(), path.clone());
        Ok(path.clone())
    };
    for entry in draft.pages.iter().flat_map(|p| &p.entries) {
        match entry {
            Entry::Page { .. } => {}
            Entry::Files {
                files, copy: true, ..
            } => {
                for file in files {
                    let digest = file
                        .source
                        .strip_prefix("files/")
                        .filter(|hash| *hash == file.modified)
                        .context("Backup file reference is not self-contained")?;
                    asset(digest, file.length)?;
                }
            }
            Entry::StoredTorrent { data, original, .. } => {
                if data.source != format!("sources/{}", data.sha256)
                    || original
                        .as_ref()
                        .is_some_and(|f| f.source != data.source || f.modified != data.sha256)
                {
                    bail!("Invalid backup torrent reference");
                }
                let path = asset(&data.sha256, data.length as u64)?;
                let bytes = read_metainfo(&path)?;
                let feedtorrent_bep::bep49::ItemContent::Torrent(item) =
                    feedtorrent_bep::bep49::inspect_item(&bytes)
                else {
                    bail!("Invalid draft metainfo");
                };
                if hex(&item.infohash()) != data.infohash {
                    bail!("Draft torrent identity mismatch");
                }
            }
            _ => bail!("Unsupported backup draft entry"),
        }
    }
    Ok(())
}

fn from_zip(staging: &mut Staging, header: &[u8]) -> Result<Incoming> {
    let (mut library, drafts) = archive::decode_header(header)?;
    let mut creation = drafts::Library::default();
    let mut assets = Entries::new();
    if let Some(drafts) = drafts {
        for (id, post) in &mut library.posts {
            let data: archive::AuthorPost =
                serde_json::from_slice(&staging.metadata(&format!("posts/{id}.json"))?)?;
            check_draft(&data.draft, &staging.files, &mut assets)?;
            data.apply(post);
        }
        for id in drafts {
            let data: Unbound =
                serde_json::from_slice(&staging.metadata(&format!("drafts/{id}.json"))?)?;
            check_draft(&data.draft, &staging.files, &mut assets)?;
            creation.drafts.insert(
                id.clone(),
                drafts::DraftView {
                    id,
                    revision: data.revision,
                    post: data.post,
                    profile: data.profile,
                    copy_files: true,
                    draft: data.draft,
                    phase: "Draft".into(),
                    error: String::new(),
                    done: 0,
                    total: 0,
                    operation: 0,
                    result: None,
                },
            );
        }
        for digest in assets.keys() {
            staging.files.remove(&format!("assets/{digest}"));
        }
    } else if !staging.files.is_empty() {
        bail!("Key backup contains unexpected payloads");
    }
    Ok(Incoming {
        library,
        creation,
        assets,
    })
}

pub(in crate::publishing) fn import_reader(
    dir: &Path,
    current: &Library,
    input: impl Read + Seek,
    password: &Password,
) -> Result<Library> {
    let mut staging = Staging {
        dir: scratch(&fs::canonicalize(dir)?)?,
        remaining: storage::moves::available(dir)?,
        files: Entries::new(),
    };
    let legacy = staging.unpack(input)?;
    let header = staging.metadata(archive::MANIFEST)?;
    let mut incoming = if legacy {
        legacy::decode(&header, &mut staging.files)?
    } else {
        from_zip(&mut staging, &header)?
    };
    validate(&incoming.library)?;
    drafts::validate(&incoming.creation)?;
    let mut creation = author::load_creation(dir)?;
    for (id, draft) in incoming.creation.drafts {
        if let Some(prior) = creation.drafts.get(&id) {
            if serde_json::to_vec(prior)? != serde_json::to_vec(&draft)? {
                bail!("Backup conflicts with an existing creation draft");
            }
        } else {
            creation.drafts.insert(id, draft);
        }
    }
    drafts::validate(&creation)?;
    let packages = packages::validate(&mut staging.files)?;
    if legacy {
        legacy::restore_history(&mut incoming.library, &packages)?;
    }
    let required = incoming
        .library
        .posts
        .values()
        .flat_map(owned_hashes)
        .collect::<BTreeSet<_>>();
    for hash in &required {
        if !packages.contains_key(*hash) {
            bail!("Backup is missing published torrent {hash}");
        }
    }
    if !staging.files.is_empty() || packages.len() != required.len() {
        bail!("Unexpected or unreferenced backup files");
    }
    let mut candidate = feedtorrent_core::backup::merge(current, incoming.library, password)?;
    check_restores(dir, current, &candidate)?;
    let mut install = packages::install(dir, packages)?;
    author::install(dir, &mut candidate, &mut creation, &incoming.assets)?;
    install.committed = true;
    Ok(candidate)
}
