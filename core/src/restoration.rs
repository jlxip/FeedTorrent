use crate::publishing::{Library, PageRef, Published};
use anyhow::{bail, Context, Result};
use feedtorrent_bep::{
    bep44::select_mutable,
    bep46::{self, TorrentPointer},
    bep49::{self, EntryKind, Feed},
};
use feedtorrent_posts::{
    hex,
    publishing::{Draft, Entry, Page, SourceFile},
    SignedRecord,
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, io::Read};

#[derive(Clone, Serialize, Deserialize)]
pub struct Job {
    #[serde(default)]
    pub operation: u64,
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
        self.error.clear();
        self.retry_at = 0;
        Ok(())
    }
    pub fn catalog<R: Read>(
        &mut self,
        magnet: &str,
        package: Package,
        mut open: impl FnMut(&SourceFile) -> std::io::Result<R>,
    ) -> Result<()> {
        if package.metainfo.len() > 8 * 1024 * 1024 {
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
        let mut catalog = Catalog {
            fingerprint,
            title: feed.name().into(),
            body: String::new(),
            entries: Vec::new(),
        };
        for entry in feed.entries() {
            if entry.kind() == EntryKind::Padding {
                continue;
            }
            let source = file(entry.path())?;
            if entry.path() == ["metadata", "dates.json"] {
                continue;
            }
            if entry.path() == ["metadata", "body.md"] {
                if source.length > feedtorrent_posts::publishing::MAX_BODY as u64 {
                    bail!("Restored body exceeds 1 MiB");
                }
                open(source)?.read_to_string(&mut catalog.body)?;
            } else if source.length <= 8 * 1024 * 1024
                && entry
                    .path()
                    .last()
                    .is_some_and(|p| p.to_ascii_lowercase().ends_with(".torrent"))
            {
                let mut bytes = Vec::new();
                open(source)?.read_to_end(&mut bytes)?;
                if let Ok(child) = Feed::from_metainfo(&bytes) {
                    // Catalogs with another post identity remain ordinary links.
                    if child.fields().source.is_none() {
                        let hash = hex(&child.infohash());
                        self.wanted.entry(hash.clone()).or_insert(Some(bytes));
                        catalog.entries.push(Item::Page { hash });
                        continue;
                    }
                }
                if matches!(bep49::inspect_item(&bytes), bep49::ItemContent::Torrent(_)) {
                    catalog.entries.push(Item::Entry(Entry::Torrent {
                        name: entry.path().last().unwrap().clone(),
                        data: bytes,
                        original: Some(source.clone()),
                    }));
                } else {
                    catalog.entries.push(Item::Entry(Entry::Files {
                        name: entry.path()[0].clone(),
                        files: vec![source.clone()],
                        linked: false,
                        copy: true,
                    }));
                }
            } else {
                catalog.entries.push(Item::Entry(Entry::Files {
                    name: entry.path()[0].clone(),
                    files: vec![source.clone()],
                    linked: false,
                    copy: true,
                }));
            }
        }
        if self.wanted.len() > 256 {
            bail!("Restored post exceeds 256 pages");
        }
        self.catalogs.insert(hash, catalog);
        if serde_json::to_vec(self)?.len() > 32 * 1024 * 1024 {
            bail!("Restored post metadata exceeds 32 MiB");
        }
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
        if post.revision != self.revision
            || post.pending.is_some()
            || post.active
            || post.draft != Draft::new(post.title.clone())
        {
            bail!("Post changed during recovery");
        }
        let root = self.root(&post.magnet)?;
        fn page(
            job: &Job,
            hash: &str,
            draft: &mut Draft,
            refs: &mut BTreeMap<u64, PageRef>,
            depth: usize,
        ) -> Result<u64> {
            if depth > 64 || draft.pages.len() >= 256 {
                bail!("Restored page nesting exceeds limits");
            }
            let p = job.catalogs.get(hash).context("Restored page missing")?;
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
                        page: page(job, hash, draft, refs, depth + 1)?,
                    },
                    Item::Entry(entry) => entry.clone(),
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
        page(self, &root, &mut draft, &mut refs, 1)?;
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
        post.record = Some(self.record.clone());
        post.signed_revision = post.revision;
        post.published_revision = post.revision;
        post.pages = refs.clone();
        post.published = Some(Published { root, pages: refs });
        post.state = "Restored; publishing disabled".into();
        post.error.clear();
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::publishing::Owned;
    use feedtorrent_bep::bep44::Bep44Signer;
    use feedtorrent_posts::publishing::StreamData;
    use std::io::Cursor;

    fn fixture() -> (Library, String, Vec<Package>, BTreeMap<String, Vec<u8>>) {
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
        let built = draft
            .build_streaming(
                &key,
                &BTreeMap::new(),
                None,
                1796720000,
                &BTreeMap::new(),
                |_| Ok(Cursor::new(&bytes)),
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
                            StreamData::File { .. } => bytes.clone(),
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
