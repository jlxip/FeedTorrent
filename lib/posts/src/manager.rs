use crate::model::*;
use feedtorrent_bep::{
    bep44::{select_mutable, MutableKey, MutableRecord},
    bep46::{self, TorrentPointer},
    bep49::{self, Feed, ItemContent},
};
use sha1::{Digest, Sha1};
use std::{
    cell::OnceCell,
    collections::{BTreeMap, BTreeSet, VecDeque},
};
#[path = "authorization.rs"]
mod authorization;
#[path = "latest.rs"]
mod latest;
#[path = "news.rs"]
mod news;
#[path = "renewal.rs"]
mod renewal;
#[path = "views.rs"]
mod views;
use renewal::Renewal;
const MAX_WORK: usize = 32;
const MISSING_POST_RETRY_MS: u64 = 5_000;
// Both terminal states avoid immediate rereads. Only a successful read
// can contribute a component to the catalog's replica manifest.
#[derive(Clone, Copy, PartialEq, Eq)]
enum EntryRead {
    Pending,
    Indexed,
    Failed,
}
#[derive(Clone)]
struct Visit {
    origin: Origin,
    // For retention only. A link URI identifies the child, not its parent.
    link_parents: BTreeSet<String>,
    head: bool,
    trusted: bool,
    meta: Option<Feed>,
    ready: bool,
    state: String,
    error: String,
    foreign: Option<String>,
    entries: BTreeMap<usize, EntryView>,
    reads: BTreeMap<usize, EntryRead>,
    stage: bool,
    approve: bool,
    approved: bool,
}
impl Visit {
    fn read_failed(&mut self, index: usize, message: String) {
        self.reads.insert(index, EntryRead::Failed);
        if let Some(entry) = self.entries.get_mut(&index) {
            entry.error = message;
            entry.state = "Error".into();
        }
    }

    fn retry_entries(&mut self, matches: impl Fn(&EntryView) -> bool) {
        for (index, entry) in &mut self.entries {
            let read = self.reads.get(index);
            if matches(entry) && (!entry.error.is_empty() || read == Some(&EntryRead::Failed)) {
                entry.error.clear();
                // Another retry may already be reading this entry.
                if read != Some(&EntryRead::Pending) {
                    self.reads.remove(index);
                }
            }
        }
    }

    fn new(origin: Origin, head: bool) -> Self {
        Self {
            origin,
            link_parents: BTreeSet::new(),
            head,
            trusted: true,
            meta: None,
            ready: false,
            state: "Waiting for metadata".into(),
            error: String::new(),
            foreign: None,
            entries: BTreeMap::new(),
            reads: BTreeMap::new(),
            stage: false,
            approve: false,
            approved: false,
        }
    }
}
#[derive(Clone)]
enum Work {
    Lookup(String),
    RenewalLookup(String),
    RenewalPut(String, MutableRecord),
    Stage(String, String, Role),
    Read(String, String, usize),
    Approve(String, String),
}
#[derive(Clone, Default)]
struct Runtime {
    head: Option<String>,
    head_sequence: Option<i64>,
    error: String,
    next_check: u64,
    checking: bool,
    failures: u32,
    peers: usize,
    last_checked: Option<u64>,
}
#[derive(Clone)]
pub struct PostManager {
    state: Checkpoint,
    pending_news: BTreeSet<String>,
    stamp_news: bool,
    renewals: BTreeMap<String, Renewal>,
    visits: BTreeMap<(String, String), Visit>,
    runtime: BTreeMap<String, Runtime>,
    pending: BTreeMap<WorkId, Work>,
    out: VecDeque<Action>,
    events: VecDeque<Event>,
    next: u64,
    dirty: bool,
    now: u64,
    transfer_states: BTreeMap<String, (String, bool)>,
    content_totals: BTreeMap<(String, String), u64>,
    content_failures: BTreeMap<(String, String), String>,
    authorized: std::collections::BTreeSet<String>,
}
// Derived from one subscription for a single scheduling or snapshot pass.
// Neither pass can change an item's verified parent.
#[derive(Default)]
struct CatalogPass {
    latest: OnceCell<BTreeSet<String>>,
    manual_paths: OnceCell<BTreeSet<String>>,
    history_rows: OnceCell<BTreeMap<String, BTreeSet<usize>>>,
}

