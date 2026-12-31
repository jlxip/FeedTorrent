//! Explicit publication worker. Neither slow cryptography nor construction runs
//! on the HTTP executor or the libtorrent actor. Secrets never enter native RPC.
use super::*;
use crate::publishing_keys::{Password, Vault};
use feedtorrent_bep::{
    bep44::{Bep44Signer, MutableKey, MutableRecord},
    bep46::{self, TorrentPointer},
    bep49::{inspect_item, EntryKind, Feed, ItemContent},
};
use feedtorrent_posts::{
    hex,
    publishing::{BuiltCatalog, Draft, Previous, StreamData},
    unhex, SignedRecord,
};
use std::{collections::BTreeSet, io::Read, sync::atomic::Ordering};
mod backup;
pub(crate) mod files;
pub mod http;
mod native;
mod queue;
pub use feedtorrent_core::publishing::{
    validate, view, CatalogData, Command, Library, Owned, PageRef, View,
};
pub use native::{Bridge, NativeTask};
use native::{Native, NativeReply, Seed};
const MAX_LIBRARY: usize = 256 * 1024 * 1024;
fn reader_post(dir: &Path, f: &Owned) -> serde_json::Value {
    feedtorrent_core::publishing::reader_post(f, |page| files::previous(dir, page)).post
}
// No Debug implementation: even a future added secret cannot leak by accident.
struct PublicationFailure {
    message: String,
    transient: bool,
    external: Option<SignedRecord>,
}
impl From<anyhow::Error> for PublicationFailure {
    fn from(e: anyhow::Error) -> Self {
        let native = e.downcast_ref::<native::Failure>();
        let external = match native {
            Some(native::Failure::Dht(_, Some(record))) => Some(record.as_ref().clone()),
            _ => e
                .downcast_ref::<feedtorrent_core::publishing::ExternalRevision>()
                .map(|error| error.0.clone()),
        };
        Self {
            message: format!("{e:#}"),
            transient: native.is_some_and(native::Failure::transient),
            external,
        }
    }
}
fn can_add_post(command: &Command) -> bool {
    matches!(
        command,
        Command::PrepareEdit { .. } | Command::CreateFromDraft { .. } | Command::CreatePost { .. }
    )
}

// Acquire this before enqueuing, never on the worker. FollowPost can itself
// need the worker to drain observations before releasing its turn.
type Admission = tokio::sync::OwnedMutexGuard<()>;

enum Message {
    Observe(Vec<(String, SignedRecord)>),
    RetryRemoval(u64, oneshot::Sender<std::result::Result<(), String>>),
    Command(
        Command,
        Option<String>,
        oneshot::Sender<std::result::Result<serde_json::Value, String>>,
        Option<Admission>,
    ),
    Phase {
        id: String,
        operation: u64,
        state: String,
        observation: Option<SignedRecord>,
        reply: mpsc::Sender<std::result::Result<(), String>>,
    },
    Signed {
        id: String,
        operation: u64,
        record: SignedRecord,
        pages: BTreeMap<u64, PageRef>,
        hashes: Vec<String>,
        reply: mpsc::Sender<std::result::Result<(), String>>,
    },
    RecoveryStep {
        id: String,
        revision: u64,
        job: feedtorrent_core::restoration::Job,
        reply: mpsc::Sender<std::result::Result<bool, String>>,
    },
    RecoveryFinished {
        id: String,
        revision: u64,
        operation: u64,
        error: Option<String>,
    },
    Finished {
        id: String,
        operation: u64,
        result: std::result::Result<u32, PublicationFailure>,
    },
    Export {
        full: bool,
        reply: oneshot::Sender<std::result::Result<PathBuf, String>>,
    },
    Import {
        _admission: Admission,
        path: PathBuf,
        password: Password,
        reply: oneshot::Sender<std::result::Result<serde_json::Value, String>>,
    },
    ReadBody {
        path: PathBuf,
        reply: oneshot::Sender<std::result::Result<serde_json::Value, String>>,
    },
    PauseRenewals(bool, oneshot::Sender<()>),
    Stop,
}
#[derive(Clone)]
pub struct Client {
    tx: mpsc::SyncSender<Message>,
    native: mpsc::SyncSender<NativeTask>,
    pub view: watch::Receiver<View>,
    // Shared with cleanup so restored catalogs cannot lose their files
    // between installing the package and announcing the new owner.
    pub(crate) storage: Arc<std::sync::Mutex<()>>,
    pub(crate) admission: Arc<tokio::sync::Mutex<()>>,
}
impl Client {
    pub fn observe(&self, revisions: Vec<(String, SignedRecord)>) {
        if !revisions.is_empty() {
            let _ = self.tx.try_send(Message::Observe(revisions));
        }
    }

