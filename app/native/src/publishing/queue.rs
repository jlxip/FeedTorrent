//! Durable publication jobs. Worker credentials exist only in memory; operation
//! IDs fence every callback, including callbacks arriving after cancellation.
use super::*;
use std::{
    collections::VecDeque,
    sync::{atomic::AtomicBool, Mutex},
};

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
    pub(super) rechecked: Option<SignedRecord>,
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
        self.phase_after_lookup(state, None)
    }
    pub fn phase_after_lookup(
        &self,
        state: &str,
        observation: Option<&SignedRecord>,
    ) -> Result<()> {
        self.check()?;
        let (reply, rx) = mpsc::channel();
        self.tx
            .try_send(Message::Phase {
                id: self.id.clone(),
                operation: self.operation,
                state: state.into(),
                observation: observation.cloned(),
                reply,
            })
            .map_err(|_| {
                native::Failure::Unavailable("Publishing service busy or stopped".into())
            })?;
        self.wait(&rx)?.map_err(anyhow::Error::msg)
    }
    pub fn signed(
        &self,
        record: SignedRecord,
        pages: BTreeMap<u64, PageRef>,
        mut hashes: Vec<String>,
    ) -> Result<()> {
        self.check()?;
        *self
            .secrets
            .lock()
            .map_err(|_| anyhow!("Publishing credentials unavailable"))? = None;
        hashes.extend(pages.values().map(|p| p.hash.clone()));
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
    // The receiver can outlive this call. Include time spent in the
    // actor queue without canceling later steps of the same operation.
    let deadline = Instant::now() + Duration::from_secs(240);
    native
        .try_send(NativeTask {
            command,
            deadline,
            reply,
            cancel: cancel.clone(),
        })
        .map_err(|_| native::Failure::Unavailable("Transfer service busy or stopped".into()))?;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(remaining.min(Duration::from_millis(50))) {
            Ok(value) => {
                // A verified GET can race cancellation even after delivery.
                // Let the caller compare it. Every subsequent command checks
                // cancellation again, and an ACK cannot finish a retired job.
                if cancel.load(Ordering::Acquire)
                    && !matches!(
                        &value,
                        Ok(NativeReply::Record(Some(_)))
                            | Err(native::Failure::Dht(_, Some(_)) | native::Failure::External(_))
                    )
                {
                    bail!("Publication canceled")
                }
                return value.map_err(|error| match error {
                    native::Failure::External(update) => anyhow::Error::new(update),
                    other => anyhow::Error::new(other),
                });
            }
            Err(_) if cancel.load(Ordering::Acquire) => bail!("Publication canceled"),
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
fn recover(lib: &mut Library) -> Result<bool> {
    feedtorrent_core::publishing::recover(lib, now_ms())
}
// Retain the outcome, not the library snapshot. Another worker or an
// editor may commit newer state before this result can be written.
enum PublicationUpdate {
    Finished {
        id: String,
        operation: u64,
        result: std::result::Result<u32, PublicationFailure>,
        floor: Option<u64>,
    },
    Observed {
        revisions: Vec<(String, SignedRecord)>,
        floors: BTreeMap<String, u64>,
    },
}
struct UnwrittenPublication {
    update: PublicationUpdate,
    retry_at: Instant,
}
// Removing and reimporting a post can reproduce both the id and revision.
// An import cannot replace a live post (backup::merge rejects conflicts).
fn new_instance() -> String {
    use std::sync::atomic::AtomicU64;
    static NEXT: AtomicU64 = AtomicU64::new(1);
    format!(
        "{}:own:{}",
        crate::snapshot_epoch(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}
fn open_instances(library: &Library) -> BTreeMap<String, String> {
    library
        .posts
        .keys()
        .map(|id| (id.clone(), new_instance()))
        .collect()
}

struct PreparationFailure {
    retry_at: Instant,
    message: String,
}

struct Manager {
    instances: BTreeMap<String, String>,
    dir: PathBuf,
    lib: Library,
    disabled: Option<String>,
    error: String,
    preparation_failure: Option<PreparationFailure>,
    tx: mpsc::SyncSender<Message>,
    native: mpsc::SyncSender<NativeTask>,
    views: watch::Sender<View>,
    running: BTreeMap<String, Running>,
    unwritten: VecDeque<UnwrittenPublication>,
    secrets: BTreeMap<u64, Secrets>,
    recovering: BTreeMap<String, Running>,
    recovery_after: String,
    handles: Vec<std::thread::JoinHandle<()>>,
    renewals: BTreeMap<String, Instant>,
    // Deferred collection and its last warning per post. Unlike a failed save,
    // a cleanup failure must not block publication or renewal.
    cleanup: BTreeMap<String, Option<String>>,
    retry_delay: Duration,
    stopping: bool,
    update_waiting: bool,
}
impl Manager {
    fn current_view(&self) -> View {
        let error = match (&self.disabled, &self.preparation_failure) {
            (Some(message), _) => message,
            (None, Some(failure)) if self.error.is_empty() => &failure.message,
            _ => &self.error,
        };
        let mut value = view(&self.lib, error.clone());
        for post in &mut value.posts {
            post.instance = Some(self.instances[&post.id].clone());
        }
        // A failed author write must still fence an older PUT for this post.
        // Leave the reader's other subscriptions and the durable view intact.
        let mut include = |id: &str, minimum: u64| {
            let floor = value.renewal_floor.entry(id.to_owned()).or_default();
            *floor = (*floor).max(minimum);
        };
        for saved in &self.unwritten {
            match &saved.update {
                PublicationUpdate::Observed { floors, .. } => {
                    for (id, minimum) in floors {
                        include(id, *minimum);
                    }
                }
                PublicationUpdate::Finished {
                    id,
                    operation,
                    result,
                    floor,
                } => {
                    if let Some(minimum) = floor {
                        include(id, *minimum);
                    }
                    let record = match result {
                        Ok(_) => self
                            .lib
                            .posts
                            .get(id)
                            .and_then(|post| post.pending.as_ref())
                            .filter(|pending| pending.id == *operation)
                            .and_then(|pending| pending.signed.as_ref()),
                        Err(error) => error.external.as_ref(),
                    };
                    if let Some(record) = record {
                        include(id, record.sequence as u64);
                    }
                }
            }
        }
        for (id, warning) in &self.cleanup {
            if let Some(message) = warning {
                value.cleanup_warnings.insert(id.clone(), message.clone());
            }
        }
        value.busy = self
            .running
            .keys()
            .chain(self.recovering.keys())
            .cloned()
            .collect();
        value
    }
    fn commit(&mut self, candidate: Library) -> Result<()> {
        self.save(candidate, None)
    }
    fn save(&mut self, mut candidate: Library, binding: Option<(&str, &str)>) -> Result<()> {
        // Cancellation and a competing observation can both supersede a
        // job awaiting disk recovery. Commit its signed evidence with the
        // transition that retires it. Never replay a stale completion.
        for saved in &self.unwritten {
            let PublicationUpdate::Finished {
                id,
                operation,
                result: Err(error),
                ..
            } = &saved.update
            else {
                continue;
            };
            let Some(record) = &error.external else {
                continue;
            };
            if self
                .lib
                .posts
                .get(id)
                .and_then(|post| post.pending.as_ref())
                .is_some_and(|job| job.id == *operation)
                && candidate
                    .posts
                    .get(id)
                    .is_some_and(|post| post.pending.is_none())
            {
                feedtorrent_core::synchronization::observe(&mut candidate, id, record.clone())?;
            }
        }
        author::save_posts(&self.dir, &self.lib, &mut candidate, binding)?;
        self.adopt(candidate);
        Ok(())
    }
    fn adopt(&mut self, candidate: Library) {
        // A successful save, not a read, clears a blocking persistence error.
        self.error.clear();
        self.preparation_failure = None;
        self.instances
            .retain(|id, _| candidate.posts.contains_key(id));
        for (id, post) in &candidate.posts {
            if !self.lib.posts.contains_key(id) {
                self.instances.insert(id.clone(), new_instance());
            }
            // A backup may restore an older draft while deletion is pending.
            if self.lib.posts.get(id).is_none_or(|prior| {
                prior.draft != post.draft
                    || prior
                        .pending
                        .as_ref()
                        .is_some_and(|old| post.pending.as_ref().is_none_or(|new| old.id != new.id))
            }) || self.lib.recoveries.contains_key(id) && !candidate.recoveries.contains_key(id)
            {
                self.cleanup.entry(id.clone()).or_default();
            }
        }
        self.lib = candidate;
        self.collect();
    }
    fn collect(&mut self) {
        self.cleanup.retain(|id, warning| {
            let Some(post) = self.lib.posts.get(id) else {
                return false;
            };
            if self.running.contains_key(id)
                || self.recovering.contains_key(id)
                || self.lib.recoveries.contains_key(id)
            {
                return true;
            }
            match author::collect_post(&self.dir, post) {
                Ok(()) => false,
                Err(error) => {
                    *warning = Some(format!("Draft cleanup: {error:#}"));
                    true
                }
            }
        });
    }
    fn retry_removal(&mut self, number: u64) -> Result<()> {
        // Recheck the durable intent on this thread. A queued retry may
        // arrive after detachment and a restore of the same identity.
        let registry = storage::location::read_registry(&self.dir)?;
        let job = registry
            .retention
            .jobs
            .get(&number)
            .context("Cleanup unavailable")?;
        if let lifecycle::Target::Post { post_kind, id } = &job.target {
            if post_kind == "own" && self.lib.posts.contains_key(id) {
                if !job.detached {
                    self.command(Command::RemovePost { id: id.clone() })?;
                } else if self.cleanup.contains_key(id) {
                    self.collect();
                }
            }
        }
        Ok(())
    }
    fn cancel_publication(&mut self, id: &str, operation: Option<u64>) {
        if let Some(job) = self.running.get(id) {
            job.cancel.store(true, Ordering::Release);
        }
        if let Some(operation) = operation {
            self.clear_secret(operation);
        }
        self.renewals.remove(id);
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
    fn dispatch(&mut self, command: Command, instance: Option<&str>) -> Result<serde_json::Value> {
        if let Some(expected) = instance {
            let target;
            let id = match &command {
                Command::PrepareEdit { magnet, .. } => {
                    target = hex(&bep46::parse_magnet(magnet)?.target());
                    &target
                }
                Command::GetPost { id }
                | Command::RemovePost { id }
                | Command::SaveDraft { id, .. }
                | Command::InspectEntry { id, .. }
                | Command::ReadImage { id, .. }
                | Command::Publish { id, .. }
                | Command::SynchronizePost { id, .. }
                | Command::SetActive { id, .. }
                | Command::RetryPublication { id, .. }
                | Command::CancelPublication { id, .. } => id,
                _ => bail!("Unexpected post instance"),
            };
            if self
                .instances
                .get(id)
                .is_none_or(|current| current != expected)
            {
                bail!("Post changed; reload it before continuing");
            }
        }
        self.command(command)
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
            // A disabled publisher only has a placeholder library. Never save it.
            Command::Preview { body } => feedtorrent_core::publishing::preview(&body),
            Command::InspectEntry {
                id,
                page,
                infohash,
                sha256,
            } => {
                let f = lib.posts.get(&id).context("Own post not found")?;
                let data = feedtorrent_core::publishing::reader_torrent(
                    &f.draft,
                    page,
                    &infohash,
                    sha256.as_deref(),
                )?;
                let bytes = author::torrent(&author::files(dir, &id, true), data)?;
                let mut view = crate::content::preview(&bytes)?;
                view["source"] = serde_json::json!(bytes);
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
                crate::images::draft_source(&author::files(dir, &id, true), &f.draft, page, &path)
            }
            Command::GetPost { id } => {
                let f = lib.posts.get(&id).context("Own post not found")?;
                let mut value = reader_post(dir, f);
                value["instance"] = serde_json::json!(self.instances[&id]);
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
                let token = if let Command::CreateFromDraft { token, .. } = &command {
                    Some(token.clone())
                } else {
                    None
                };
                let saved = if let Command::SaveDraft { id, .. } = &command {
                    Some(id.clone())
                } else {
                    None
                };
                let adding = can_add_post(&command);
                let mut transition = feedtorrent_core::publishing::command(
                    &self.lib,
                    command,
                    self.running.keys().cloned().collect(),
                    crate::organization::now_us(),
                    *entropy,
                )?;
                if adding {
                    check_restores(&self.dir, &self.lib, &transition.library)?;
                }
                let binding = token.as_deref().zip(transition.reply["id"].as_str());
                self.save(transition.library, binding)?;
                if token.is_some() {
                    let id = transition.reply["id"]
                        .as_str()
                        .context("Missing publication identity")?;
                    transition.reply["instance"] = serde_json::json!(self.instances[id]);
                }
                if let Some(id) = saved {
                    transition.reply["draft"] = serde_json::json!(self.lib.posts[&id].draft);
                }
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
                            self.cancel_publication(&id, operation);
                        }
                    }
                }
                Ok(transition.reply)
            }
        }
    }
    fn phase(
        &mut self,
        id: &str,
        operation: u64,
        state: String,
        observation: Option<SignedRecord>,
    ) -> Result<()> {
        if !self.current(id, operation) {
            bail!("Publication canceled or replaced");
        }
        self.commit(feedtorrent_core::publishing::phase(
            &self.lib,
            id,
            operation,
            state,
            observation,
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
        if self
            .lib
            .posts
            .get(&id)
            .and_then(|f| f.pending.as_ref())
            .is_none_or(|p| p.id != operation)
        {
            self.clear_secret(operation);
            // The operation can no longer finish, but the worker may
            // already have verified a newer record than the reader saw.
            if let Some(record) = result.err().and_then(|error| error.external) {
                self.observe(vec![(id, record)]);
            }
            self.collect();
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
            result
                .as_ref()
                .copied()
                .map_err(|e| feedtorrent_core::publishing::Failure {
                    transient: e.transient,
                    message: e.message.clone(),
                }),
            credentials,
            now_ms(),
            self.retry_delay.as_millis().try_into().unwrap_or(u64::MAX),
        );
        match outcome {
            Ok(mut outcome) => {
                if let Some(record) = external {
                    if let Err(error) = outcome.observe(&id, record) {
                        self.error = format!("Publication synchronization: {error:#}");
                    }
                }
                if outcome.complete {
                    self.clear_secret(operation);
                }
                let floor = outcome.library.renewal_floor(&id);
                if let Err(e) = self.commit(outcome.library) {
                    self.error = format!("Publishing persistence: {e:#}");
                    self.defer(PublicationUpdate::Finished {
                        id,
                        operation,
                        result,
                        floor,
                    });
                    return;
                }
                if outcome.renew_at.is_some() {
                    self.renewals.insert(
                        id,
                        Instant::now()
                            + Duration::from_millis(feedtorrent_core::publishing::RENEW_AFTER_MS),
                    );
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
        let pending_observation = |saved: &UnwrittenPublication| {
            matches!(
                &saved.update,
                PublicationUpdate::Observed { revisions, .. } if revisions.iter().any(|(post,_)| post==id)
            )
        };
        if self.unwritten.iter().any(pending_observation) {
            self.retry_writes();
            if self.unwritten.iter().any(pending_observation) {
                bail!("Post recovery is waiting for signed observations");
            }
        }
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
        // Long lookups can outlast the other workers' retry delays.
        // Rotate past the last admission even if all earlier jobs are due.
        use std::ops::Bound::{Excluded, Unbounded};
        let now = now_ms();
        let jobs = &self.lib.recoveries;
        let ready = jobs
            .range::<String, _>((Excluded(&self.recovery_after), Unbounded))
            .chain(jobs.range::<String, _>(..=&self.recovery_after))
            .filter(|(id, job)| job.retry_at <= now && !self.recovering.contains_key(*id))
            .take(2usize.saturating_sub(self.recovering.len()))
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in ready {
            self.recovery_after.clone_from(&id);
            let mut job = jobs[&id].clone();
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
                                if let Some(native::Failure::Dht(kind, observed)) =
                                    error.downcast_ref::<native::Failure>()
                                {
                                    // Even without a subscription, compare the verified
                                    // observation before any fallback step. A newer
                                    // reference invalidates this recovery operation.
                                    if let Some(record) = observed {
                                        tx.send(Message::Observe(vec![(
                                            id.clone(),
                                            record.as_ref().clone(),
                                        )]))?;
                                    }
                                    if matches!(kind, feedtorrent_bep::bep44::DhtError::Conflict) {
                                        return Err(error);
                                    }
                                }
                                None
                            }
                        }
                    };
                    if let Some(record) = &remote {
                        // Retain a successful lookup independently of the recovery
                        // step, which can fail to save or be replaced meanwhile.
                        tx.send(Message::Observe(vec![(id.clone(), record.clone())]))?;
                    }
                    if let Some(other) = job.begin_lookup(&magnet, remote)? {
                        tx.send(Message::Observe(vec![(id.clone(), other)]))?;
                        return Ok(());
                    }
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
                        let (hash, metainfo) =
                            job.next_catalog().context("Missing recovery catalog")?;
                        let NativeReply::Package(mut package) = call(
                            &native,
                            Native::RecoverCatalog {
                                post: id.clone(),
                                operation,
                                hash: hash.to_owned(),
                                metainfo: metainfo.map(ToOwned::to_owned),
                                automatic: job.automatic(),
                            },
                            cancel.clone(),
                        )?
                        else {
                            bail!("Invalid recovery package");
                        };
                        let folder = author::recover_files(&dir, &id, &mut package.files, &cancel)?;
                        job.catalog(&magnet, package, |source| {
                            let path = crate::creation::source_path(&folder.join(&source.modified))
                                .map_err(std::io::Error::other)?;
                            File::open(path)
                        })?;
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
    fn defer(&mut self, update: PublicationUpdate) {
        self.unwritten.push_back(UnwrittenPublication {
            update,
            retry_at: Instant::now() + self.retry_delay,
        });
    }
    fn retry_writes(&mut self) {
        // Keep later observations visible to each commit. Failed writes
        // go to the back of the queue for the next pass.
        for _ in 0..self.unwritten.len() {
            let Some(saved) = self.unwritten.pop_front() else {
                break;
            };
            match saved.update {
                PublicationUpdate::Finished {
                    id,
                    operation,
                    result,
                    ..
                } => self.finished(id, operation, result),
                PublicationUpdate::Observed { revisions, .. } => self.observe(revisions),
            }
        }
    }
    fn commit_preparation(&mut self, candidate: Library) -> bool {
        if let Err(error) = self.commit(candidate) {
            // No worker has started. Select again from the current library
            // after the delay, never replay a canceled or replaced job.
            self.preparation_failure = Some(PreparationFailure {
                retry_at: Instant::now() + self.retry_delay,
                message: format!("Publishing queue: {error:#}"),
            });
            return false;
        }
        true
    }
    fn pump(&mut self) -> Result<()> {
        self.pump_recoveries();
        if self.stopping || self.disabled.is_some() {
            return Ok(());
        }
        // A successful write means storage recovered. Otherwise respect the
        // normal retry delay instead of attempting a save on every actor tick.
        if self.error.is_empty() || self.unwritten.iter().any(|r| r.retry_at <= Instant::now()) {
            self.retry_writes();
        }
        if !self.error.is_empty()
            || !self.unwritten.is_empty()
            || self
                .preparation_failure
                .as_ref()
                .is_some_and(|failure| Instant::now() < failure.retry_at)
        {
            return Ok(());
        }
        while self.running.len() < feedtorrent_core::publishing::MAX_PARALLEL_PUBLICATIONS {
            let Some(id) = self.next_publication()? else {
                break;
            };
            let prepared = feedtorrent_core::publishing::preparing(&self.lib, &id)?;
            if !self.commit_preparation(prepared) {
                break;
            }
            self.launch_prepared(id);
        }
        Ok(())
    }

    fn next_publication(&mut self) -> Result<Option<String>> {
        use feedtorrent_core::publishing::{next_publication, queue_renewal};
        let running = self.running.keys().cloned().collect();
        let due = |id: &str| self.renewals.get(id).is_none_or(|t| *t <= Instant::now());
        // An update pauses new renewals, but must let queued jobs drain.
        let renewals = (!self.update_waiting).then_some(due);
        let Some(id) = next_publication(&self.lib, &running, now_ms(), renewals) else {
            return Ok(None);
        };
        if self.lib.posts[&id].pending.is_some() {
            return Ok(Some(id));
        }
        let mut candidate = self.lib.clone();
        queue_renewal(&mut candidate, &id)?;
        Ok(self.commit_preparation(candidate).then_some(id))
    }

    fn launch_prepared(&mut self, id: String) {
        // Freeze the committed job only once, after Preparing is durable.
        let post = self.lib.posts[&id].clone();
        let operation = prepared_job(&post).id;
        let cancel = Arc::new(AtomicBool::new(false));
        self.running.insert(
            id.clone(),
            Running {
                operation,
                cancel: cancel.clone(),
            },
        );
        let secrets = self
            .secrets
            .entry(operation)
            .or_insert_with(|| Arc::new(Mutex::new(None)))
            .clone();
        let mut work = Work {
            rechecked: None,
            id,
            operation,
            cancel,
            secrets,
            tx: self.tx.clone(),
        };
        let native = self.native.clone();
        let dir = self.dir.clone();
        self.handles.push(std::thread::spawn(move || {
            let result = publish(&dir, post, &native, &mut work).map_err(|error| {
                let mut failure = PublicationFailure::from(error);
                failure.external = failure.external.or(work.rechecked);
                failure
            });
            let _ = work.tx.send(Message::Finished {
                id: work.id,
                operation: work.operation,
                result,
            });
        }));
    }

    fn stop(&mut self) {
        if self.stopping {
            return;
        }
        self.retry_writes();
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
    }
    // A worker can report an ACK while the actor is draining. Commit these
    // results first, never a recovery snapshot of the pre-ACK library.
    fn finish_stop(&mut self) -> Result<()> {
        // A failed load uses an empty in-memory view, never a replacement library.
        if self.disabled.is_some() {
            return Ok(());
        }
        self.retry_writes();
        if !self.unwritten.is_empty() {
            bail!("{}", self.error);
        }
        let mut c = self.lib.clone();
        recover(&mut c)?;
        self.commit(c)
    }
    fn observe(&mut self, revisions: Vec<(String, SignedRecord)>) {
        let mut candidate = self.lib.clone();
        let mut changed = false;
        for (id, record) in &revisions {
            match feedtorrent_core::synchronization::observe(&mut candidate, id, record.clone()) {
                Ok(true) => {
                    changed = true;
                    // A storage fault must not allow a superseded PUT.
                    if let Some(op) = self.lib.posts[id].pending.as_ref() {
                        self.cancel_publication(id, Some(op.id));
                    }
                }
                Ok(false) => {}
                Err(error) => self.error = format!("Publication synchronization: {error:#}"),
            }
        }
        if changed {
            // A pair can rule out its own sequence. Keep the author's
            // computed minimum through a failed write.
            let floors = revisions
                .iter()
                .filter_map(|(id, _)| Some((id.clone(), candidate.renewal_floor(id)?)))
                .collect();
            if let Err(error) = self.commit(candidate) {
                self.error = format!("Synchronization persistence: {error:#}");
                self.defer(PublicationUpdate::Observed { revisions, floors });
            }
        }
    }
    fn message(&mut self, message: Message) {
        match message {
            Message::Observe(revisions) => self.observe(revisions),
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
                self.collect();
                if let Some(error) = error {
                    if let Some(job) = self.lib.recoveries.get_mut(&id).filter(|job| {
                        // After a failed save even an unchanged wait needs a
                        // successful commit before other publications can run.
                        self.error.is_empty()
                            && job.revision == revision
                            && job.operation == operation
                            && job.automatic()
                            && job.waiting()
                            && job.error == error
                    }) {
                        job.schedule_retry(now_ms());
                        return;
                    }
                    let mut candidate = self.lib.clone();
                    if let Some(job) = candidate
                        .recoveries
                        .get_mut(&id)
                        .filter(|job| job.revision == revision && job.operation == operation)
                    {
                        job.record_failure(error, now_ms());
                        if let Err(error) = self.commit(candidate) {
                            self.error = format!("Recovery persistence: {error:#}");
                        }
                    }
                }
            }

            Message::RetryRemoval(number, reply) => {
                let result = self.retry_removal(number);
                self.views.send_replace(self.current_view());
                let _ = reply.send(result.map_err(|e| format!("{e:#}")));
            }
            Message::Command(command, instance, reply, _admission) => {
                let result = self.dispatch(command, instance.as_deref());
                // Publish is acknowledged only after the immutable job is saved.
                self.views.send_replace(self.current_view());
                let _ = reply.send(result.map_err(|e| format!("{e:#}")));
            }
            Message::Phase {
                id,
                operation,
                state,
                observation,
                reply,
            } => {
                let result = self.phase(&id, operation, state, observation);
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
            } => {
                if let (true, Err(failure)) = (self.stopping, &result) {
                    // Leave interrupted work for restart. A late reply can
                    // belong to an operation already replaced before shutdown.
                    if self
                        .running
                        .get(&id)
                        .is_some_and(|job| job.operation == operation)
                    {
                        self.running.remove(&id);
                    }
                    // If the signature committed just before shutdown, an
                    // identical observation must not consume its retry.
                    if let Some(record) = &failure.external {
                        self.observe(vec![(id, record.clone())]);
                    }
                } else {
                    self.finished(id, operation, result);
                }
            }
            Message::Export { full, reply } => {
                let result =
                    backup::export(&self.dir, &self.lib, full).map_err(|e| format!("{e:#}"));
                if let Err(Ok(path)) = reply.send(result) {
                    let _ = fs::remove_file(path);
                }
            }
            Message::Import {
                _admission,
                path,
                password,
                reply,
            } => {
                let result = if let Some(error) = &self.disabled {
                    Err(anyhow!(error.clone()))
                } else if self.running.is_empty()
                    && self.recovering.is_empty()
                    && self.lib.posts.values().all(|f| f.pending.is_none())
                {
                    File::open(path)
                        .map_err(Into::into)
                        .and_then(|file| {
                            backup::import_reader(&self.dir, &self.lib, file, &password)
                        })
                        .map(|lib| {
                            self.adopt(lib);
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
                    feedtorrent_core::publishing::preview(text)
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
    retention: &lifecycle::Graph,
) -> Result<(Client, std::thread::JoinHandle<()>)> {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    let dir = data_dir.to_path_buf();
    let initial = (|| -> Result<Library> {
        author::recover(&dir)?;
        #[cfg(unix)]
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
        // An existing owner cannot have a new, empty author library.
        if retention.roots.keys().any(|root| root.starts_with("own:"))
            && !dir.join("author.json").try_exists()?
        {
            bail!("Missing author index for owned posts")
        }
        let mut lib = load(&dir)?;
        if recover(&mut lib)? {
            author::save_posts(&dir, &Library::default(), &mut lib, None)?;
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
    let storage = Arc::new(Mutex::new(()));
    let client = Client {
        admission: Arc::new(tokio::sync::Mutex::new(())),
        storage: storage.clone(),
        tx: tx.clone(),
        native: native.clone(),
        view: view_rx,
    };
    let cleanup = lib.posts.keys().cloned().map(|id| (id, None)).collect();
    let mut m = Manager {
        instances: open_instances(&lib),
        dir,
        lib,
        disabled,
        error: String::new(),
        preparation_failure: None,
        tx,
        native,
        views,
        running: BTreeMap::new(),
        unwritten: VecDeque::new(),
        secrets: BTreeMap::new(),
        recovering: BTreeMap::new(),
        recovery_after: String::new(),
        handles: vec![],
        renewals: BTreeMap::new(),
        cleanup,
        retry_delay,
        stopping: false,
        update_waiting: false,
    };
    m.collect();
    // Startup consumers must see cleanup warnings in their first view.
    m.views.send_replace(m.current_view());
    let thread = std::thread::spawn(move || {
        let mut drain_started = None;
        loop {
            let message = rx.recv_timeout(Duration::from_millis(50));
            let _storage = storage
                .lock()
                .expect("Author storage synchronization stopped");
            match message {
                Ok(message) => m.message(message),
                Err(mpsc::RecvTimeoutError::Disconnected) => m.stop(),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            m.handles.retain(|h| !h.is_finished());
            if m.stopping && m.running.is_empty() && m.recovering.is_empty() {
                let started = drain_started.get_or_insert_with(Instant::now);
                match m.finish_stop() {
                    Ok(()) => break,
                    Err(error) if started.elapsed() >= Duration::from_secs(1) => {
                        eprintln!("Publishing shutdown: {error:#}");
                        break;
                    }
                    Err(_) => continue,
                }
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
