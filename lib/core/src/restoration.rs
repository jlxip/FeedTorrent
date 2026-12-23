use crate::publishing::{Library, PageRef, Published};
use anyhow::{bail, Context, Result};
use feedtorrent_bep::{
    bep44::select_mutable,
    bep46::{self, TorrentPointer},
    bep49::{self, EntryKind, Feed, MAX_METAINFO},
};
use feedtorrent_posts::{
    hex,
    publishing::{
        Draft, DraftContentSize, Entry, Page, SourceFile, MAX_BODY, MAX_DRAFT_PAGES, MAX_PAGE_ITEMS,
    },
    SignedRecord,
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, io::Read};

const MAX_PENDING_METAINFO: usize = 32 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
pub struct Job {
    #[serde(default)]
    pub operation: u64,
    #[serde(default)]
    synchronization: bool,
    #[serde(default)]
    pub explicit: bool,
    #[serde(default)]
    discard: bool,
    pub revision: u64,
    pub record: SignedRecord,
    pub phase: String,
    pub error: String,
    pub retry_at: u64,
    pub wanted: BTreeMap<String, Option<Vec<u8>>>,
    pub catalogs: BTreeMap<String, Catalog>,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Catalog {
    fingerprint: String,
    title: String,
    body: String,
    entries: Vec<Item>,
}
#[derive(Clone, Serialize, Deserialize)]
enum Item {
    Page { hash: String },
    Entry(Entry),
}
#[derive(Deserialize)]
pub struct Package {
    pub metainfo: Vec<u8>,
    pub files: Vec<SourceFile>,
}
pub fn discover(library: &Library, jobs: &mut BTreeMap<String, Job>) {
    jobs.retain(|id, _| library.posts.contains_key(id));
    for (id, p) in &library.posts {
        if p.state == "Restored; publishing disabled"
            && p.pages.is_empty()
            && p.pending.is_none()
            && !p.active
            && p.draft == Draft::new(p.title.clone())
        {
            if let Some(record) = &p.record {
                jobs.entry(id.clone()).or_insert_with(|| Job {
                    operation: 0,
                    synchronization: false,
                    explicit: true,
                    discard: false,
                    revision: p.revision,
                    record: record.clone(),
                    phase: "Resolving post…".into(),
                    error: String::new(),
                    retry_at: 0,
                    wanted: BTreeMap::new(),
                    catalogs: BTreeMap::new(),
                });
            }
        }
    }
}
pub fn assign_operations(library: &mut Library) -> Result<()> {
    let ids = library
        .recoveries
        .iter()
        .filter(|(_, job)| job.operation == 0)
        .map(|(id, _)| id.clone())
        .collect::<Vec<_>>();
    for id in ids {
        let operation = crate::publishing::allocate(library)?;
        library.recoveries.get_mut(&id).unwrap().operation = operation;
    }
    Ok(())
}
impl Job {
    pub(crate) fn synchronize(
        operation: u64,
        revision: u64,
        record: SignedRecord,
        explicit: bool,
        discard: bool,
    ) -> Self {
        Self {
            operation,
            revision,
            record,
            explicit,
            discard,
            synchronization: true,
            phase: "Resolving update…".into(),
            error: String::new(),
            retry_at: 0,
            wanted: BTreeMap::new(),
            catalogs: BTreeMap::new(),
        }
    }

    pub fn is_synchronization(&self) -> bool {
        self.synchronization
    }

    pub fn automatic(&self) -> bool {
        self.synchronization && !self.explicit
    }

    pub fn waiting(&self) -> bool {
        self.error == "Download update to continue"
    }

    pub(crate) fn can_finish(&self, post: &crate::publishing::Owned) -> bool {
        post.revision == self.revision
            && post.pending.is_none()
            && !post.active
            && if self.synchronization {
                post.synchronization.target.as_ref().is_some_and(|target| {
                    target.sequence == self.record.sequence && target.value == self.record.value
                }) && (self.discard || crate::synchronization::clean(post))
            } else {
                post.draft == Draft::new(post.title.clone())
            }
    }

    pub fn entries_mut(&mut self) -> impl Iterator<Item = &mut Entry> {
        self.catalogs
            .values_mut()
            .flat_map(|catalog| &mut catalog.entries)
            .filter_map(|item| match item {
                Item::Entry(entry) => Some(entry),
                Item::Page { .. } => None,
            })
    }