    pub(crate) fn observe_verified(
        &self,
        pair: Option<&[MutableRecord; 2]>,
        higher: Option<&MutableRecord>,
    ) {
        let Some(first) = pair.map(|pair| &pair[0]).or(higher) else {
            return;
        };
        let id = hex(&first.key().target());
        if !self.view.borrow().records.contains_key(&id) {
            return;
        }
        // Periodic snapshots omit disputes and observations for retired
        // work. Deliver the entire verified result in one author transaction.
        let revisions = pair
            .into_iter()
            .flatten()
            .chain(higher)
            .map(|r| (id.clone(), SignedRecord::from_record(r)))
            .collect();
        let _ = self.tx.send(Message::Observe(revisions));
    }

    pub async fn recover_profile(&self) -> Result<serde_json::Value> {
        let key = {
            let view = self.view.borrow();
            if !view.has_key {
                return Ok(serde_json::json!({"id":null}));
            }
            let key = feedtorrent_core::publishing::profile_key(&view.public_key)?;
            let id = hex(&key.target());
            if view.posts.iter().any(|post| post.id == id) {
                return Ok(serde_json::json!({"id":id}));
            }
            key
        };
        let magnet = bep46::format_magnet(&key);
        let native = self.native.clone();
        let reply = tokio::task::spawn_blocking(move || {
            queue::call(
                &native,
                Native::Lookup(key),
                Arc::new(std::sync::atomic::AtomicBool::new(false)),
            )
        })
        .await??;
        match reply {
            NativeReply::Record(Some(record)) => self
                .call(Command::PrepareEdit {
                    magnet,
                    title: "Profile".into(),
                    record: Some(serde_json::to_string(&record)?),
                })
                .await
                .map_err(anyhow::Error::msg),
            NativeReply::Record(None) => Ok(serde_json::json!({"id":null})),
            _ => bail!("Unexpected DHT response"),
        }
    }
    pub async fn pause_renewals(&self, paused: bool) -> std::result::Result<(), String> {
        let (tx, rx) = oneshot::channel();
        let mut message = Message::PauseRenewals(paused, tx);
        loop {
            match self.tx.try_send(message) {
                Ok(()) => break,
                Err(mpsc::TrySendError::Full(pending)) => {
                    message = pending;
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                Err(mpsc::TrySendError::Disconnected(_)) => {
                    return Err("Publishing service stopped".into())
                }
            }
        }
        rx.await
            .map_err(|_| "Publishing service stopped".to_owned())
    }
    pub async fn call(&self, command: Command) -> std::result::Result<serde_json::Value, String> {
        self.call_for(command, None).await
    }
    pub(crate) async fn call_for(
        &self,
        command: Command,
        instance: Option<String>,
    ) -> std::result::Result<serde_json::Value, String> {
        let (tx, rx) = oneshot::channel();
        // The message keeps its turn through the view update if the caller leaves.
        let admission = if can_add_post(&command) {
            Some(self.admission.clone().lock_owned().await)
        } else {
            None
        };
        self.tx
            .try_send(Message::Command(command, instance, tx, admission))
            .map_err(|_| "Publishing service busy or stopped".to_string())?;
        rx.await
            .map_err(|_| "Publishing service stopped".to_string())?
    }
    pub async fn retry_removal(&self, job: &lifecycle::Cleanup) -> std::result::Result<(), String> {
        if !matches!(&job.target,lifecycle::Target::Post{post_kind,..} if post_kind=="own") {
            return Ok(());
        }
        let (tx, rx) = oneshot::channel();
        self.tx
            .try_send(Message::RetryRemoval(job.id, tx))
            .map_err(|_| "Publishing service busy or stopped".to_string())?;
        rx.await
            .map_err(|_| "Publishing service stopped".to_string())?
    }
    pub async fn export(&self, full: bool) -> std::result::Result<PathBuf, String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .try_send(Message::Export { full, reply: tx })
            .map_err(|_| "Publishing service busy".to_string())?;
        rx.await
            .map_err(|_| "Publishing service stopped".to_string())?
    }
    pub async fn import_file(
        &self,
        path: PathBuf,
        password: Password,
    ) -> std::result::Result<serde_json::Value, String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .try_send(Message::Import {
                _admission: self.admission.clone().lock_owned().await,
                path,
                password,
                reply: tx,
            })
            .map_err(|_| "Publishing service busy".to_string())?;
        rx.await
            .map_err(|_| "Publishing service stopped".to_string())?
    }
    pub async fn read_body(&self, path: PathBuf) -> std::result::Result<serde_json::Value, String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .try_send(Message::ReadBody { path, reply: tx })
            .map_err(|_| "Reader busy".to_string())?;
        rx.await.map_err(|_| "Reader stopped".to_string())?
    }
    pub fn stop(&self) {
        let _ = self.tx.send(Message::Stop);
    }
}
// Own removal and unfollow commit separately. Until both finish, a retry
// still has permission to remove this identity, including after a restart.
// Check on the publisher thread, before installing any restored files.
fn check_restores(dir: &Path, current: &Library, candidate: &Library) -> Result<()> {
    if !candidate
        .posts
        .keys()
        .any(|id| !current.posts.contains_key(id))
    {
        return Ok(());
    }
    if let Some(checkpoint) = crate::post_state::load(dir)?.checkpoint {
        // The saved map includes unfollowed entries, so its size is an upper
        // bound. Fall back to the full decoder for legacy checkpoints.
        let fits = checkpoint
            .get("posts")
            .and_then(serde_json::Value::as_object)
            .is_some_and(|posts| {
                feedtorrent_core::organization::fits(posts.len(), candidate.posts.len())
            });
        if !fits {
            let posts = feedtorrent_posts::PostManager::restore(&serde_json::to_vec(&checkpoint)?)?;
            feedtorrent_core::organization::check_publication(&posts, current, candidate)?;
        }
    }
    #[cfg(test)]
    if !dir.join("transfers.json").try_exists()? {
        return Ok(());
    }
    let registry = storage::location::read_registry(dir)?;
    for job in registry.retention.jobs.values().filter(|j| !j.detached) {
        if let lifecycle::Target::Post { post_kind, id } = &job.target {
            if post_kind == "own"
                && !current.posts.contains_key(id)
                && candidate.posts.contains_key(id)
            {
                bail!("Finish deleting the post before restoring it")
            }
        }
    }
    Ok(())
}

