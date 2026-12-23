use super::*;
use feedtorrent_bep::bep44::{DhtBackend, DhtError, DhtEvent, DhtOptions, DhtOutcome, DhtRequest};
// Public-network traversals include discovery and both address families.
// These are application policy; the portable BEP44 default stays unchanged.
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(120);
const PUT_TIMEOUT: Duration = Duration::from_secs(180);
#[derive(Debug)]
pub enum Failure {
    Dht(DhtError),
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
                        | DhtError::Backend(_)
                )
        )
    }
}
impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Dht(e) => write!(f, "{e}"),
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
    pub reply: mpsc::Sender<std::result::Result<NativeReply, Failure>>,
    pub cancel: Arc<std::sync::atomic::AtomicBool>,
}
type NativeSender = mpsc::Sender<std::result::Result<NativeReply, Failure>>;
type DhtPending = (
    Option<MutableRecord>,
    NativeSender,
    Arc<std::sync::atomic::AtomicBool>,
);
struct Waiting {
    request: DhtRequest,
    deadline: Instant,
    reply: NativeSender,
    cancel: Arc<std::sync::atomic::AtomicBool>,
}
struct Checking {
    cancel: Arc<std::sync::atomic::AtomicBool>,
    after_refresh: u64,
    ids: Vec<String>,
    deadline: Instant,
    reply: mpsc::Sender<std::result::Result<NativeReply, Failure>>,
}
struct Recovering {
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
    dht: BTreeMap<u64, DhtPending>,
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
    pub fn event(&mut self, event: &DhtEvent, host: &mut posts::PostHost) -> bool {
        let Some((record, reply, cancel)) = self.dht.remove(&event.id.0) else {
            return false;
        };
        if cancel.load(Ordering::Acquire) {
            return true;
        }
        let result = match &event.result {
            Ok(DhtOutcome::Mutable(record)) => Ok(NativeReply::Record(
                record.as_ref().map(SignedRecord::from_record),
            )),
            Ok(DhtOutcome::Stored {
                acknowledged_nodes, ..
            }) if *acknowledged_nodes > 0 => {
                if let Some(record) = record {
                    host.publish_record(record);
                }
                Ok(NativeReply::Stored(*acknowledged_nodes))
            }
            Ok(_) => Err(Failure::Dht(DhtError::NoAcknowledgements)),
            Err(e) => Err(Failure::Dht(e.clone())),
        };
        let _ = reply.send(result);
        true
    }
    // A followed post can own the same DHT target on startup. Busy means
    // no traversal was started. Keep the publication in its original phase
    // and share the deadline between waiting for the target and the RPC.
    fn admit(&mut self, native: &mut impl DhtBackend) {
        self.waiting.retain_mut(|job| {
            if job.cancel.load(Ordering::Acquire) {
                return false;
            }
            let timeout = job.deadline.saturating_duration_since(Instant::now());
            let result = if timeout.is_zero() {
                Err(DhtError::Timeout)
            } else {
                native.start_dht(job.request.clone(), DhtOptions { timeout })
            };
            match result {
                Err(DhtError::Busy) => return true,
                Ok(id) => {
                    let record = match &job.request {
                        DhtRequest::PutMutable(record) => Some(record.clone()),
                        _ => None,
                    };
                    self.dht
                        .insert(id.0, (record, job.reply.clone(), job.cancel.clone()));
                }
                Err(error) => {
                    let _ = job.reply.send(Err(Failure::Dht(error)));
                }
            }
            false
        });
    }
    pub fn tick(&mut self, e: &mut Engine) {
        for _ in 0..8 {
            let Ok(task) = self.rx.try_recv() else { break };
            if task.cancel.load(Ordering::Acquire) {
                continue;
            }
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
                        if !e.publication_view.as_ref().is_some_and(|v| {
                            v.borrow()
                                .recovery_ids
                                .get(&post)
                                .is_some_and(|ids| ids.contains(&hash))
                                && v.borrow().recovery_operations.get(&post) == Some(&operation)
                        }) {
                            bail!("Post recovery canceled");
                        }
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
                        let actual = e.reserve_source(
                            bytes,
                            magnet,
                            Some(crate::lifecycle::SourceOrigin::Followed { id: post.clone() }),
                            "owned_catalog",
                            true,
                            true,
                        )?;
                        if actual != hash {
                            bail!("Recovery catalog identity mismatch");
                        }
                        e.change_retention(|g| g.claim(&format!("own:{post}"), &hash, None))?;
                        Ok(())
                    })();
                    match result {
                        Ok(()) => self.recovering.push(Recovering {
                            automatic,
                            post,
                            operation,
                            hash,
                            reply,
                            cancel,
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
                        let root = format!("own:{post}");
                        if e.store.retention.blocked(&root) {
                            bail!("Post is being deleted")
                        }
                        e.change_retention(|g| {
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
                        true,
                        true,
                    );
                    let _ = reply.send(
                        result
                            .map(|_| NativeReply::Ready)
                            .map_err(|e| Failure::Other(e.to_string())),
                    );
                }
                Native::Lookup(key) => self.waiting.push(Waiting {
                    request: DhtRequest::GetMutable(key),
                    deadline: Instant::now() + LOOKUP_TIMEOUT,
                    reply,
                    cancel,
                }),
                Native::Put(record) => self.waiting.push(Waiting {
                    request: DhtRequest::PutMutable(record),
                    deadline: Instant::now() + PUT_TIMEOUT,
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
                            e.native.remove(&s.id)?;
                            atomic(&storage::sidecar(&existing, "source")?, &s.metainfo)?;
                            e.native.add(AddTransfer {
                                id: &s.id,
                                source: TorrentSource::Torrent(&s.metainfo),
                                save_path: s.path.to_str().context("Non-UTF-8 catalog path")?,
                                active: true,
                                restore: true,
                            })?;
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
                    match result {
                        Ok(ids) => self.checking.push(Checking {
                            cancel,
                            ids,
                            deadline: Instant::now() + Duration::from_secs(120),
                            after_refresh: e.refresh_serial.wrapping_add(1),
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
                    deadline: Instant::now() + Duration::from_secs(120),
                    after_refresh: e.refresh_serial.wrapping_add(1),
                    reply,
                }),
            }
        }
        self.admit(&mut e.native);
        let mut pending = vec![];
        for c in self.checking.drain(..) {
            if c.cancel.load(Ordering::Acquire) {
                continue;
            }
            if e.refresh_serial < c.after_refresh && Instant::now() < c.deadline {
                pending.push(c);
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
            if error.is_none() && Instant::now() > c.deadline {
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
            if task.cancel.load(Ordering::Acquire) {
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
                    e.store
                        .records
                        .iter_mut()
                        .find(|r| r.id == task.hash)
                        .unwrap()
                        .held = false;
                    if let Err(error) = e.persist() {
                        e.store
                            .records
                            .iter_mut()
                            .find(|r| r.id == task.hash)
                            .unwrap()
                            .held = true;
                        return Err(error);
                    }
                    e.native.allow_download(&task.hash)?;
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
                    let source = e.verified_path(&task.hash, &native.name)?;
                    files.push(feedtorrent_posts::publishing::SourceFile {
                        path: entry.path().to_vec(),
                        length: entry.length(),
                        modified: crate::creation::stamp(&source)?,
                        source: source.to_string_lossy().into_owned(),
                    });
                }
                atomic(&storage::sidecar(record, "info")?, &description.info)?;
                Ok(Some(feedtorrent_core::restoration::Package {
                    metainfo,
                    files,
                }))
            })();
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
    use feedtorrent_bep::bep44::DhtRequestId;
    use std::sync::atomic::AtomicBool;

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
            reply: reply.clone(),
            cancel: Arc::new(AtomicBool::new(false)),
        };
        bridge.waiting.push(job());
        bridge.admit(&mut native);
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
        bridge.admit(&mut native);
        assert!(bridge.waiting.is_empty());
        assert_eq!(native.calls, 2);
        assert_eq!(bridge.dht.len(), 1);
        assert!(matches!(
            rx.try_recv(),
            Ok(Err(Failure::Dht(DhtError::Timeout)))
        ));
        assert!(rx.try_recv().is_err());
        bridge.admit(&mut native);
        assert_eq!(native.calls, 2);
    }
}
