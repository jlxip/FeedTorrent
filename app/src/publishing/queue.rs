//! Durable publication jobs. Worker credentials exist only in memory; operation
//! IDs fence every callback, including callbacks arriving after cancellation.
use super::*;
use std::sync::{atomic::AtomicBool, Mutex};

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}
pub(super) use feedtorrent_core::publishing::Pending;
type Secrets = Arc<Mutex<Option<(Vault, Password)>>>;
struct Running {
    operation: u64,
    cancel: Arc<AtomicBool>,
}
pub(super) struct Work {
    id: String,
    operation: u64,
    pub(super) cancel: Arc<AtomicBool>,
    secrets: Secrets,
    tx: mpsc::SyncSender<Message>,
}
impl Work {
    pub fn identity(&self) -> (&str, u64) {
        (&self.id, self.operation)
    }
    pub fn check(&self) -> Result<()> {
        if self.cancel.load(Ordering::Acquire) {
            bail!("Publication canceled")
        }
        Ok(())
    }
    fn wait<T>(&self, rx: &mpsc::Receiver<T>) -> Result<T> {
        let deadline = Instant::now() + Duration::from_secs(240);
        loop {
            self.check()?;
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(value) => {
                    self.check()?;
                    return Ok(value);
                }
                Err(mpsc::RecvTimeoutError::Timeout) if Instant::now() < deadline => {}
                Err(_) => {
                    return Err(native::Failure::Unavailable(
                        "Publishing service stopped or timed out".into(),
                    )
                    .into())
                }
            }
        }
    }
    pub fn phase(&self, state: &str) -> Result<()> {
        self.check()?;
        let (reply, rx) = mpsc::channel();
        self.tx
            .try_send(Message::Phase {
                id: self.id.clone(),
                operation: self.operation,
                state: state.into(),
                reply,
            })
            .map_err(|_| {
                native::Failure::Unavailable("Publishing service busy or stopped".into())
            })?;
        self.wait(&rx)?.map_err(anyhow::Error::msg)
    }
    pub fn signed(&self, record: SignedRecord, pages: BTreeMap<u64, PageRef>) -> Result<()> {
        self.check()?;
        *self
            .secrets
            .lock()
            .map_err(|_| anyhow!("Publishing credentials unavailable"))? = None;
        let hashes = pages.values().map(|p| p.hash.clone()).collect();
        let (reply, rx) = mpsc::channel();
        self.tx
            .try_send(Message::Signed {
                id: self.id.clone(),
                operation: self.operation,
                record,
                pages,
                hashes,
                reply,
            })
            .map_err(|_| {
                native::Failure::Unavailable("Publishing service busy or stopped".into())
            })?;
        self.wait(&rx)?.map_err(anyhow::Error::msg)
    }
    pub fn signer(&self) -> Result<Bep44Signer> {
        self.check()?;
        // Never hold the queue's credentials lock during password derivation.
        // Cancellation can erase its copy while this bounded worker unwinds.
        let (vault, password) = {
            let credentials = self
                .secrets
                .lock()
                .map_err(|_| anyhow!("Publishing credentials unavailable"))?;
            let (vault, password) = credentials
                .as_ref()
                .context("Publication credentials unavailable; publish again")?;
            (vault.clone(), Password(password.0.clone()))
        };
        let seed = vault.unlock(&password)?;
        drop(password);
        self.check()?;
        let signer = Bep44Signer::from_seed(&seed);
        drop(seed);
        Ok(signer)
    }
    pub fn call(
        &self,
        native: &mpsc::SyncSender<NativeTask>,
        command: Native,
    ) -> Result<NativeReply> {
        call(native, command, self.cancel.clone())
    }
}
pub(super) fn call(
    native: &mpsc::SyncSender<NativeTask>,
    command: Native,
    cancel: Arc<AtomicBool>,
) -> Result<NativeReply> {
    if cancel.load(Ordering::Acquire) {
        bail!("Publication canceled")
    }
    let (reply, rx) = mpsc::channel();
    native
        .try_send(NativeTask {
            command,
            reply,
            cancel: cancel.clone(),
        })
        .map_err(|_| native::Failure::Unavailable("Transfer service busy or stopped".into()))?;
    let deadline = Instant::now() + Duration::from_secs(240);
    loop {
        if cancel.load(Ordering::Acquire) {
            bail!("Publication canceled")
        }
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(value) => {
                if cancel.load(Ordering::Acquire) {
                    bail!("Publication canceled")
                }
                return value.map_err(anyhow::Error::new);
            }
            Err(mpsc::RecvTimeoutError::Timeout) if Instant::now() < deadline => {}
            Err(_) => {
                return Err(native::Failure::Unavailable(
                    "Transfer service stopped or timed out".into(),
                )
                .into())
            }
        }
    }
}
fn allocate(lib: &mut Library) -> Result<u64> {
    feedtorrent_core::publishing::allocate(lib)
}
fn pending(f: &Owned, id: u64, signed: bool) -> Pending {
    feedtorrent_core::publishing::pending(f, id, signed, now_ms())
}
fn recover(lib: &mut Library) -> Result<bool> {
    feedtorrent_core::publishing::recover(lib, now_ms())
}
struct Manager {
    dir: PathBuf,
    lib: Library,
    disabled: Option<String>,
    error: String,
    tx: mpsc::SyncSender<Message>,
    native: mpsc::SyncSender<NativeTask>,
    views: watch::Sender<View>,
    running: BTreeMap<String, Running>,
    secrets: BTreeMap<u64, Secrets>,
    recovering: BTreeMap<String, Running>,
    handles: Vec<std::thread::JoinHandle<()>>,
    renewals: BTreeMap<String, Instant>,
    retry_delay: Duration,
    stopping: bool,
    update_waiting: bool,
}
impl Manager {
    fn current_view(&self) -> View {
        let mut value = view(
            &self.lib,
            self.disabled.clone().unwrap_or_else(|| self.error.clone()),
        );
        value.busy = self
            .running
            .keys()
            .chain(self.recovering.keys())
            .cloned()
            .collect();
        value
    }
    fn commit(&mut self, candidate: Library) -> Result<()> {
        persist(&self.dir, &candidate)?;
        self.lib = candidate;
        self.error.clear();
        Ok(())
    }
    fn clear_secret(&mut self, operation: u64) {
        if let Some(secret) = self.secrets.remove(&operation) {
            if let Ok(mut value) = secret.lock() {
                *value = None;
            }
        }
    }
    fn current(&self, id: &str, operation: u64) -> bool {
        !self.stopping
            && self
                .lib
                .posts
                .get(id)
                .and_then(|f| f.pending.as_ref())
                .is_some_and(|p| p.id == operation)
            && self
                .running
                .get(id)
                .is_some_and(|r| r.operation == operation && !r.cancel.load(Ordering::Acquire))
    }
    fn command(&mut self, command: Command) -> Result<serde_json::Value> {
        if let Some(error) = &self.disabled {
            if !matches!(command, Command::Preview { .. }) {
                bail!("{error}")
            }
        }
        if self.stopping {
            bail!("Publishing service stopped")
        }
        let lib = &self.lib;
        let dir = &self.dir;
        match command {
            Command::InspectEntry { id, page, infohash } => {
                let f = lib.posts.get(&id).context("Own post not found")?;
                let p = f
                    .draft
                    .pages
                    .iter()
                    .find(|p| p.id == page)
                    .context("Page unavailable")?;
                let data = p
                    .entries
                    .iter()
                    .find_map(|entry| {
                        if let feedtorrent_posts::publishing::Entry::Torrent { data, .. } = entry {
                            if let feedtorrent_bep::bep49::ItemContent::Torrent(t) =
                                feedtorrent_bep::bep49::inspect_item(data)
                            {
                                if hex(&t.infohash()) == infohash {
                                    return Some(data);
                                }
                            }
                        }
                        None
                    })
                    .context("Torrent is not referenced by this draft page")?;
                let mut view = crate::content::preview(data)?;
                view["source"] = serde_json::json!(data);
                Ok(view)
            }
            Command::ReadImage {
                id,
                page,
                revision,
                path,
            } => {
                let f = lib.posts.get(&id).context("Own post not found")?;
                if f.revision != revision {
                    bail!("Draft changed")
                }
                crate::images::draft_source(&f.draft, page, &path)
            }
            Command::GetPost { id } => {
                let f = lib.posts.get(&id).context("Own post not found")?;
                let mut value = reader_dates(dir, f);
                value["draft"] = serde_json::json!(f.draft);
                value["revision"] = serde_json::json!(f.revision);
                value["torrent_ids"] = serde_json::json!(reader_torrent_ids(&f.draft));
                Ok(value)
            }
            command => {
                let mut entropy = zeroize::Zeroizing::new([0u8; 64]);
                if matches!(
                    command,
                    Command::CreatePost { .. }
                        | Command::CreateKey { .. }
                        | Command::CreateFromDraft { .. }
                        | Command::ChangePassword { .. }
                ) {
                    getrandom::fill(&mut entropy[..])
                        .map_err(|_| anyhow!("Cannot obtain post entropy"))?;
                }
                let transition = feedtorrent_core::publishing::command(
                    &self.lib,
                    command,
                    self.running.keys().cloned().collect(),
                    crate::organization::now_us(),
                    *entropy,
                )?;
                persist(&self.dir, &transition.library)?;
                self.lib = transition.library;
                for effect in transition.effects {
                    match effect {
                        feedtorrent_core::publishing::CommandEffect::Credentials {
                            operation,
                            vault,
                            password,
                        } => {
                            self.secrets
                                .insert(operation, Arc::new(Mutex::new(Some((vault, password)))));
                        }
                        feedtorrent_core::publishing::CommandEffect::Cancel { id, operation } => {
                            if let Some(job) = self.running.get(&id) {
                                job.cancel.store(true, Ordering::Release);
                            }
                            if let Some(operation) = operation {
                                self.clear_secret(operation);
                            }
                            self.renewals.remove(&id);
                        }
                    }
                }
                Ok(transition.reply)
            }
        }
    }
    fn phase(&mut self, id: &str, operation: u64, state: String) -> Result<()> {
        if !self.current(id, operation) {
            bail!("Publication canceled or replaced");
        }
        self.commit(feedtorrent_core::publishing::phase(
            &self.lib, id, operation, state,
        )?)
    }
    fn signed(
        &mut self,
        id: &str,
        operation: u64,
        record: SignedRecord,
        pages: BTreeMap<u64, PageRef>,
        hashes: Vec<String>,
    ) -> Result<()> {
        if !self.current(id, operation) {
            bail!("Publication canceled or replaced");
        }
        self.commit(feedtorrent_core::publishing::signed(
            &self.lib, id, operation, record, pages, hashes,
        )?)
    }
    fn finished(
        &mut self,
        id: String,
        operation: u64,
        result: std::result::Result<u32, PublicationFailure>,
    ) {
        if self
            .running
            .get(&id)
            .is_some_and(|r| r.operation == operation)
        {
            self.running.remove(&id);
        }
        if self.stopping
            || self
                .lib
                .posts
                .get(&id)
                .and_then(|f| f.pending.as_ref())
                .is_none_or(|p| p.id != operation)
        {
            self.clear_secret(operation);
            return;
        }
        let credentials = self
            .secrets
            .get(&operation)
            .is_some_and(|s| s.lock().is_ok_and(|s| s.is_some()));
        let external = result
            .as_ref()
            .err()
            .and_then(|error| error.external.clone());
        let outcome = feedtorrent_core::publishing::finished(
            &self.lib,
            id.clone(),
            operation,
            result.map_err(|e| feedtorrent_core::publishing::Failure {
                transient: e.transient,
                message: e.message,
            }),
            credentials,
            now_ms(),
            self.retry_delay.as_millis().try_into().unwrap_or(u64::MAX),
        );
        match outcome {
            Ok(mut outcome) => {
                if let Some(record) = external {
                    if let Err(error) = feedtorrent_core::synchronization::observe(
                        &mut outcome.library,
                        &id,
                        record,
                    ) {
                        self.error = format!("Publication synchronization: {error:#}");
                    }
                }
                if outcome.renew_at.is_some() {
                    self.renewals.insert(
                        id,
                        Instant::now()
                            + Duration::from_millis(feedtorrent_core::publishing::RENEW_AFTER_MS),
                    );
                }
                if let Err(e) = self.commit(outcome.library) {
                    self.error = format!("Publishing persistence: {e:#}");
                }
                if outcome.complete {
                    self.clear_secret(operation);
                }
            }
            Err(e) => self.error = format!("Publishing transition: {e:#}"),
        }
    }
    fn recovery_step(
        &mut self,
        id: &str,
        revision: u64,
        job: feedtorrent_core::restoration::Job,
    ) -> Result<bool> {
        let old = self
            .lib
            .recoveries
            .get(id)
            .filter(|old| {
                !self.stopping && old.revision == revision && old.operation == job.operation
            })
            .context("Post recovery canceled")?;
        if job.automatic()
            && old.waiting()
            && job.waiting()
            && old.wanted == job.wanted
            && old.catalogs.len() == job.catalogs.len()
        {
            return Ok(false);
        }
        let mut candidate = self.lib.clone();
        let complete = job.finish(&mut candidate, id)?;
        if complete {
            candidate.recoveries.remove(id);
        } else {
            candidate.recoveries.insert(id.into(), job);
        }
        feedtorrent_core::publishing::validate(&candidate)?;
        self.commit(candidate)?;
        Ok(complete)
    }
    fn pump_recoveries(&mut self) {
        if self.stopping || self.disabled.is_some() {
            return;
        }
        for (id, worker) in &self.recovering {
            if self
                .lib
                .recoveries
                .get(id)
                .is_none_or(|job| job.operation != worker.operation)
            {
                worker.cancel.store(true, Ordering::Release);
            }
        }
        let ready = self
            .lib
            .recoveries
            .iter()
            .filter(|(id, job)| job.retry_at <= now_ms() && !self.recovering.contains_key(*id))
            .map(|(id, job)| (id.clone(), job.clone()))
            .take(2usize.saturating_sub(self.recovering.len()))
            .collect::<Vec<_>>();
        for (id, mut job) in ready {
            let magnet = self.lib.posts[&id].magnet.clone();
            let revision = job.revision;
            let operation = job.operation;
            let cancel = Arc::new(AtomicBool::new(false));
            self.recovering.insert(
                id.clone(),
                Running {
                    operation,
                    cancel: cancel.clone(),
                },
            );
            let tx = self.tx.clone();
            let native = self.native.clone();
            let dir = self.dir.clone();
            self.handles.push(std::thread::spawn(move || {
                let result = (|| -> Result<()> {
                    let key = bep46::parse_magnet(&magnet)?;
                    let remote = if job.is_synchronization() {
                        None
                    } else {
                        match call(&native, Native::Lookup(key), cancel.clone()) {
                            Ok(NativeReply::Record(record)) => record,
                            Ok(_) => bail!("Invalid DHT recovery reply"),
                            Err(error) => {
                                if matches!(
                                    error.downcast_ref::<native::Failure>(),
                                    Some(native::Failure::Dht(
                                        feedtorrent_bep::bep44::DhtError::Conflict
                                    ))
                                ) {
                                    return Err(error);
                                }
                                None
                            }
                        }
                    };
                    job.begin(&magnet, remote)?;
                    loop {
                        if cancel.load(Ordering::Acquire) {
                            bail!("Post recovery canceled");
                        }
                        let (reply, rx) = mpsc::channel();
                        tx.send(Message::RecoveryStep {
                            id: id.clone(),
                            revision,
                            job: job.clone(),
                            reply,
                        })?;
                        if rx
                            .recv_timeout(Duration::from_secs(30))?
                            .map_err(anyhow::Error::msg)?
                        {
                            return Ok(());
                        }
                        let (hash, metainfo) = job
                            .wanted
                            .iter()
                            .find(|(hash, _)| !job.catalogs.contains_key(*hash))
                            .map(|(hash, data)| (hash.clone(), data.clone()))
                            .context("Missing recovery catalog")?;
                        let NativeReply::Package(mut package) = call(
                            &native,
                            Native::RecoverCatalog {
                                post: id.clone(),
                                operation,
                                hash: hash.clone(),
                                metainfo,
                                automatic: job.automatic(),
                            },
                            cancel.clone(),
                        )?
                        else {
                            bail!("Invalid recovery package");
                        };
                        let destination = dir
                            .join("publishing-assets")
                            .join(format!("recovered-{id}-{operation}-{hash}"));
                        fs::create_dir_all(&destination)?;
                        reject_symlinks(&destination)?;
                        for (index, source) in package.files.iter_mut().enumerate() {
                            crate::creation::verify_source(source)?;
                            let target = destination.join(index.to_string());
                            {
                                let temporary = destination.join(format!("{index}.part"));
                                let _ = fs::remove_file(&temporary);
                                crate::creation::copy_stream(
                                    Path::new(&source.source),
                                    &temporary,
                                    &cancel,
                                )?;
                                fs::rename(temporary, &target)?;
                            }
                            source.source = crate::creation::source_path(&target)?
                                .to_string_lossy()
                                .into_owned();
                            source.modified = crate::creation::stamp(&target)?;
                        }
                        job.catalog(&magnet, package, |source| File::open(&source.source))?;
                    }
                })();
                let _ = tx.send(Message::RecoveryFinished {
                    id,
                    revision,
                    operation,
                    error: result.err().map(|error| format!("{error:#}")),
                });
            }));
        }
    }
    fn pump(&mut self) -> Result<()> {
        self.pump_recoveries();
        if self.stopping || self.disabled.is_some() || !self.error.is_empty() {
            return Ok(());
        }
        while self.running.len() < feedtorrent_core::publishing::MAX_PARALLEL_PUBLICATIONS {
            let ready = feedtorrent_core::publishing::next_job(
                &self.lib,
                &self.running.keys().cloned().collect(),
                now_ms(),
            );
            let id = if let Some(id) = ready {
                id
            } else {
                if self.update_waiting {
                    break;
                }
                let due = self
                    .lib
                    .posts
                    .keys()
                    .filter(|id| self.renewals.get(*id).is_none_or(|t| *t <= Instant::now()))
                    .cloned()
                    .collect();
                let renewal = feedtorrent_core::publishing::next_renewal(
                    &self.lib,
                    &self.running.keys().cloned().collect(),
                    &due,
                );
                let Some(id) = renewal else { break };
                let mut c = self.lib.clone();
                let operation = allocate(&mut c)?;
                let f = c.posts.get_mut(&id).unwrap();
                f.pending = Some(pending(f, operation, true));
                f.state = "Queued".into();
                self.commit(c)?;
                id
            };
            let c = feedtorrent_core::publishing::preparing(&self.lib, &id)?;
            let f = c.posts.get(&id).unwrap();
            let p = f.pending.as_ref().unwrap();
            let p = p.clone();
            let f = f.clone();
            self.commit(c)?;
            let cancel = Arc::new(AtomicBool::new(false));
            self.running.insert(
                id.clone(),
                Running {
                    operation: p.id,
                    cancel: cancel.clone(),
                },
            );
            let secrets = self
                .secrets
                .entry(p.id)
                .or_insert_with(|| Arc::new(Mutex::new(None)))
                .clone();
            let work = Work {
                id: id.clone(),
                operation: p.id,
                cancel,
                secrets,
                tx: self.tx.clone(),
            };
            let (native, dir, tx) = (self.native.clone(), self.dir.clone(), self.tx.clone());
            self.handles.push(std::thread::spawn(move || {
                let result =
                    publish(&dir, &f, &p, &native, &work).map_err(PublicationFailure::from);
                let _ = tx.send(Message::Finished {
                    id,
                    operation: p.id,
                    result,
                });
            }));
        }
        Ok(())
    }
    fn stop(&mut self) {
        self.stopping = true;
        for worker in self.recovering.values() {
            worker.cancel.store(true, Ordering::Release);
        }
        for r in self.running.values() {
            r.cancel.store(true, Ordering::Release);
        }
        for (_, secret) in std::mem::take(&mut self.secrets) {
            if let Ok(mut value) = secret.lock() {
                *value = None;
            }
        }
        // A failed load uses an empty in-memory view, never a replacement library.
        if self.disabled.is_some() {
            return;
        }
        let mut c = self.lib.clone();
        if let Err(e) = recover(&mut c).and_then(|_| self.commit(c)) {
            self.error = format!("Publishing shutdown: {e:#}");
        }
    }
    fn message(&mut self, message: Message) {
        match message {
            Message::Observe(revisions) => {
                let mut candidate = self.lib.clone();
                let mut changed = false;
                for (id, record) in revisions {
                    match feedtorrent_core::synchronization::observe(&mut candidate, &id, record) {
                        Ok(observed) => changed |= observed,
                        Err(error) => {
                            self.error = format!("Publication synchronization: {error:#}")
                        }
                    }
                }
                if changed {
                    if let Err(error) = self.commit(candidate) {
                        self.error = format!("Synchronization persistence: {error:#}");
                    }
                }
            }
            Message::RecoveryStep {
                id,
                revision,
                job,
                reply,
            } => {
                let result = self.recovery_step(&id, revision, job);
                let _ = reply.send(result.map_err(|error| format!("{error:#}")));
            }
            Message::RecoveryFinished {
                id,
                revision,
                operation,
                error,
            } => {
                self.recovering.remove(&id);
                if let Some(error) = error {
                    if let Some(job) = self.lib.recoveries.get_mut(&id).filter(|job| {
                        job.revision == revision
                            && job.operation == operation
                            && job.automatic()
                            && job.waiting()
                            && job.error == error
                    }) {
                        job.retry_at = now_ms().saturating_add(1000);
                        return;
                    }
                    let mut candidate = self.lib.clone();
                    if let Some(job) = candidate
                        .recoveries
                        .get_mut(&id)
                        .filter(|job| job.revision == revision && job.operation == operation)
                    {
                        job.error = error;
                        job.phase = "Post recovery failed".into();
                        job.retry_at =
                            now_ms().saturating_add(if job.waiting() { 1000 } else { 30000 });
                        if let Err(error) = self.commit(candidate) {
                            self.error = format!("Recovery persistence: {error:#}");
                        }
                    }
                }
            }

            Message::Command(command, reply) => {
                let writes = !matches!(
                    &command,
                    Command::Preview { .. } | Command::GetPost { .. } | Command::ReadImage { .. }
                );
                let result = self.command(command);
                if writes && result.is_ok() {
                    self.error.clear();
                }
                // Publish is acknowledged only after the immutable job is saved.
                self.views.send_replace(self.current_view());
                let _ = reply.send(result.map_err(|e| format!("{e:#}")));
            }
            Message::Phase {
                id,
                operation,
                state,
                reply,
            } => {
                let result = self.phase(&id, operation, state);
                let _ = reply.send(result.map_err(|e| format!("{e:#}")));
            }
            Message::Signed {
                id,
                operation,
                record,
                pages,
                hashes,
                reply,
            } => {
                let result = self.signed(&id, operation, record, pages, hashes);
                let _ = reply.send(result.map_err(|e| format!("{e:#}")));
            }
            Message::Finished {
                id,
                operation,
                result,
            } => self.finished(id, operation, result),
            Message::Export { full, reply } => {
                let result =
                    backup::export(&self.dir, &self.lib, full).map_err(|e| format!("{e:#}"));
                if let Err(Ok(path)) = reply.send(result) {
                    let _ = fs::remove_file(path);
                }
            }
            Message::Import {
                path,
                password,
                reply,
            } => {
                let result = if let Some(error) = &self.disabled {
                    Err(anyhow!(error.clone()))
                } else if self.running.is_empty()
                    && self.lib.posts.values().all(|f| f.pending.is_none())
                {
                    File::open(path)
                        .map_err(Into::into)
                        .and_then(|file| {
                            backup::import_reader(&self.dir, &self.lib, file, &password)
                        })
                        .map(|lib| {
                            self.lib = lib;
                            self.views.send_replace(self.current_view());
                            serde_json::json!({"ok":true})
                        })
                } else {
                    Err(anyhow!("Wait for pending publications before importing"))
                };
                let _ = reply.send(result.map_err(|e| format!("{e:#}")));
            }
            Message::ReadBody { path, reply } => {
                let result = (|| -> Result<serde_json::Value> {
                    if fs::metadata(&path)?.len() > feedtorrent_posts::publishing::MAX_BODY as u64 {
                        bail!("Markdown exceeds 1 MiB")
                    }
                    let mut bytes = vec![];
                    File::open(path)?
                        .take(feedtorrent_posts::publishing::MAX_BODY as u64 + 1)
                        .read_to_end(&mut bytes)?;
                    let text = std::str::from_utf8(&bytes).context("Markdown must be UTF-8")?;
                    Ok(serde_json::json!({"body":feedtorrent_posts::markdown::parse(text)?}))
                })();
                let _ = reply.send(result.map_err(|e| format!("{e:#}")));
            }
            Message::PauseRenewals(paused, reply) => {
                self.update_waiting = paused;
                self.views.send_replace(self.current_view());
                let _ = reply.send(());
            }
            Message::Stop => self.stop(),
        }
    }
}
pub(super) fn start(
    data_dir: &Path,
    native: mpsc::SyncSender<NativeTask>,
    retry_delay: Duration,
) -> Result<(Client, std::thread::JoinHandle<()>)> {
    use std::os::unix::fs::PermissionsExt;
    let dir = data_dir.to_path_buf();
    let initial = (|| -> Result<Library> {
        fs::create_dir_all(dir.join("published"))?;
        reject_symlinks(&dir.join("published"))?;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
        let mut lib = load(&dir)?;
        if recover(&mut lib)? {
            persist(&dir, &lib)?;
        }
        Ok(lib)
    })();
    let (lib, disabled) = match initial {
        Ok(lib) => (lib, None),
        Err(e) => (
            Library::default(),
            Some(format!(
                "Publishing unavailable: {e:#}; original data preserved"
            )),
        ),
    };
    let (tx, rx) = mpsc::sync_channel(32);
    let (views, view_rx) = watch::channel(view(&lib, disabled.clone().unwrap_or_default()));
    let client = Client {
        tx: tx.clone(),
        native: native.clone(),
        view: view_rx,
    };
    let thread = std::thread::spawn(move || {
        let mut m = Manager {
            dir,
            lib,
            disabled,
            error: String::new(),
            tx,
            native,
            views,
            running: BTreeMap::new(),
            secrets: BTreeMap::new(),
            recovering: BTreeMap::new(),
            handles: vec![],
            renewals: BTreeMap::new(),
            retry_delay,
            stopping: false,
            update_waiting: false,
        };
        loop {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(message) => m.message(message),
                Err(mpsc::RecvTimeoutError::Disconnected) => m.stop(),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            m.handles.retain(|h| !h.is_finished());
            if m.stopping && m.running.is_empty() {
                break;
            }
            if let Err(e) = m.pump() {
                m.error = format!("Publishing queue: {e:#}");
            }
            m.views.send_replace(m.current_view());
        }
        for handle in m.handles {
            let _ = handle.join();
        }
    });
    Ok((client, thread))
}

#[cfg(test)]
#[path = "queue_tests.rs"]
mod tests;
