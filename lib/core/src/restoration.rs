use crate::publishing::{Library, PageRef, Published};
use anyhow::{bail, Context, Result};
use feedtorrent_bep::{
    bep44::{select_mutable, ValidationError},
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
    // A verified lookup can seed the reader after restoration. A signature
    // present only in a backup could belong to a canceled publication.
    // Older checkpoints omitted the distinction between the two.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) observed: Option<bool>,
    // Retain the verified value so another reply at that sequence can
    // prove a fork. The post owns the durable observation.
    #[serde(skip)]
    unsupported: Option<SignedRecord>,
    #[serde(skip)]
    blocked_through: Option<i64>,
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
// Shared by the native prefilter and the authoritative comparison on
// the current library. It is not a published record or a reader seed.
#[derive(Clone, Debug)]
pub struct Reference {
    record: SignedRecord,
    observed: bool,
    blocked_through: Option<i64>,
}

impl Reference {
    pub fn needs_observation(&self, incoming: &SignedRecord) -> bool {
        self.blocked_through
            .is_none_or(|seq| incoming.sequence > seq)
            && (incoming.sequence > self.record.sequence
                || incoming.sequence == self.record.sequence
                    && (incoming.value != self.record.value || !self.observed))
    }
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
                    observed: Some(false),
                    unsupported: p.synchronization.unreadable.clone(),
                    blocked_through: p.synchronization.blocked_through(),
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
            observed: Some(true),
            unsupported: None,
            blocked_through: None,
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

    pub fn record_failure(&mut self, error: String, now: u64) {
        self.error = error;
        self.phase = "Post recovery failed".into();
        self.schedule_retry(now);
    }

    pub fn schedule_retry(&mut self, now: u64) {
        let delay = if self.waiting() { 1_000 } else { 30_000 };
        self.retry_at = now.saturating_add(delay);
    }

    pub fn next_catalog(&self) -> Option<(&str, Option<&[u8]>)> {
        self.wanted
            .iter()
            .find(|(hash, _)| !self.catalogs.contains_key(*hash))
            .map(|(hash, data)| (hash.as_str(), data.as_deref()))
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
    pub(crate) fn reference(&self, post: &crate::publishing::Owned) -> Reference {
        Reference {
            record: self.record.clone(),
            observed: self.observed == Some(true)
                || post.published_sequence == Some(self.record.sequence),
            blocked_through: post.synchronization.blocked_through(),
        }
    }

    pub(crate) fn restore_observations(&mut self, post: &crate::publishing::Owned) {
        self.blocked_through = post.synchronization.blocked_through();
        self.unsupported = post.synchronization.unreadable.clone();
    }

    pub(crate) fn restart(&mut self, operation: u64, post: &crate::publishing::Owned) {
        self.operation = operation;
        self.restore_observations(post);
        self.error.clear();
        self.retry_at = 0;
        self.phase = "Resolving post…".into();
    }

    pub(crate) fn select_catalog(&mut self, record: SignedRecord, observed: Option<bool>) {
        self.observed = observed;
        self.unsupported = None;
        self.blocked_through = None;
        if record.sequence != self.record.sequence || record.value != self.record.value {
            self.wanted.clear();
            self.catalogs.clear();
            self.record = record;
        }
    }

    pub fn begin(&mut self, magnet: &str, remote: Option<SignedRecord>) -> Result<()> {
        if let Some(other) = self.begin_lookup(magnet, remote)? {
            if other.sequence == self.record.sequence {
                bail!(ValidationError::Conflict);
            }
            // A dispute about a newer unsupported value leaves the
            // original catalog available to a standalone recovery.
            self.begin_lookup(magnet, None)?;
        }
        Ok(())
    }

    /// A competing signed value must go back to the owner of the
    /// checkpoint. A transient download error would lose it on retry.
    pub fn begin_lookup(
        &mut self,
        magnet: &str,
        remote: Option<SignedRecord>,
    ) -> Result<Option<SignedRecord>> {
        let key = bep46::parse_magnet(magnet)?;
        if let (Some(unsupported), Some(incoming)) = (&self.unsupported, &remote) {
            if crate::synchronization::conflicts(unsupported, incoming)
                || (self.observed == Some(true)
                    && crate::synchronization::conflicts(&self.record, incoming))
            {
                incoming.verify(&key)?;
                return Ok(remote);
            }
        }
        if let Some(remote) = remote.filter(|r| {
            r.sequence >= self.record.sequence
                && self.blocked_through.is_none_or(|seq| r.sequence > seq)
        }) {
            let selected =
                match select_mutable(Some(&self.record.verify(&key)?), remote.verify(&key)?) {
                    Err(ValidationError::Conflict) => return Ok(Some(remote)),
                    next => next?,
                };
            if bep46::decode_payload(selected.value()).is_err() {
                self.blocked_through = Some(remote.sequence);
                self.unsupported = Some(remote);
            } else {
                self.select_catalog(remote, Some(true));
            }
        }
        if self.blocked_through == Some(self.record.sequence) {
            bail!(ValidationError::Conflict);
        }
        let root = self.root(magnet)?;
        self.wanted.entry(root).or_insert(None);
        self.phase = "Downloading post…".into();
        if !self.automatic() {
            self.error.clear();
        }
        self.retry_at = 0;
        Ok(None)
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
        let post = library.posts.get_mut(id).context("Own post not found")?;
        if !self.can_finish(post)
            || library
                .recoveries
                .get(id)
                .is_some_and(|job| job.operation != self.operation)
        {
            bail!("Post changed during recovery");
        }
        if let Some(record) = self.unsupported.as_ref().filter(|record| {
            record.sequence > self.record.sequence
                && post
                    .synchronization
                    .blocked_through()
                    .is_none_or(|old| record.sequence > old)
        }) {
            let key = bep46::parse_magnet(&post.magnet)?;
            let verified = record.verify(&key)?;
            let error = bep46::decode_payload(verified.value())
                .err()
                .context("Expected a non-catalog record")?;
            crate::synchronization::unsupported(post, record.clone(), error);
        }
        if let Some(blocked) = post.synchronization.blocked_through() {
            if blocked == self.record.sequence {
                bail!(ValidationError::Conflict);
            }
            if self.record.sequence > blocked {
                post.synchronization.disputed = None;
                post.synchronization.unreadable = None;
                post.error.clear();
                post.state = "Restored; publishing disabled".into();
            }
        }
        if self.wanted.is_empty() || self.next_catalog().is_some() {
            return Ok(false);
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
        }
        // An older job could only advance beyond its initial reference
        // through a verified lookup. Otherwise a first PrepareEdit and
        // an old keys-only backup can be indistinguishable. Follow the
        // address without giving the reader a signature to announce.
        let observed = self.observed.unwrap_or_else(|| {
            post.record
                .as_ref()
                .is_some_and(|r| r.sequence < self.record.sequence)
        });
        if self.synchronization || observed {
            post.synchronization.awaiting_observation = false;
            post.synchronization.externally_adopted = true;
            post.published_sequence = Some(self.record.sequence);
        } else if self.observed.is_none()
            && self.revision == 1
            && post.signed_revision == 0
            && post.published_revision == 0
        {
            post.synchronization.awaiting_observation = true;
        }
        post.record = Some(self.record.clone());
        post.signed_revision = post.revision;
        post.pages = refs.clone();
        for page in refs.values() {
            if !post.history.contains(&page.hash) {
                post.history.push(page.hash.clone());
            }
        }
        // A keys-only backup can hold a canceled signature newer than
        // its published edition. Rebuilding the draft proves its contents,
        // but only the exact published sequence confirms this catalog.
        if post.published_sequence == Some(self.record.sequence) {
            post.published_revision = post.revision;
            post.published = Some(Published { root, pages: refs });
        }
        // An older readable catalog can finish while the author is still
        // blocked by a later, unsupported signed record.
        if post.synchronization.blocked_through().is_none() {
            post.state = if self.synchronization {
                "Published"
            } else {
                "Restored; publishing disabled"
            }
            .into();
            post.error.clear();
        }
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
    fn recovered_editor(legacy: bool, advanced: bool) -> (Library, String, SignedRecord) {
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
        library.posts.clear();
        library = crate::ownership::prepare(
            &library,
            magnet.clone(),
            "Restored".into(),
            Some(incoming.clone()),
        )
        .unwrap();
        let mut job = library.recoveries.remove(&id).unwrap();
        let incoming = if advanced {
            let key = bep46::parse_magnet(&magnet).unwrap();
            let root = TorrentPointer::from_record(&key, incoming.verify(&key).unwrap())
                .unwrap()
                .infohash();
            let next = SignedRecord::from_record(
                TorrentPointer::sign(
                    &Bep44Signer::from_seed(&[47; 32]),
                    root,
                    incoming.sequence + 1,
                    key.salt().to_vec(),
                )
                .unwrap()
                .record(),
            );
            job.begin(&magnet, Some(next.clone())).unwrap();
            next
        } else {
            incoming
        };
        library.recoveries.insert(id.clone(), job);
        let mut saved = serde_json::to_value(&library).unwrap();
        if legacy {
            saved["recoveries"][&id]
                .as_object_mut()
                .unwrap()
                .remove("observed")
                .unwrap();
        }
        let mut library: Library = serde_json::from_value(saved).unwrap();
        crate::publishing::recover(&mut library, 0).unwrap();
        crate::publishing::validate(&library).unwrap();
        let mut job = library.recoveries.remove(&id).unwrap();
        job.begin(&magnet, None).unwrap();
        let root = job.root(&magnet).unwrap();
        let mut packages = packages;
        packages
            .sort_by_key(|p| hex(&Feed::from_metainfo(&p.metainfo).unwrap().infohash()) != root);
        for package in packages {
            job.catalog(&magnet, package, |f| Ok(Cursor::new(&sources[&f.source])))
                .unwrap();
        }
        assert!(job.finish(&mut library, &id).unwrap());
        crate::publishing::validate(&library).unwrap();
        (library, id, incoming)
    }
    #[test]
    fn a_recovered_profile_seeds_the_reader_when_subsequent_lookups_are_empty() {
        for (legacy, advanced) in [(false, false), (true, true)] {
            let (library, id, incoming) = recovered_editor(legacy, advanced);
            let mut reader = feedtorrent_posts::PostManager::new();
            crate::ownership::synchronize(
                &crate::publishing::summary(&library, String::new()),
                &mut reader,
                0,
                0,
            )
            .unwrap();
            assert_eq!(
                reader.latest_record(&id).unwrap().map(|r| r.sequence),
                Some(incoming.sequence)
            );
        }
    }

    #[test]
    fn a_legacy_editor_resumes_following_without_announcing_an_ambiguous_signature() {
        let (library, id, incoming) = recovered_editor(true, false);
        let mut reader = feedtorrent_posts::PostManager::new();
        crate::ownership::synchronize(
            &crate::publishing::summary(&library, String::new()),
            &mut reader,
            0,
            0,
        )
        .unwrap();
        assert!(reader.followed(&id));
        assert!(reader.latest_record(&id).unwrap().is_none());
        assert!(crate::publishing::confirmed(&library.posts[&id]).is_none());
        assert_eq!(library.posts[&id].published_sequence, None);
        let mut reloaded: Library =
            serde_json::from_slice(&serde_json::to_vec(&library).unwrap()).unwrap();
        crate::publishing::recover(&mut reloaded, 0).unwrap();
        let mut bad = incoming.clone();
        bad.signature[0] ^= 1;
        assert!(crate::synchronization::observe(&mut reloaded, &id, bad).is_err());
        assert_eq!(reloaded.posts[&id].published_sequence, None);
        assert!(crate::synchronization::observe(&mut reloaded, &id, incoming.clone()).unwrap());
        assert_eq!(
            reloaded.posts[&id].published_sequence,
            Some(incoming.sequence)
        );
        assert!(crate::synchronization::clean(&reloaded.posts[&id]));
        assert!(reloaded.posts[&id].synchronization.externally_adopted);
        assert!(!crate::synchronization::observe(&mut reloaded, &id, incoming.clone()).unwrap());

        let key = bep46::parse_magnet(&library.posts[&id].magnet).unwrap();
        let newer = SignedRecord::from_record(
            TorrentPointer::sign(
                &Bep44Signer::from_seed(&[47; 32]),
                [42; 20],
                incoming.sequence + 1,
                key.salt().to_vec(),
            )
            .unwrap()
            .record(),
        );
        for edited in [false, true] {
            let mut state = library.clone();
            if edited {
                let post = state.posts.get_mut(&id).unwrap();
                post.draft.pages[0].body = "My edits".into();
                post.revision += 1;
            }
            assert!(crate::synchronization::observe(&mut state, &id, newer.clone()).unwrap());
            assert_eq!(state.recoveries.contains_key(&id), !edited);
            assert_eq!(state.posts[&id].published_sequence, None);
            assert_eq!(
                state.posts[&id]
                    .synchronization
                    .target
                    .as_ref()
                    .unwrap()
                    .sequence,
                newer.sequence
            );
            crate::publishing::validate(&state).unwrap();
        }
    }
    #[test]
    fn an_acknowledged_reactivation_finishes_a_legacy_edit() -> Result<()> {
        use crate::publishing::{command, finished, signed, validate, Command, Failure};
        let (library, id, original) = recovered_editor(true, false);
        let mut reader = feedtorrent_posts::PostManager::new();
        crate::ownership::synchronize(
            &crate::publishing::summary(&library, String::new()),
            &mut reader,
            0,
            0,
        )?;
        assert!(reader.followed(&id));
        let post = &library.posts[&id];
        let publish = Command::Publish {
            id: id.clone(),
            revision: post.revision,
            password: feedtorrent_keys::Password("wrong".into()),
        };
        let attempt = command(&library, publish, Default::default(), 1000, [0; 64])?.library;
        let operation = attempt.posts[&id].pending.as_ref().unwrap().id;
        let failure = Failure {
            message: "Incorrect password".into(),
            transient: false,
        };
        let failed = finished(
            &attempt,
            id.clone(),
            operation,
            Err(failure),
            false,
            1001,
            100,
        )?
        .library;
        validate(&failed)?;
        assert_eq!(failed.posts[&id].published_sequence, None);

        let retry = command(
            &failed,
            Command::SetActive {
                id: id.clone(),
                active: true,
            },
            Default::default(),
            2000,
            [0; 64],
        )?
        .library;
        let pending = retry.posts[&id].pending.as_ref().unwrap();
        let sending = signed(
            &retry,
            &id,
            pending.id,
            original.clone(),
            pending.pages.clone(),
            vec![],
        )?;
        assert_eq!(sending.posts[&id].published_sequence, None);
        let mut saved =
            finished(&sending, id.clone(), pending.id, Ok(1), false, 2001, 100)?.library;
        validate(&saved)?;
        crate::publishing::recover(&mut saved, 3000)?;
        let post = &saved.posts[&id];
        assert!(!post.synchronization.awaiting_observation);
        assert_eq!(post.published_sequence, Some(original.sequence));
        assert!(post.pending.is_none());
        crate::ownership::synchronize(
            &crate::publishing::summary(&saved, String::new()),
            &mut reader,
            1,
            1,
        )?;
        assert_eq!(
            reader.latest_record(&id)?.map(|r| r.sequence),
            Some(original.sequence)
        );
        assert_eq!(reader.news_unread(), 1);
        Ok(())
    }
    #[test]
    fn a_legacy_editor_can_export_a_keys_only_backup() -> Result<()> {
        let (library, id, _) = recovered_editor(true, false);
        let keys = crate::backup::export_library(&library, false)?;
        assert_eq!(keys.posts[&id].published_sequence, None);
        crate::publishing::validate(&keys)
    }
    #[test]
    fn a_legacy_editor_does_not_choose_a_branch_after_a_signed_fork() {
        let (mut library, id, original) = recovered_editor(true, false);
        let key = bep46::parse_magnet(&library.posts[&id].magnet).unwrap();
        let branch = SignedRecord::from_record(
            TorrentPointer::sign(
                &Bep44Signer::from_seed(&[47; 32]),
                [42; 20],
                original.sequence,
                key.salt().to_vec(),
            )
            .unwrap()
            .record(),
        );
        assert!(crate::synchronization::observe(&mut library, &id, branch).unwrap());
        crate::publishing::validate(&library).unwrap();
        let mut reloaded: Library =
            serde_json::from_slice(&serde_json::to_vec(&library).unwrap()).unwrap();
        crate::publishing::recover(&mut reloaded, 0).unwrap();
        assert!(!crate::synchronization::observe(&mut reloaded, &id, original.clone()).unwrap());
        let post = &reloaded.posts[&id];
        assert_eq!(post.published_sequence, None);
        assert_eq!(post.renewal_floor(), Some(original.sequence as u64 + 1));
    }

    #[test]
    fn a_legacy_editor_cannot_renew_older_records_while_waiting_for_a_reader() {
        let (library, id, original) = recovered_editor(true, false);
        assert_eq!(
            library.posts[&id].renewal_floor(),
            Some(original.sequence as u64)
        );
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

        // The last readable catalog can complete below a newer, unusable record.
        let mut blocked = library.clone();
        let update = signer
            .sign(
                feedtorrent_bep::bep44::BencodedValue::parse(b"3:bad").unwrap(),
                incoming.sequence + 1,
                key.salt().to_vec(),
            )
            .unwrap();
        assert!(crate::synchronization::observe(
            &mut blocked,
            &id,
            SignedRecord::from_record(&update)
        )
        .unwrap());
        let message = blocked.posts[&id].error.clone();
        assert!(job.finish(&mut blocked, &id).unwrap());
        blocked.recoveries.remove(&id);
        let view = crate::publishing::view(&blocked, String::new());
        assert_eq!(
            view.posts[0].published_sequence,
            Some(incoming.sequence.to_string())
        );
        assert!(!view.posts[0].active);
        assert_eq!(view.posts[0].state, "Error");
        assert!(!message.is_empty());
        assert_eq!(view.posts[0].error, message);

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
    fn a_keys_only_backup_cannot_confirm_a_canceled_signature() {
        for published in [None, Some(1)] {
            let (mut library, id, mut packages, sources) = fixture();
            let post = library.posts.get_mut(&id).unwrap();
            post.published_sequence = published;
            post.published_revision = if published.is_some() { 6 } else { 0 };
            let magnet = post.magnet.clone();
            let mut jobs = BTreeMap::new();
            discover(&library, &mut jobs);
            let mut job = jobs.remove(&id).unwrap();
            job.begin(&magnet, None).unwrap();
            let root = job.root(&magnet).unwrap();
            packages.sort_by_key(|p| {
                hex(&Feed::from_metainfo(&p.metainfo).unwrap().infohash()) != root
            });
            for package in packages {
                job.catalog(&magnet, package, |f| Ok(Cursor::new(&sources[&f.source])))
                    .unwrap();
            }
            assert!(job.finish(&mut library, &id).unwrap());
            let post = &library.posts[&id];
            assert_eq!(post.draft.pages[0].body, "# Exact body");
            assert_eq!(post.published_sequence, published);
            assert!(crate::publishing::confirmed(post).is_none());
            assert!(!crate::synchronization::clean(post));
            assert_eq!(
                post.published_revision,
                if published.is_some() { 6 } else { 0 }
            );
            assert!(!post.active);
            let key = bep46::parse_magnet(&magnet).unwrap();
            let signer = Bep44Signer::from_seed(&[47; 32]);
            let newer = SignedRecord::from_record(
                TorrentPointer::sign(
                    &signer,
                    [33; 20],
                    job.record.sequence + 1,
                    key.salt().to_vec(),
                )
                .unwrap()
                .record(),
            );
            let observed = crate::synchronization::observe(&mut library, &id, newer).unwrap();
            assert_eq!(observed, published.is_some());
            if observed {
                assert!(
                    crate::publishing::summary(&library, String::new()).posts[0]
                        .synchronization
                        .as_ref()
                        .unwrap()
                        .conflict
                );
            }
            assert!(!library.recoveries.contains_key(&id));
            assert_eq!(library.posts[&id].draft.pages[0].body, "# Exact body");
        }
    }
    fn restoring_keys() -> Result<Fixture> {
        restoring_signature(true)
    }

    fn restoring_signature(published: bool) -> Result<Fixture> {
        use crate::backup::{archive, import_keys, keys_manifest};
        let (mut original, id, packages, sources) = fixture();
        if !published {
            let post = original.posts.get_mut(&id).unwrap();
            post.published_sequence = None;
            post.published_revision = 0;
        }
        let password = feedtorrent_keys::Password("restoration fixture".into());
        original.vault = Some(feedtorrent_keys::Vault::create_with_entropy(
            &password, [47; 32], [19; 28],
        )?);
        let header = archive::keys_header(&archive::export_keys(&original)?)?;
        let mut library = import_keys(&Library::default(), keys_manifest(&header)?, &password)?;
        let mut jobs = BTreeMap::new();
        discover(&library, &mut jobs);
        library.recoveries = jobs;
        assign_operations(&mut library)?;
        crate::publishing::validate(&library)?;
        Ok((library, id, packages, sources))
    }

    fn edition(post: &Owned, offset: i64, root: Option<[u8; 20]>) -> Result<SignedRecord> {
        let key = bep46::parse_magnet(&post.magnet)?;
        let record = post.record.as_ref().unwrap();
        let original = TorrentPointer::from_record(&key, record.verify(&key)?)?;
        Ok(SignedRecord::from_record(
            TorrentPointer::sign(
                &Bep44Signer::from_seed(&[47; 32]),
                root.unwrap_or_else(|| original.infohash()),
                record.sequence + offset,
                key.salt().to_vec(),
            )?
            .record(),
        ))
    }

    #[test]
    fn restoring_keys_follows_a_newer_subscription_before_lookup() -> Result<()> {
        use crate::{publishing, synchronization::observe};
        let (mut library, id, mut packages, sources) = restoring_keys()?;
        let mut stale = library.recoveries[&id].clone();
        let first = stale.operation;
        let magnet = library.posts[&id].magnet.clone();
        let old = library.posts[&id].published_sequence;
        let next = edition(&library.posts[&id], 1, None)?;
        assert!(observe(&mut library, &id, next.clone())?);
        // The original worker may even have finished the entire catalog
        // before receiving its cancellation.
        stale.begin(&magnet, None)?;
        let root = stale.root(&magnet)?;
        packages
            .sort_by_key(|p| hex(&Feed::from_metainfo(&p.metainfo).unwrap().infohash()) != root);
        for package in &packages {
            stale.catalog(
                &magnet,
                Package {
                    metainfo: package.metainfo.clone(),
                    files: package.files.clone(),
                },
                |f| Ok(Cursor::new(&sources[&f.source])),
            )?;
        }
        assert!(stale.finish(&mut library, &id).is_err());
        let view = publishing::summary(&library, String::new());
        assert!(view.posts[0].restoration.is_some());
        assert!(view.posts[0].synchronization.is_none());
        assert_eq!(library.posts[&id].published_sequence, old);
        assert!(publishing::confirmed(&library.posts[&id]).is_none());
        assert!(!observe(&mut library, &id, next.clone())?);
        assert_eq!(
            view.recovery_operations[&id],
            library.recoveries[&id].operation
        );
        publishing::validate(&library)?;
        let mut library: Library = serde_json::from_slice(&serde_json::to_vec(&library)?)?;
        publishing::recover(&mut library, 0)?;
        let mut job = library.recoveries.remove(&id).unwrap();
        assert_ne!(job.operation, first);
        assert!(!job.is_synchronization());
        assert_eq!(job.record.sequence, next.sequence);
        job.begin(&magnet, None)?;
        assert_eq!(job.root(&magnet)?, root);
        for package in packages {
            job.catalog(&magnet, package, |f| Ok(Cursor::new(&sources[&f.source])))?;
        }
        assert!(job.finish(&mut library, &id)?);
        let post = &library.posts[&id];
        assert_eq!(post.draft.pages[1].body, "Nested body");
        assert_eq!(post.published_sequence, Some(next.sequence));
        assert_eq!(publishing::confirmed(post).unwrap().root, root);
        publishing::validate(&library)
    }

    #[test]
    fn restoring_keys_keeps_the_highest_lookup_while_downloading() -> Result<()> {
        use crate::{publishing, synchronization::observe};
        let (mut library, id, _, _) = restoring_keys()?;
        let post = &library.posts[&id];
        let earlier = edition(post, 1, Some([21; 20]))?;
        let latest = edition(post, 2, Some([22; 20]))?;
        let job = library.recoveries.get_mut(&id).unwrap();
        job.begin(&post.magnet, Some(latest.clone()))?;
        let before = serde_json::to_vec(&library)?;
        assert!(!observe(&mut library, &id, earlier)?);
        assert!(!observe(&mut library, &id, latest.clone())?);
        assert_eq!(serde_json::to_vec(&library)?, before);
        let view = publishing::summary(&library, String::new());
        assert_eq!(view.renewal_floor[&id], latest.sequence as u64);
        publishing::validate(&library)
    }

    #[test]
    fn restoring_keys_does_not_confirm_either_side_of_a_fork() -> Result<()> {
        use crate::{publishing, synchronization::observe};
        let (mut library, id, _, _) = restoring_keys()?;
        let post = &library.posts[&id];
        let magnet = post.magnet.clone();
        let left = edition(post, 2, Some([21; 20]))?;
        let right = edition(post, 2, Some([22; 20]))?;
        let later = edition(post, 3, None)?;
        let job = library.recoveries.get_mut(&id).unwrap();
        job.begin(&magnet, Some(left.clone()))?;
        let first = job.operation;
        let mut invalid = right.clone();
        invalid.salt.push(0);
        assert!(observe(&mut library, &id, invalid).is_err());
        assert_eq!(library.recoveries[&id].operation, first);
        assert!(observe(&mut library, &id, right.clone())?);
        publishing::validate(&library)?;
        let mut library: Library = serde_json::from_slice(&serde_json::to_vec(&library)?)?;
        publishing::recover(&mut library, 0)?;
        let view = publishing::summary(&library, String::new());
        assert!(view.renewal_floor[&id] > left.sequence as u64);
        assert_ne!(view.recovery_operations[&id], first);
        assert!(library.posts[&id].synchronization.disputed.is_some());
        for branch in [left, right] {
            assert!(!observe(&mut library, &id, branch.clone())?);
            let job = library.recoveries.get_mut(&id).unwrap();
            job.begin(&magnet, Some(branch.clone()))?;
            assert!(job.record.sequence < branch.sequence);
        }
        assert!(observe(&mut library, &id, later.clone())?);
        assert_eq!(library.recoveries[&id].record.sequence, later.sequence);
        assert!(library.posts[&id].synchronization.disputed.is_none());
        publishing::validate(&library)
    }

    #[test]
    fn restoring_keys_replaces_an_unsupported_barrier_with_a_later_fork() -> Result<()> {
        use crate::{publishing, synchronization::observe};
        let (mut library, id, _, _) = restoring_keys()?;
        let post = &library.posts[&id];
        let magnet = post.magnet.clone();
        let key = bep46::parse_magnet(&magnet)?;
        let left = edition(post, 2, Some([21; 20]))?;
        let right = edition(post, 2, Some([22; 20]))?;
        let newer = edition(post, 3, None)?;
        let unsupported = Bep44Signer::from_seed(&[47; 32]).sign(
            feedtorrent_bep::bep44::BencodedValue::parse(b"3:bad")?,
            left.sequence - 1,
            key.salt().to_vec(),
        )?;
        assert!(observe(
            &mut library,
            &id,
            SignedRecord::from_record(&unsupported)
        )?);
        let mut job = library.recoveries.remove(&id).unwrap();
        job.begin(&magnet, Some(left))?;
        assert!(!job.finish(&mut library, &id)?);
        library.recoveries.insert(id.clone(), job);
        assert!(observe(&mut library, &id, right)?);
        publishing::validate(&library)?;
        assert!(library.posts[&id].synchronization.unreadable.is_none());
        let mut job = library.recoveries.remove(&id).unwrap();
        job.begin(&magnet, Some(newer))?;
        assert!(!job.finish(&mut library, &id)?);
        assert!(library.posts[&id].synchronization.disputed.is_none());
        library.recoveries.insert(id.clone(), job);
        publishing::validate(&library)
    }

    #[test]
    fn a_mixed_fork_during_restore_reverts_to_the_original_catalog() -> Result<()> {
        use crate::{publishing, synchronization::observe};
        let (initial, id, _, _) = restoring_keys()?;
        let original = &initial.posts[&id];
        let earlier = edition(original, 1, Some([21; 20]))?;
        let pointer = edition(original, 2, Some([22; 20]))?;
        let newer = edition(original, 3, None)?;
        let bad = SignedRecord::from_record(&Bep44Signer::from_seed(&[47; 32]).sign(
            feedtorrent_bep::bep44::BencodedValue::parse(b"3:bad")?,
            pointer.sequence,
            pointer.salt.clone(),
        )?);
        for (first, second) in [(&pointer, &bad), (&bad, &pointer)] {
            let mut library = initial.clone();
            assert!(observe(&mut library, &id, earlier.clone())?);
            assert!(observe(&mut library, &id, first.clone())?);
            let stale = library.recoveries[&id].operation;
            let view = publishing::summary(&library, String::new());
            assert!(view.needs_observation(&view.posts[0], second));
            let mut lookup = library.recoveries[&id].clone();
            let other = lookup.begin_lookup(&original.magnet, Some(second.clone()))?;
            assert_eq!(other.as_ref().map(|r| &r.value), Some(&second.value));
            assert!(observe(&mut library, &id, second.clone())?);
            let job = &library.recoveries[&id];
            assert_ne!(job.operation, stale);
            assert_eq!(
                job.record.sequence,
                original.record.as_ref().unwrap().sequence
            );
            assert_eq!(
                library.posts[&id].renewal_floor(),
                Some(pointer.sequence as u64 + 1)
            );
            publishing::validate(&library)?;
            assert!(!observe(&mut library, &id, first.clone())?);
            assert!(observe(&mut library, &id, newer.clone())?);
            assert_eq!(library.recoveries[&id].record.sequence, newer.sequence);
            publishing::validate(&library)?;
        }
        Ok(())
    }

    #[test]
    fn restoring_keys_drops_a_disputed_download_below_a_newer_unsupported_record() -> Result<()> {
        use crate::{publishing, synchronization::observe};
        let (initial, id, _, _) = restoring_keys()?;
        let original = &initial.posts[&id];
        let left = edition(original, 2, Some([21; 20]))?;
        let right = edition(original, 2, Some([22; 20]))?;
        let newer = edition(original, 5, None)?;
        let bad = SignedRecord::from_record(&Bep44Signer::from_seed(&[47; 32]).sign(
            feedtorrent_bep::bep44::BencodedValue::parse(b"3:bad")?,
            left.sequence + 2,
            left.salt.clone(),
        )?);
        let mut library = initial.clone();
        assert!(observe(&mut library, &id, left.clone())?);
        assert!(observe(&mut library, &id, bad.clone())?);
        let stale = library.recoveries[&id].clone();
        assert_eq!(stale.record.sequence, left.sequence);
        // Both lookup and subscription can discover the other signature.
        let mut lookup = stale.clone();
        let other = lookup.begin_lookup(&original.magnet, Some(right.clone()))?;
        assert_eq!(other.as_ref().map(|r| &r.value), Some(&right.value));
        let view = publishing::summary(&library, String::new());
        assert!(observe(&mut library, &id, right.clone())?);
        assert!(view.needs_observation(&view.posts[0], &right));
        assert!(stale.finish(&mut library, &id).is_err());
        assert_eq!(
            library.recoveries[&id].record.sequence,
            original.record.as_ref().unwrap().sequence
        );
        assert_eq!(
            library.posts[&id].renewal_floor(),
            Some(bad.sequence as u64)
        );
        assert!(!observe(&mut library, &id, left)?);
        assert!(observe(&mut library, &id, newer.clone())?);
        assert_eq!(library.recoveries[&id].record.sequence, newer.sequence);
        publishing::validate(&library)
    }

    #[test]
    fn restoring_keys_remembers_an_unsupported_lookup_after_an_initial_fork() -> Result<()> {
        use crate::{publishing, synchronization::observe};
        let (mut library, id, _, _) = restoring_keys()?;
        let post = &library.posts[&id];
        let magnet = post.magnet.clone();
        let other = edition(post, 0, Some([21; 20]))?;
        let newer = edition(post, 2, None)?;
        let unsupported = Bep44Signer::from_seed(&[47; 32]).sign(
            feedtorrent_bep::bep44::BencodedValue::parse(b"3:bad")?,
            other.sequence + 1,
            other.salt.clone(),
        )?;
        let mut stale = library.recoveries[&id].clone();
        stale.begin(&magnet, None)?;
        assert!(observe(&mut library, &id, other)?);
        assert!(stale.finish(&mut library, &id).is_err());
        let mut job = library.recoveries.remove(&id).unwrap();
        assert!(job.begin(&magnet, None).is_err());
        job.begin(&magnet, Some(SignedRecord::from_record(&unsupported)))?;
        assert!(!job.finish(&mut library, &id)?);
        library.recoveries.insert(id.clone(), job);
        publishing::validate(&library)?;
        let mut library: Library = serde_json::from_slice(&serde_json::to_vec(&library)?)?;
        publishing::recover(&mut library, 0)?;
        assert_eq!(
            library.posts[&id]
                .synchronization
                .unreadable
                .as_ref()
                .unwrap()
                .sequence,
            unsupported.sequence()
        );
        assert!(observe(&mut library, &id, newer.clone())?);
        assert_eq!(library.recoveries[&id].record.sequence, newer.sequence);
        publishing::validate(&library)
    }

    #[test]
    fn a_restored_first_signature_can_advance_past_an_unreadable_update() -> Result<()> {
        retry_restored_signature(false)
    }

    #[test]
    fn a_restored_first_signature_can_advance_past_a_dispute() -> Result<()> {
        retry_restored_signature(true)
    }

    fn retry_restored_signature(dispute: bool) -> Result<()> {
        use crate::{
            publishing::{self, Command},
            synchronization::observe,
        };
        let (mut library, id, mut packages, sources) = restoring_signature(false)?;
        let post = &library.posts[&id];
        let magnet = post.magnet.clone();
        let same = edition(post, 1, None)?;
        let newer = edition(post, 2, None)?;
        let next = newer.sequence + 1;
        if dispute {
            let left = edition(post, 1, Some([21; 20]))?;
            let right = edition(post, 1, Some([22; 20]))?;
            assert!(observe(&mut library, &id, left)?);
            assert!(observe(&mut library, &id, right)?);
        }
        let mut job = library.recoveries.remove(&id).unwrap();
        let response = if dispute {
            None
        } else {
            let unsupported = Bep44Signer::from_seed(&[47; 32]).sign(
                feedtorrent_bep::bep44::BencodedValue::parse(b"3:bad")?,
                same.sequence,
                same.salt.clone(),
            )?;
            Some(SignedRecord::from_record(&unsupported))
        };
        job.begin(&magnet, response)?;
        let root = job.root(&magnet)?;
        packages
            .sort_by_key(|p| hex(&Feed::from_metainfo(&p.metainfo).unwrap().infohash()) != root);
        for package in packages {
            job.catalog(&magnet, package, |f| Ok(Cursor::new(&sources[&f.source])))?;
        }
        assert!(job.finish(&mut library, &id)?);
        publishing::validate(&library)?;
        let keys = crate::backup::export_library(&library, false)?;
        assert!(keys.posts[&id].synchronization.blocked_through().is_none());
        let publish = |lib: &Library| {
            publishing::command(
                lib,
                Command::Publish {
                    id: id.clone(),
                    revision: lib.posts[&id].revision,
                    password: feedtorrent_keys::Password("restoration fixture".into()),
                },
                Default::default(),
                1_800_000_000_000_000,
                [7; 64],
            )
        };
        assert!(publish(&library).is_err());
        let view = publishing::summary(&library, String::new());
        assert!(!view.needs_observation(&view.posts[0], &same));
        assert!(!observe(&mut library, &id, same)?);
        let different = edition(&library.posts[&id], 2, Some([22; 20]))?;
        assert!(!view.needs_observation(&view.posts[0], &different));
        assert!(!observe(&mut library, &id, different)?);
        let mut invalid = newer.clone();
        invalid.signature[0] ^= 1;
        assert!(observe(&mut library, &id, invalid).is_err());
        assert!(publish(&library).is_err());
        assert!(view.needs_observation(&view.posts[0], &newer));
        let mut reader = feedtorrent_posts::PostManager::new();
        reader.follow(&magnet, Default::default(), 0)?;
        reader.receive_record(&id, newer.verify(&bep46::parse_magnet(&magnet)?)?, 1)?;
        let mut web = crate::application::State::web();
        web.library = library;
        assert!(web.reconcile(&reader, &[], 2)?);
        assert!(!web.reconcile(&reader, &[], 3)?);
        let library = web.library;
        let view = publishing::summary(&library, String::new());
        assert!(!view.needs_observation(&view.posts[0], &newer));
        assert_eq!(view.renewal_floor[&id], newer.sequence as u64);
        let mut library: Library = serde_json::from_slice(&serde_json::to_vec(&library)?)?;
        publishing::validate(&library)?;
        publishing::recover(&mut library, 0)?;
        let post = &library.posts[&id];
        assert_eq!(post.published_sequence, None);
        assert_eq!(post.published_revision, 0);
        assert!(!post.active);
        assert_eq!(post.draft.pages[0].body, "# Exact body");
        let retry = publish(&library)?.library;
        let post = &retry.posts[&id];
        let checked = publishing::preflight(post, post.pending.as_ref().unwrap(), None)?;
        assert_eq!(
            publishing::next_sequence(checked.known.map(|v| v.sequence()), None)?,
            next
        );
        Ok(())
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
    fn a_newer_unsupported_record_does_not_replace_the_backup_pointer() {
        let (mut library, id, packages, sources) = fixture();
        library.vault = Some(
            feedtorrent_keys::Vault::create_with_entropy(
                &feedtorrent_keys::Password("synchronization fixture".into()),
                [47; 32],
                [19; 28],
            )
            .unwrap(),
        );
        let mut jobs = BTreeMap::new();
        discover(&library, &mut jobs);
        let mut job = jobs.remove(&id).unwrap();
        let magnet = &library.posts[&id].magnet.clone();
        let key = bep46::parse_magnet(magnet).unwrap();
        let root = job.root(magnet).unwrap();
        let incompatible = Bep44Signer::from_seed(&[47; 32])
            .sign(
                feedtorrent_bep::bep44::BencodedValue::parse(b"3:bad").unwrap(),
                job.record.sequence + 1,
                key.salt().to_vec(),
            )
            .unwrap();
        job.begin(magnet, Some(SignedRecord::from_record(&incompatible)))
            .unwrap();
        assert_eq!(job.root(magnet).unwrap(), root);
        assert!(job.wanted.contains_key(&root));
        assert_eq!(job.observed, Some(false));
        assert!(!job.finish(&mut library, &id).unwrap());
        library.recoveries.insert(id.clone(), job);
        assign_operations(&mut library).unwrap();
        let mut library: Library =
            serde_json::from_slice(&serde_json::to_vec(&library).unwrap()).unwrap();
        crate::publishing::validate(&library).unwrap();
        crate::publishing::recover(&mut library, 0).unwrap();
        let mut job = library.recoveries.remove(&id).unwrap();
        let mut retry = job.clone();
        let other = TorrentPointer::sign(
            &Bep44Signer::from_seed(&[47; 32]),
            [42; 20],
            incompatible.sequence(),
            key.salt().to_vec(),
        )
        .unwrap();
        retry
            .begin(magnet, Some(SignedRecord::from_record(other.record())))
            .unwrap();
        assert_eq!(retry.root(magnet).unwrap(), root);
        assert_eq!(retry.observed, Some(false));
        let newer = TorrentPointer::sign(
            &Bep44Signer::from_seed(&[47; 32]),
            [42; 20],
            incompatible.sequence() + 1,
            key.salt().to_vec(),
        )
        .unwrap();
        retry
            .begin(magnet, Some(SignedRecord::from_record(newer.record())))
            .unwrap();
        assert_eq!(retry.root(magnet).unwrap(), hex(&[42; 20]));
        assert_eq!(retry.observed, Some(true));
        let mut packages = packages;
        while let Some(hash) = job
            .wanted
            .keys()
            .find(|hash| !job.catalogs.contains_key(*hash))
            .cloned()
        {
            let index = packages
                .iter()
                .position(|p| hex(&Feed::from_metainfo(&p.metainfo).unwrap().infohash()) == hash)
                .unwrap();
            job.catalog(magnet, packages.remove(index), |f| {
                Ok(Cursor::new(&sources[&f.source]))
            })
            .unwrap();
        }
        assert!(job.finish(&mut library, &id).unwrap());
        crate::publishing::validate(&library).unwrap();
        let post = &library.posts[&id];
        assert_eq!(post.draft.pages[0].body, "# Exact body");
        assert_eq!(post.published_sequence, Some(job.record.sequence));
        assert_eq!(post.renewal_floor(), Some(incompatible.sequence() as u64));
        assert!(!post.active);
        assert!(post.error.contains("Unsupported post update"));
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