// Indexing a catalog does not necessarily request its contents.
#[derive(Clone, Copy)]
struct CatalogSelection<'a> {
    requested: bool,
    mode: Mode,
    history: bool,
    post: &'a str,
    pass: Option<&'a CatalogPass>,
}
impl CatalogSelection<'_> {
    fn manual_only(self) -> bool {
        self.mode == Mode::LatestRecursiveMirror && !self.requested
    }
    fn mirrors_payloads(self) -> bool {
        matches!(self.mode, Mode::MirrorAll | Mode::LatestRecursiveMirror)
    }
    fn automatic_entry(self, manager: &PostManager, row: &EntryView) -> bool {
        match row.kind.as_str() {
            "torrent" => self.mirrors_payloads() && !self.history,
            "catalog" => {
                self.mode != Mode::CurrentCatalog
                    && (!self.history
                        || row.infohash.as_ref().is_some_and(|child| {
                            manager.manual_path_needed(self.post, child, self.pass)
                        }))
            }
            _ => false,
        }
    }
}
impl Subscription {
    fn manual_item(&self, catalog: &str, index: usize) -> bool {
        !self.manual_items.is_empty() && self.manual_items.contains(&(catalog.to_owned(), index))
    }
}
impl Checkpoint {
    fn resume(&mut self, id: &str, approve: bool) -> Result<bool> {
        hash(id)?;
        let paused = self.suppressed.remove(id);
        if approve {
            self.approvals.insert(id.into());
        }
        Ok(paused || approve)
    }
}
impl Default for PostManager {
    fn default() -> Self {
        Self::new()
    }
}
impl PostManager {
    pub fn new() -> Self {
        Self {
            state: Checkpoint::default(),
            pending_news: BTreeSet::new(),
            stamp_news: false,
            renewals: BTreeMap::new(),
            visits: BTreeMap::new(),
            runtime: BTreeMap::new(),
            pending: BTreeMap::new(),
            out: VecDeque::new(),
            events: VecDeque::new(),
            next: 0,
            dirty: false,
            now: 0,
            transfer_states: BTreeMap::new(),
            content_totals: BTreeMap::new(),
            content_failures: BTreeMap::new(),
            authorized: Default::default(),
        }
    }
    pub fn restore(bytes: &[u8]) -> Result<Self> {
        if bytes.len() > 32 * 1024 * 1024 {
            return Err(err("Post checkpoint exceeds 32 MiB"));
        }
        let mut state: Checkpoint = serde_json::from_slice(bytes).map_err(err)?;
        let legacy = state.version == 1;
        if !matches!(state.version, 1..=3) {
            return Err(err("Unsupported post checkpoint version"));
        }
        let mut m = Self::new();
        for (id, s) in &mut state.posts {
            s.config.validate()?;
            let key = identity(&s.magnet)?;
            if hex(&key.target()) != *id {
                return Err(err("Post identity mismatch"));
            }
            // Match follow_with_record for profile magnets saved with an explicit
            // empty salt or other equivalent spellings, including old unfollows.
            if key.salt().is_empty() {
                let uri = bep46::format_magnet(&key);
                if s.magnet != uri {
                    s.magnet = uri;
                    m.dirty = true;
                }
            }
            let mut known = None;
            for record in &s.records {
                known = Some(select_mutable(known.as_ref(), record.verify(&key)?).map_err(err)?);
            }
            for h in &s.manual_catalogs {
                hash(h)?;
            }
            for (h, _) in &s.manual_items {
                hash(h)?;
            }
        }
        for h in state.suppressed.iter().chain(&state.approvals) {
            hash(h)?;
        }
        for (post, refs) in &state.references {
            if !state.posts.contains_key(post) {
                return Err(err("Reference has unknown post"));
            }
            for (id, r) in refs {
                hash(id)?;
                match &r.origin {
                    Origin::Link(uri) => {
                        let link = bep49::TorrentLink::parse(uri).map_err(err)?;
                        if hex(&link.infohash()) != *id {
                            return Err(err("Reference infohash mismatch"));
                        }
                    }
                    Origin::Item(parent, index) => {
                        hash(parent)?;
                        if *index > MAX_METAINFO {
                            return Err(err("Invalid catalog index"));
                        }
                    }
                }
                let mut v = Visit::new(r.origin.clone(), false);
                v.trusted = false;
                v.state = if r.pending {
                    "Pending reference validation"
                } else {
                    "Checking reference"
                }
                .into();
                m.visits.insert((post.clone(), id.clone()), v);
            }
        }
        m.state = state;
        m.validate_latest()?;
        m.initialize_news(legacy)?;
        if m.state.version != 3 {
            m.state.version = 3;
            m.dirty = true;
        }
        Ok(m)
    }
    pub fn checkpoint(&self) -> Result<Vec<u8>> {
        self.encode_checkpoint(self.state.clone())
    }
    /// Preview the permission to persist alongside a resumed transfer. No work
    /// is scheduled until the host commits the change with the matching call.
    pub fn resume_checkpoint(&self, id: &str, approve: bool) -> Result<Vec<u8>> {
        let mut state = self.state.clone();
        state.resume(id, approve)?;
        self.encode_checkpoint(state)
    }
    fn encode_checkpoint(&self, mut state: Checkpoint) -> Result<Vec<u8>> {
        for ((post, id), v) in &self.visits {
            if let Some(r) = state.references.get_mut(post).and_then(|r| r.get_mut(id)) {
                r.pending = !v.ready;
            }
        }
        let bytes = serde_json::to_vec(&state).map_err(err)?;
        if bytes.len() > 32 * 1024 * 1024 {
            return Err(err("Post checkpoint exceeds 32 MiB"));
        }
        Ok(bytes)
    }
    /// Hosts acknowledging exact bytes must persist any representation change
    /// after restore, even when the decoded subscriptions are identical.
    pub fn require_exact_checkpoint(&mut self, saved: &[u8]) -> Result<()> {
        if !self.dirty && self.checkpoint()? != saved {
            self.dirty = true;
        }
        Ok(())
    }
    pub fn dirty(&self) -> bool {
        self.dirty
    }
    pub fn acknowledge_checkpoint(&mut self) {
        self.dirty = false;
    }
    pub fn drain_actions(&mut self) -> Vec<Action> {
        if self.dirty {
            return vec![];
        }
        let count = self.out.len().min(MAX_WORK);
        self.out.drain(..count).collect()
    }
    pub fn drain_events(&mut self) -> Vec<Event> {
        if self.dirty {
            vec![]
        } else {
            self.events.drain(..).collect()
        }
    }
    fn event(&mut self, event: Event) {
        if self.events.len() == 128 {
            self.events.pop_front();
        }
        self.events.push_back(event);
    }
    fn key(&self, id: &str) -> Result<MutableKey> {
        identity(
            &self
                .state
                .posts
                .get(id)
                .ok_or_else(|| err("Post not found"))?
                .magnet,
        )
    }
    pub fn latest_record(&self, id: &str) -> Result<Option<SignedRecord>> {
        Ok(self.known(id)?.as_ref().map(SignedRecord::from_record))
    }
    fn known(&self, id: &str) -> Result<Option<MutableRecord>> {
        let s = self
            .state
            .posts
            .get(id)
            .ok_or_else(|| err("Post not found"))?;
        let key = identity(&s.magnet)?;
        s.records.last().map(|r| r.verify(&key)).transpose()
    }
    // Metadata staging starts an ordinary long-lived transfer. Waiting for a
    // missing swarm must not occupy the short-operation budget indefinitely.
    fn at_capacity(&self) -> bool {
        self.out.len() >= MAX_WORK
            || self
                .pending
                .values()
                .filter(|w| !matches!(w, Work::Stage(..)))
                .take(MAX_WORK)
                .count()
                >= MAX_WORK
    }
    fn new_work(&mut self, work: Work) -> Option<WorkId> {
        if self.at_capacity() {
            return None;
        }
        self.next = self.next.checked_add(1)?;
        let id = WorkId(self.next);
        self.pending.insert(id, work);
        Some(id)
    }
    pub fn retention_edges(&self) -> Vec<(String, String)> {
        let mut out = vec![];
        for ((_, parent), v) in &self.visits {
            for entry in v.entries.values() {
                if let Some(child) = &entry.infohash {
                    out.push((parent.clone(), child.clone()));
                }
            }
            if let Some(meta) = &v.meta {
                for link in [
                    meta.fields().previous.as_ref(),
                    meta.fields().archive_next.as_ref(),
                ]
                .into_iter()
                .flatten()
                {
                    out.push((parent.clone(), hex(&link.infohash())));
                }
            }
        }
        out
    }
    /// Retention metadata, never authority to start a download.
    pub fn retention_references(&self) -> Vec<(String, String, Option<String>)> {
        self.state
            .references
            .iter()
            .filter(|(post, _)| {
                self.followed(post)
                    && self.state.posts[*post].config.mode != Mode::LatestRecursiveMirror
            })
            .flat_map(|(post, refs)| {
                refs.iter().map(move |(id, r)| {
                    let parent = match &r.origin {
                        Origin::Item(parent, _) => Some(parent.clone()),
                        Origin::Link(_) => None,
                    };
                    (post.clone(), id.clone(), parent)
                })
            })
            .collect()
    }
    fn visit(&mut self, post: &str, id: &str, origin: Origin, head: bool) {
        let refs = self.state.references.entry(post.into()).or_default();
        if refs.get(id).is_none_or(|r| r.origin != origin) {
            refs.insert(
                id.into(),
                Reference {
                    origin: origin.clone(),
                    pending: true,
                },
            );
            self.dirty = true;
        }
        let v = self
            .visits
            .entry((post.into(), id.into()))
            .or_insert_with(|| Visit::new(origin.clone(), head));
        v.origin = origin;
        let promote = head && !v.head;
        v.head |= head;
        v.trusted = true;
        if promote {
            v.foreign = None;
            v.error.clear();
            // The same catalog may already be staging. Only completed
            // metadata needs a fresh check under its new role as head.
            if v.meta.take().is_some() {
                v.stage = false;
                v.reads.retain(|_, state| *state != EntryRead::Pending);
                self.retire_reads(Some(post), id);
            }
        }
    }
    pub fn start(&mut self, now: u64) {
        self.now = now;
        for id in self.state.posts.keys().cloned().collect::<Vec<_>>() {
            self.runtime.insert(id.clone(), Runtime::default());
            if self.state.posts[&id].followed {
                if let Ok(key) = self.key(&id) {
                    self.out.push_back(Action::Watch {
                        post: id.clone(),
                        key,
                        known: self.known(&id).ok().flatten(),
                    });
                }
                if self.known(&id).ok().flatten().is_some() {
                    self.renewals.insert(id.clone(), Renewal::due(now));
                }
                let records = self.state.posts[&id].records.clone();
                for r in records {
                    if let Ok(record) = r.verify(&self.key(&id).unwrap()) {
                        self.remember_pointer(&id, record);
                    }
                }
            }
        }
        self.tick(now);
    }
    pub fn follow(&mut self, uri: &str, config: Config, now: u64) -> Result<String> {
        self.follow_with_record(uri, config, now, None)
    }
    pub fn follow_with_record(
        &mut self,
        uri: &str,
        config: Config,
        now: u64,
        cached: Option<MutableRecord>,
    ) -> Result<String> {
        config.validate()?;
        let key = identity(uri)?;
        let id = hex(&key.target());
        let refollow = self.state.posts.get(&id).is_some_and(|s| !s.followed);
        self.now = now;
        let s = self
            .state
            .posts
            .entry(id.clone())
            .or_insert_with(|| Subscription {
                magnet: bep46::format_magnet(&key),
                config: config.clone(),
                followed: true,
                generation: 0,
                records: vec![],
                manual_catalogs: Default::default(),
                manual_items: Default::default(),
            });
        if refollow {
            s.generation = s
                .generation
                .checked_add(1)
                .ok_or_else(|| err("Too many subscriptions"))?;
        }
        s.followed = true;
        s.config = config;
        let known = self.known(&id)?;
        if refollow {
            self.pending_news.insert(id.clone());
            // A new subscription retries its current catalog, while unrelated
            // manually stopped torrents keep their durable suppression.
            if let Some(record) = &known {
                self.restore_head(&id, record)?;
                if let Some(head) = self.runtime.get(&id).and_then(|r| r.head.clone()) {
                    // A previous subscription may still have indexed files
                    // awaiting cleanup. Revalidate and claim the current head
                    // through Stage before reusing those cached metadata.
                    self.visits.remove(&(id.clone(), head.clone()));
                    self.visit(&id, &head, Origin::Link(target_uri(&head)), true);
                    self.retry_catalog(&id, &head);
                }
            }
        }
        self.runtime.entry(id.clone()).or_default().next_check = now;
        if known.is_some() {
            self.renewals
                .entry(id.clone())
                .or_insert_with(|| Renewal::due(now));
        }
        self.dirty = true;
        self.out.push_back(Action::Watch {
            post: id.clone(),
            key,
            known,
        });
        // A verified preview can stage immediately. Its renewal lookup also
        // checks for updates, so avoid scheduling a separate initial lookup.
        if let Some(record) = cached {
            match self.receive_record(&id, record, now) {
                Ok(()) => return Ok(id),
                Err(error) => self.notice(&id, error.to_string()),
            }
        }
        self.tick(now);
        Ok(id)
    }
    /// Identifies a continuous follow of this post within one running manager.
    /// Hosts must distinguish sessions when accepting requests across restarts.
    pub fn subscription_generation(&self, id: &str) -> Option<u64> {
        self.state
            .posts
            .get(id)
            .filter(|post| post.followed)
            .map(|post| post.generation)
    }

