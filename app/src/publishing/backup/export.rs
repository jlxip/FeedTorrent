use super::*;

struct Writer {
    zip: ZipWriter<File>,
    assets: BTreeSet<String>,
    entries: usize,
}

impl Writer {
    fn start(&mut self, name: String, size: u64) -> Result<()> {
        if self.entries >= MAX_ENTRIES {
            bail!("Too many backup entries");
        }
        let method = if size > MAX_METAINFO {
            CompressionMethod::Stored
        } else {
            CompressionMethod::Deflated
        };
        let options = SimpleFileOptions::default()
            .compression_method(method)
            .large_file(size >= u64::from(u32::MAX))
            .unix_permissions(0o600);
        self.zip.start_file(name, options)?;
        self.entries += 1;
        Ok(())
    }

    fn bytes(&mut self, name: String, data: &[u8]) -> Result<()> {
        if data.len() > MAX_LIBRARY {
            bail!("Backup metadata exceeds 256 MiB: {name}");
        }
        self.start(name, data.len() as u64)?;
        self.zip.write_all(data)?;
        Ok(())
    }

    fn file(&mut self, root: &Path, file: &mut SourceFile) -> Result<()> {
        let external = Path::new(&file.source).is_absolute();
        let (source, digest) = if external {
            crate::creation::verify_source(file)?;
            let digest = copy_checked(File::open(&file.source)?, io::sink(), file.length)?;
            (PathBuf::from(&file.source), digest)
        } else {
            let hash = file
                .source
                .strip_prefix("files/")
                .filter(|h| digest_name(h) && *h == file.modified)
                .context("Invalid managed backup file")?;
            (
                crate::creation::source_path(&root.join(hash))?,
                hash.to_owned(),
            )
        };
        let input = File::open(&source)
            .with_context(|| format!("Missing backup file: {}", source.display()))?;
        let actual = if self.assets.insert(digest.clone()) {
            self.start(format!("assets/{digest}"), file.length)?;
            copy_checked(input, &mut self.zip, file.length)?
        } else {
            copy_checked(input, io::sink(), file.length)?
        };
        if actual != digest {
            bail!("Backup source changed: {}", source.display());
        }
        if external {
            crate::creation::verify_source(file)?;
        }
        file.source = format!("files/{digest}");
        file.modified = digest;
        Ok(())
    }

    fn torrent(
        &mut self,
        bytes: &[u8],
        original: &mut Option<SourceFile>,
    ) -> Result<StoredMetainfo> {
        let feedtorrent_bep::bep49::ItemContent::Torrent(item) =
            feedtorrent_bep::bep49::inspect_item(bytes)
        else {
            bail!("Invalid draft metainfo");
        };
        let sha256 = hex(&Sha256::digest(bytes));
        if self.assets.insert(sha256.clone()) {
            self.bytes(format!("assets/{sha256}"), bytes)?;
        }
        let source = format!("sources/{sha256}");
        if let Some(file) = original {
            file.source.clone_from(&source);
            file.modified.clone_from(&sha256);
        }
        Ok(StoredMetainfo {
            source,
            sha256,
            length: bytes.len(),
            infohash: hex(&item.infohash()),
        })
    }

    fn draft(&mut self, root: PathBuf, input: &Draft) -> Result<Draft> {
        let mut draft = input.clone();
        for entry in draft.pages.iter_mut().flat_map(|p| &mut p.entries) {
            match entry {
                Entry::Page { .. } => {}
                Entry::Files { files, copy, .. } => {
                    for file in files {
                        self.file(&root, file)
                            .with_context(|| format!("Draft attachment {}", file.path.join("/")))?;
                    }
                    *copy = true;
                }
                Entry::StoredTorrent { name, data, .. } => {
                    let bytes = author::torrent(&root, data)
                        .with_context(|| format!("Cannot back up draft torrent {name}"))?;
                    if self.assets.insert(data.sha256.clone()) {
                        self.bytes(format!("assets/{}", data.sha256), &bytes)?;
                    }
                }
                Entry::Torrent {
                    name,
                    data,
                    original,
                } => {
                    *entry = Entry::StoredTorrent {
                        name: std::mem::take(name),
                        data: self.torrent(data, original)?,
                        original: original.take(),
                    };
                }
            }
        }
        draft.validate()?;
        Ok(draft)
    }

    fn package(&mut self, dir: &Path, hash: &str) -> Result<()> {
        let pack = files::paths(dir, hash)?;
        files::verify(&pack)?;
        if pack.metainfo.len() as u64 > MAX_METAINFO {
            bail!("Catalog metadata exceeds 8 MiB");
        }
        self.bytes(format!("catalogs/{hash}/source"), &pack.metainfo)?;
        for (i, (_, source)) in pack.files.iter().enumerate() {
            if !fs::symlink_metadata(source)?.is_file() {
                bail!("Unsafe catalog file: {}", source.display());
            }
            let mut input = File::open(source)?;
            let length = input.metadata()?.len();
            self.start(format!("catalogs/{hash}/file-{i}"), length)?;
            if io::copy(&mut input, &mut self.zip)? != length {
                bail!("Catalog file changed during backup: {}", source.display());
            }
        }
        files::verify(&pack)
    }

    fn author(&mut self, dir: &Path, library: &Library) -> Result<()> {
        let mut creation = author::load_creation(dir)?;
        creation.drafts.retain(|_, d| d.result.is_none());
        drafts::validate(&creation)?;
        archive::write_header(
            &mut self.zip,
            library,
            Some(creation.drafts.keys().cloned().collect()),
        )?;
        for (id, d) in creation.drafts {
            let draft = self.draft(author::files(dir, &id, false), &d.draft)?;
            let unbound = Unbound {
                revision: d.revision,
                post: d.post,
                profile: d.profile,
                draft,
            };
            self.bytes(format!("drafts/{id}.json"), &serde_json::to_vec(&unbound)?)?;
        }
        let mut hashes = BTreeSet::new();
        for (id, post) in &library.posts {
            let draft = self.draft(author::files(dir, id, true), &post.draft)?;
            let owned = archive::AuthorPost::export(post, draft);
            self.bytes(format!("posts/{id}.json"), &serde_json::to_vec(&owned)?)?;
            hashes.extend(owned_hashes(post));
        }
        for hash in hashes {
            self.package(dir, hash)
                .with_context(|| format!("Cannot back up published torrent {hash}"))?;
        }
        Ok(())
    }
}

pub(in crate::publishing) fn export(dir: &Path, lib: &Library, full: bool) -> Result<PathBuf> {
    let path = dir.join(format!("export-{}.zip", nonce()?));
    let mut file = create(&path)?;
    let result = (|| -> Result<()> {
        if full {
            let mut writer = Writer {
                zip: ZipWriter::new(file),
                assets: BTreeSet::new(),
                entries: 1,
            };
            writer.author(dir, lib)?;
            writer.zip.finish()?.sync_all()?;
        } else {
            file.write_all(&archive::export_keys(lib)?)?;
            file.sync_all()?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&path);
        return Err(error);
    }
    Ok(path)
}