pub(super) fn read(path: &Path) -> Result<Vec<u8>> {
    let file = platform_fs::read_file(path)?;
    if file.metadata()?.len() > MAX_LIBRARY as u64 {
        bail!("Publishing data exceeds 256 MiB")
    }
    let mut bytes = Vec::new();
    file.take(MAX_LIBRARY as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_LIBRARY {
        bail!("Publishing data exceeds 256 MiB")
    }
    Ok(bytes)
}
#[cfg(test)]
fn persist(dir: &Path, lib: &Library) -> Result<()> {
    author::save_posts(dir, &Library::default(), &mut lib.clone(), None)
}
fn load(dir: &Path) -> Result<Library> {
    author::load(dir)
}
pub fn start(
    data_dir: &Path,
    native: mpsc::SyncSender<NativeTask>,
    retention: &lifecycle::Graph,
) -> Result<(Client, std::thread::JoinHandle<()>)> {
    queue::start(
        data_dir,
        native,
        Duration::from_millis(feedtorrent_core::publishing::DEFAULT_RETRY_MS),
        retention,
    )
}
#[cfg(test)]
fn call(native: &mpsc::SyncSender<NativeTask>, command: Native) -> Result<NativeReply> {
    queue::call(
        native,
        command,
        Arc::new(std::sync::atomic::AtomicBool::new(false)),
    )
}
fn package_path(dir: &Path, hash: &str) -> Result<PathBuf> {
    if !valid_id(hash) {
        bail!("Invalid catalog identifier")
    };
    Ok(storage::root_for(dir, hash)?.join(hash))
}
fn package(dir: &Path, hash: &str) -> Result<CatalogData> {
    let root = package_path(dir, hash)?;
    reject_symlinks(&root)?;
    let source = storage::root_for(dir, hash)?.join(format!("{hash}.source"));
    reject_symlinks(&source)?;
    let metainfo = read(&source)?;
    let feed = Feed::from_metainfo(&metainfo)?;
    if hex(&feed.infohash()) != hash {
        bail!("Saved catalog identity mismatch")
    }
    let entries = feed
        .entries()
        .iter()
        .filter(|e| e.kind() != EntryKind::Padding);
    let desc = creation::layout(&metainfo, entries.clone().map(|e| e.length()))?;
    let names = files::PayloadNames::stored(&root, &desc, &files::external(&root)?)?;
    let files = entries
        .zip(desc.files)
        .map(|(entry, file)| {
            Ok((
                entry.path().to_vec(),
                read(&root.join(names.member(&file)))?,
            ))
        })
        .collect::<Result<Vec<_>>>()?;
    let p = CatalogData { metainfo, files };
    feedtorrent_posts::publishing::verify_payload(&p.metainfo, &p.files)?;
    Ok(p)
}
fn store_package(dir: &Path, c: &BuiltCatalog) -> Result<String> {
    let desc = files::catalog_layout(
        &c.metainfo,
        c.files
            .iter()
            .map(|file| (file.path.as_slice(), file.data.len() as u64)),
    )?;
    let id = desc.id.clone();
    let storage = storage::root_for(dir, &id)?;
    let path = storage.join(&id);
    fs::create_dir_all(&path)?;
    reject_symlinks(&path)?;
    let source = storage.join(format!("{id}.source"));
    if source.exists() {
        reject_symlinks(&source)?;
        if read(&source)? != c.metainfo {
            bail!("Existing catalog metadata differs; files preserved")
        }
    } else {
        platform_fs::atomic_write(&source, &c.metainfo)?;
    }
    let names = files::PayloadNames::stored(&path, &desc, &files::external(&path)?)?;
    for (file, disk) in c.files.iter().zip(desc.files) {
        let target = path.join(names.member(&disk));
        fs::create_dir_all(target.parent().context("Missing catalog directory")?)?;
        files::store_bytes(&storage, &target, &file.data)?;
    }
    let _ = package(dir, &id)?;
    Ok(id)
}
fn reserve_and_link_catalog<'a>(
    work: &queue::Work,
    native: &mpsc::SyncSender<NativeTask>,
    metainfo: &[u8],
    payloads: impl Iterator<Item = &'a [u8]>,
) -> Result<()> {
    work.check()?;
    let (post, operation) = work.identity();
    work.call(
        native,
        Native::Reserve {
            post: post.into(),
            operation,
            metainfo: metainfo.to_vec(),
        },
    )?;
    let children = payloads
        .filter_map(|bytes| match inspect_item(bytes) {
            ItemContent::Torrent(t) => Some(hex(&t.infohash())),
            _ => None,
        })
        .collect();
    let parent = hex(&Feed::from_metainfo(metainfo)?.infohash());
    work.call(
        native,
        Native::Link {
            post: post.into(),
            operation,
            parent,
            children,
        },
    )?;
    Ok(())
}