    pub fn config(&self, id: &str) -> Option<&Config> {
        self.state
            .posts
            .get(id)
            .filter(|post| post.followed)
            .map(|post| &post.config)
    }

    pub fn configure(&mut self, id: &str, config: Config) -> Result<()> {
        config.validate()?;
        self.state
            .posts
            .get_mut(id)
            .filter(|post| post.followed)
            .ok_or_else(|| err("Post not found"))?
            .config = config;
        self.dirty = true;
        self.tick(self.now);
        Ok(())
    }
    pub fn unfollow(&mut self, id: &str) -> Result<()> {
        let key = self.prepare_unfollow(id)?;
        self.out.push_back(Action::Unwatch {
            post: id.into(),
            key,
        });
        Ok(())
    }
    /// For hosts committing a private copy. Unsubscribe the returned key
    /// on commit, before the next network poll, instead of queuing Unwatch.
    #[must_use = "unsubscribe the returned key only after committing the change"]
    pub fn prepare_unfollow(&mut self, id: &str) -> Result<MutableKey> {
        let key = self.key(id)?;
        self.state.posts.get_mut(id).unwrap().followed = false;
        self.pending_news.remove(id);
        self.renewals.remove(id);
        if let Some(r) = self.runtime.get_mut(id) {
            r.checking = false;
        }
        self.dirty = true;
        self.out.retain(|a| action_post(a) != id);
        // Pinned and shared catalogs may survive. Clear the flags which
        // would otherwise keep a subsequent follow from scheduling work.
        let pending: Vec<_> = self
            .pending
            .iter()
            .filter_map(|(&work, item)| (work_post(item) == id).then_some(work))
            .collect();
        for work in pending {
            self.cancel(work);
        }
        Ok(key)
    }
    pub fn refresh(&mut self, id: &str, now: u64) -> Result<()> {
        if !self.state.posts.get(id).is_some_and(|s| s.followed) {
            return Err(err("Post not followed"));
        }
        self.runtime.entry(id.into()).or_default().next_check = now;
        self.content_failures.retain(|(f, _), _| f != id);
        for ((owner, _), v) in &mut self.visits {
            if owner == id {
                v.error.clear();
                v.retry_entries(|_| true);
            }
        }
        self.tick(now);
        Ok(())
    }
    pub fn notice(&mut self, id: &str, message: String) {
        self.event(Event::Attention {
            post: id.into(),
            message: message.clone(),
        });
        if let Some(r) = self.runtime.get_mut(id) {
            r.error = message;
        }
    }
    pub fn update_peers(&mut self, id: &str, count: usize) {
        if let Some(r) = self.runtime.get_mut(id) {
            r.peers = count;
        }
    }
    pub fn receive_record(&mut self, id: &str, record: MutableRecord, now: u64) -> Result<()> {
        self.now = now;
        if !self.followed(id) {
            return Err(err("Post not followed"));
        }
        let key = self.key(id)?;
        record.verify_for(&key).map_err(err)?;
        let old = self.known(id)?;
        let r = select_mutable(old.as_ref(), record).map_err(|error| {
            if matches!(error, feedtorrent_bep::bep44::ValidationError::Conflict) {
                self.invalidate_renewal(id);
            }
            err(error)
        })?;
        if old.as_ref().is_none_or(|o| r.sequence() > o.sequence()) {
            if let Some(renewal) = self.renewals.get_mut(id) {
                renewal.blocked_until = 0;
            }
            self.state
                .posts
                .get_mut(id)
                .unwrap()
                .records
                .push(SignedRecord::from_record(&r));
            self.pending_news.insert(id.to_owned());
            self.dirty = true;
            self.event(Event::RecordAccepted {
                post: id.into(),
                sequence: r.sequence(),
                infohash: bep46::decode_payload(r.value()).ok(),
            });
            self.out
                .retain(|a| !matches!(a,Action::Relay{post,..}if post==id));
            self.out.push_back(Action::Relay {
                post: id.into(),
                record: r.clone(),
            });
        }
        self.renewals
            .entry(id.into())
            .or_insert_with(|| Renewal::due(now));
        self.remember_pointer(id, r);
        self.tick(now);
        Ok(())
    }
    // After an unsubscribe and restart there is no runtime head. Recover
    // just the last readable catalog, without authorizing older visits or
    // replacing the signed high-water record used for lookup and renewal.
    fn restore_head(&mut self, id: &str, latest: &MutableRecord) -> Result<()> {
        if bep46::decode_payload(latest.value()).is_err() {
            for earlier in self.state.posts[id].records.iter().rev().skip(1) {
                let record = earlier.verify(latest.key())?;
                if bep46::decode_payload(record.value()).is_ok() {
                    self.remember_pointer(id, record);
                    break;
                }
            }
        }
        self.remember_pointer(id, latest.clone());
        Ok(())
    }
    fn remember_pointer(&mut self, id: &str, record: MutableRecord) {
        let key = self.key(id).unwrap();
        match TorrentPointer::from_record(&key, record) {
            Ok(p) => {
                let hash = hex(&p.infohash());
                let r = self.runtime.entry(id.into()).or_default();
                r.head = Some(hash.clone());
                r.head_sequence = Some(p.record().sequence());
                r.error.clear();
                self.visit(id, &hash, Origin::Link(target_uri(&hash)), true);
            }
            Err(e) => self.notice(id, format!("Unsupported post update: {e}")),
        }
    }
    pub fn lookup_observation(&mut self, work: WorkId, record: MutableRecord, now: u64) {
        let (id, renewal) = match self.pending.get(&work) {
            Some(Work::Lookup(id)) => (id.clone(), false),
            Some(Work::RenewalLookup(id)) => (id.clone(), true),
            _ => return,
        };
        let result = if renewal {
            self.receive_renewal_record(&id, record, now)
        } else {
            self.receive_record(&id, record, now)
        };
        if let Err(error) = result {
            self.notice(&id, error.to_string());
        }
    }

