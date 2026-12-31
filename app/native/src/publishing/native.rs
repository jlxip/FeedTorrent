use super::*;
use feedtorrent_bep::bep44::{
    DhtError, DhtEvent, DhtOptions, DhtOutcome, DhtRequest, DhtRequestId,
};
// Public-network traversals include discovery and both address families.
// These are application policy; the portable BEP44 default stays unchanged.
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(120);
const PUT_TIMEOUT: Duration = Duration::from_secs(180);
#[derive(Debug)]
pub enum Failure {
    // A verified value can outlive a failed GET. The failure still decides
    // whether to retry; only the author can retire a superseded signature.
    Dht(DhtError, Option<Box<SignedRecord>>),
    External(feedtorrent_core::publishing::ExternalRevision),
    Other(String),
    Unavailable(String),
}
impl Failure {
    pub fn transient(&self) -> bool {
        matches!(
            self,
            Self::Unavailable(_)
                | Self::Dht(
                    DhtError::Closed
                        | DhtError::Busy
                        | DhtError::NotReady
                        | DhtError::Timeout
                        | DhtError::NoAcknowledgements
                        | DhtError::Backend(_),
                    _
                )
        )
    }
}
impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Dht(e, _) => write!(f, "{e}"),
            Self::External(e) => write!(f, "{e}"),
            Self::Other(e) | Self::Unavailable(e) => f.write_str(e),
        }
    }
}
impl std::error::Error for Failure {}
impl From<String> for Failure {
    fn from(s: String) -> Self {
        Self::Other(s)
    }
}
impl From<&str> for Failure {
    fn from(s: &str) -> Self {
        Self::Other(s.into())
    }
}
pub struct Seed {
    pub id: String,
    pub metainfo: Vec<u8>,
    pub path: PathBuf,
}
pub enum Native {
    RecoverCatalog {
        automatic: bool,
        post: String,
        operation: u64,
        hash: String,
        metainfo: Option<Vec<u8>>,
    },
    Reserve {
        post: String,
        operation: u64,
        metainfo: Vec<u8>,
    },
    Link {
        post: String,
        operation: u64,
        parent: String,
        children: Vec<String>,
    },
    Lookup(MutableKey),
    Put(MutableRecord),
    Seed(Vec<Seed>),
    Ready(Vec<String>),
    Location(String),
}
pub enum NativeReply {
    Record(Option<SignedRecord>),
    Package(feedtorrent_core::restoration::Package),
    Stored(u32),
    Ready,
    Location(PathBuf),
}
pub struct NativeTask {
    pub command: Native,
    pub deadline: Instant,
    pub reply: mpsc::Sender<std::result::Result<NativeReply, Failure>>,
    pub cancel: Arc<std::sync::atomic::AtomicBool>,
}
impl NativeTask {
    pub(super) fn current(&self) -> bool {
        !self.cancel.load(Ordering::Acquire) && Instant::now() < self.deadline
    }
}
type NativeSender = mpsc::Sender<std::result::Result<NativeReply, Failure>>;
#[derive(Clone)]
struct Waiting {
    request: DhtRequest,
    call_deadline: Instant,
    deadline: Instant,
    reply: NativeSender,
    cancel: Arc<std::sync::atomic::AtomicBool>,
}
struct Checking {
    // When the caller expires, dropping its reply means Unavailable.
    // The local verification deadline has its own failure semantics.
    call_deadline: Instant,
    cancel: Arc<std::sync::atomic::AtomicBool>,
    observed_refresh: u64,
    ids: Vec<String>,
    deadline: Instant,
    reply: mpsc::Sender<std::result::Result<NativeReply, Failure>>,
}
struct Recovering {
    call_deadline: Instant,
    automatic: bool,
    post: String,
    operation: u64,
    hash: String,
    reply: NativeSender,
    cancel: Arc<std::sync::atomic::AtomicBool>,
    deadline: Instant,
}
pub struct Bridge {
    rx: mpsc::Receiver<NativeTask>,
    dht: BTreeMap<u64, Waiting>,
    waiting: Vec<Waiting>,
    checking: Vec<Checking>,
    recovering: Vec<Recovering>,
}
impl Bridge {
    pub fn new(rx: mpsc::Receiver<NativeTask>) -> Self {
        Self {
            rx,
            dht: BTreeMap::new(),
            waiting: vec![],
            checking: vec![],
            recovering: vec![],
        }
    }
    pub fn event(
        &mut self,
        event: &DhtEvent,
        observation: Option<&MutableRecord>,
        host: &mut posts::PostHost,
        author: Option<&Client>,
    ) -> bool {
        let Some(Waiting {
            request,
            reply,
            cancel,
            call_deadline,
            ..
        }) = self.dht.remove(&event.id.0)
        else {
            return false;
        };
        let record = observation.or(match &event.result {
            Ok(DhtOutcome::Mutable(record)) => record.as_ref(),
            _ => None,
        });
        if let Some(record) = record {
            host.observe_followed(record.clone(), host.now());
        }
        let retired = || cancel.load(Ordering::Acquire) || Instant::now() >= call_deadline;
        if retired() {
            if let Some(client) = author {
                client.observe_verified(None, record);
            }
            return true;
        }
        let result = match &event.result {
            Ok(DhtOutcome::Mutable(record)) => {
                if let Some(record) = record {
                    host.manager.check_renewal(record);
                }
                Ok(NativeReply::Record(
                    record.as_ref().map(SignedRecord::from_record),
                ))
            }
            Ok(DhtOutcome::Stored {
                acknowledged_nodes, ..
            }) if *acknowledged_nodes > 0 => {
                // An ACK for an abandoned call must not reopen a live topic.
                if reply
                    .send(Ok(NativeReply::Stored(*acknowledged_nodes)))
                    .is_ok()
                    && !retired()
                {
                    if let DhtRequest::PutMutable(record) = request {
                        host.publish_record(record);
                    }
                }
                return true;
            }
            Ok(_) => Err(Failure::Dht(DhtError::NoAcknowledgements, None)),
            Err(e) => {
                if matches!(e, DhtError::Conflict) {
                    let key = match &request {
                        DhtRequest::GetMutable(key) => Some(key),
                        DhtRequest::PutMutable(record) => Some(record.key()),
                        _ => None,
                    };
                    if let Some(key) = key {
                        host.manager.invalidate_renewal(&hex(&key.target()));
                    }
                }
                Err(Failure::Dht(
                    e.clone(),
                    observation.map(|record| Box::new(SignedRecord::from_record(record))),
                ))
            }
        };
        if reply.send(result).is_err() {
            if let Some(client) = author {
                client.observe_verified(None, record);
            }
        }
        true
    }
    // A followed post can own the same DHT target on startup. Busy means
    // no traversal was started. Keep the publication in its original phase
    // and share the deadline between waiting for the target and the RPC.
    fn admit(
        &mut self,
        mut start: impl FnMut(DhtRequest, DhtOptions) -> Result<DhtRequestId, DhtError>,
        posts: Option<&feedtorrent_posts::PostManager>,
    ) {
        self.waiting.retain_mut(|job| {
            if job.cancel.load(Ordering::Acquire) || Instant::now() >= job.call_deadline {
                return false;
            }
            if let (DhtRequest::PutMutable(record), Some(manager)) = (&job.request, posts) {
                use feedtorrent_core::publishing::{competing_revision, ExternalRevision};
                let error = match competing_revision(manager, record) {
                    Ok(None) => None,
                    Ok(Some(other)) => Some(Failure::External(ExternalRevision(other))),
                    Err(error) => Some(Failure::Other(error.to_string())),
                };
                if let Some(error) = error {
                    let _ = job.reply.send(Err(error));
                    return false;
                }
            }
            let timeout = job.deadline.saturating_duration_since(Instant::now());
            let result = if timeout.is_zero() {
                Err(DhtError::Timeout)
            } else {
                start(job.request.clone(), DhtOptions { timeout })
            };
            match result {
                Err(DhtError::Busy) => return true,
                Ok(id) => {
                    self.dht.insert(id.0, job.clone());
                }
                Err(error) => {
                    let _ = job.reply.send(Err(Failure::Dht(error, None)));
                }
            }
            false
        });
    }
    pub fn tick(&mut self, e: &mut Engine) {
        for _ in 0..8 {
            let Ok(task) = self.rx.try_recv() else { break };
            if !task.current() {
                continue;
            }
            let rpc_deadline = |budget| task.deadline.min(Instant::now() + budget);
            let reply = task.reply;
            let cancel = task.cancel;
            match task.command {
                Native::RecoverCatalog {
                    automatic,
                    post,
                    operation,
                    hash,
                    metainfo,
                } => {
                    let result = (|| -> Result<()> {
                        if automatic {
                            let ready = e
                                .store
                                .records
                                .iter()
                                .any(|r| r.id == hash && r.active && !r.held)
                                && e.view.transfers.iter().any(|t| {
                                    t.id == hash && t.progress == 1.0 && t.state != "Checking"
                                });
                            if !ready {
                                bail!("Download update to continue");
                            }
                        }
                        if let Some(record) = e.store.records.iter().find(|r| r.id == hash) {
                            if !record.active {
                                bail!("Catalog is paused; resume it in Library");
                            }
                        }
                        let (bytes, magnet) = match metainfo {
                            Some(bytes) => (bytes, false),
                            None => (format!("magnet:?xt=urn:btih:{hash}").into_bytes(), true),
                        };
                        e.reserve_source(
                            bytes,
                            magnet,
                            Some(crate::lifecycle::SourceOrigin::Recovery {
                                id: post.clone(),
                                operation,
                                hash: hash.clone(),
                            }),
                            "owned_catalog",
                            crate::lifecycle::SourceMode::Publication,
                        )?;
                        Ok(())
                    })();
                    if Instant::now() >= task.deadline {
                        continue;
                    }
                    match result {
                        Ok(()) => self.recovering.push(Recovering {
                            automatic,
                            post,
                            operation,
                            hash,
                            reply,
                            cancel,
                            call_deadline: task.deadline,
                            deadline: Instant::now() + Duration::from_secs(230),
                        }),
                        Err(error) => {
                            let _ = reply.send(Err(Failure::Other(error.to_string())));
                        }
                    }
                }

                Native::Link {
                    post,
                    operation,
                    parent,
                    children,
                } => {
                    let result = (|| -> Result<()> {
                        let view = e
                            .publication_view
                            .as_ref()
                            .context("Publishing service unavailable")?
                            .borrow();
                        if !view
                            .posts
                            .iter()
                            .any(|p| p.id == post && p.operation == Some(operation))
                        {
                            bail!("Publication canceled or replaced")
                        }
                        drop(view);
                        e.change_retention(|g| {
                            g.check_live_root(&format!("own:{post}"))?;
                            for child in children {
                                g.link(&parent, &child)?;
                            }
                            Ok(())
                        })
                    })();
                    let _ = reply.send(
                        result
                            .map(|()| NativeReply::Ready)
                            .map_err(|e| Failure::Other(e.to_string())),
                    );
                }
                Native::Reserve {
                    post,
                    operation,
                    metainfo,
                } => {
                    let result = e.reserve_source(
                        metainfo,
                        false,
                        Some(crate::lifecycle::SourceOrigin::Publication {
                            id: post,
                            operation,
                        }),
                        "owned_catalog",
                        crate::lifecycle::SourceMode::Publication,
                    );
                    let _ = reply.send(
                        result
                            .map(|_| NativeReply::Ready)
                            .map_err(|e| Failure::Other(e.to_string())),
                    );
                }
                Native::Lookup(key) => self.waiting.push(Waiting {
                    request: DhtRequest::GetMutable(key),
                    call_deadline: task.deadline,
                    deadline: rpc_deadline(LOOKUP_TIMEOUT),
                    reply,
                    cancel,
                }),
                Native::Put(record) => self.waiting.push(Waiting {
                    request: DhtRequest::PutMutable(record),
                    call_deadline: task.deadline,
                    deadline: rpc_deadline(PUT_TIMEOUT),
                    reply,
                    cancel,
                }),
                Native::Location(id) => {
                    let result = e.record(&id).map(|record| record.path.clone());
                    let _ = reply.send(
                        result
                            .map(NativeReply::Location)
                            .map_err(|err| Failure::Other(err.to_string())),
                    );
                }
                Native::Seed(seeds) => {
                    let result = (|| -> Result<Vec<String>> {
                        let mut ids = vec![];
                        for s in seeds {
                            if e.native.inspect(TorrentSource::Torrent(&s.metainfo))? != s.id {
                                bail!("Catalog identity mismatch")
                            }
                            if cancel.load(Ordering::Acquire) {
                                bail!("Publication canceled")
                            }
                            if Instant::now() >= task.deadline {
                                bail!("Transfer service stopped or timed out")
                            }
                            let existing = e.record(&s.id)?.clone();
                            if existing.path != s.path {
                                bail!("Catalog reservation changed")
                            }
                            if !existing.active
                                || e.posts
                                    .as_ref()
                                    .is_some_and(|h| h.manager.suppressed(&s.id))
                            {
                                bail!("Catalog is paused or removed; restore it explicitly before publishing")
                            }
                            // Another publication can be waiting on the same page.
                            // Even a failed replacement can remove this handle.
                            e.invalidate_transfer_view(&s.id);
                            e.native.remove(&s.id)?;
                            // Resume and a second reservation must reopen this
                            // record if writing the source or adding it fails.
                            e.failures.insert(
                                s.id.clone(),
                                TransferFailure::Message("Transfer unavailable".into()),
                            );
                            atomic(&storage::sidecar(&existing, "source")?, &s.metainfo)?;
                            e.attach_transfer(
                                AddTransfer {
                                    id: &s.id,
                                    source: TorrentSource::Torrent(&s.metainfo),
                                    save_path: s.path.to_str().context("Non-UTF-8 catalog path")?,
                                    active: true,
                                    restore: true,
                                },
                                false,
                                &[],
                                None,
                            )?;
                            e.failures.remove(&s.id);
                            if let Some(record) = e.store.records.iter_mut().find(|r| r.id == s.id)
                            {
                                record.seed = true;
                                record.held = false;
                                record.magnet = false;
                            }
                            e.persist()?;
                            ids.push(s.id);
                        }
                        Ok(ids)
                    })();
                    if Instant::now() >= task.deadline {
                        continue;
                    }
                    match result {
                        Ok(ids) => self.checking.push(Checking {
                            cancel,
                            ids,
                            call_deadline: task.deadline,
                            deadline: Instant::now() + Duration::from_secs(120),
                            observed_refresh: e.refresh_serial,
                            reply,
                        }),
                        Err(err) => {
                            let _ = reply.send(Err(Failure::Other(err.to_string())));
                        }
                    }
                }
                Native::Ready(ids) => self.checking.push(Checking {
                    cancel,
                    ids,
                    call_deadline: task.deadline,
                    deadline: Instant::now() + Duration::from_secs(120),
                    observed_refresh: e.refresh_serial,
                    reply,
                }),
            }
        }
        self.admit(
            |request, options| {
                posts::start_post_dht(&mut e.native, e.publication_view.as_ref(), request, options)
            },
            e.posts.as_ref().map(|posts| &posts.manager),
        );
        let mut pending = vec![];
        for c in self.checking.drain(..) {
            if c.cancel.load(Ordering::Acquire) || Instant::now() >= c.call_deadline {
                continue;
            }
            if !e.has_new_transfer_view(c.observed_refresh, &c.ids) {
                let now = Instant::now();
                if now >= c.call_deadline {
                    continue;
                }
                if now < c.deadline {
                    pending.push(c);
                } else {
                    let _ = c
                        .reply
                        .send(Err(Failure::Other("Catalog verification timed out".into())));
                }
                continue;
            }
            let mut complete = true;
            let mut error = None;
            for id in &c.ids {
                match e.view.transfers.iter().find(|t| t.id == *id) {
                    Some(t) if !t.active || !t.error.is_empty() => {
                        error = Some(if t.error.is_empty() {
                            "Published catalog is paused".into()
                        } else {
                            t.error.clone()
                        });
                        break;
                    }
                    Some(t)
                        if t.progress == 1.0
                            && t.state != "Checking"
                            && t.files.iter().all(|f| f.ready) => {}
                    Some(_) => complete = false,
                    None if e.store.records.iter().any(|r| r.id == *id) => complete = false,
                    None => {
                        error = Some("Published catalog transfer was removed".into());
                        break;
                    }
                }
            }
            let now = Instant::now();
            if now >= c.call_deadline {
                continue;
            }
            if error.is_none() && now > c.deadline {
                error = Some("Catalog verification timed out".into())
            }
            if let Some(err) = error {
                let _ = c.reply.send(Err(Failure::Other(err)));
            } else if complete {
                let _ = c.reply.send(Ok(NativeReply::Ready));
            } else {
                pending.push(c)
            }
        }
        self.checking = pending;
        let mut pending = Vec::new();
        for task in self.recovering.drain(..) {
            if task.cancel.load(Ordering::Acquire) || Instant::now() >= task.call_deadline {
                continue;
            }
            let result = (|| -> Result<Option<feedtorrent_core::restoration::Package>> {
                if Instant::now() > task.deadline {
                    bail!("Waiting for recovery peers timed out");
                }
                if !e.publication_view.as_ref().is_some_and(|v| {
                    v.borrow()
                        .recovery_ids
                        .get(&task.post)
                        .is_some_and(|ids| ids.contains(&task.hash))
                        && v.borrow().recovery_operations.get(&task.post) == Some(&task.operation)
                }) {
                    bail!("Post recovery canceled");
                }
                let record = e.record(&task.hash)?;
                if task.automatic && (!record.active || record.held) {
                    bail!("Download update to continue");
                }
                if !record.active {
                    bail!("Catalog is paused; resume it in Library");
                }
                let description = e.native.description(&task.hash)?;
                if !description.error.is_empty() {
                    bail!("{}", description.error);
                }
                if description.info.is_empty() {
                    return Ok(None);
                }
                if description.info.len() > 8 * 1024 * 1024 {
                    bail!("Catalog metadata exceeds 8 MiB");
                }
                let feed = Feed::from_info(&description.info)?;
                feed.verify_infohash(feedtorrent_posts::hash(&task.hash)?)?;
                if e.record(&task.hash)?.held {
                    if Instant::now() >= task.call_deadline {
                        return Ok(None);
                    }
                    e.allow_payload(&task.hash, None)?;
                    return Ok(None);
                }
                let Some(t) = e.view.transfers.iter().find(|t| t.id == task.hash) else {
                    return Ok(None);
                };
                if t.state == "Checking" || t.progress < 1.0 {
                    return Ok(None);
                }
                let mut metainfo = b"d4:info".to_vec();
                metainfo.extend_from_slice(&description.info);
                metainfo.push(b'e');
                let progress = e.native.file_snapshot(&task.hash)?;
                let mut files = Vec::new();
                for entry in feed
                    .entries()
                    .iter()
                    .filter(|entry| entry.kind() != EntryKind::Padding)
                {
                    let native = progress
                        .get(entry.index())
                        .and_then(Option::as_ref)
                        .context("Unknown catalog file")?;
                    if native.verified != entry.length() {
                        return Ok(None);
                    }
                    let source = e.verified_path(&task.hash, native)?;
                    files.push(feedtorrent_posts::publishing::SourceFile {
                        path: entry.path().to_vec(),
                        length: entry.length(),
                        modified: crate::creation::stamp(&source)?,
                        source: source.to_string_lossy().into_owned(),
                    });
                }
                if task.cancel.load(Ordering::Acquire) || Instant::now() >= task.call_deadline {
                    return Ok(None);
                }
                atomic(&storage::sidecar(record, "info")?, &description.info)?;
                // Explicit recovery can replace a paused transfer that was removed.
                // Index this verified catalog under the existing download policy.
                if let Some(host) = e
                    .posts
                    .as_mut()
                    .filter(|host| !task.automatic && host.manager.suppressed(&task.hash))
                {
                    if task.cancel.load(Ordering::Acquire) || Instant::now() >= task.call_deadline {
                        return Ok(None);
                    }
                    host.manager.resume_metadata(&task.hash)?;
                    host.persist(&e.dir)?;
                }
                Ok(Some(feedtorrent_core::restoration::Package {
                    metainfo,
                    files,
                }))
            })();
            if Instant::now() >= task.call_deadline {
                continue;
            }
            match result {
                Ok(Some(package)) => {
                    let _ = task.reply.send(Ok(NativeReply::Package(package)));
                }
                Ok(None) => pending.push(task),
                Err(error) => {
                    let _ = task.reply.send(Err(Failure::Other(error.to_string())));
                }
            }
        }
        self.recovering = pending;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use feedtorrent_bep::bep44::DhtBackend;
    use std::sync::atomic::AtomicBool;

    #[test]
    fn expired_calls_never_start_and_verification_keeps_its_own_timeout() {
        posts::with_held_catalog("admission-deadlines", |engine, id, _| {
            let (tx, rx) = mpsc::sync_channel(4);
            let mut bridge = Bridge::new(rx);
            let cancel = Arc::new(AtomicBool::new(false));
            let (reply, result) = mpsc::channel();
            tx.send(NativeTask {
                command: Native::Location(id.clone()),
                deadline: Instant::now(),
                reply,
                cancel: cancel.clone(),
            })
            .unwrap();
            bridge.tick(engine);
            assert!(matches!(
                result.try_recv(),
                Err(mpsc::TryRecvError::Disconnected)
            ));
            for caller_first in [true, false] {
                let send = tx.clone();
                let flag = cancel.clone();
                let catalog = id.clone();
                let worker = std::thread::spawn(move || {
                    queue::call(&send, Native::Ready(vec![catalog]), flag)
                });
                let queued = bridge.rx.recv_timeout(Duration::from_secs(5)).unwrap();
                let bound = queued.deadline;
                tx.send(queued).unwrap();
                bridge.tick(engine);
                let check = &mut bridge.checking[0];
                assert_eq!(check.call_deadline, bound);
                assert!(check.deadline < bound);
                if caller_first {
                    check.call_deadline = Instant::now();
                } else {
                    check.deadline = Instant::now();
                }
                bridge.tick(engine);
                assert!(bridge.checking.is_empty());
                let error = worker.join().unwrap().err().unwrap();
                let failure = error.downcast_ref::<Failure>().unwrap();
                assert_eq!(failure.transient(), caller_first);
                assert!(!cancel.load(Ordering::Acquire));
            }
        });
    }

    #[test]
    fn failed_replacement_invalidates_a_shared_catalog_before_checking() {
        use feedtorrent_bep::TorrentMetadataBackend;
        posts::with_held_catalog("replace-catalog", |engine, id, _| {
            let record = engine.record(&id).unwrap();
            let source = storage::sidecar(record, "source").unwrap();
            let seed = Seed {
                id: id.clone(),
                metainfo: fs::read(&source).unwrap(),
                path: record.path.clone(),
            };
            let (tx, rx) = mpsc::channel();
            let mut bridge = Bridge::new(rx);
            let send = |command| {
                let (reply, result) = mpsc::channel();
                tx.send(NativeTask {
                    command,
                    deadline: Instant::now() + Duration::from_secs(240),
                    reply,
                    cancel: Default::default(),
                })
                .unwrap();
                result
            };
            let other = posts::stage_catalog(engine, "independent");
            let independent = send(Native::Ready(vec![other]));
            let check = send(Native::Ready(vec![id.clone()]));
            bridge.tick(engine);
            engine.refresh().unwrap();
            // Model a complete snapshot before replacement, independent
            // of how quickly the backend verifies the fixture.
            for page in &mut engine.view.transfers {
                page.active = true;
                page.state = "Seeding".into();
                page.error.clear();
                page.progress = 1.0;
                for file in &mut page.files {
                    file.ready = true;
                }
            }
            let obstacle = source.with_extension("tmp");
            fs::create_dir(&obstacle).unwrap();
            let replacing = send(Native::Seed(vec![seed]));
            bridge.tick(engine);
            fs::remove_dir(&obstacle).unwrap();
            assert!(replacing
                .try_recv()
                .unwrap()
                .err()
                .unwrap()
                .to_string()
                .contains("Unsafe temporary file"));
            assert!(matches!(independent.try_recv(), Ok(Ok(NativeReply::Ready))));
            assert!(matches!(check.try_recv(), Err(mpsc::TryRecvError::Empty)));
            bridge.tick(engine);
            assert!(matches!(check.try_recv(), Err(mpsc::TryRecvError::Empty)));
            engine.refresh().unwrap();
            bridge.tick(engine);
            assert_eq!(
                check.try_recv().unwrap().err().unwrap().to_string(),
                "Transfer unavailable"
            );
            engine.resume(&id).unwrap();
            assert!(engine.record(&id).unwrap().held);
            assert!(engine.native.info_bytes(&id).unwrap().is_some());
        });
    }

    #[test]
    fn a_superseded_lookup_keeps_its_verified_revision_for_the_subscriber() {
        let dir = super::super::tests::root();
        let mut host = posts::PostHost::new(&dir, true, &default_store(), &Default::default());
        let signer = Bep44Signer::from_seed(&[7; 32]);
        let pointer = |seq| {
            TorrentPointer::sign(&signer, [seq as u8; 20], seq, vec![1])
                .unwrap()
                .record()
                .clone()
        };
        let key = pointer(2).key().clone();
        let id = host
            .manager
            .follow(&bep46::format_magnet(&key), Default::default(), 0)
            .unwrap();
        host.observe_followed(pointer(2), 1);
        let (_tx, rx) = mpsc::sync_channel(1);
        let mut bridge = Bridge::new(rx);
        let mut seen = Vec::new();
        for (number, timed_out) in [(9, false), (10, true)] {
            let (reply, ignored) = mpsc::channel();
            let cancel = Arc::new(AtomicBool::new(true));
            bridge.dht.insert(
                1,
                Waiting {
                    request: DhtRequest::GetMutable(key.clone()),
                    reply,
                    cancel,
                    deadline: Instant::now() + LOOKUP_TIMEOUT,
                    call_deadline: Instant::now() + LOOKUP_TIMEOUT,
                },
            );
            let record = pointer(number);
            let event = DhtEvent {
                id: DhtRequestId(1),
                result: if timed_out {
                    Err(DhtError::Timeout)
                } else {
                    Ok(DhtOutcome::Mutable(Some(record.clone())))
                },
            };
            assert!(bridge.event(&event, timed_out.then_some(&record), &mut host, None));
            assert!(ignored.try_recv().is_err());
            seen.push(host.manager.latest_record(&id).unwrap().unwrap().sequence);
        }
        host.persist(&dir).unwrap();
        host.close();
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(seen, [9, 10]);
    }

    #[test]
    fn timed_out_lookup_preserves_the_signed_head_before_the_first_acknowledgement() {
        let dir = super::super::tests::root();
        let mut host = posts::PostHost::new(&dir, true, &default_store(), &Default::default());
        let signer = Bep44Signer::from_seed(&[7; 32]);
        let pointer = TorrentPointer::sign(&signer, [42; 20], 9, vec![1]).unwrap();
        let observed = pointer.record();
        let key = observed.key().clone();
        assert!(!host.manager.followed(&hex(&key.target())));
        let (tx, rx) = mpsc::sync_channel(1);
        let mut bridge = Bridge::new(rx);
        let worker = std::thread::spawn(move || {
            queue::call(&tx, Native::Lookup(key), Arc::new(AtomicBool::new(false)))
        });
        let task = bridge.rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let Native::Lookup(key) = task.command else {
            panic!("Expected lookup")
        };
        bridge.dht.insert(
            1,
            Waiting {
                request: DhtRequest::GetMutable(key),
                reply: task.reply,
                cancel: task.cancel,
                deadline: Instant::now() + LOOKUP_TIMEOUT,
                call_deadline: task.deadline,
            },
        );
        let event = DhtEvent {
            id: DhtRequestId(1),
            result: Err(DhtError::Timeout),
        };
        assert!(bridge.event(&event, Some(observed), &mut host, None));
        let failure = PublicationFailure::from(worker.join().unwrap().err().unwrap());
        host.close();
        fs::remove_dir_all(dir).unwrap();
        assert!(failure.transient);
        assert_eq!(failure.message, DhtError::Timeout.to_string());
        assert_eq!(
            &failure
                .external
                .expect("missing observation")
                .verify(observed.key())
                .unwrap(),
            observed
        );
    }

    #[test]
    fn busy_target_waits_for_admission_without_resetting_deadline_or_ignoring_cancel() {
        struct Backend {
            busy: bool,
            calls: u64,
        }
        impl DhtBackend for Backend {
            fn start_dht(
                &mut self,
                _: DhtRequest,
                options: DhtOptions,
            ) -> Result<DhtRequestId, DhtError> {
                self.calls += 1;
                assert!(options.timeout <= LOOKUP_TIMEOUT);
                if self.busy {
                    Err(DhtError::Busy)
                } else {
                    Ok(DhtRequestId(5))
                }
            }
            fn poll_dht(&mut self) -> Vec<DhtEvent> {
                panic!("the bridge must not poll DHT events")
            }
        }
        let mut bridge = Bridge::new(mpsc::channel().1);
        let mut native = Backend {
            busy: true,
            calls: 0,
        };
        let key = MutableKey::new(Bep44Signer::from_seed(&[7; 32]).public_key(), vec![]).unwrap();
        let (reply, rx) = mpsc::channel();
        let deadline = Instant::now() + LOOKUP_TIMEOUT;
        let job = || Waiting {
            request: DhtRequest::GetMutable(key.clone()),
            deadline,
            call_deadline: Instant::now() + Duration::from_secs(240),
            reply: reply.clone(),
            cancel: Arc::new(AtomicBool::new(false)),
        };
        bridge.waiting.push(job());
        bridge.admit(|r, o| native.start_dht(r, o), None);
        assert!(bridge.dht.is_empty());
        assert_eq!(bridge.waiting[0].deadline, deadline);
        assert!(rx.try_recv().is_err());
        let canceled = job();
        canceled.cancel.store(true, Ordering::Release);
        bridge.waiting.push(canceled);
        bridge.waiting.push(Waiting {
            deadline: Instant::now(),
            ..job()
        });
        native.busy = false;
        bridge.admit(|r, o| native.start_dht(r, o), None);
        assert!(bridge.waiting.is_empty());
        assert_eq!(native.calls, 2);
        assert_eq!(bridge.dht.len(), 1);
        assert!(matches!(
            rx.try_recv(),
            Ok(Err(Failure::Dht(DhtError::Timeout, None)))
        ));
        assert!(rx.try_recv().is_err());
        bridge.admit(|r, o| native.start_dht(r, o), None);
        assert_eq!(native.calls, 2);

        // Busy did not start a PUT. The subscription can advance while
        // the publication waits, before the next admission attempt.
        let mut posts = feedtorrent_posts::PostManager::new();
        posts
            .follow(&bep46::format_magnet(&key), Default::default(), 0)
            .unwrap();
        let pointer = |seq| {
            TorrentPointer::sign(&Bep44Signer::from_seed(&[7; 32]), [42; 20], seq, vec![])
                .unwrap()
                .record()
                .clone()
        };
        let id = hex(&key.target());
        posts.receive_record(&id, pointer(1), 0).unwrap();
        bridge.waiting.push(Waiting {
            request: DhtRequest::PutMutable(pointer(2)),
            ..job()
        });
        native.busy = true;
        bridge.admit(|r, o| native.start_dht(r, o), Some(&posts));
        assert_eq!(native.calls, 3);
        assert_eq!(bridge.waiting.len(), 1);
        posts.receive_record(&id, pointer(9), 1).unwrap();
        native.busy = false;
        bridge.admit(|r, o| native.start_dht(r, o), Some(&posts));
        assert!(bridge.waiting.is_empty());
        assert_eq!(
            native.calls, 3,
            "a newer local observation supersedes a queued PUT"
        );
        assert!(
            matches!(rx.try_recv(), Ok(Err(Failure::External(revision))) if revision.0.sequence == 9)
        );
    }
}