fn prepared_job(post: &Owned) -> &queue::Pending {
    post.pending
        .as_ref()
        .expect("Preparing requires a pending publication")
}

fn publish(
    dir: &Path,
    mut post: Owned,
    native: &mpsc::SyncSender<NativeTask>,
    work: &mut queue::Work,
) -> Result<u32> {
    let key = bep46::parse_magnet(&post.magnet)?;
    work.phase("Checking DHT")?;
    let NativeReply::Record(remote) = work.call(native, Native::Lookup(key.clone()))? else {
        bail!("Unexpected DHT response")
    };
    use feedtorrent_core::publishing::{ExternalRevision, Preflight};
    let pending = prepared_job(&post);
    let Preflight { known, observation } =
        feedtorrent_core::publishing::preflight(&post, pending, remote.as_ref())?;
    let mut linked = Vec::new();
    let (record, pages) = if let Some(record) = &pending.signed {
        work.phase("Checking catalogs")?;
        work.call(
            native,
            Native::Ready(pending.pages.values().map(|p| p.hash.clone()).collect()),
        )?;
        (record.clone(), pending.pages.clone())
    } else {
        if let Some(record) = observation {
            post.remember_lookup(record.clone())?;
            work.phase_after_lookup("Preparing", Some(record))
                .with_context(|| ExternalRevision(record.clone()))?;
        } else {
            work.phase("Preparing")?;
        }
        let signer = work.signer()?;
        let previous =
            feedtorrent_core::publishing::previous_pages(&post, |page| files::previous(dir, page))?;
        let previous_root = known
            .as_ref()
            .map(|r| TorrentPointer::from_record(&key, r.clone()).map(|p| p.infohash()))
            .transpose()?;
        // Materialization replaces file references with bytes. Keep it
        // local to construction, separate from the job used for rechecks.
        let mut prepared = prepared_job(&post).clone();
        author::materialize(&author::files(dir, &post.id, true), &mut prepared.draft)?;
        let pending = &prepared;
        let streamed = pending.draft.pages.iter().any(|p| {
            p.entries
                .iter()
                .any(|e| matches!(e, feedtorrent_posts::publishing::Entry::Files { .. }))
        });
        let (root, built_pages) = if streamed {
            work.phase("Preparing")?;
            let (built, children) =
                files::build(dir, pending, &key, &previous, previous_root, native, work)?;
            linked = children;
            for c in &built.catalogs {
                let payloads = c.files.iter().filter_map(|file| match &file.data {
                    StreamData::Bytes(data) => Some(data.as_slice()),
                    StreamData::File { .. } => None,
                });
                reserve_and_link_catalog(work, native, &c.metainfo, payloads)?;
                files::store(dir, c, work)?;
            }
            (built.root, built.pages)
        } else {
            let built = pending.draft.build_with_previous_root(
                &key,
                &previous,
                previous_root,
                pending
                    .prepared_at
                    .context("Publication has no preparation time")?,
            )?;
            work.check()?;
            for c in &built.catalogs {
                let payloads = c.files.iter().map(|file| file.data.as_slice());
                reserve_and_link_catalog(work, native, &c.metainfo, payloads)?;
                store_package(dir, c)?;
            }
            (built.root, built.pages)
        };
        let pages = feedtorrent_core::publishing::page_refs(built_pages)?;
        work.phase("Checking catalogs")?;
        seed_pages(dir, &pages, native, work)?;
        let seq = feedtorrent_core::publishing::next_sequence(
            known.as_ref().map(|r| r.sequence()),
            remote.as_ref().map(|r| r.sequence),
        )?;
        let pointer = TorrentPointer::sign(&signer, root, seq, key.salt().to_vec())?;
        drop(signer);
        let record = SignedRecord::from_record(pointer.record());
        (record, pages)
    };
    let observed = if feedtorrent_core::publishing::needs_publication_recheck(&post, &key) {
        let NativeReply::Record(latest) = work.call(native, Native::Lookup(key.clone()))? else {
            bail!("Unexpected DHT response");
        };
        feedtorrent_core::publishing::check_prepared(
            &post,
            prepared_job(&post),
            latest.as_ref(),
            &record,
        )?;
        // A recheck can find the exact edition just prepared. Until the
        // signature commits, that sequence is known only from the GET.
        latest.filter(|r| prepared_job(&post).signed.is_none() && r.sequence == record.sequence)
    } else {
        None
    };
    if let Err(error) = work.signed(record.clone(), pages, linked) {
        // Deliver the evidence and the original write error together.
        work.rechecked = observed;
        return Err(error);
    }
    work.phase("Publishing")?;
    let NativeReply::Stored(count) = work.call(native, Native::Put(record.verify(&key)?))? else {
        bail!("Unexpected publication response")
    };
    if count == 0 {
        return Err(native::Failure::Dht(
            feedtorrent_bep::bep44::DhtError::NoAcknowledgements,
            None,
        )
        .into());
    }
    Ok(count)
}
fn seed_pages(
    dir: &Path,
    pages: &BTreeMap<u64, PageRef>,
    native: &mpsc::SyncSender<NativeTask>,
    work: &queue::Work,
) -> Result<()> {
    let mut seeds = vec![];
    for p in pages.values() {
        work.check()?;
        let pack = files::paths(dir, &p.hash)?;
        files::verify(&pack)?;
        let (post, operation) = work.identity();
        work.call(
            native,
            Native::Reserve {
                post: post.into(),
                operation,
                metainfo: pack.metainfo.clone(),
            },
        )?;
        let NativeReply::Location(path) = work.call(native, Native::Location(p.hash.clone()))?
        else {
            bail!("Invalid transfer path response");
        };
        if path != package_path(dir, &p.hash)? {
            let desc = LibtorrentBackend::describe_torrent(&pack.metainfo)?;
            for ((_, source), file) in pack.files.iter().zip(desc.files) {
                platform_fs::validate_member(Path::new(file.disk_name()))?;
                let target = path.join(file.disk_name());
                if !target.exists() {
                    crate::creation::copy_stream(source, &target, &work.cancel)?;
                }
            }
        }
        seeds.push(Seed {
            id: p.hash.clone(),
            metainfo: pack.metainfo,
            path,
        });
    }
    work.call(native, Native::Seed(seeds))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    pub(super) async fn until(client: &Client, predicate: impl Fn(&View) -> bool) {
        for _ in 0..200 {
            if predicate(&client.view.borrow()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await
        }
        panic!("Publication worker did not reach expected state")
    }
    pub(super) fn root() -> PathBuf {
        let mut id = [0; 16];
        getrandom::fill(&mut id).unwrap();
        let p = std::env::temp_dir().join(format!("feedtorrent-publishing-{}", hex(&id)));
        fs::create_dir_all(&p).unwrap();
        fs::canonicalize(p).unwrap()
    }
    #[tokio::test]
    async fn no_ack_is_durable_and_restart_reuses_exact_record() {
        let dir = root();
        let (tx, rx) = mpsc::sync_channel::<NativeTask>(16);
        let records = Arc::new(std::sync::Mutex::new(vec![]));
        let seen = records.clone();
        let folder = dir.clone();
        let native = std::thread::spawn(move || {
            let mut first = true;
            for task in rx {
                let reply = match task.command {
                    Native::RecoverCatalog { .. } => {
                        panic!("Unexpected recovery in publication fixture")
                    }
                    Native::Lookup(_) => Ok(NativeReply::Record(None)),
                    Native::Location(id) => {
                        let p = folder.join("payload").join(id);
                        fs::create_dir_all(&p).unwrap();
                        Ok(NativeReply::Location(p))
                    }
                    Native::Link { .. }
                    | Native::Reserve { .. }
                    | Native::Seed(_)
                    | Native::Ready(_) => Ok(NativeReply::Ready),
                    Native::Put(record) => {
                        let lib = load(&folder).unwrap();
                        assert!(lib.posts.values().any(|f| f
                            .record
                            .as_ref()
                            .is_some_and(|r| r.signature == record.signature())));
                        seen.lock().unwrap().push(record);
                        let count = if first {
                            first = false;
                            0
                        } else {
                            2
                        };
                        Ok(NativeReply::Stored(count))
                    }
                };
                let _ = task.reply.send(reply);
            }
        });
        let (client, worker) = start(&dir, tx.clone(), &Default::default()).unwrap();
        let password = "worker test passphrase";
        client
            .call(Command::CreateKey {
                password: Password(password.into()),
                confirmation: Password(password.into()),
            })
            .await
            .unwrap();
        let id = client
            .call(Command::CreatePost {
                title: "worker".into(),
            })
            .await
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut draft = Draft::new("worker".into());
        draft.pages[0].body = "durable".into();
        client
            .call(Command::SaveDraft {
                id: id.clone(),
                revision: 1,
                draft,
            })
            .await
            .unwrap();
        client
            .call(Command::Publish {
                id: id.clone(),
                revision: 2,
                password: Password(password.into()),
            })
            .await
            .unwrap();
        until(&client, |v| {
            v.posts.iter().any(|f| {
                f.state == "Publication pending" && !f.error.is_empty() && f.operation.is_some()
            })
        })
        .await;
        client.stop();
        worker.join().unwrap();
        drop(client);
        let (client, worker) = start(&dir, tx.clone(), &Default::default()).unwrap();
        until(&client, |v| {
            v.posts
                .iter()
                .any(|f| f.state == "Published" && f.published_revision == 2)
        })
        .await;
        client.stop();
        worker.join().unwrap();
        drop(client);
        drop(tx);
        native.join().unwrap();
        let records = records.lock().unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0], records[1]);
        fs::remove_dir_all(dir).unwrap();
    }
    #[tokio::test]
    async fn failed_draft_commit_preserves_memory_and_disk() {
        let dir = root();
        let (tx, _rx) = mpsc::sync_channel(1);
        let (client, worker) = start(&dir, tx, &Default::default()).unwrap();
        let password = "persistence test passphrase";
        client
            .call(Command::CreateKey {
                password: Password(password.into()),
                confirmation: Password(password.into()),
            })
            .await
            .unwrap();
        let id = client
            .call(Command::CreatePost {
                title: "safe".into(),
            })
            .await
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let before = client
            .call(Command::GetPost { id: id.clone() })
            .await
            .unwrap();
        let path = dir.join("author.json");
        let original = fs::read(&path).unwrap();
        fs::rename(&path, path.with_extension("preserved")).unwrap();
        fs::create_dir(&path).unwrap();
        let result = client
            .call(Command::SaveDraft {
                id: id.clone(),
                revision: 1,
                draft: Draft::new("changed".into()),
            })
            .await;
        assert!(result.is_err());
        let draft = client.call(Command::GetPost { id }).await.unwrap();
        assert!(before["instance"].is_string());
        assert_eq!(before["instance"], draft["instance"]);
        assert_eq!(draft["revision"], 1);
        assert_eq!(draft["draft"]["pages"][0]["title"], "safe");
        assert_eq!(
            fs::read(path.with_extension("preserved")).unwrap(),
            original
        );
        client.stop();
        worker.join().unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn corrupt_library_disables_only_publication_and_preserves_original() {
        let dir = root();
        let path = dir.join("author.json");
        fs::write(&path, b"invalid original").unwrap();
        let (tx, _rx) = mpsc::sync_channel(1);
        let (client, worker) = start(&dir, tx, &Default::default()).unwrap();
        assert!(client
            .view
            .borrow()
            .error
            .contains("original data preserved"));
        assert!(client
            .call(Command::CreatePost {
                title: "blocked".into()
            })
            .await
            .is_err());
        let preview = client
            .call(Command::Preview {
                body: "Still readable".into(),
            })
            .await
            .unwrap();
        assert_eq!(
            preview["body"],
            serde_json::json!(feedtorrent_posts::markdown::parse("Still readable").unwrap())
        );
        assert_eq!(fs::read(&path).unwrap(), b"invalid original");
        client.stop();
        worker.join().unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"invalid original");
        fs::remove_dir_all(dir).unwrap();
    }
    #[tokio::test]
    async fn crash_before_signing_recovers_draft_without_publishing() {
        let dir = root();
        let (tx, rx) = mpsc::sync_channel(1);
        let (client, worker) = start(&dir, tx.clone(), &Default::default()).unwrap();
        let password = "interrupted test passphrase";
        client
            .call(Command::CreateKey {
                password: Password(password.into()),
                confirmation: Password(password.into()),
            })
            .await
            .unwrap();
        let id = client
            .call(Command::CreatePost {
                title: "durable draft".into(),
            })
            .await
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        client.stop();
        worker.join().unwrap();
        drop(client);
        let folder = dir.clone();
        let mut lib = load(&folder).unwrap();
        lib.posts.get_mut(&id).unwrap().state = "Preparing".into();
        persist(&folder, &lib).unwrap();
        let (client, worker) = start(&dir, tx, &Default::default()).unwrap();
        assert!(client.view.borrow().posts[0].error.contains("interrupted"));
        assert_eq!(client.view.borrow().posts[0].operation, None);
        assert!(rx.try_recv().is_err());
        assert_eq!(
            client.call(Command::GetPost { id }).await.unwrap()["draft"]["pages"][0]["title"],
            "durable draft"
        );
        client.stop();
        worker.join().unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn pending_publication_survives_retry_lookup_timeout_without_resigning() {
        use feedtorrent_bep::bep44::DhtError;
        let dir = root();
        let (tx, rx) = mpsc::sync_channel::<NativeTask>(16);
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = seen.clone();
        let folder = dir.clone();
        let native = std::thread::spawn(move || {
            let mut puts = 0;
            let mut lookup_failed = false;
            for task in rx {
                let result = match task.command {
                    Native::RecoverCatalog { .. } => {
                        panic!("Unexpected recovery in publication fixture")
                    }
                    Native::Lookup(_) => {
                        if puts == 1 && !lookup_failed {
                            lookup_failed = true;
                            Err(native::Failure::Dht(DhtError::Timeout, None))
                        } else {
                            Ok(NativeReply::Record(None))
                        }
                    }
                    Native::Location(id) => {
                        let p = folder.join("payload").join(id);
                        fs::create_dir_all(&p).unwrap();
                        Ok(NativeReply::Location(p))
                    }
                    Native::Link { .. }
                    | Native::Reserve { .. }
                    | Native::Seed(_)
                    | Native::Ready(_) => Ok(NativeReply::Ready),
                    Native::Put(record) => {
                        puts += 1;
                        observed.lock().unwrap().push(record);
                        if puts == 1 {
                            Err(native::Failure::Dht(DhtError::Timeout, None))
                        } else {
                            Ok(NativeReply::Stored(2))
                        }
                    }
                };
                let _ = task.reply.send(result);
            }
            assert!(lookup_failed);
        });
        let (client, worker) = queue::start(
            &dir,
            tx.clone(),
            Duration::from_millis(10),
            &Default::default(),
        )
        .unwrap();
        let password = "retry regression passphrase";
        client
            .call(Command::CreateKey {
                password: Password(password.into()),
                confirmation: Password(password.into()),
            })
            .await
            .unwrap();
        let id = client
            .call(Command::CreatePost {
                title: "saved publication".into(),
            })
            .await
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut draft = Draft::new("saved publication".into());
        draft.pages[0].body = "retain exact signature".into();
        client
            .call(Command::SaveDraft {
                id: id.clone(),
                revision: 1,
                draft,
            })
            .await
            .unwrap();
        client
            .call(Command::Publish {
                id,
                revision: 2,
                password: Password(password.into()),
            })
            .await
            .unwrap();
        until(&client, |v| {
            v.posts
                .iter()
                .any(|f| f.state == "Published" && f.published_revision == 2)
        })
        .await;
        client.stop();
        worker.join().unwrap();
        drop(client);
        drop(tx);
        native.join().unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0], seen[1]);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn publication_conflicts_and_host_errors_are_not_retried_as_network_failures() {
        use feedtorrent_bep::bep44::DhtError;
        assert!(
            PublicationFailure::from(anyhow::Error::new(native::Failure::Dht(
                DhtError::Timeout,
                None
            )))
            .transient
        );
        assert!(
            !PublicationFailure::from(anyhow::Error::new(native::Failure::Dht(
                DhtError::Conflict,
                None
            )))
            .transient
        );
        assert!(
            !PublicationFailure::from(anyhow::Error::new(native::Failure::Other(
                "Catalog is paused".into()
            )))
            .transient
        );
    }

    #[test]
    fn stopped_transport_preserves_the_pending_publication_for_restart() {
        let (tx, rx) = mpsc::sync_channel(1);
        drop(rx);
        let error = match call(&tx, Native::Ready(vec![])) {
            Err(e) => e,
            Ok(_) => panic!("Closed transport accepted a command"),
        };
        assert!(PublicationFailure::from(error).transient);
    }
}

#[cfg(test)]
mod reader_tests {
    use super::*;
    #[test]
    fn reader_ids_are_derived_without_mutating_draft() {
        let mut draft = Draft::new("page".into());
        draft.pages[0]
            .entries
            .push(feedtorrent_posts::publishing::Entry::Torrent {
                original: None,
                name: "x.torrent".into(),
                data: b"d4:infod6:lengthi0e4:name1:x12:piece lengthi16384e6:pieces0:ee".to_vec(),
            });
        let before = serde_json::to_vec(&draft).unwrap();
        assert_eq!(
            feedtorrent_core::publishing::reader_torrent_ids(&draft),
            vec![
                serde_json::json!({"page":1,"index":0,"infohash":"2ff89194550e83efb975086f9b976f1bc5252e70"})
            ]
        );
        assert_eq!(before, serde_json::to_vec(&draft).unwrap());
    }
}
