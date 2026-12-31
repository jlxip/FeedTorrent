use crate::synchronization;
use anyhow::{anyhow, bail, Context, Result};
use feedtorrent_bep::valid_id;
use feedtorrent_bep::{
    bep44::{select_mutable, MutableKey},
    bep46::{self, TorrentPointer},
    bep49::Feed,
};
use feedtorrent_keys::{Password, Vault};
use feedtorrent_posts::{
    hex,
    publishing::{Draft, Entry, Previous, StoredMetainfo},
    unhex, SignedRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use zeroize::Zeroize;
#[derive(Clone, Default, Debug, Serialize)]
pub struct View {
    #[serde(skip)]
    pub published_roots: BTreeMap<String, Option<String>>,
    #[serde(skip)]
    pub externally_adopted: BTreeSet<String>,
    pub has_key: bool,
    pub public_key: String,
    pub profile_magnet: Option<String>,
    pub posts: Vec<OwnView>,
    // A failed collection leaves the saved library usable, unlike a storage error.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub cleanup_warnings: BTreeMap<String, String>,
    pub error: String,
    #[serde(skip)]
    pub retention: BTreeMap<String, BTreeSet<String>>,
    #[serde(skip)]
    pub entries: BTreeMap<String, BTreeSet<String>>,
    #[serde(skip)]
    pub busy: BTreeSet<String>,
    #[serde(skip)]
    pub records: BTreeMap<String, SignedRecord>,
    #[serde(skip)]
    pub observed: BTreeMap<String, SignedRecord>,
    #[serde(skip)]
    pub renewal_floor: BTreeMap<String, u64>,
    #[serde(skip)]
    pub local_records: BTreeMap<String, SignedRecord>,
    #[serde(skip)]
    pub recovery_ids: BTreeMap<String, Vec<String>>,
    #[serde(skip)]
    pub recovery_operations: BTreeMap<String, u64>,
}

impl View {
    pub fn require_instance(&self, id: &str, expected: &str) -> Result<()> {
        if !self
            .posts
            .iter()
            .any(|post| post.id == id && post.instance.as_deref() == Some(expected))
        {
            bail!("Post changed; reload it before continuing");
        }
        Ok(())
    }

    /// Filter subscription notifications before sending them to the author.
    /// The receiving actor checks again against its current library.
    pub fn needs_observation(&self, post: &OwnView, record: &SignedRecord) -> bool {
        let local = self.records.get(&post.id);
        if post.restoration.is_none() && post.published_revision == 0 && !post.awaiting_observation
        {
            return synchronization::relevant_to_first(
                local,
                post.unconfirmed_through,
                post.operation.is_some(),
                record,
            );
        }
        let observed = self.observed.get(&post.id);
        // A second value at an unsupported sequence proves a fork, even
        // while a keys-only restore is still downloading an older catalog.
        if [observed, post.pending_catalog.as_ref()]
            .into_iter()
            .flatten()
            .any(|known| synchronization::conflicts(known, record))
        {
            return true;
        }
        if let Some(job) = &post.restoration {
            return job.reference.needs_observation(record);
        }
        let Some(known) = observed.or(local) else {
            return false;
        };
        // Pausing the author does not stop the reader from renewing.
        // Once disputed, neither branch needs to be delivered again.
        if self
            .renewal_floor
            .get(&post.id)
            .is_some_and(|floor| (record.sequence as u64) < *floor)
        {
            return false;
        }
        let recovering =
            post.awaiting_observation && post.operation.is_none() && observed.is_none();
        record.sequence > known.sequence
            || record.sequence == known.sequence && (recovering || record.value != known.value)
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct SynchronizationView {
    pub sequence: String,
    pub conflict: bool,
    pub downloading: bool,
    pub waiting: bool,
    pub error: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct OwnView {
    // The native publisher stamps each live post after projecting the library.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    #[serde(skip)]
    pub awaiting_observation: bool,
    #[serde(skip)]
    unconfirmed_through: Option<i64>,
    #[serde(skip)]
    pub pending_catalog: Option<SignedRecord>,
    pub id: String,
    pub title: String,
    pub magnet: String,
    pub revision: u64,
    pub published_revision: u64,
    pub changed_at_us: u64,
    pub sequence: Option<String>,
    pub published_sequence: Option<String>,
    pub pending_sequence: Option<String>,
    pub state: String,
    pub profile_conflict: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synchronization: Option<SynchronizationView>,
    pub error: String,
    pub active: bool,
    pub operation: Option<u64>,
    pub pending_revision: Option<u64>,
    pub phase: String,
    pub next_retry_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restoration: Option<RestorationView>,
}
#[derive(Clone, Debug, Serialize)]
pub struct RestorationView {
    #[serde(skip)]
    pub reference: crate::restoration::Reference,
    pub phase: String,
    pub error: String,
    pub retry_at: u64,
    pub verified: u64,
    pub total: u64,
}
/// The infohash identifies a payload. An optional digest selects the exact
/// saved .torrent on this page. Older callers expect the first match.
pub fn reader_torrent<'a>(
    draft: &'a Draft,
    page: u64,
    infohash: &str,
    sha256: Option<&str>,
) -> Result<&'a StoredMetainfo> {
    let page = draft
        .pages
        .iter()
        .find(|p| p.id == page)
        .context("Page unavailable")?;
    page.entries
        .iter()
        .find_map(|entry| match entry {
            Entry::StoredTorrent { data, .. }
                if data.infohash == infohash && sha256.is_none_or(|sha| sha == data.sha256) =>
            {
                Some(data)
            }
            _ => None,
        })
        .context("Torrent is not referenced by this draft page")
}

// Derived response data only; never part of the saved draft or signed catalogs.
pub fn reader_torrent_ids(draft: &Draft) -> Vec<serde_json::Value> {
    let mut ids = Vec::new();
    for page in &draft.pages {
        for (index, entry) in page.entries.iter().enumerate() {
            if let Entry::StoredTorrent { data, .. } = entry {
                ids.push(
                    serde_json::json!({"page":page.id,"index":index,"infohash":data.infohash}),
                );
            } else if let Entry::Torrent { data, .. } = entry {
                if let feedtorrent_bep::bep49::ItemContent::Torrent(t) =
                    feedtorrent_bep::bep49::inspect_item(data)
                {
                    ids.push(serde_json::json!({"page":page.id,"index":index,"infohash":hex(&t.infohash())}));
                }
            }
        }
    }
    ids
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Owned {
    #[serde(default, skip_serializing_if = "synchronization::State::is_empty")]
    pub synchronization: synchronization::State,
    pub id: String,
    pub magnet: String,
    pub title: String,
    pub draft: Draft,
    pub revision: u64,
    pub published_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_sequence: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published: Option<Published>,
    #[serde(default)]
    pub changed_at_us: u64,
    #[serde(default)]
    pub signed_revision: u64,
    pub pages: BTreeMap<u64, PageRef>,
    pub record: Option<SignedRecord>,
    pub history: Vec<String>,
    pub active: bool,
    pub state: String,
    pub error: String,
    #[serde(default)]
    pub pending: Option<Pending>,
}
impl Owned {
    fn observed(&self) -> Option<&SignedRecord> {
        let sync = &self.synchronization;
        sync.unreadable.as_ref().or(sync.target.as_ref())
    }

    // A higher unsupported signature and a lower pending catalog can
    // both be disputed. The original backup is not a pending update.
    pub(crate) fn fallback_catalog<'a>(
        &'a self,
        job: Option<&'a crate::restoration::Job>,
    ) -> Option<&'a SignedRecord> {
        self.synchronization.unreadable.as_ref()?;
        self.synchronization.target.as_ref().or_else(|| {
            let recovery = job?;
            (recovery.observed == Some(true)).then_some(&recovery.record)
        })
    }

    /// Do not renew an old pointer after signing an update. A missing ACK
    /// or a fork does not make the older signature current again. This floor
    /// never authorizes the reader to publish the unconfirmed signature.
    pub fn renewal_floor(&self) -> Option<u64> {
        // Sequences are nonnegative i64. The minimum admissible sequence
        // above a disputed i64::MAX must exclude even that last value.
        if let Some([a, _]) = &self.synchronization.disputed {
            return Some(a.sequence as u64 + 1);
        }
        if self.published_revision == 0 && !self.synchronization.awaiting_observation {
            return self
                .synchronization
                .unreadable
                .as_ref()
                .or(self.synchronization.before_ack.as_ref())
                .map(|r| r.sequence as u64);
        }
        let signed = self.record.as_ref().map(|record| record.sequence);
        let observed = self.observed().map(|record| record.sequence);
        self.published_sequence
            .max(signed)
            .max(observed)
            .map(|seq| seq as u64)
    }

    /// Keep the first GET as the baseline for the final check, including
    /// on the native worker's private copy of the pending operation.
    pub fn remember_lookup(&mut self, record: SignedRecord) -> Result<()> {
        let pending = self.pending.as_ref().context("No publication pending")?;
        if preflight(self, pending, Some(&record))?
            .observation
            .is_some()
        {
            if self.published_revision == 0 && !self.synchronization.awaiting_observation {
                self.synchronization.before_ack = Some(record);
            } else {
                self.synchronization.target = Some(record);
            }
        }
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Published {
    pub root: String,
    pub pages: BTreeMap<u64, PageRef>,
}
// Recover only a locally acknowledged legacy record, before any state reset.
// Neither draft revision equality nor an identical catalog hash proves that
// a newer signed record was acknowledged.
pub fn recover_published_sequence(f: &mut Owned) -> Result<bool> {
    if f.published_sequence.is_none()
        && f.state == "Published"
        && f.pending.is_none()
        && f.published_revision > 0
        && f.signed_revision == f.published_revision
    {
        if let Some(record) = &f.record {
            let key = bep46::parse_magnet(&f.magnet)?;
            TorrentPointer::from_record(&key, record.verify(&key)?)?;
            if record.sequence >= 0 {
                f.published_sequence = Some(record.sequence);
                return Ok(true);
            }
        }
    }
    Ok(false)
}
pub fn confirmed(f: &Owned) -> Option<Published> {
    f.published.clone().or_else(|| {
        if f.published_revision == 0 || f.signed_revision != f.published_revision {
            return None;
        }
        let key = bep46::parse_magnet(&f.magnet).ok()?;
        let record = f.record.as_ref()?.verify(&key).ok()?;
        let pointer = TorrentPointer::from_record(&key, record).ok()?;
        let root = hex(&pointer.infohash());
        if !f.pages.values().any(|p| p.hash == root) {
            return None;
        }
        Some(Published {
            root,
            pages: f.pages.clone(),
        })
    })
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PageRef {
    pub fingerprint: String,
    pub hash: String,
}

/// The builder returns the whole edition, including unchanged pages.
/// Its catalog list only contains the packages that must be written.
pub fn page_refs(pages: BTreeMap<u64, Previous>) -> Result<BTreeMap<u64, PageRef>> {
    pages
        .into_iter()
        .map(|(id, page)| {
            let hash = hex(&Feed::from_metainfo(&page.metainfo)?.infohash());
            Ok((
                id,
                PageRef {
                    hash,
                    fingerprint: page.fingerprint,
                },
            ))
        })
        .collect()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Library {
    pub version: u32,
    pub vault: Option<Vault>,
    #[serde(alias = "feeds")]
    pub posts: BTreeMap<String, Owned>,
    #[serde(default = "first_operation")]
    pub next_operation: u64,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub recoveries: BTreeMap<String, crate::restoration::Job>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub local_records: BTreeMap<String, SignedRecord>,
}
impl Default for Library {
    fn default() -> Self {
        Self {
            version: 2,
            vault: None,
            posts: BTreeMap::new(),
            next_operation: 1,
            recoveries: BTreeMap::new(),
            local_records: BTreeMap::new(),
        }
    }
}
#[derive(Clone)]
pub struct CatalogData {
    pub metainfo: Vec<u8>,
    pub files: Vec<(Vec<String>, Vec<u8>)>,
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Command {
    CreateFromDraft {
        token: String,
        #[serde(default)]
        profile: bool,
        draft: Draft,
        password: Password,
        confirmation: Password,
    },
    Preview {
        body: String,
    },
    CreateKey {
        password: Password,
        confirmation: Password,
    },
    CreatePost {
        title: String,
    },
    GetPost {
        id: String,
    },
    PrepareEdit {
        magnet: String,
        title: String,
        record: Option<String>,
    },
    RemovePost {
        id: String,
    },
    #[serde(skip)]
    ReadImage {
        id: String,
        page: u64,
        revision: u64,
        path: String,
    },
    InspectEntry {
        id: String,
        page: u64,
        infohash: String,
        sha256: Option<String>,
    },
    SaveDraft {
        id: String,
        revision: u64,
        draft: Draft,
    },
    Publish {
        id: String,
        revision: u64,
        password: Password,
    },
    SynchronizePost {
        id: String,
        revision: u64,
        sequence: String,
        discard: bool,
    },
    RetryPublication {
        id: String,
        operation: u64,
    },
    CancelPublication {
        id: String,
        operation: u64,
    },
    SetActive {
        id: String,
        active: bool,
    },
    ChangePassword {
        old: Password,
        password: Password,
        confirmation: Password,
    },
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pending {
    pub id: u64,
    pub revision: u64,
    pub draft: Draft,
    // Only an explicit Publish binds the frozen draft to the signed revision.
    #[serde(default)]
    pub snapshot: bool,
    pub phase: String,
    pub retry_at: Option<u64>,
    pub signed: Option<SignedRecord>,
    pub pages: BTreeMap<u64, PageRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepared_at: Option<u64>,
}
impl Pending {
    pub fn for_draft(f: &Owned, id: u64, now: u64) -> Self {
        Self {
            id,
            revision: f.revision,
            draft: f.draft.clone(),
            snapshot: true,
            phase: "Queued".into(),
            retry_at: None,
            signed: None,
            pages: BTreeMap::new(),
            prepared_at: Some(now / 1000),
        }
    }

    // Reannounce the signed edition even if the editor now contains another draft.
    fn for_reannouncement(f: &Owned, id: u64) -> Self {
        Self {
            id,
            revision: f.signed_revision,
            draft: Draft::new("Published".into()),
            snapshot: false,
            phase: "Queued".into(),
            retry_at: None,
            signed: f.record.clone(),
            pages: f.pages.clone(),
            prepared_at: None,
        }
    }

    pub fn validate(&self, f: &Owned, next: u64, used: &mut BTreeSet<u64>) -> Result<()> {
        if self.id == 0 || self.id >= next || !used.insert(self.id) || self.revision > f.revision {
            bail!("Invalid publication operation or revision")
        }
        self.draft.validate()?;
        if self
            .prepared_at
            .is_some_and(|t| t > feedtorrent_posts::dates::MAX_TIMESTAMP)
        {
            bail!("Invalid publication preparation time")
        }
        if !matches!(
            self.phase.as_str(),
            "Queued"
                | "Preparing"
                | "Checking DHT"
                | "Checking catalogs"
                | "Publishing"
                | "Retrying"
        ) {
            bail!("Invalid publication stage")
        }
        if let Some(record) = &self.signed {
            let key = bep46::parse_magnet(&f.magnet)?;
            TorrentPointer::from_record(&key, record.verify(&key)?)?;
            if f.signed_revision != self.revision
                || f.record.as_ref().is_none_or(|r| {
                    r.signature != record.signature
                        || r.sequence != record.sequence
                        || r.value != record.value
                })
            {
                bail!("Publication does not own its signed record")
            }
        } else if !self.pages.is_empty() {
            bail!("Unsigned publication has signed catalog references")
        }
        for p in self.pages.values() {
            if !valid_id(&p.hash) {
                bail!("Invalid queued catalog hash")
            }
        }
        Ok(())
    }
}
pub fn allocate(lib: &mut Library) -> Result<u64> {
    let id = lib.next_operation;
    lib.next_operation = id
        .checked_add(1)
        .context("Publication identifiers exhausted")?;
    Ok(id)
}
pub fn pending(f: &Owned, id: u64, signed: bool, now: u64) -> Pending {
    if signed {
        Pending::for_reannouncement(f, id)
    } else {
        Pending::for_draft(f, id, now)
    }
}
pub fn recover(lib: &mut Library, _now: u64) -> Result<bool> {
    let mut changed = lib.version != 2;
    let old = lib.version == 1;
    lib.version = 2;
    let mut next = lib.next_operation;
    for f in lib.posts.values_mut() {
        changed |= recover_published_sequence(f)?;
        // A restarted lookup must respect the same signed floor as the
        // previous worker. Only the post stores it in the checkpoint.
        if let Some(job) = lib.recoveries.get_mut(&f.id) {
            job.restore_observations(f);
        }
        if old
            && f.pending.is_none()
            && f.state == "Publication pending"
            && f.record.is_some()
            && f.active
        {
            let id = next;
            next = next
                .checked_add(1)
                .context("Publication identifiers exhausted")?;
            if f.signed_revision == 0 {
                // A v1 operation may lack the identity of its frozen revision.
                // Keep its signature but never use this fallback as proof of a clean draft.
                f.signed_revision = f.published_revision.max(f.revision);
                f.synchronization.uncertain_revision = Some(f.revision);
                f.synchronization.forget_baseline();
            }
            f.pending = Some(Pending::for_reannouncement(f, id));
            changed = true;
        }
        if let Some(p) = &mut f.pending {
            changed = true;
            if let Some(record) = &p.signed {
                if !p.snapshot
                    && f.published_sequence == Some(record.sequence)
                    && f.published_revision == p.revision
                {
                    p.draft = Draft::new("Published".into());
                    p.prepared_at = None;
                }
                p.phase = "Queued".into();
                p.retry_at = None;
                f.state = "Publication pending".into();
                f.error.clear();
            } else {
                f.pending = None;
                f.active = false;
                f.state = "Canceled".into();
                f.error = "Publication interrupted before signing; draft preserved. Publish again."
                    .into();
            }
        } else if matches!(
            f.state.as_str(),
            "Preparing" | "Checking DHT" | "Checking catalogs"
        ) {
            f.active = false;
            f.state = "Canceled".into();
            f.error =
                "Publication interrupted before signing; draft preserved. Publish again.".into();
            changed = true;
        }
    }
    lib.next_operation = next;
    let missing = lib
        .posts
        .values()
        .filter(|post| {
            post.synchronization.target.is_some() && !lib.recoveries.contains_key(&post.id)
        })
        .map(|post| post.id.clone())
        .collect::<Vec<_>>();
    for id in missing {
        synchronization::schedule(lib, &id, false, false)?;
        changed |= lib.recoveries.contains_key(&id);
    }
    Ok(changed)
}
pub fn validate(lib: &Library) -> Result<()> {
    if !matches!(lib.version, 1 | 2) || lib.posts.len() > 256 || lib.next_operation == 0 {
        bail!("Unsupported publishing library or too many posts")
    }
    if let Some(vault) = &lib.vault {
        vault.validate()?;
    }
    if lib.recoveries.len() > lib.posts.len() || lib.local_records.len() > lib.posts.len() {
        bail!("Invalid publication recovery/provenance");
    }
    for (id, job) in &lib.recoveries {
        let post = lib.posts.get(id).context("Recovery post unavailable")?;
        if !job.can_finish(post) {
            bail!("Post changed during recovery");
        }
        if job.operation >= lib.next_operation {
            bail!("Invalid recovery operation");
        }
        job.root(&post.magnet)?;
    }
    for (id, record) in &lib.local_records {
        let post = lib.posts.get(id).context("Local publication unavailable")?;
        let key = bep46::parse_magnet(&post.magnet)?;
        TorrentPointer::from_record(&key, record.verify(&key)?)?;
    }
    let mut operations = BTreeSet::new();
    for (id, f) in &lib.posts {
        let key = bep46::parse_magnet(&f.magnet)?;
        if id != &hex(&key.target())
            || id != &f.id
            || lib
                .vault
                .as_ref()
                .is_none_or(|v| v.public_key != hex(&key.public_key()))
        {
            bail!("Publishing identity mismatch")
        };
        f.draft.validate()?;
        synchronization::verify(f)?;
        if let Some(p) = &f.pending {
            p.validate(f, lib.next_operation, &mut operations)?;
        }
        if let Some(r) = &f.record {
            TorrentPointer::from_record(&key, r.verify(&key)?)?;
        }
        if let Some(sequence) = f.published_sequence {
            if sequence < 0
                || f.published_revision == 0
                || f.record.as_ref().is_none_or(|r| sequence > r.sequence)
            {
                bail!("Invalid confirmed publication sequence")
            }
        }
        if let Some(p) = &f.published {
            if !valid_id(&p.root)
                || !p.pages.values().any(|page| page.hash == p.root)
                || p.pages.values().any(|page| !valid_id(&page.hash))
            {
                bail!("Invalid confirmed publication references")
            }
        }
        for hash in f.history.iter().chain(f.pages.values().map(|p| &p.hash)) {
            if !valid_id(hash) {
                bail!("Invalid catalog hash")
            }
        }
    }
    Ok(())
}
impl Library {
    /// Compare a lookup with the pending catalog, or with the confirmed
    /// record while it remains eligible for renewal.
    pub fn pending_catalog(&self, id: &str) -> Option<&SignedRecord> {
        self.posts
            .get(id)?
            .synchronization
            .target
            .as_ref()
            .or_else(|| self.recoveries.get(id).map(|job| &job.record))
            .or_else(|| {
                let post = self.posts.get(id)?;
                let record = post.record.as_ref()?;
                (post.published_sequence == Some(record.sequence)
                    && post.synchronization.blocked_through().is_none())
                .then_some(record)
            })
    }

    /// A recovery may have a newer signed lookup than the draft. It
    /// constrains renewal immediately, without confirming a publication.
    pub fn renewal_floor(&self, id: &str) -> Option<u64> {
        self.posts.get(id)?.renewal_floor().max(
            self.recoveries
                .get(id)
                .map(|job| job.record.sequence as u64),
        )
    }
}

pub fn view(lib: &Library, error: String) -> View {
    let entries = lib
        .posts
        .iter()
        .map(|(id, p)| {
            (
                id.clone(),
                reader_torrent_ids(&p.draft)
                    .iter()
                    .filter_map(|e| e["infohash"].as_str().map(str::to_owned))
                    .collect(),
            )
        })
        .collect();
    View {
        entries,
        ..summary(lib, error)
    }
}

pub fn summary(lib: &Library, error: String) -> View {
    let profile = lib
        .vault
        .as_ref()
        .and_then(|v| profile_key(&v.public_key).ok())
        .map(|key| (hex(&key.target()), bep46::format_magnet(&key)));
    let retention = lib
        .posts
        .iter()
        .map(|(id, p)| {
            let mut hashes: BTreeSet<_> = p
                .history
                .iter()
                .cloned()
                .chain(p.pages.values().map(|p| p.hash.clone()))
                .collect();
            if let Some(p) = &p.published {
                hashes.extend(p.pages.values().map(|p| p.hash.clone()));
            }
            if let Some(p) = &p.pending {
                hashes.extend(p.pages.values().map(|p| p.hash.clone()));
            }
            if let Some(job) = lib.recoveries.get(id) {
                // A restored author can need a local catalog before it has
                // pages, even while lookup is pending or the torrent is paused.
                if job.wanted.is_empty() {
                    hashes.extend(job.root(&p.magnet));
                } else {
                    hashes.extend(job.wanted.keys().filter(|h| valid_id(h)).cloned());
                }
            }
            (id.clone(), hashes)
        })
        .collect();
    View {
        externally_adopted: lib
            .posts
            .values()
            .filter(|post| post.synchronization.externally_adopted)
            .map(|post| post.id.clone())
            .collect(),
        published_roots: lib
            .posts
            .iter()
            .map(|(id, p)| (id.clone(), confirmed(p).map(|p| p.root)))
            .collect(),
        retention,
        entries: BTreeMap::new(),
        busy: BTreeSet::new(),
        records: lib
            .posts
            .iter()
            .filter_map(|(id, p)| p.record.clone().map(|r| (id.clone(), r)))
            .collect(),
        observed: lib
            .posts
            .iter()
            .filter_map(|(id, post)| Some((id.clone(), post.observed()?.clone())))
            .collect(),
        renewal_floor: lib
            .posts
            .keys()
            .filter_map(|id| Some((id.clone(), lib.renewal_floor(id)?)))
            .collect(),
        local_records: lib.local_records.clone(),
        recovery_operations: lib
            .recoveries
            .iter()
            .map(|(id, j)| (id.clone(), j.operation))
            .collect(),
        recovery_ids: lib
            .recoveries
            .iter()
            .map(|(id, j)| (id.clone(), j.wanted.keys().cloned().collect()))
            .collect(),
        profile_magnet: profile.as_ref().map(|(_, uri)| uri.clone()),
        has_key: lib.vault.is_some(),
        public_key: lib
            .vault
            .as_ref()
            .map(|v| v.public_key.clone())
            .unwrap_or_default(),
        cleanup_warnings: BTreeMap::new(),
        error,
        posts: lib
            .posts
            .values()
            .map(|f| OwnView {
                instance: None,
                awaiting_observation: f.synchronization.awaiting_observation,
                unconfirmed_through: f.synchronization.unconfirmed_through(),
                pending_catalog: lib.pending_catalog(&f.id).cloned(),
                id: f.id.clone(),
                synchronization: f
                    .synchronization
                    .target
                    .as_ref()
                    .filter(|_| f.pending.is_none())
                    .map(|record| {
                        let job = lib.recoveries.get(&f.id);
                        SynchronizationView {
                            sequence: record.sequence.to_string(),
                            conflict: !synchronization::clean(f),
                            downloading: job.is_some_and(|job| job.explicit),
                            waiting: job.is_some_and(|job| job.waiting()),
                            error: job
                                .filter(|job| !job.waiting())
                                .map(|job| job.error.clone())
                                .unwrap_or_default(),
                        }
                    }),
                restoration: lib
                    .recoveries
                    .get(&f.id)
                    .filter(|job| !job.is_synchronization())
                    .map(|job| RestorationView {
                        reference: job.reference(f),
                        phase: job.phase.clone(),
                        error: job.error.clone(),
                        retry_at: job.retry_at,
                        verified: 0,
                        total: 0,
                    }),
                title: f.title.clone(),
                // A restored profile can use an equivalent magnet spelling.
                magnet: profile
                    .as_ref()
                    .filter(|(id, _)| id == &f.id)
                    .map_or_else(|| f.magnet.clone(), |(_, uri)| uri.clone()),
                revision: f.revision,
                published_revision: f.published_revision,
                changed_at_us: f.changed_at_us,
                sequence: f.record.as_ref().map(|r| r.sequence.to_string()),
                published_sequence: f.published_sequence.map(|n| n.to_string()),
                pending_sequence: f
                    .pending
                    .as_ref()
                    .and_then(|p| p.signed.as_ref())
                    .map(|r| r.sequence.to_string()),
                state: f.state.clone(),
                profile_conflict: f.error == PROFILE_OCCUPIED,
                error: f.error.clone(),
                active: f.active,
                operation: f.pending.as_ref().map(|p| p.id),
                pending_revision: f.pending.as_ref().map(|p| p.revision),
                phase: f
                    .pending
                    .as_ref()
                    .map_or_else(|| f.state.clone(), |p| p.phase.clone()),
                next_retry_at: f.pending.as_ref().and_then(|p| p.retry_at),
            })
            .collect(),
    }
}

pub fn first_operation() -> u64 {
    1
}

pub enum CommandEffect {
    Credentials {
        operation: u64,
        vault: Vault,
        password: Password,
    },
    Cancel {
        id: String,
        operation: Option<u64>,
    },
}
pub struct Transition {
    pub library: Library,
    pub reply: Value,
    pub effects: Vec<CommandEffect>,
}
struct Controller {
    lib: Library,
    effects: Vec<CommandEffect>,
    running: BTreeSet<String>,
    now_us: u64,
    entropy: [u8; 64],
}
impl Drop for Controller {
    fn drop(&mut self) {
        self.entropy.zeroize();
    }
}
pub fn preview(body: &str) -> Result<Value> {
    Ok(serde_json::json!({"body":feedtorrent_posts::markdown::parse(body)?}))
}

pub fn command(
    library: &Library,
    command: Command,
    running: BTreeSet<String>,
    now_us: u64,
    entropy: [u8; 64],
) -> Result<Transition> {
    if let Command::SaveDraft { id, .. }
    | Command::Publish { id, .. }
    | Command::SetActive { id, active: true } = &command
    {
        if library
            .recoveries
            .get(id)
            .is_some_and(|job| !job.is_synchronization())
        {
            bail!("Wait for post recovery before editing or publishing");
        }
    }
    // The controller owns the only candidate. An error discards both the
    // updated library and its effects, even if the final validation fails.
    let mut controller = Controller {
        lib: library.clone(),
        effects: Vec::new(),
        running,
        now_us,
        entropy,
    };
    let reply = controller.command(command)?;
    validate(&controller.lib)?;
    Ok(Transition {
        library: std::mem::take(&mut controller.lib),
        reply,
        effects: std::mem::take(&mut controller.effects),
    })
}
impl Controller {
    fn command(&mut self, command: Command) -> Result<Value> {
        let lib = &mut self.lib;
        match command {
            Command::PrepareEdit {
                magnet,
                title,
                record,
            } => {
                let id = crate::ownership::prepare_candidate(
                    lib,
                    &magnet,
                    title,
                    record.map(|raw| serde_json::from_str(&raw)).transpose()?,
                )?;
                Ok(serde_json::json!({"id":id}))
            }
            Command::CreateFromDraft {
                token,
                profile,
                draft,
                password,
                confirmation,
            } => {
                if !valid_id(&token) {
                    bail!("Invalid draft identity");
                }
                draft.validate()?;
                let mut new_vault = None;
                let v = if let Some(vault) = &lib.vault {
                    vault
                } else {
                    if password.0 != confirmation.0 {
                        bail!("Passwords do not match");
                    }
                    new_vault.insert(Vault::create_with_entropy(
                        &password,
                        self.entropy[..32].try_into().unwrap(),
                        self.entropy[32..60].try_into().unwrap(),
                    )?)
                };
                drop(v.unlock(&password)?);
                let key = if profile {
                    profile_key(&v.public_key)?
                } else {
                    MutableKey::new(
                        unhex(&v.public_key)?
                            .try_into()
                            .map_err(|_| anyhow!("Invalid key"))?,
                        format!("draft:{token}").into_bytes(),
                    )?
                };
                let id = hex(&key.target());
                if lib.posts.contains_key(&id) {
                    if profile {
                        bail!("A profile already exists locally");
                    }
                    if lib.posts[&id].draft != draft {
                        bail!("The post already has different content; both drafts were preserved")
                    }
                    return Ok(serde_json::json!({"id":id,"revision":lib.posts[&id].revision}));
                }
                if lib.posts.len() >= 256 {
                    bail!("Publishing library has 256 posts");
                }
                let title = draft
                    .pages
                    .iter()
                    .find(|p| p.id == draft.root)
                    .context("Root unavailable")?
                    .title
                    .clone();
                // An idempotent bind above must leave the entire library unchanged.
                if let Some(vault) = new_vault {
                    lib.vault = Some(vault);
                }
                lib.posts.insert(
                    id.clone(),
                    Owned {
                        synchronization: Default::default(),
                        id: id.clone(),
                        magnet: bep46::format_magnet(&key),
                        title,
                        draft,
                        revision: 1,
                        published_revision: 0,
                        published_sequence: None,
                        published: None,
                        changed_at_us: self.now_us,
                        signed_revision: 0,
                        pages: BTreeMap::new(),
                        record: None,
                        history: vec![],
                        active: true,
                        state: "Draft".into(),
                        error: String::new(),
                        pending: None,
                    },
                );
                Ok(serde_json::json!({"id":id,"revision":1}))
            }
            Command::Preview { body } => preview(&body),
            Command::CreateKey {
                password,
                confirmation,
            } => {
                if lib.vault.is_some() {
                    bail!("Publishing key already exists")
                };
                if password.0 != confirmation.0 {
                    bail!("Passwords do not match")
                };
                lib.vault = Some(Vault::create_with_entropy(
                    &password,
                    self.entropy[..32].try_into().unwrap(),
                    self.entropy[32..60].try_into().unwrap(),
                )?);
                Ok(serde_json::json!({"ok":true}))
            }
            Command::ChangePassword {
                old,
                password,
                confirmation,
            } => {
                if password.0 != confirmation.0 {
                    bail!("Passwords do not match")
                };
                let changed = lib
                    .vault
                    .as_ref()
                    .context("No publishing key")?
                    .change_with_entropy(
                        &old,
                        &password,
                        self.entropy[32..60].try_into().unwrap(),
                    )?;
                lib.vault = Some(changed);
                Ok(serde_json::json!({"ok":true}))
            }
            Command::CreatePost { title } => {
                if lib.posts.len() >= 256 {
                    bail!("Publishing library has 256 posts")
                };
                let d = Draft::new(title.clone());
                d.validate()?;
                let v = lib
                    .vault
                    .as_ref()
                    .context("Create or import your publishing key first")?;
                let mut salt = [0; 32];
                salt.copy_from_slice(&self.entropy[..32]);
                let key = MutableKey::new(
                    unhex(&v.public_key)?
                        .try_into()
                        .map_err(|_| anyhow!("Invalid key"))?,
                    salt.to_vec(),
                )?;
                let id = hex(&key.target());
                let f = Owned {
                    synchronization: Default::default(),
                    id: id.clone(),
                    magnet: bep46::format_magnet(&key),
                    title,
                    draft: d,
                    revision: 1,
                    published_revision: 0,
                    published_sequence: None,
                    published: None,
                    changed_at_us: self.now_us,
                    signed_revision: 0,
                    pages: BTreeMap::new(),
                    record: None,
                    history: vec![],
                    active: true,
                    state: "Draft".into(),
                    error: String::new(),
                    pending: None,
                };
                lib.posts.insert(id.clone(), f);
                Ok(serde_json::json!({"id":id}))
            }
            Command::RemovePost { id } => {
                let post = lib.posts.remove(&id).context("Own post not found")?;
                let operation = post.pending.as_ref().map(|p| p.id);
                lib.recoveries.remove(&id);
                lib.local_records.remove(&id);
                // The host cancels only after saving the removal.
                self.effects.push(CommandEffect::Cancel { id, operation });
                Ok(serde_json::json!({"ok":true}))
            }
            Command::SaveDraft {
                id,
                revision,
                draft,
            } => {
                draft.validate()?;
                let f = lib.posts.get_mut(&id).context("Own post not found")?;
                let adopted = f
                    .synchronization
                    .adopted_from
                    .is_some_and(|base| base <= revision && revision < f.revision)
                    && f.revision == f.published_revision;
                if revision != f.revision && !adopted {
                    bail!("Draft changed in another tab; reload before editing")
                };
                if f.draft == draft {
                    return Ok(serde_json::json!({"revision": f.revision}));
                }
                if synchronization::clean(f) && f.synchronization.baseline.is_none() {
                    f.synchronization.baseline = Some(f.draft.fingerprint());
                }
                f.synchronization.adopted_from = None;
                if adopted && f.synchronization.target.is_none() {
                    f.synchronization.target = f.record.clone();
                }
                f.changed_at_us = self.now_us;
                f.title = draft
                    .pages
                    .iter()
                    .find(|p| p.id == draft.root)
                    .context("Missing root")?
                    .title
                    .clone();
                f.draft = draft;
                f.revision = f
                    .revision
                    .checked_add(1)
                    .context("Draft revision exhausted")?;
                let revision = f.revision;
                synchronization::saved(lib, &id)?;
                Ok(serde_json::json!({"revision":revision}))
            }
            Command::SynchronizePost {
                id,
                revision,
                sequence,
                discard,
            } => {
                synchronization::request(lib, &id, revision, &sequence, discard)?;
                Ok(serde_json::json!({"ok":true}))
            }
            Command::SetActive { id, active } => {
                if active {
                    let post = lib.posts.get(&id).context("Own post not found")?;
                    check_publishable(post)?;
                    if post.synchronization.before_ack.is_some() {
                        bail!("A later signed revision was found. Publish the draft again.");
                    }
                }
                if lib.posts.get(&id).is_some_and(|f| f.pending.is_some())
                    || self.running.contains(&id)
                {
                    bail!("Wait for the current publication")
                }
                let f = lib.posts.get(&id).context("Own post not found")?;
                let recovery = if active && f.state == "Error" {
                    if f.record.is_none() {
                        bail!("Publish the draft before reactivating this post")
                    }
                    Some(allocate(lib)?)
                } else {
                    None
                };
                let f = lib.posts.get_mut(&id).unwrap();
                f.active = active;
                if let Some(operation) = recovery {
                    // Reannounce only the durable signature; newer draft edits
                    // still require an explicit Publish and its password.
                    f.pending = Some(Pending::for_reannouncement(f, operation));
                    f.state = "Queued".into();
                    f.error.clear();
                }
                Ok(serde_json::json!({"ok":true}))
            }
            Command::Publish {
                id,
                revision,
                password,
            } => {
                let f = lib.posts.get(&id).context("Own post not found")?;
                check_publishable(f)?;
                if f.pending.is_some() {
                    bail!("Publication busy; wait or cancel the current operation")
                }
                if f.revision != revision {
                    bail!("Draft changed; save it before publishing")
                }
                if password.0.is_empty() || password.0.len() > 4096 {
                    bail!("Enter a password between 1 and 4096 bytes")
                }
                let vault = lib.vault.clone().context("No publishing key")?;
                let operation = allocate(lib)?;
                let f = lib.posts.get_mut(&id).unwrap();
                f.pending = Some(Pending::for_draft(f, operation, self.now_us / 1000));
                f.active = true;
                f.state = "Queued".into();
                f.error.clear();
                self.effects.push(CommandEffect::Credentials {
                    operation,
                    vault,
                    password,
                });
                Ok(serde_json::json!({"operation":operation}))
            }
            Command::RetryPublication { id, operation } => {
                let f = lib.posts.get_mut(&id).context("Own post not found")?;
                let p = f
                    .pending
                    .as_mut()
                    .filter(|p| p.id == operation)
                    .context("Publication is no longer pending")?;
                if self.running.contains(&id) {
                    bail!("Publication already running")
                }
                p.retry_at = None;
                p.phase = "Queued".into();
                f.state = "Queued".into();
                f.error.clear();
                Ok(serde_json::json!({"ok":true}))
            }
            Command::CancelPublication { id, operation } => {
                let f = lib.posts.get_mut(&id).context("Own post not found")?;
                let p = f
                    .pending
                    .as_ref()
                    .filter(|p| p.id == operation)
                    .context("Publication is no longer pending")?;
                f.error = if p.signed.is_some() {
                    "Publication canceled; announcements already sent cannot be withdrawn."
                } else {
                    "Publication canceled; draft preserved."
                }
                .into();
                f.pending = None;
                f.active = false;
                f.state = "Canceled".into();
                synchronization::schedule(lib, &id, false, false)?;
                self.effects.push(CommandEffect::Cancel {
                    id,
                    operation: Some(operation),
                });
                Ok(serde_json::json!({"ok":true}))
            }
            Command::GetPost { .. } | Command::ReadImage { .. } | Command::InspectEntry { .. } => {
                bail!("Resource query requires a host adapter")
            }
        }
    }
}

pub const DEFAULT_RETRY_MS: u64 = 30_000;
pub const RENEW_AFTER_MS: u64 = 900_000;
pub const MAX_PARALLEL_PUBLICATIONS: usize = 2;
pub struct Failure {
    pub transient: bool,
    pub message: String,
}
pub struct Finished {
    pub library: Library,
    pub complete: bool,
    pub renew_at: Option<u64>,
}
impl Finished {
    // A verified update can retire an otherwise retryable operation.
    // Hosts must release its credentials and use the final retry decision.
    pub fn observe(&mut self, id: &str, record: SignedRecord) -> Result<()> {
        // A matching recheck may accompany a failed local write. Remember
        // both in this completion, without reviving errors on later GETs.
        let failure = self
            .library
            .posts
            .get(id)
            .filter(|post| {
                post.state == "Error"
                    && post
                        .record
                        .as_ref()
                        .is_some_and(|known| known.value == record.value)
            })
            .map(|post| post.error.clone());
        if synchronization::observe(&mut self.library, id, record)? {
            let post = self.library.posts.get_mut(id).unwrap();
            if let Some(message) = failure.filter(|_| post.error.is_empty()) {
                post.error = message;
            }
            self.complete = post.pending.is_none();
            self.renew_at = None;
        }
        Ok(())
    }
}
fn check_operation(library: &Library, id: &str, operation: u64) -> Result<()> {
    if library
        .posts
        .get(id)
        .and_then(|f| f.pending.as_ref())
        .is_none_or(|p| p.id != operation)
    {
        bail!("Publication canceled or replaced");
    }
    Ok(())
}
pub fn phase(
    library: &Library,
    id: &str,
    operation: u64,
    state: String,
    observation: Option<SignedRecord>,
) -> Result<Library> {
    check_operation(library, id, operation)?;
    let mut c = library.clone();
    let f = c.posts.get_mut(id).unwrap();
    if let Some(record) = observation {
        // A newer signature of the same catalog permits preparation above
        // it. Keep it through cancellation, failed preparation and restart.
        f.remember_lookup(record)?;
    }
    let p = f.pending.as_mut().unwrap();
    p.phase = state.clone();
    p.retry_at = None;
    f.state = if p.signed.is_some() {
        "Publication pending".into()
    } else {
        state
    };
    f.error.clear();
    Ok(c)
}
pub fn signed(
    library: &Library,
    id: &str,
    operation: u64,
    record: SignedRecord,
    pages: BTreeMap<u64, PageRef>,
    hashes: Vec<String>,
) -> Result<Library> {
    check_operation(library, id, operation)?;
    let mut c = library.clone();
    let f = c.posts.get_mut(id).unwrap();
    let key = bep46::parse_magnet(&f.magnet)?;
    let verified = record.verify(&key)?;
    let p = f.pending.as_mut().unwrap();
    if let Some(existing) = &p.signed {
        if existing.verify(&key)? != verified || p.pages != pages {
            bail!("Signed publication changed during retry");
        }
        // Native announces a stored record through the same callback as a new
        // signature. Replaying it must not claim local authorship.
        p.phase = "Publishing".into();
        f.state = "Publication pending".into();
        return Ok(c);
    }
    if f.published.is_none() {
        f.published = confirmed(f);
    }
    let p = f.pending.as_mut().unwrap();
    if let Some(previous) = &f.record {
        select_mutable(Some(&previous.verify(&key)?), verified)?;
    }
    if let Some(observed) = f
        .synchronization
        .target
        .take()
        .or_else(|| f.synchronization.before_ack.take())
    {
        if record.sequence <= observed.sequence {
            return Err(ExternalRevision(observed).into());
        }
    }
    p.signed = Some(record.clone());
    p.pages = pages.clone();
    p.phase = "Publishing".into();
    f.synchronization.awaiting_observation = false;
    f.record = Some(record.clone());
    c.local_records.insert(id.to_owned(), record);
    f.signed_revision = p.revision;
    f.pages = pages;
    for h in hashes {
        if !f.history.contains(&h) {
            f.history.push(h);
        }
    }
    f.state = "Publication pending".into();
    validate(&c)?;
    Ok(c)
}
pub fn finished(
    library: &Library,
    id: String,
    operation: u64,
    result: std::result::Result<u32, Failure>,
    credentials: bool,
    now: u64,
    retry_delay_ms: u64,
) -> Result<Finished> {
    check_operation(library, &id, operation)?;
    let mut renew_at = None;
    let mut c = library.clone();
    let f = c.posts.get_mut(&id).unwrap();
    let p = f.pending.as_mut().unwrap();
    match result {
        Ok(_) => {
            let record = p
                .signed
                .as_ref()
                .context("Publication has no signed record")?;
            if f.published_sequence != Some(record.sequence) || f.published_revision != p.revision {
                let key = bep46::parse_magnet(&f.magnet)?;
                let pointer = TorrentPointer::from_record(&key, record.verify(&key)?)?;
                let root = hex(&pointer.infohash());
                if p.pages.values().any(|page| page.hash == root) {
                    f.published = Some(Published {
                        root,
                        pages: p.pages.clone(),
                    });
                }
                if p.snapshot {
                    f.synchronization.baseline = Some(p.draft.fingerprint());
                    f.synchronization.uncertain_revision = None;
                } else if f.published_revision != p.revision {
                    // A reactivated or legacy signature can lack its original draft.
                    f.synchronization.forget_baseline();
                }
                f.published_revision = p.revision;
                f.published_sequence = Some(record.sequence);
                f.synchronization.adopted_from = None;
                f.synchronization.awaiting_observation = false;
                // Acknowledging a replay confirms the recovered edition,
                // but cannot establish who originally signed it.
                f.synchronization.externally_adopted =
                    c.local_records.get(&id).is_none_or(|local| {
                        local.sequence != record.sequence
                            || local.value != record.value
                            || local.signature != record.signature
                    });
            }
            f.pending = None;
            f.state = "Published".into();
            f.error.clear();
            renew_at = Some(now.saturating_add(RENEW_AFTER_MS));
        }
        Err(error) => {
            if error.transient && (p.signed.is_some() || credentials) {
                p.phase = "Retrying".into();
                p.retry_at = Some(now.saturating_add(retry_delay_ms));
                f.state = "Publication pending".into();
                f.error = error.message;
            } else {
                f.pending = None;
                f.active = false;
                f.state = "Error".into();
                f.error = error.message;
            }
        }
    }
    let complete = f.pending.is_none();
    if complete && f.synchronization.target.is_some() {
        synchronization::schedule(&mut c, &id, false, false)?;
    }
    Ok(Finished {
        library: c,
        complete,
        renew_at,
    })
}
fn check_publishable(post: &Owned) -> Result<()> {
    if post.synchronization.disputed.is_some() {
        bail!("Conflicting signed post updates");
    }
    if post.synchronization.unreadable.is_some() {
        bail!("A newer signed post update is unsupported");
    }
    if post.synchronization.target.is_some() {
        bail!("Synchronize this post before publishing");
    }
    Ok(())
}
pub const PROFILE_OCCUPIED: &str = "This profile already has a published revision";
pub(crate) fn occupied(key: &MutableKey) -> &'static str {
    if key.salt().is_empty() {
        PROFILE_OCCUPIED
    } else {
        "Post identity already has a published revision"
    }
}

pub fn profile_key(public_key: &str) -> Result<MutableKey> {
    Ok(MutableKey::new(
        unhex(public_key)?
            .try_into()
            .map_err(|_| anyhow!("Invalid key"))?,
        Vec::new(),
    )?)
}

#[derive(Debug)]
pub struct ExternalRevision(pub SignedRecord);
impl std::fmt::Display for ExternalRevision {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("External revision differs; publication blocked")
    }
}
impl std::error::Error for ExternalRevision {}

/// Called at actual DHT admission, including after a busy destination or a
/// browser storage write. The reader may have advanced since the last GET.
pub fn competing_revision(
    manager: &feedtorrent_posts::PostManager,
    record: &feedtorrent_bep::bep44::MutableRecord,
) -> Result<Option<SignedRecord>> {
    let id = hex(&record.key().target());
    if !manager.followed(&id) {
        return Ok(None);
    }
    Ok(manager.latest_record(&id)?.filter(|known| {
        known.sequence > record.sequence()
            || (known.sequence == record.sequence() && known.value != record.value().as_bytes())
    }))
}

#[derive(Debug)]
pub struct Preflight<'a> {
    pub known: Option<feedtorrent_bep::bep44::MutableRecord>,
    pub observation: Option<&'a SignedRecord>,
}
pub fn preflight<'a>(
    f: &Owned,
    pending: &Pending,
    remote: Option<&'a SignedRecord>,
) -> Result<Preflight<'a>> {
    let key = bep46::parse_magnet(&f.magnet)?;
    let known = f
        .synchronization
        .target
        .as_ref()
        .or(f.synchronization.before_ack.as_ref())
        .or(f.record.as_ref())
        .map(|r| r.verify(&key))
        .transpose()?;
    let mut observation = None;
    if let Some(record) = remote {
        let r = record.verify(&key)?;
        if let Some(k) = &known {
            if key.salt().is_empty()
                && f.published_revision == 0
                && r.sequence() >= k.sequence()
                && r.value() != k.value()
            {
                bail!(PROFILE_OCCUPIED);
            }
            if r.sequence() >= k.sequence() {
                if f.published_revision > 0
                    || f.synchronization.awaiting_observation
                    || f.synchronization.target.is_some()
                {
                    select_mutable(Some(k), r.clone())
                        .with_context(|| ExternalRevision(record.clone()))?;
                } else {
                    select_mutable(Some(k), r.clone())?;
                }
            }
            if r.sequence() > k.sequence() {
                // A changed catalog or an exhausted sequence cannot be superseded here.
                if r.value() != k.value() || r.sequence() == i64::MAX {
                    return Err(ExternalRevision(record.clone()).into());
                }
                if pending.signed.is_none() {
                    observation = Some(record);
                }
            }
        } else {
            bail!(occupied(&key));
        }
    }
    if let Some(record) = &pending.signed {
        let signed = record.verify(&key)?;
        if let Some(newer) = &f.synchronization.before_ack {
            return Err(ExternalRevision(newer.clone()).into());
        }
        if let Some(remote) = remote.filter(|r| r.sequence > signed.sequence()) {
            return Err(ExternalRevision(remote.clone()).into());
        }
    }
    Ok(Preflight { known, observation })
}
pub fn needs_publication_recheck(f: &Owned, key: &MutableKey) -> bool {
    key.salt().is_empty() || f.record.is_some() || f.published_revision > 0
}
/// Compare with the last known record before the new signature replaces it.
/// A writer may have updated the same post while its catalogs were being built.
pub fn check_prepared(
    f: &Owned,
    pending: &Pending,
    latest: Option<&SignedRecord>,
    prepared: &SignedRecord,
) -> Result<()> {
    preflight(f, pending, latest)?;
    if let Some(record) = latest.filter(|r| {
        r.sequence > prepared.sequence
            || r.sequence == prepared.sequence && r.value != prepared.value
    }) {
        return Err(ExternalRevision(record.clone()).into());
    }
    Ok(())
}
pub fn next_sequence(known: Option<i64>, remote: Option<i64>) -> Result<i64> {
    known
        .unwrap_or(-1)
        .max(remote.unwrap_or(-1))
        .checked_add(1)
        .context("BEP 44 sequence exhausted")
}
pub fn next_job(library: &Library, running: &BTreeSet<String>, now: u64) -> Option<String> {
    if running.len() >= MAX_PARALLEL_PUBLICATIONS {
        return None;
    }
    library
        .posts
        .values()
        .filter(|f| !running.contains(&f.id))
        .filter_map(|f| {
            f.pending
                .as_ref()
                .filter(|p| p.retry_at.is_none_or(|at| at <= now))
                .map(|p| (p.id, &f.id))
        })
        .min()
        .map(|(_, id)| id.clone())
}

fn renewable(f: &Owned) -> bool {
    f.active
        && f.synchronization.target.is_none()
        && f.synchronization.unreadable.is_none()
        && f.synchronization.disputed.is_none()
        && f.pending.is_none()
        && f.state == "Published"
        && f.record.is_some()
}

fn due_renewal(
    library: &Library,
    running: &BTreeSet<String>,
    due: impl Fn(&str) -> bool,
) -> Option<String> {
    if running.len() >= MAX_PARALLEL_PUBLICATIONS {
        return None;
    }
    library
        .posts
        .values()
        .find(|f| renewable(f) && !running.contains(&f.id) && due(&f.id))
        .map(|f| f.id.clone())
}

pub fn next_renewal(
    library: &Library,
    running: &BTreeSet<String>,
    due: &BTreeSet<String>,
) -> Option<String> {
    due_renewal(library, running, |id| due.contains(id))
}

/// Ready jobs take precedence over starting a new renewal. Only the
/// host knows which renewals are due on its clock, or if they are paused.
pub fn next_publication(
    library: &Library,
    running: &BTreeSet<String>,
    now: u64,
    renewals: Option<impl Fn(&str) -> bool>,
) -> Option<String> {
    next_job(library, running, now).or_else(|| due_renewal(library, running, renewals?))
}

pub fn queue_renewal(library: &mut Library, id: &str) -> Result<()> {
    if !library.posts.get(id).is_some_and(renewable) {
        bail!("Post cannot be renewed")
    }
    let operation = allocate(library)?;
    let post = library.posts.get_mut(id).unwrap();
    post.pending = Some(Pending::for_reannouncement(post, operation));
    post.state = "Queued".into();
    Ok(())
}

pub fn preparing(library: &Library, id: &str) -> Result<Library> {
    let mut next = library.clone();
    let p = next
        .posts
        .get_mut(id)
        .context("Own post not found")?
        .pending
        .as_mut()
        .context("Publication is no longer pending")?;
    p.retry_at = None;
    p.phase = "Preparing".into();
    Ok(next)
}

/// Building a new edition needs every catalog of the last signed one.
pub fn previous_pages(
    f: &Owned,
    load: impl Fn(&PageRef) -> Result<Previous>,
) -> Result<BTreeMap<u64, Previous>> {
    f.pages
        .iter()
        .map(|(&id, page)| Ok((id, load(page)?)))
        .collect()
}

#[derive(Serialize)]
pub struct ReaderPost {
    pub post: Value,
    previous: BTreeMap<u64, Previous>,
}

/// Readers use only the confirmed edition. An unavailable catalog still
/// reserves its page ID and leaves its dates unknown.
pub fn reader_post(f: &Owned, load: impl Fn(&PageRef) -> Result<Previous>) -> ReaderPost {
    let published = confirmed(f);
    let mut previous = BTreeMap::new();
    let mut dates = BTreeMap::new();
    if let Some(edition) = &published {
        for (&id, page) in &edition.pages {
            let package = load(page).ok();
            dates.insert(id, package.as_ref().and_then(|p| p.dates));
            if let Some(package) = package {
                previous.insert(id, package);
            }
        }
    }
    ReaderPost {
        post: project_draft(f, published.as_ref(), &previous, dates),
        previous,
    }
}

pub fn reader_draft(
    f: &Owned,
    previous: &BTreeMap<u64, Previous>,
    dates: BTreeMap<u64, Option<feedtorrent_posts::dates::Dates>>,
) -> Result<Value> {
    Ok(project_draft(f, confirmed(f).as_ref(), previous, dates))
}

fn project_draft(
    f: &Owned,
    published: Option<&Published>,
    previous: &BTreeMap<u64, Previous>,
    dates: BTreeMap<u64, Option<feedtorrent_posts::dates::Dates>>,
) -> Value {
    let mut view = serde_json::json!({
        "draft": f.draft,
        "revision": f.revision,
        "torrent_ids": reader_torrent_ids(&f.draft),
        "published_dates": {},
        "draft_differs": false,
    });
    // Publication can still refer to a page removed from a newer draft.
    // Keep its ID distinct without advertising an unacknowledged date.
    let mut reserved: BTreeSet<_> = f.pages.keys().copied().collect();
    if let Some(job) = f.pending.as_ref().filter(|p| p.snapshot) {
        reserved.extend(job.draft.pages.iter().map(|page| page.id));
    }
    for page in &f.draft.pages {
        reserved.remove(&page.id);
    }
    reserved.retain(|id| !dates.contains_key(id));
    if !reserved.is_empty() {
        view["reserved_page_ids"] = serde_json::json!(reserved);
    }
    let Some(published) = published else {
        return view;
    };
    let needs_sources = f.draft.pages.iter().any(|p| {
        p.entries
            .iter()
            .any(|e| matches!(e, Entry::Files { .. } | Entry::StoredTorrent { .. }))
    });
    // The streaming and in-memory builders use different page fingerprints.
    // Prefer the confirmed draft. Older posts may only have catalog evidence.
    let matches = synchronization::matches_published_draft(f)
        || (!needs_sources
            && bep46::parse_magnet(&f.magnet)
                .ok()
                .and_then(|key| f.draft.preview(&key, previous).ok())
                .is_some_and(|built| hex(&built.root) == published.root));
    view["published_dates"] = serde_json::json!(dates);
    view["draft_differs"] = serde_json::json!(!matches);
    view
}
#[cfg(test)]
mod renewal_tests;

#[cfg(test)]
mod profile_tests {
    use super::*;

    #[test]
    fn profile_uses_the_bep46_unsalted_target() {
        let key = "8543d3e6115f0f98c944077a4493dcd543e49c739fd998550a1f614ab36ed63e";
        let profile = profile_key(key).unwrap();
        let magnet = format!("magnet:?xs=urn:btpk:{key}");
        assert_eq!(bep46::format_magnet(&profile), magnet);
        assert_eq!(
            hex(&profile.target()),
            "cc3f9d90b572172053626f9980ce261a850d050b"
        );
        for salt in ["00".to_owned(), "00".repeat(32)] {
            let other = bep46::parse_magnet(&format!("{magnet}&s={salt}")).unwrap();
            assert_ne!(other.target(), profile.target());
        }
    }
}