    pub fn lookup_result(&mut self, work: WorkId, result: Result<Option<MutableRecord>>, now: u64) {
        let Some(Work::Lookup(id)) = self.pending.remove(&work) else {
            return;
        };
        let r = self.runtime.entry(id.clone()).or_default();
        r.checking = false;
        r.last_checked = Some(now);
        match result {
            Ok(Some(record)) => {
                self.runtime.get_mut(&id).unwrap().failures = 0;
                if let Err(e) = self.receive_record(&id, record, now) {
                    self.notice(&id, e.to_string())
                }
            }
            Ok(None) => {
                if self.runtime[&id].head.is_none() {
                    self.notice(&id, "Waiting for a published catalog".into());
                    // A lookup started before DHT bootstrap can miss an existing
                    // record. Retry soon, then back off for genuinely missing posts.
                    let r = self.runtime.get_mut(&id).unwrap();
                    r.failures = r.failures.saturating_add(1);
                    r.next_check = now.saturating_add(
                        (MISSING_POST_RETRY_MS << r.failures.saturating_sub(1).min(8)).min(POLL_MS),
                    );
                }
            }
            Err(e) => {
                self.notice(&id, e.to_string());
                let r = self.runtime.get_mut(&id).unwrap();
                r.failures = r.failures.saturating_add(1);
                r.next_check = now.saturating_add(
                    (30_000u64 << r.failures.min(5).saturating_sub(1)).min(POLL_MS),
                );
            }
        }
    }
    // The compound key orders a subscription's catalogs by hash.
    fn catalogs_for<'a>(&'a self, post: &'a str) -> impl Iterator<Item = (&'a str, &'a Visit)> {
        self.visits
            .range((post.to_owned(), String::new())..)
            .take_while(move |((owner, _), _)| owner == post)
            .map(|((_, hash), v)| (hash.as_str(), v))
    }

    fn select_catalog<'a>(
        &self,
        post: &'a str,
        id: &str,
        pass: Option<&'a CatalogPass>,
    ) -> CatalogSelection<'a> {
        let s = &self.state.posts[post];
        let mode = s.config.mode;
        let head = self
            .runtime
            .get(post)
            .is_some_and(|r| r.head.as_deref() == Some(id));
        let single = OnceCell::new();
        let tree = pass.map_or(&single, |p| &p.latest);
        let history = mode == Mode::LatestRecursiveMirror
            && !head
            && !tree.get_or_init(|| self.latest_assets(post).0).contains(id);
        let requested = s.followed
            && (s.manual_catalogs.contains(id)
                || match mode {
                    Mode::CurrentCatalog => self.state.approvals.contains(id) || head,
                    Mode::LatestRecursiveMirror => {
                        !history || self.manual_path_needed(post, id, pass)
                    }
                    Mode::MirrorCatalogs | Mode::MirrorAll => true,
                });
        CatalogSelection {
            requested,
            mode,
            history,
            post,
            pass,
        }
    }

    fn desired(&self, post: &str, id: &str) -> bool {
        self.followed(post) && self.select_catalog(post, id, None).requested
    }

    // A reference identifies a row to recheck. Only verified metadata
    // can start staging, and no Download once permission is implied.
    pub(super) fn catalog_source(&self, post: &str, child: &str) -> Option<(&str, usize)> {
        if self.state.suppressed.contains(child)
            || !(self.state.posts[post].manual_catalogs.contains(child)
                || self.transfer_states.contains_key(child))
        {
            return None;
        }
        match &self.state.references.get(post)?.get(child)?.origin {
            Origin::Item(parent, index) => Some((parent, *index)),
            Origin::Link(_) => None,
        }
    }

    fn history_rows(&self, post: &str) -> BTreeMap<String, BTreeSet<usize>> {
        let mut rows = BTreeMap::<String, BTreeSet<usize>>::new();
        for (parent, index) in &self.state.posts[post].manual_items {
            rows.entry(parent.clone()).or_default().insert(*index);
        }
        if let Some(refs) = self.state.references.get(post) {
            for id in refs.keys() {
                if let Some((parent, index)) = self.catalog_source(post, id) {
                    rows.entry(parent.to_owned()).or_default().insert(index);
                }
            }
        }
        rows
    }

    pub(super) fn allowed(&self, post: &str, id: &str, size: u64) -> bool {
        !self.state.suppressed.contains(id)
            && (self.state.approvals.contains(id)
                || self.state.posts[post]
                    .config
                    .automatic_limit
                    .is_none_or(|max| size <= max))
    }
    pub fn suppressed(&self, id: &str) -> bool {
        self.state.suppressed.contains(id)
    }
    fn retire_transfer(&mut self, id: &str) {
        self.pending.retain(|_, work| !matches!(work,Work::Stage(_,target,_)|Work::Approve(_,target) if target == id));
        self.out.retain(|action| !matches!(action,Action::Stage{id:target,..}|Action::Approve{id:target,..} if target == id));
    }
    pub fn suppress(&mut self, id: &str) -> Result<()> {
        hash(id)?;
        self.state.suppressed.insert(id.into());
        self.state.approvals.remove(id);
        self.dirty = true;
        self.retire_transfer(id);
        for ((_, target), v) in &mut self.visits {
            if target == id {
                v.stage = false;
                v.approve = false;
                v.state = "Paused or removed".into();
            }
        }
        Ok(())
    }
    /// Resume metadata discovery under the existing download policy.
    pub fn resume_metadata(&mut self, id: &str) -> Result<()> {
        self.resume(id, false)
    }
    pub fn approve_once(&mut self, id: &str) -> Result<()> {
        self.resume(id, true)
    }
    fn resume(&mut self, id: &str, approve: bool) -> Result<()> {
        if !self.state.resume(id, approve)? {
            return Ok(());
        }
        self.content_failures.retain(|(_, h), _| h != id);
        self.dirty = true;
        for ((_, target), v) in &mut self.visits {
            if target == id {
                // A concurrent permission change does not retire active work.
                v.error.clear();
            }
            v.retry_entries(|entry| entry.infohash.as_deref() == Some(id));
        }
        self.tick(self.now);
        Ok(())
    }
    pub fn open_catalog(&mut self, post: &str, id: &str) -> Result<()> {
        if !self
            .visits
            .get(&(post.into(), id.into()))
            .is_some_and(|v| v.trusted)
        {
            return Err(err("Catalog is not referenced by this post"));
        }
        self.state
            .posts
            .get_mut(post)
            .ok_or_else(|| err("Post not found"))?
            .manual_catalogs
            .insert(id.into());
        self.retry_catalog(post, id);
        self.dirty = true;
        self.tick(self.now);
        Ok(())
    }
    fn retry_catalog(&mut self, post: &str, id: &str) {
        // Retry metadata under the configured size limit, without granting
        // Download once permission to the payload.
        self.state.suppressed.remove(id);
        if let Some(v) = self.visits.get_mut(&(post.into(), id.into())) {
            v.error.clear();
            if v.meta.is_none() {
                if !self.transfer_states.contains_key(id) {
                    v.state = "Waiting for metadata".into();
                }
                if let Origin::Item(parent, index) = v.origin.clone() {
                    if let Some(source) = self.visits.get_mut(&(post.into(), parent)) {
                        source.retry_entries(|entry| entry.index == index);
                    }
                }
            }
        }
    }
    pub fn download_item(&mut self, post: &str, catalog: &str, index: usize) -> Result<String> {
        let v = self
            .visits
            .get(&(post.into(), catalog.into()))
            .ok_or_else(|| err("Catalog not found"))?;
        if !v.ready || !v.trusted {
            return Err(err("Catalog files are not available"));
        }
        let item = v.entries.get(&index).ok_or_else(|| err("Item not found"))?;
        if !matches!(item.kind.as_str(), "torrent" | "catalog") {
            return Err(err("Item is not a downloadable torrent"));
        }
        let id = item
            .infohash
            .clone()
            .ok_or_else(|| err("Item metadata pending"))?;
        if item.kind == "catalog" {
            self.visit(post, &id, Origin::Item(catalog.into(), index), false);
            self.state
                .posts
                .get_mut(post)
                .unwrap()
                .manual_catalogs
                .insert(id.clone());
        }
        self.state
            .posts
            .get_mut(post)
            .unwrap()
            .manual_items
            .insert((catalog.into(), index));
        self.state
            .manual_downloads
            .entry(post.into())
            .or_default()
            .insert(id.clone());
        self.dirty = true;
        self.state
            .resolved_manual
            .entry(post.into())
            .or_default()
            .insert((catalog.into(), index));
        self.approve_once(&id)?;
        Ok(id)
    }
    pub fn transfer(&mut self, id: &str, state: String, ready: bool) {
        self.transfer_states
            .insert(id.into(), (state.clone(), ready));
        for ((_, h), v) in &mut self.visits {
            if h == id {
                if v.ready != ready {
                    self.dirty = true;
                }
                v.ready = ready;
                if v.meta.is_some() && !v.approved && state != "Paused" && state != "Error" {
                    if state != "Waiting for metadata" {
                        v.state = if ready {
                            state.clone()
                        } else {
                            v.state.clone()
                        };
                    }
                } else {
                    v.state = state.clone();
                }
            }
        }
    }
    pub fn metadata(
        &mut self,
        work: WorkId,
        description: Description,
        info: Vec<u8>,
        payload_enabled: bool,
    ) -> Result<()> {
        if !description.error.is_empty() && self.pending.contains_key(&work) {
            self.fail(work, description.error.clone());
            return Err(err(description.error));
        }
        let Some(Work::Stage(post, id, role)) = self.pending.remove(&work) else {
            return Ok(());
        };
        if description.id != id {
            return self.metadata_failure(&post, &id, "Metadata infohash mismatch");
        }
        if role == Role::Content {
            return self.content_metadata(&post, &id, description.total, payload_enabled);
        }
        let result: Result<Feed> = (|| {
            let catalog = Feed::from_info(&info).map_err(err)?;
            catalog.verify_infohash(hash(&id)?).map_err(err)?;
            Ok(catalog)
        })();
        let catalog = match result {
            Ok(c) => c,
            Err(e) => return self.metadata_failure(&post, &id, &e.to_string()),
        };
        let key = self.key(&post)?;
        let own = self.visits[&(post.clone(), id.clone())].head;
        let foreign = if !own {
            catalog
                .fields()
                .source
                .as_ref()
                .filter(|k| *k != &key)
                .map(bep46::format_magnet)
        } else {
            None
        };
        let links = [
            catalog.fields().previous.clone(),
            catalog.fields().archive_next.clone(),
        ];
        let total = catalog.total_length();
        let v = self.visits.get_mut(&(post.clone(), id.clone())).unwrap();
        v.meta = Some(catalog);
        v.foreign = foreign.clone();
        v.approved = payload_enabled;
        v.stage = true;
        v.error.clear();
        v.state = if foreign.is_some() {
            "External post"
        } else if self.state.suppressed.contains(&id) {
            "Paused or removed"
        } else if payload_enabled {
            "Downloading"
        } else {
            "Checking"
        }
        .into();
        if foreign.is_none() {
            for link in links.into_iter().flatten() {
                let next = hex(&link.infohash());
                self.visit(&post, &next, Origin::Link(link.uri().into()), false);
                self.visits
                    .get_mut(&(post.clone(), next))
                    .unwrap()
                    .link_parents
                    .insert(id.clone());
            }
            if !payload_enabled && self.desired(&post, &id) && self.allowed(&post, &id, total) {
                self.queue_approval(&post, &id);
            }
        }
        Ok(())
    }
    fn metadata_failure(&mut self, post: &str, id: &str, message: &str) -> Result<()> {
        if let Some(v) = self.visits.get_mut(&(post.into(), id.into())) {
            v.error = message.into();
            v.state = "Error".into();
            v.stage = false;
        }
        Err(err(message))
    }
    fn content_metadata(&mut self, post: &str, id: &str, total: u64, approved: bool) -> Result<()> {
        self.content_totals.insert((post.into(), id.into()), total);
        if approved {
            self.authorized.insert(id.into());
        }
        if !approved && self.can_approve(post, id) {
            self.queue_approval(post, id);
        }
        Ok(())
    }
    pub fn can_approve(&self, post: &str, id: &str) -> bool {
        let Some(s) = self.state.posts.get(post) else {
            return false;
        };
        if !s.followed {
            return false;
        }
        if let Some(v) = self.visits.get(&(post.into(), id.into())) {
            return v.trusted
                && v.foreign.is_none()
                && self.desired(post, id)
                && v.meta
                    .as_ref()
                    .is_some_and(|m| self.allowed(post, id, m.total_length()));
        }
        let wanted = self.content_wanted(post, id);
        wanted
            && !self
                .content_failures
                .contains_key(&(post.into(), id.into()))
            && self
                .content_totals
                .get(&(post.into(), id.into()))
                .is_some_and(|size| self.allowed(post, id, *size))
    }
    fn retire_reads(&mut self, owner: Option<&str>, id: &str) {
        let retired = |post: &str, catalog: &str| catalog == id && owner.is_none_or(|p| p == post);
        self.pending.retain(
            |_, work| !matches!(work, Work::Read(post, catalog, _) if retired(post, catalog)),
        );
        self.out.retain(
            |action| !matches!(action, Action::Read {post,catalog,..} if retired(post,catalog)),
        );
    }
    pub fn removed(&mut self, id: &str) {
        self.retire_transfer(id);
        self.retire_reads(None, id);
        self.transfer_states.remove(id);
        self.authorized.remove(id);
        self.content_totals.retain(|(_, h), _| h != id);
        for ((_, h), v) in &mut self.visits {
            if h == id {
                v.ready = false;
                v.stage = false;
                v.approve = false;
                v.approved = false;
                v.meta = None;
                v.entries.clear();
                v.reads.clear();
            }
        }
    }
    fn queue_approval(&mut self, post: &str, id: &str) {
        if self
            .pending
            .values()
            .any(|w| matches!(w,Work::Approve(_,h)if h==id))
        {
            return;
        }
        if let Some(work) = self.new_work(Work::Approve(post.into(), id.into())) {
            if let Some(v) = self.visits.get_mut(&(post.into(), id.into())) {
                v.approve = true;
            }
            self.out.push_back(Action::Approve {
                work,
                post: post.into(),
                id: id.into(),
            });
        }
    }
    pub fn approved(&mut self, work: WorkId) {
        if let Some(Work::Approve(post, id)) = self.pending.remove(&work) {
            self.authorized.insert(id.clone());
            if let Some(v) = self.visits.get_mut(&(post, id)) {
                v.approve = false;
                v.approved = true;
                v.state = "Downloading".into();
            }
        }
    }
    pub fn fail(&mut self, work: WorkId, message: String) {
        if let Some(Work::RenewalLookup(post) | Work::RenewalPut(post, _)) =
            self.pending.get(&work).cloned()
        {
            self.pending.remove(&work);
            self.renewal_failed(&post, message, self.now);
            return;
        }
        if let Some(w) = self.pending.remove(&work) {
            self.event(Event::WorkFailed {
                work,
                message: message.clone(),
            });
            match w {
                Work::RenewalLookup(_) | Work::RenewalPut(_, _) => unreachable!(),
                Work::Lookup(post) => {
                    let r = self.runtime.entry(post).or_default();
                    r.checking = false;
                    r.error = message;
                    r.next_check = self.now.saturating_add(30_000);
                }
                Work::Stage(post, id, _) | Work::Approve(post, id) => {
                    self.content_failures
                        .insert((post.clone(), id.clone()), message.clone());
                    for ((owner, _), v) in &mut self.visits {
                        if owner == &post {
                            for e in v.entries.values_mut() {
                                if e.infohash.as_deref() == Some(&id) {
                                    e.error = message.clone();
                                    e.state = "Error".into();
                                }
                            }
                        }
                    }
                    if let Some(v) = self.visits.get_mut(&(post.clone(), id)) {
                        v.error = message.clone();
                        v.stage = false;
                        v.approve = false;
                        v.state = "Error".into();
                    }
                    self.notice(&post, message);
                }
                Work::Read(post, catalog, index) => {
                    if let Some(v) = self.visits.get_mut(&(post, catalog)) {
                        v.read_failed(index, message);
                    }
                }
            }
        }
    }
    /// Inspect a verified catalog entry through a host-supplied reader. Large
    /// opaque files are hashed in fixed buffers, never accumulated in memory.
    pub fn item_from_reader<R: std::io::Read, F: FnOnce(&[u8]) -> Option<Description>>(
        &mut self,
        work: WorkId,
        mut reader: R,
        describe: F,
    ) -> Result<()> {
        let Some(Work::Read(post, catalog, index)) = self.pending.get(&work).cloned() else {
            return Ok(());
        };
        let entry = self.visits[&(post.clone(), catalog.clone())]
            .meta
            .as_ref()
            .and_then(|m| m.entries().get(index))
            .ok_or_else(|| err("Unknown catalog item"))?;
        let length = entry.length();
        let expected = entry.sha1();
        let mut digest = Sha1::new();
        let mut count = 0u64;
        let mut data = Vec::new();
        let mut buffer = [0u8; 65536];
        loop {
            let n = reader.read(&mut buffer).map_err(err)?;
            if n == 0 {
                break;
            }
            count = count
                .checked_add(n as u64)
                .ok_or_else(|| err("Item length overflow"))?;
            if count > length {
                return Err(err("Catalog item length mismatch"));
            }
            digest.update(&buffer[..n]);
            if length <= MAX_METAINFO as u64 {
                data.extend_from_slice(&buffer[..n]);
            }
        }
        if count != length || expected.is_some_and(|h| <[u8; 20]>::from(digest.finalize()) != h) {
            return Err(err("Catalog item SHA-1 mismatch"));
        }
        if length <= MAX_METAINFO as u64 {
            let d = describe(&data);
            self.item(work, data, d)
        } else {
            self.pending.remove(&work);
            let v = self.visits.get_mut(&(post, catalog)).unwrap();
            v.reads.insert(index, EntryRead::Indexed);
            let row = v.entries.get_mut(&index).unwrap();
            row.kind = "file".into();
            row.state = "Available".into();
            row.error.clear();
            Ok(())
        }
    }
    pub fn item(
        &mut self,
        work: WorkId,
        data: Vec<u8>,
        description: Option<Description>,
    ) -> Result<()> {
        let Some(Work::Read(post, catalog, index)) = self.pending.remove(&work) else {
            return Ok(());
        };
        let key = (post.clone(), catalog.clone());
        let file = self.visits[&key]
            .meta
            .as_ref()
            .and_then(|f| f.entries().get(index))
            .cloned()
            .ok_or_else(|| err("Unknown catalog item"))?;
        let result = (|| {
            if data.len() as u64 != file.length()
                || file
                    .sha1()
                    .is_some_and(|h| <[u8; 20]>::from(Sha1::digest(&data)) != h)
            {
                return Err(err("Catalog item SHA-1 mismatch"));
            }
            Ok(())
        })();
        if let Err(e) = result {
            let v = self.visits.get_mut(&key).unwrap();
            v.read_failed(index, e.to_string());
            return Err(e);
        }
        let mut row = self.visits[&key].entries[&index].clone();
        row.state = "Available".into();
        row.error.clear();
        let mut stage = None;
        match bep49::inspect_item(&data) {
            ItemContent::Opaque(_) => {
                row.kind = if description.as_ref().is_some_and(|d| !d.error.is_empty()) {
                    "unsupported"
                } else {
                    "file"
                }
                .into();
                if let Some(d) = description {
                    row.error = d.error;
                }
            }
            ItemContent::Torrent(t) => {
                let id = hex(&t.infohash());
                row.infohash = Some(id.clone());
                row.kind = if t.is_feed() { "catalog" } else { "torrent" }.into();
                if let Some(d) = description {
                    row.total = Some(d.total);
                    row.files = d.files;
                    if !d.name.is_empty() {
                        row.name = d.name;
                    }
                    if !d.error.is_empty() {
                        row.kind = "unsupported".into();
                        row.error = d.error;
                    }
                }
                if t.is_feed() {
                    match Feed::from_metainfo(&data) {
                        Ok(nested) => {
                            if let Some(source) = nested.fields().source.as_ref() {
                                if source != &self.key(&post)? {
                                    row.kind = "external_post".into();
                                    row.post_magnet = Some(bep46::format_magnet(source));
                                }
                            }
                        }
                        Err(e) => {
                            row.kind = "unsupported".into();
                            row.error = e.to_string();
                        }
                    }
                }
                let s = &self.state.posts[&post];
                let manual = s.manual_item(&catalog, index);
                if manual {
                    self.state
                        .resolved_manual
                        .entry(post.clone())
                        .or_default()
                        .insert((catalog.clone(), index));
                    self.state
                        .manual_downloads
                        .entry(post.clone())
                        .or_default()
                        .insert(id.clone());
                    self.dirty = true;
                }
                let automatic = || {
                    self.select_catalog(&post, &catalog, None)
                        .automatic_entry(self, &row)
                };
                if matches!(row.kind.as_str(), "catalog" | "torrent")
                    && s.followed
                    && !self.state.suppressed.contains(&id)
                    && (manual
                        || automatic()
                        || (row.kind == "catalog"
                            && self.catalog_source(&post, &id) == Some((catalog.as_str(), index))))
                {
                    let role = if row.kind == "catalog" {
                        Role::Catalog
                    } else {
                        Role::Content
                    };
                    if role == Role::Catalog {
                        self.visit(&post, &id, Origin::Item(catalog.clone(), index), false);
                    }
                    let loaded = if role == Role::Catalog {
                        self.visits
                            .get(&(post.clone(), id.clone()))
                            .is_some_and(|v| v.meta.is_some() || v.stage)
                    } else {
                        self.content_totals
                            .contains_key(&(post.clone(), id.clone()))
                    };
                    if !loaded
                        && !self
                            .pending
                            .values()
                            .any(|w| matches!(w,Work::Stage(f,h,_)if f==&post && h==&id))
                    {
                        stage = Some((id, role));
                    }
                }
            }
        }
        let v = self.visits.get_mut(&key).unwrap();
        v.entries.insert(index, row);
        v.reads.insert(index, EntryRead::Indexed);
        if let Some((id, role)) = stage {
            if let Some(work) = self.new_work(Work::Stage(post.clone(), id.clone(), role)) {
                if let Some(v) = self.visits.get_mut(&(post.clone(), id.clone())) {
                    v.stage = true;
                }
                self.out.push_back(Action::Stage {
                    work,
                    post,
                    id,
                    source: Source::Torrent(data),
                    role,
                });
            }
        }
        Ok(())
    }
    pub fn tick(&mut self, now: u64) {
        self.now = self.now.max(now);
        self.schedule_renewals();
        for post in self.state.posts.keys().cloned().collect::<Vec<_>>() {
            if !self.state.posts[&post].followed {
                continue;
            }
            let r = self.runtime.entry(post.clone()).or_default();
            if !r.checking
                && r.next_check <= self.now
                && !self.renewals.get(&post).is_some_and(|r| r.active)
            {
                if let Some(work) = self.new_work(Work::Lookup(post.clone())) {
                    let key = self.key(&post).unwrap();
                    let r = self.runtime.get_mut(&post).unwrap();
                    r.checking = true;
                    r.next_check = self.now.saturating_add(POLL_MS);
                    self.out.push_back(Action::Lookup { work, post, key });
                }
            }
        }
        for (post, id) in self.content_totals.keys().cloned().collect::<Vec<_>>() {
            if !self.authorized.contains(&id) && self.can_approve(&post, &id) {
                self.queue_approval(&post, &id);
            }
        }
        self.schedule_catalogs();
        self.update_latest();
    }

    fn schedule_catalogs(&mut self) {
        if self.at_capacity() {
            return;
        }
        let visits = self.visits.keys().cloned().collect::<Vec<_>>();
        // Scheduling queues work but cannot add a verified edge. Recompute
        // membership on the next tick, after the host has delivered results.
        for group in visits.chunk_by(|a, b| a.0 == b.0) {
            let post = &group[0].0;
            if !self.followed(post) {
                continue;
            }
            let pass = CatalogPass::default();
            for key in group {
                // Capacity changes only when we enqueue work. Idle catalogs
                // need not recount every ongoing metadata transfer.
                let queued = self.out.len();
                self.schedule_catalog(key, &pass);
                if self.out.len() != queued && self.at_capacity() {
                    return;
                }
            }
        }
    }

    fn schedule_catalog(&mut self, key: &(String, String), pass: &CatalogPass) {
        let (post, id) = key;
        let v = &self.visits[key];
        if !v.trusted || v.foreign.is_some() || !v.error.is_empty() {
            return;
        }
        let selected = self.select_catalog(post, id, Some(pass));
        if (selected.requested || self.transfer_states.contains_key(id))
            && v.meta.is_none()
            && !v.stage
            && !self.state.suppressed.contains(id)
        {
            match v.origin.clone() {
                Origin::Item(parent, index) => {
                    if let Some(p) = self.visits.get_mut(&(post.clone(), parent)) {
                        // Reread classified metadata for staging. Leave pending
                        // work and failures alone until completion or explicit retry.
                        if p.reads.get(&index) == Some(&EntryRead::Indexed) {
                            p.reads.remove(&index);
                        }
                    }
                }
                Origin::Link(uri) => {
                    if let Some(work) =
                        self.new_work(Work::Stage(post.clone(), id.clone(), Role::Catalog))
                    {
                        self.visits.get_mut(key).unwrap().stage = true;
                        self.out.push_back(Action::Stage {
                            work,
                            post: post.clone(),
                            id: id.clone(),
                            source: Source::Magnet(uri),
                            role: Role::Catalog,
                        });
                    }
                }
            }
        }
        let v = &self.visits[key];
        if let Some(meta) = &v.meta {
            if selected.requested
                && !v.approved
                && !v.approve
                && self.allowed(post, id, meta.total_length())
            {
                self.queue_approval(post, id);
            }
        }
        // A historical catalog may still be local. Requesting a child
        // does not request its parent or its siblings.
        let rows = if selected.manual_only() {
            let Some(indices) = pass
                .history_rows
                .get_or_init(|| self.history_rows(post))
                .get(id)
            else {
                return;
            };
            Some(indices)
        } else {
            None
        };
        self.schedule_reads(key, selected, rows);
    }

    fn schedule_reads(
        &mut self,
        key: &(String, String),
        selected: CatalogSelection<'_>,
        rows: Option<&BTreeSet<usize>>,
    ) {
        let (post, id) = key;
        let v = self.visits.get_mut(key).unwrap();
        if !v.ready {
            return;
        }
        let Some(meta) = &v.meta else {
            return;
        };
        for entry in meta.items() {
            v.entries.entry(entry.index()).or_insert_with(|| {
                let path = entry.path().join("/");
                EntryView {
                    index: entry.index(),
                    name: path.clone(),
                    source_name: path,
                    length: entry.length(),
                    kind: "pending".into(),
                    state: "Reading metadata".into(),
                    ..Default::default()
                }
            });
        }
        // An approval may have taken the last slot. The page above is
        // still visible while its first read waits.
        if v.approve && self.at_capacity() {
            return;
        }
        for index in self.visits[key].entries.keys().copied().collect::<Vec<_>>() {
            let v = &self.visits[key];
            let entry = &v.entries[&index];
            let manual = self.state.posts[post].manual_item(id, index);
            if rows.is_some_and(|indices| !indices.contains(&index)) {
                continue;
            }
            let needs_read = match v.reads.get(&index) {
                None => true,
                Some(EntryRead::Pending | EntryRead::Failed) => false,
                Some(EntryRead::Indexed) => {
                    entry.error.is_empty()
                        && (manual || selected.automatic_entry(self, entry))
                        && !self.already_handled(post, entry)
                }
            };
            if !needs_read {
                continue;
            }
            let length = entry.length;
            let Some(work) = self.new_work(Work::Read(post.clone(), id.clone(), index)) else {
                break;
            };
            self.visits
                .get_mut(key)
                .unwrap()
                .reads
                .insert(index, EntryRead::Pending);
            self.out.push_back(Action::Read {
                work,
                post: post.clone(),
                catalog: id.clone(),
                index,
                length,
            });
            if self.at_capacity() {
                break;
            }
        }
    }

    fn already_handled(&self, post: &str, entry: &EntryView) -> bool {
        entry.infohash.as_ref().is_some_and(|h| {
            (self.transfer_states.contains_key(h)
                && (entry.kind == "catalog"
                    || self.content_totals.contains_key(&(post.into(), h.clone()))))
                || self.state.suppressed.contains(h)
                || self
                    .pending
                    .values()
                    .any(|w| matches!(w, Work::Stage(_, target, _) if target == h))
        })
    }

    pub fn cancel(&mut self, work: WorkId) {
        self.defer_blocked_renewal(work);
        if let Some(w) = self.pending.remove(&work) {
            match w {
                Work::Stage(f, h, _) => {
                    if let Some(v) = self.visits.get_mut(&(f, h)) {
                        v.stage = false;
                    }
                }
                Work::Approve(f, h) => {
                    if let Some(v) = self.visits.get_mut(&(f, h)) {
                        v.approve = false;
                    }
                }
                Work::Read(f, h, i) => {
                    if let Some(v) = self.visits.get_mut(&(f, h)) {
                        v.reads.remove(&i);
                    }
                }
                Work::RenewalLookup(f) | Work::RenewalPut(f, _) => {
                    if let Some(r) = self.renewals.get_mut(&f) {
                        r.active = false;
                        r.ready = false;
                    }
                    if let Some(r) = self.runtime.get_mut(&f) {
                        r.checking = false;
                    }
                }
                Work::Lookup(f) => {
                    if let Some(r) = self.runtime.get_mut(&f) {
                        r.checking = false;
                    }
                }
            }
        }
    }
    pub fn should_stage(&self, post: &str, id: &str, role: Role) -> bool {
        self.followed(post)
            && !self.state.suppressed.contains(id)
            && match role {
                Role::Catalog => {
                    self.visits
                        .get(&(post.into(), id.into()))
                        .is_some_and(|v| v.trusted)
                        && (self.desired(post, id) || self.transfer_states.contains_key(id))
                }
                Role::Content => self.content_wanted(post, id),
            }
    }
    pub fn work_is_current(&self, id: WorkId) -> bool {
        self.pending.contains_key(&id)
    }
    /// Resolve a reading selection from retained, verified signed root records only.
    pub fn read_post_version(
        &self,
        post: &str,
        catalog: &str,
        sequence: Option<&str>,
    ) -> Result<Option<String>> {
        let target = hash(catalog)?;
        let subscription = self
            .state
            .posts
            .get(post)
            .filter(|s| s.followed)
            .ok_or_else(|| err("Post unavailable"))?;
        let key = identity(&subscription.magnet)?;
        let mut found = BTreeSet::new();
        for stored in &subscription.records {
            let record = stored.verify(&key)?;
            if bep46::decode_payload(record.value()).ok() == Some(target) {
                let value = record.sequence().to_string();
                if sequence.is_none_or(|selected| selected == value) {
                    found.insert(value);
                }
            }
        }
        Ok(if found.len() == 1 {
            found.into_iter().next()
        } else {
            None
        })
    }
    pub fn link_targets(
        &self,
        post: &str,
        catalog: &str,
        paths: &[String],
    ) -> Result<BTreeMap<String, crate::markdown::LibraryTarget>> {
        let visit = self
            .visits
            .get(&(post.into(), catalog.into()))
            .ok_or_else(|| err("Catalog not found"))?;
        let paths: BTreeSet<_> = paths.iter().map(String::as_str).collect();
        let mut matches = BTreeMap::new();
        for entry in visit.entries.values() {
            let path = entry.source_name.as_str();
            if paths.contains(path) {
                matches
                    .entry(path)
                    .and_modify(|candidate| *candidate = None)
                    .or_insert(Some(entry));
            }
        }
        Ok(matches
            .into_iter()
            .filter_map(|(path, entry)| Some((path.to_owned(), entry?.library_target()?)))
            .collect())
    }

    pub fn page(&self, post: &str, catalog: &str, offset: usize) -> Result<Page> {
        let v = self
            .visits
            .get(&(post.into(), catalog.into()))
            .ok_or_else(|| err("Catalog not found"))?;
        let mut entries: Vec<_> = v.entries.values().skip(offset).take(100).cloned().collect();
        for e in &mut entries {
            if let Some(id) = &e.infohash {
                e.state = self
                    .transfer_states
                    .get(id)
                    .map(|(s, _)| s.clone())
                    .unwrap_or_else(|| {
                        if self.state.suppressed.contains(id) {
                            "Paused or removed".into()
                        } else if e.kind == "torrent" || e.kind == "catalog" {
                            "Not downloaded".into()
                        } else {
                            e.state.clone()
                        }
                    });
            }
        }
        Ok(Page {
            catalog: self.catalog_view(post, catalog, v, None),
            total: v.entries.len(),
            entries,
            offset,
        })
    }
    /// Flat, fully authenticated BEP49 manifests eligible for replica reporting.
    /// Never authorize a scope from a peer request or a partially indexed catalog.
    pub fn replica_scopes(&self) -> Vec<(String, Vec<String>)> {
        let mut scopes = BTreeMap::new();
        for ((_, root), visit) in &self.visits {
            let Some(meta) = &visit.meta else { continue };
            if !visit.trusted
                || !visit.ready
                || !visit.error.is_empty()
                || visit.reads.len() != meta.items().count()
                || visit.reads.values().any(|read| *read != EntryRead::Indexed)
            {
                continue;
            }
            let mut parts = BTreeSet::from([root.clone()]);
            let mut valid = true;
            for entry in visit.entries.values() {
                if !matches!(entry.kind.as_str(), "file" | "torrent") {
                    valid = false;
                    break;
                }
                if entry.kind == "torrent" {
                    if let Some(id) = &entry.infohash {
                        parts.insert(id.clone());
                    } else {
                        valid = false;
                        break;
                    }
                }
            }
            if valid && parts.len() <= 16 {
                scopes.insert(root.clone(), parts.into_iter().collect());
            }
        }
        scopes.into_iter().collect()
    }
    pub fn approval_size(&self, id: &str) -> Option<u64> {
        self.visits
            .iter()
            .find_map(|((_, h), v)| {
                (h == id)
                    .then_some(v.meta.as_ref())
                    .flatten()
                    .map(|m| m.total_length())
            })
            .or_else(|| {
                self.content_totals
                    .iter()
                    .find_map(|((_, h), n)| (h == id).then_some(*n))
            })
    }
    pub fn validation_error(&self, id: &str) -> Option<&str> {
        self.visits
            .iter()
            .find_map(|((_, h), v)| (h == id && !v.error.is_empty()).then_some(v.error.as_str()))
    }
    pub fn followed(&self, id: &str) -> bool {
        self.subscription_generation(id).is_some()
    }
}
fn action_post(a: &Action) -> &str {
    match a {
        Action::Relay { post, .. }
        | Action::Watch { post, .. }
        | Action::Unwatch { post, .. }
        | Action::Lookup { post, .. }
        | Action::RenewalLookup { post, .. }
        | Action::RenewalPut { post, .. }
        | Action::Stage { post, .. }
        | Action::Read { post, .. }
        | Action::Approve { post, .. } => post,
    }
}
fn work_post(w: &Work) -> &str {
    match w {
        Work::Lookup(f)
        | Work::RenewalLookup(f)
        | Work::RenewalPut(f, _)
        | Work::Stage(f, _, _)
        | Work::Read(f, _, _)
        | Work::Approve(f, _) => f,
    }
}