    pub(crate) fn entries(&self) -> impl Iterator<Item = &Entry> {
        self.catalogs
            .values()
            .flat_map(|catalog| &catalog.entries)
            .filter_map(|item| match item {
                Item::Entry(entry) => Some(entry),
                Item::Page { .. } => None,
            })
    }

    pub fn root(&self, magnet: &str) -> Result<String> {
        let key = bep46::parse_magnet(magnet)?;
        Ok(hex(&TorrentPointer::from_record(
            &key,
            self.record.verify(&key)?,
        )?
        .infohash()))
    }
    pub fn begin(&mut self, magnet: &str, remote: Option<SignedRecord>) -> Result<()> {
        let key = bep46::parse_magnet(magnet)?;
        if let Some(remote) = remote.filter(|r| r.sequence >= self.record.sequence) {
            let selected = select_mutable(Some(&self.record.verify(&key)?), remote.verify(&key)?)?;
            if selected.sequence() != self.record.sequence {
                self.record = SignedRecord::from_record(&selected);
                self.wanted.clear();
                self.catalogs.clear();
            }
        }
        let root = self.root(magnet)?;
        self.wanted.entry(root).or_insert(None);
        self.phase = "Downloading post…".into();
        if !self.automatic() {
            self.error.clear();
        }
        self.retry_at = 0;
        Ok(())
    }
    pub fn catalog<R: Read>(
        &mut self,
        magnet: &str,
        package: Package,
        mut open: impl FnMut(&SourceFile) -> std::io::Result<R>,
    ) -> Result<()> {
        if package.metainfo.len() > MAX_METAINFO {
            bail!("Catalog metadata exceeds 8 MiB");
        }
        let feed = Feed::from_metainfo(&package.metainfo)?;
        let hash = hex(&feed.infohash());
        if !self.wanted.contains_key(&hash) {
            bail!("Catalog is not referenced by the restored post");
        }
        if hash == self.root(magnet)?
            && feed.fields().source.as_ref().is_some_and(|source| {
                bep46::parse_magnet(magnet)
                    .as_ref()
                    .is_ok_and(|key| key != source)
            })
        {
            bail!("Restored catalog identity mismatch");
        }
        let file = |path: &[String]| -> Result<&SourceFile> {
            package
                .files
                .iter()
                .find(|f| f.path == path)
                .context("Missing restored file")
        };
        feedtorrent_posts::publishing::verify_readers(&package.metainfo, |entry| {
            let source = file(entry.path()).map_err(std::io::Error::other)?;
            if source.length != entry.length() {
                return Err(std::io::Error::other("Restored file length mismatch"));
            }
            open(source)
        })?;
        let key = bep46::parse_magnet(magnet)?;
        let fingerprint = feedtorrent_posts::publishing::fingerprint_readers(
            &package.metainfo,
            if hash == self.root(magnet)? {
                Some(&key)
            } else {
                None
            },
            |entry| open(file(entry.path()).map_err(std::io::Error::other)?),
        )?;
        let mut content = DraftContentSize::default();
        for (existing_hash, existing) in &self.catalogs {
            if existing_hash == &hash {
                continue;
            }
            content.add_body(&existing.body)?;
            for item in &existing.entries {
                if let Item::Entry(entry) = item {
                    content.add_entry(entry)?;
                }
            }
        }
        let mut pending_bytes = self
            .wanted
            .iter()
            .filter(|(wanted_hash, _)| {
                *wanted_hash != &hash && !self.catalogs.contains_key(*wanted_hash)
            })
            .filter_map(|(_, data)| data.as_ref())
            .fold(0usize, |total, data| total.saturating_add(data.len()));
        let mut children = BTreeMap::new();
        let mut catalog = Catalog {
            fingerprint,
            title: feed.name().into(),
            body: String::new(),
            entries: Vec::new(),
        };
        for entry in feed.entries() {
            if entry.kind() == EntryKind::Padding || entry.path() == ["metadata", "dates.json"] {
                continue;
            }
            let source = file(entry.path())?;
            if entry.path() == ["metadata", "body.md"] {
                if source.length > MAX_BODY as u64 {
                    bail!("Restored body exceeds 1 MiB");
                }
                open(source)?
                    .take(source.length + 1)
                    .read_to_string(&mut catalog.body)?;
                if catalog.body.len() as u64 != source.length {
                    bail!("Restored file length mismatch");
                }
                content.add_body(&catalog.body)?;
                continue;
            }
            if catalog.entries.len() >= MAX_PAGE_ITEMS {
                bail!("Page exceeds body or item limit");
            }

            let name = entry.path().last().unwrap();
            let item = if source.length <= MAX_METAINFO as u64
                && name.to_ascii_lowercase().ends_with(".torrent")
            {
                let mut bytes = Vec::new();
                open(source)?
                    .take(source.length + 1)
                    .read_to_end(&mut bytes)?;
                if bytes.len() as u64 != source.length {
                    bail!("Restored file length mismatch");
                }
                if let Ok(child) = Feed::from_metainfo(&bytes) {
                    // Catalogs with another post identity remain ordinary links.
                    if child.fields().source.is_none() {
                        let child_hash = hex(&child.infohash());
                        if !self.wanted.contains_key(&child_hash)
                            && !children.contains_key(&child_hash)
                        {
                            if self.wanted.len() + children.len() >= MAX_DRAFT_PAGES {
                                bail!("Restored post exceeds 256 pages");
                            }
                            pending_bytes = pending_bytes.saturating_add(bytes.len());
                            if pending_bytes > MAX_PENDING_METAINFO {
                                bail!("Restored pending page metainfo exceeds 32 MiB");
                            }
                            children.insert(child_hash.clone(), Some(bytes));
                        }
                        catalog.entries.push(Item::Page { hash: child_hash });
                        continue;
                    }
                }
                if matches!(bep49::inspect_item(&bytes), bep49::ItemContent::Torrent(_)) {
                    Some(Entry::Torrent {
                        name: name.clone(),
                        data: bytes,
                        original: Some(source.clone()),
                    })
                } else {
                    None
                }
            } else {
                None
            };
            let item = item.unwrap_or_else(|| Entry::Files {
                name: entry.path()[0].clone(),
                files: vec![source.clone()],
                linked: false,
                copy: true,
            });
            content.add_entry(&item)?;
            catalog.entries.push(Item::Entry(item));
        }
        self.wanted.extend(children);
        self.wanted.insert(hash.clone(), None);
        self.catalogs.insert(hash, catalog);
        self.error.clear();
        Ok(())
    }
    pub fn finish(&self, library: &mut Library, id: &str) -> Result<bool> {
        if self.wanted.is_empty()
            || self
                .wanted
                .keys()
                .any(|hash| !self.catalogs.contains_key(hash))
        {
            return Ok(false);
        }
        let post = library.posts.get_mut(id).context("Own post not found")?;
        if !self.can_finish(post) {
            bail!("Post changed during recovery");
        }
        let root = self.root(&post.magnet)?;
        fn page(
            job: &Job,
            hash: &str,
            draft: &mut Draft,
            refs: &mut BTreeMap<u64, PageRef>,
            content: &mut DraftContentSize,
            depth: usize,
        ) -> Result<u64> {
            if depth > 64 || draft.pages.len() >= MAX_DRAFT_PAGES {
                bail!("Restored page nesting exceeds limits");
            }
            let p = job.catalogs.get(hash).context("Restored page missing")?;
            content.add_body(&p.body)?;
            let id = draft.pages.len() as u64 + 1;
            draft.pages.push(Page {
                id,
                title: p.title.clone(),
                body: p.body.clone(),
                entries: Vec::new(),
            });
            refs.insert(
                id,
                PageRef {
                    hash: hash.into(),
                    fingerprint: p.fingerprint.clone(),
                },
            );
            let mut entries = Vec::new();
            for entry in &p.entries {
                entries.push(match entry {
                    Item::Page { hash } => Entry::Page {
                        page: page(job, hash, draft, refs, content, depth + 1)?,
                    },
                    Item::Entry(entry) => {
                        content.add_entry(entry)?;
                        entry.clone()
                    }
                });
            }
            draft.pages[(id - 1) as usize].entries = entries;
            Ok(id)
        }
        let mut draft = Draft {
            root: 1,
            pages: Vec::new(),
        };
        let mut refs = BTreeMap::new();
        page(
            self,
            &root,
            &mut draft,
            &mut refs,
            &mut DraftContentSize::default(),
            1,
        )?;
        draft.validate()?;
        post.revision = post
            .revision
            .checked_add(1)
            .context("Draft revision exhausted")?;
        post.title = draft.pages[0].title.clone();
        post.draft = draft;
        if post
            .record
            .as_ref()
            .is_none_or(|r| r.sequence != self.record.sequence)
        {
            post.published_sequence = None;
        }
        if self.synchronization {
            post.synchronization.adopted_from = if self.discard {
                None
            } else {
                Some(post.synchronization.adopted_from.unwrap_or(self.revision))
            };
            post.synchronization.baseline = Some(post.draft.fingerprint());
            post.synchronization.target = None;
            post.synchronization.externally_adopted = true;
            post.published_sequence = Some(self.record.sequence);
        }
        post.record = Some(self.record.clone());
        post.signed_revision = post.revision;
        post.published_revision = post.revision;
        post.pages = refs.clone();
        for page in refs.values() {
            if !post.history.contains(&page.hash) {
                post.history.push(page.hash.clone());
            }
        }
        post.published = Some(Published { root, pages: refs });
        post.state = if self.synchronization {
            "Published"
        } else {
            "Restored; publishing disabled"
        }
        .into();
        post.error.clear();
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::publishing::Owned;
    use feedtorrent_bep::bep44::Bep44Signer;
    use feedtorrent_posts::publishing::{StreamData, MAX_DRAFT_BYTES};
    use std::io::Cursor;

    type Fixture = (Library, String, Vec<Package>, BTreeMap<String, Vec<u8>>);

    fn fixture() -> Fixture {
        fixture_with_torrents(&[], [0, 0])
    }

    fn fixture_with_torrents(torrent: &[u8], counts: [usize; 2]) -> Fixture {
        let signer = Bep44Signer::from_seed(&[47; 32]);
        let key =
            feedtorrent_bep::bep44::MutableKey::new(signer.public_key(), vec![0, 255]).unwrap();
        let mut draft = Draft::new("Recovered root".into());
        draft.pages[0].body = "# Exact body".into();
        draft.pages[0].entries.push(Entry::Page { page: 2 });
        let bytes = vec![37; 65539];
        draft.pages[0].entries.push(Entry::Files {
            name: "payload.bin".into(),
            files: vec![SourceFile {
                path: vec!["payload.bin".into()],
                source: "payload".into(),
                length: bytes.len() as u64,
                modified: "fixture".into(),
            }],
            linked: false,
            copy: true,
        });
        draft.pages.push(Page {
            id: 2,
            title: "Nested".into(),
            body: "Nested body".into(),
            entries: Vec::new(),
        });
        for (page, count) in draft.pages.iter_mut().zip(counts) {
            for index in 0..count {
                let name = format!("{}-{index}.torrent", page.id);
                page.entries.push(Entry::Files {
                    name: name.clone(),
                    files: vec![SourceFile {
                        path: vec![name],
                        source: "torrent".into(),
                        length: torrent.len() as u64,
                        modified: "fixture".into(),
                    }],
                    linked: false,
                    copy: true,
                });
            }
        }
        let payload = |file: &SourceFile| {
            if file.source == "torrent" {
                torrent
            } else {
                bytes.as_slice()
            }
        };
        let built = draft
            .build_streaming(
                &key,
                &BTreeMap::new(),
                None,
                1796720000,
                &BTreeMap::new(),
                |file| Ok(Cursor::new(payload(file))),
            )
            .unwrap();
        let record = SignedRecord::from_record(
            TorrentPointer::sign(&signer, built.root, 9007199254740993, key.salt().to_vec())
                .unwrap()
                .record(),
        );
        let id = hex(&key.target());
        let mut library = Library::default();
        library.posts.insert(
            id.clone(),
            Owned {
                synchronization: Default::default(),
                id: id.clone(),
                magnet: bep46::format_magnet(&key),
                title: "Recovered root".into(),
                draft: Draft::new("Recovered root".into()),
                revision: 7,
                published_revision: 7,
                published_sequence: Some(record.sequence),
                published: None,
                changed_at_us: 0,
                signed_revision: 7,
                pages: BTreeMap::new(),
                record: Some(record),
                history: Vec::new(),
                active: false,
                state: "Restored; publishing disabled".into(),
                error: String::new(),
                pending: None,
            },
        );
        let mut sources = BTreeMap::new();
        let packages = built
            .catalogs
            .into_iter()
            .map(|catalog| {
                let hash = hex(&Feed::from_metainfo(&catalog.metainfo).unwrap().infohash());
                let files = catalog
                    .files
                    .into_iter()
                    .enumerate()
                    .map(|(index, file)| {
                        let data = match file.data {
                            StreamData::Bytes(data) => data,
                            StreamData::File { file, .. } => payload(&file).to_vec(),
                        };
                        let source = format!("sources/{hash}-{index}");
                        let length = data.len() as u64;
                        sources.insert(source.clone(), data);
                        SourceFile {
                            path: file.path,
                            source,
                            length,
                            modified: "fixture".into(),
                        }
                    })
                    .collect();
                Package {
                    metainfo: catalog.metainfo,
                    files,
                }
            })
            .collect();
        (library, id, packages, sources)
    }
    #[test]
    fn synchronization_commits_complete_versions_and_keeps_late_edits() {
        let (mut library, id, packages, sources) = fixture();
        library.vault = Some(
            feedtorrent_keys::Vault::create_with_entropy(
                &feedtorrent_keys::Password("synchronization fixture".into()),
                [47; 32],
                [19; 28],
            )
            .unwrap(),
        );
        let post = library.posts.get_mut(&id).unwrap();
        let incoming = post.record.clone().unwrap();
        let magnet = post.magnet.clone();
        let key = bep46::parse_magnet(&magnet).unwrap();
        let signer = Bep44Signer::from_seed(&[47; 32]);
        let old = SignedRecord::from_record(
            TorrentPointer::sign(
                &signer,
                [11; 20],
                incoming.sequence - 1,
                key.salt().to_vec(),
            )
            .unwrap()
            .record(),
        );
        post.published_sequence = Some(old.sequence);
        post.record = Some(old.clone());
        post.published = Some(Published {
            root: hex(&[11; 20]),
            pages: BTreeMap::from([(
                1,
                PageRef {
                    hash: hex(&[11; 20]),
                    fingerprint: String::new(),
                },
            )]),
        });
        post.draft.pages[0].body = "Previously published".into();
        post.state = "Error".into();
        post.error = "External revision differs; publication blocked".into();
        let baseline = post.draft.clone();
        let base_revision = post.revision;

        assert!(crate::synchronization::observe(&mut library, &id, incoming.clone()).unwrap());
        assert!(!crate::synchronization::observe(&mut library, &id, old.clone()).unwrap());
        assert!(library.recoveries[&id].automatic());
        assert_eq!(
            library.posts[&id].draft.pages[0].body,
            "Previously published"
        );
        let mut job = library.recoveries[&id].clone();
        job.begin(&magnet, None).unwrap();
        let root = job.root(&magnet).unwrap();
        assert!(!job.finish(&mut library, &id).unwrap());
        let mut packages = packages;
        packages.sort_by_key(|pkg| {
            hex(&Feed::from_metainfo(&pkg.metainfo).unwrap().infohash()) != root
        });
        for package in packages {
            job.catalog(&magnet, package, |file| {
                Ok(Cursor::new(&sources[&file.source]))
            })
            .unwrap();
        }
        let mut job: Job = serde_json::from_slice(&serde_json::to_vec(&job).unwrap()).unwrap();
        let mut dirty = library.clone();
        let mut local = baseline.clone();
        local.pages[0].body = "Not published".into();
        let save = |state: &Library, revision, draft| {
            crate::publishing::command(
                state,
                crate::publishing::Command::SaveDraft {
                    id: id.clone(),
                    revision,
                    draft,
                },
                Default::default(),
                0,
                [0; 64],
            )
            .unwrap()
            .library
        };
        dirty = save(&dirty, base_revision, local.clone());
        assert!(!dirty.recoveries.contains_key(&id));
        assert!(job.finish(&mut dirty, &id).is_err());
        let revision = dirty.posts[&id].revision;
        let reverted = save(&dirty, revision, baseline);
        assert!(reverted.recoveries[&id].automatic());
        assert!(crate::synchronization::request(
            &mut dirty,
            &id,
            revision,
            &old.sequence.to_string(),
            true
        )
        .is_err());
        crate::synchronization::request(
            &mut dirty,
            &id,
            revision,
            &incoming.sequence.to_string(),
            true,
        )
        .unwrap();
        let mut discard = dirty.recoveries[&id].clone();
        assert!(discard.explicit);
        assert!(!discard.finish(&mut dirty, &id).unwrap());
        assert_eq!(dirty.posts[&id].draft, local);
        discard.wanted.clone_from(&job.wanted);
        discard.catalogs.clone_from(&job.catalogs);
        assert!(discard.finish(&mut dirty, &id).unwrap());

        assert!(job.finish(&mut library, &id).unwrap());
        library.recoveries.remove(&id);
        assert_eq!(
            library.posts[&id].published_sequence,
            Some(incoming.sequence)
        );
        assert_eq!(library.posts[&id].draft.pages[1].body, "Nested body");
        assert!(library.posts[&id].error.is_empty());
        assert!(library.local_records.is_empty());
        assert!(!library.posts[&id].active);
        let late = save(&library, base_revision, local.clone());
        assert_eq!(late.posts[&id].draft, local);
        assert!(
            crate::publishing::view(&late, String::new()).posts[0]
                .synchronization
                .as_ref()
                .unwrap()
                .conflict
        );

        let new = SignedRecord::from_record(
            TorrentPointer::sign(
                &signer,
                [12; 20],
                incoming.sequence + 1,
                key.salt().to_vec(),
            )
            .unwrap()
            .record(),
        );
        let mut late = late;
        assert!(crate::synchronization::observe(&mut late, &id, new).unwrap());
        assert!(!late.recoveries.contains_key(&id));
        job.revision = late.posts[&id].revision;
        assert!(job.finish(&mut late, &id).is_err());
    }

    #[test]
    fn keys_only_recovery_is_verified_atomic_and_resumes_with_nested_pages() {
        let (mut library, id, mut packages, sources) = fixture();
        let magnet = library.posts[&id].magnet.clone();
        let mut jobs = BTreeMap::new();
        discover(&library, &mut jobs);
        let mut job = jobs.remove(&id).unwrap();
        job.begin(&magnet, None).unwrap();
        let root = job.root(&magnet).unwrap();
        let metainfo: BTreeMap<_, _> = packages
            .iter()
            .map(|p| {
                (
                    hex(&Feed::from_metainfo(&p.metainfo).unwrap().infohash()),
                    p.metainfo.clone(),
                )
            })
            .collect();
        let index = packages
            .iter()
            .position(|p| hex(&Feed::from_metainfo(&p.metainfo).unwrap().infohash()) == root)
            .unwrap();
        job.catalog(&magnet, packages.remove(index), |f| {
            Ok(Cursor::new(&sources[&f.source]))
        })
        .unwrap();
        assert!(!job.finish(&mut library, &id).unwrap());
        assert_eq!(
            library.posts[&id].draft,
            Draft::new("Recovered root".into())
        );
        let mut job: Job = serde_json::from_slice(&serde_json::to_vec(&job).unwrap()).unwrap();
        for package in packages {
            job.catalog(&magnet, package, |f| Ok(Cursor::new(&sources[&f.source])))
                .unwrap();
        }
        assert!(job.finish(&mut library, &id).unwrap());
        let post = &library.posts[&id];
        assert_eq!(post.draft.pages[0].body, "# Exact body");
        assert_eq!(post.draft.pages[1].body, "Nested body");
        assert_eq!(post.revision, 8);
        assert_eq!(post.published_sequence, Some(9007199254740993));
        assert!(!post.active);
        assert!(post.pending.is_none());
        assert_eq!(post.published.as_ref().unwrap().root, root);
        assert!(post.draft.pages[0].entries.iter().any(|e| matches!(e, Entry::Files { files, .. } if sources[&files[0].source] == vec![37;65539])));
        let previous = post
            .pages
            .iter()
            .map(|(id, p)| {
                (
                    *id,
                    feedtorrent_posts::publishing::Previous {
                        fingerprint: p.fingerprint.clone(),
                        metainfo: metainfo[&p.hash].clone(),
                        dates: None,
                    },
                )
            })
            .collect();
        let rebuilt = post
            .draft
            .build_streaming(
                &bep46::parse_magnet(&magnet).unwrap(),
                &previous,
                Some(Feed::from_metainfo(&metainfo[&root]).unwrap().infohash()),
                1796800000,
                &BTreeMap::new(),
                |f| Ok(Cursor::new(&sources[&f.source])),
            )
            .unwrap();
        assert_eq!(
            hex(&rebuilt.root),
            root,
            "unchanged restored content must reuse its original catalogs"
        );
        let mut jobs = BTreeMap::new();
        discover(&library, &mut jobs);
        assert!(jobs.is_empty());
    }
    fn large_torrent() -> Vec<u8> {
        let comment = 2 * 1024 * 1024;
        let mut data = format!("d7:comment{comment}:").into_bytes();
        data.resize(data.len() + comment, b'x');
        data.extend_from_slice(b"4:infod6:lengthi1e4:name1:x12:piece lengthi16384e6:pieces20:");
        data.extend_from_slice(&[0; 20]);
        data.extend_from_slice(b"ee");
        assert!(matches!(
            bep49::inspect_item(&data),
            bep49::ItemContent::Torrent(_)
        ));
        data
    }

    #[test]
    fn recovery_restores_torrents_when_checkpoint_json_exceeds_draft_limit() {
        let torrent = large_torrent();
        let (mut library, id, mut packages, sources) = fixture_with_torrents(&torrent, [5, 1]);
        let magnet = library.posts[&id].magnet.clone();
        let mut jobs = BTreeMap::new();
        discover(&library, &mut jobs);
        let mut job = jobs.remove(&id).unwrap();
        job.begin(&magnet, None).unwrap();

        // The streaming builder emits the root after its child.
        let root = packages.pop().unwrap();
        assert_eq!(
            job.root(&magnet).unwrap(),
            hex(&Feed::from_metainfo(&root.metainfo).unwrap().infohash())
        );
        job.catalog(&magnet, root, |f| Ok(Cursor::new(&sources[&f.source])))
            .unwrap();
        assert!(!job.finish(&mut library, &id).unwrap());
        let mut state = crate::application::State::web();
        state.library.recoveries.insert(id.clone(), job.clone());
        let recovering = state.sources();
        assert_eq!(recovering.len(), 6);
        assert!(recovering.iter().all(|source| sources.contains_key(source)));
        state.library.recoveries.clear();
        let checkpoint = serde_json::to_vec(&job).unwrap();
        assert!(checkpoint.len() > MAX_DRAFT_BYTES);
        let mut job: Job = serde_json::from_slice(&checkpoint).unwrap();
        drop(checkpoint);

        job.catalog(&magnet, packages.pop().unwrap(), |f| {
            Ok(Cursor::new(&sources[&f.source]))
        })
        .unwrap();
        assert!(job.finish(&mut library, &id).unwrap());
        state.library = library.clone();
        let restored = state.sources();
        assert!(recovering.is_subset(&restored));
        assert_eq!(restored.len(), 7);
        let draft = &library.posts[&id].draft;
        assert_eq!(draft.pages.len(), 2);
        assert_eq!(draft.pages[0].body, "# Exact body");
        assert_eq!(draft.pages[1].body, "Nested body");
        assert!(matches!(draft.pages[0].entries[0], Entry::Page { page: 2 }));
        assert!(draft.pages[0].entries.iter().any(|entry| matches!(entry,
            Entry::Files { files, .. } if sources[&files[0].source] == vec![37; 65539]
        )));
        for (page, count) in draft.pages.iter().zip([5, 1]) {
            let restored = page
                .entries
                .iter()
                .filter_map(|entry| match entry {
                    Entry::Torrent {
                        name,
                        data,
                        original,
                    } => Some((name, data, original)),
                    _ => None,
                })
                .collect::<Vec<_>>();
            assert_eq!(restored.len(), count);
            for (index, (name, data, original)) in restored.into_iter().enumerate() {
                assert_eq!(*name, format!("{}-{index}.torrent", page.id));
                assert!(data == &torrent, "restored metainfo differs");
                let source = original.as_ref().unwrap();
                assert!(
                    sources[&source.source] == torrent,
                    "original metainfo differs"
                );
                assert_eq!(source.path, std::slice::from_ref(name));
            }
        }
    }

    #[test]
    fn recovery_rejects_combined_binary_content_over_draft_limit() {
        let torrent = large_torrent();
        let (mut library, id, mut packages, sources) = fixture_with_torrents(&torrent, [9, 8]);
        let magnet = library.posts[&id].magnet.clone();
        let mut jobs = BTreeMap::new();
        discover(&library, &mut jobs);
        let mut job = jobs.remove(&id).unwrap();
        job.begin(&magnet, None).unwrap();

        job.catalog(&magnet, packages.pop().unwrap(), |f| {
            Ok(Cursor::new(&sources[&f.source]))
        })
        .unwrap();
        let wanted = job.wanted.clone();
        let error = job
            .catalog(&magnet, packages.pop().unwrap(), |f| {
                Ok(Cursor::new(&sources[&f.source]))
            })
            .unwrap_err();
        assert_eq!(error.to_string(), "Draft content exceeds 32 MiB");
        assert_eq!(job.wanted, wanted);
        assert_eq!(job.catalogs.len(), 1);
        assert!(!job.finish(&mut library, &id).unwrap());
        assert_eq!(
            library.posts[&id].draft,
            Draft::new("Recovered root".into())
        );
    }

    #[test]
    fn recovery_never_replaces_local_edits_or_accepts_unverified_catalogs() {
        let (mut library, id, mut packages, mut sources) = fixture();
        let magnet = library.posts[&id].magnet.clone();
        let mut jobs = BTreeMap::new();
        library.posts.get_mut(&id).unwrap().draft.pages[0].body = "Local edit".into();
        discover(&library, &mut jobs);
        assert!(jobs.is_empty());
        library.posts.get_mut(&id).unwrap().draft.pages[0]
            .body
            .clear();
        discover(&library, &mut jobs);
        let mut job = jobs.remove(&id).unwrap();
        job.begin(&magnet, None).unwrap();
        let root = job.root(&magnet).unwrap();
        let index = packages
            .iter()
            .position(|p| hex(&Feed::from_metainfo(&p.metainfo).unwrap().infohash()) == root)
            .unwrap();
        let package = packages.remove(index);
        let source = package
            .files
            .iter()
            .find(|f| f.path == ["payload.bin"])
            .unwrap()
            .source
            .clone();
        sources.get_mut(&source).unwrap()[0] ^= 1;
        assert!(job
            .catalog(&magnet, package, |f| Ok(Cursor::new(&sources[&f.source])))
            .is_err());
        assert!(job
            .catalog(&magnet, packages.remove(0), |f| Ok(Cursor::new(
                &sources[&f.source]
            )))
            .is_err());
        assert_eq!(library.posts[&id].revision, 7);
        job.catalogs.insert(
            root.clone(),
            Catalog {
                fingerprint: String::new(),
                title: "Recovered root".into(),
                body: "Verified body".into(),
                entries: Vec::new(),
            },
        );
        library.posts.get_mut(&id).unwrap().revision += 1;
        assert!(job.finish(&mut library, &id).is_err());
    }
    #[test]
    fn recovery_rejects_equivocation_and_foreign_signatures_without_rollback() {
        let (library, id, _, _) = fixture();
        let mut jobs = BTreeMap::new();
        discover(&library, &mut jobs);
        let mut job = jobs.remove(&id).unwrap();
        let magnet = &library.posts[&id].magnet;
        let key = bep46::parse_magnet(magnet).unwrap();
        let signer = Bep44Signer::from_seed(&[47; 32]);
        let signed = |signer: &Bep44Signer, sequence| {
            SignedRecord::from_record(
                TorrentPointer::sign(signer, [3; 20], sequence, key.salt().to_vec())
                    .unwrap()
                    .record(),
            )
        };
        assert!(job
            .begin(magnet, Some(signed(&signer, 9007199254740993)))
            .is_err());
        assert!(job
            .begin(
                magnet,
                Some(signed(&Bep44Signer::from_seed(&[5; 32]), 9007199254740994))
            )
            .is_err());
        job.begin(magnet, Some(signed(&signer, 0))).unwrap();
        assert_eq!(job.record.sequence, 9007199254740993);
        job.begin(magnet, Some(signed(&signer, 9007199254740994)))
            .unwrap();
        assert_eq!(job.root(magnet).unwrap(), "03".repeat(20));
    }
}
