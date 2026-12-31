use crate::{
    api_error,
    source_preview::{self, ProbeDirectory, Registration},
    App,
};
use anyhow::{bail, Context, Result};
use axum::{
    body::Body,
    extract::{Path, Query as HttpQuery, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use feedtorrent_bep::{bep44::MutableRecord, AddTransfer, TorrentBackend, TorrentSource};
use feedtorrent_core::{
    post_read::{self, Query},
    transfer::TorrentFile,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, VecDeque},
    fs,
    io::Read,
    path::{Path as FsPath, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

pub struct Service {
    root: PathBuf,
    cache: Mutex<Cache>,
    progress: Mutex<BTreeMap<String, Value>>,
}

#[derive(Default)]
struct Cache {
    entries: VecDeque<Arc<Catalog>>,
    roots: BTreeMap<String, (String, MutableRecord)>,
    pending: VecDeque<(Source, Verified)>,
    recent: VecDeque<(Instant, Verified)>,
}

#[derive(Clone)]
pub(super) struct Verified {
    pub uri: String,
    pub id: String,
    pub name: String,
    pub total: u64,
    pub metainfo: Arc<[u8]>,
    pub record: Option<MutableRecord>,
}
impl Verified {
    // The infohash identifies a catalog, but BEP 46 also signs extensions.
    fn check_revision(&self, id: &str, record: &MutableRecord) -> Result<()> {
        if self.record.as_ref().is_some_and(|old| {
            old.sequence() == record.sequence() && (self.id != id || old.value() != record.value())
        }) {
            bail!("Conflicting post revision")
        }
        Ok(())
    }
    fn approval(&self) -> Value {
        json!({"phase":"approval","id":self.id,"name":self.name,"total":self.total,"limit":post_read::AUTOMATIC_BYTES})
    }
}
const RECENT: Duration = Duration::from_secs(120);
const MAX_SOURCES: usize = 4;

impl Cache {
    fn source(&self, uri: &str) -> Option<Verified> {
        let ready = self.roots.get(uri).and_then(|(id, record)| {
            let catalog = self.entries.iter().find(|c| c.id == *id)?;
            Some(Verified {
                uri: uri.into(),
                id: id.clone(),
                name: catalog.name.clone(),
                total: catalog.total,
                metainfo: catalog.metainfo.clone(),
                record: Some(record.clone()),
            })
        });
        ready
            .into_iter()
            .chain(
                self.pending
                    .iter()
                    .map(|(_, v)| v)
                    .chain(
                        self.recent
                            .iter()
                            .filter(|(at, _)| at.elapsed() < RECENT)
                            .map(|(_, v)| v),
                    )
                    .filter(|v| v.uri == uri)
                    .cloned(),
            )
            .max_by_key(|v| v.record.as_ref().map(MutableRecord::sequence))
    }
    fn check(&self, value: &mut Verified) -> Result<()> {
        let Some(record) = &value.record else {
            return Ok(());
        };
        let Some(previous) = self.source(&value.uri) else {
            return Ok(());
        };
        previous.check_revision(&value.id, record)?;
        let Some(old) = previous.record else {
            return Ok(());
        };
        if old.sequence() > record.sequence() {
            if previous.id != value.id {
                bail!("Post has an older revision")
            }
            // Keep the latest signature if a refresh raced this download.
            value.record = Some(old);
        }
        Ok(())
    }

    fn keep(&mut self, mut value: Verified, pending: Option<&Source>) -> Result<()> {
        self.check(&mut value)?;
        self.recent
            .retain(|(at, v)| at.elapsed() < RECENT && v.uri != value.uri);
        if value.record.is_some() {
            if self
                .roots
                .get(&value.uri)
                .is_some_and(|(id, _)| id != &value.id)
            {
                self.roots.remove(&value.uri);
            }
            self.pending
                .retain(|(_, v)| v.uri != value.uri || v.id == value.id);
        }
        if let Some(source) = pending {
            self.pending.retain(|(s, _)| s != source);
            self.pending.push_back((source.clone(), value));
            if self.pending.len() > MAX_SOURCES {
                self.pending.pop_front();
            }
        } else {
            self.recent.push_back((Instant::now(), value));
            if self.recent.len() > MAX_SOURCES {
                self.recent.pop_front();
            }
        }
        Ok(())
    }
}

pub(super) struct Catalog {
    dir: ProbeDirectory,
    id: String,
    name: String,
    total: u64,
    metainfo: Arc<[u8]>,
    files: Vec<TorrentFile>,
    // Physical names by metainfo index. A padding entry owns no file.
    disk_files: Vec<Option<feedtorrent_libtorrent::StorageFile>>,
    references: Mutex<BTreeMap<String, usize>>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Load {
        token: String,
        source: Source,
        approved: Option<String>,
        refresh: bool,
    },
    Query {
        id: String,
        query: Query,
    },
}

#[derive(Clone, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Source {
    Post {
        uri: String,
    },
    Entry {
        parent: String,
        id: String,
        index: Option<usize>,
    },
}

impl Service {
    pub fn new(dir: &FsPath) -> Result<Self> {
        let root = dir.join(".post-reading");
        match fs::remove_dir_all(&root) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        fs::create_dir(&root)?;
        Ok(Self {
            root,
            cache: Default::default(),
            progress: Default::default(),
        })
    }

    pub(super) fn get(&self, id: &str) -> Option<Arc<Catalog>> {
        let mut cache = self.cache.lock().ok()?;
        let i = cache.entries.iter().position(|row| row.id == id)?;
        let value = cache.entries.remove(i)?;
        cache.entries.push_back(value.clone());
        Some(value)
    }

    pub(super) fn cached_source(&self, uri: &str) -> Option<Verified> {
        self.cache.lock().ok()?.source(uri)
    }

    pub(super) fn remember_title(&self, value: Verified) -> Result<()> {
        self.cache.lock().unwrap().keep(value, None)
    }

    pub(super) fn metainfo(&self, id: &str) -> Option<Arc<[u8]>> {
        let cache = self.cache.lock().ok()?;
        if let Some(catalog) = cache.entries.iter().find(|c| c.id == id) {
            return Some(catalog.metainfo.clone());
        }
        cache
            .pending
            .iter()
            .map(|(_, v)| v)
            .chain(
                cache
                    .recent
                    .iter()
                    .filter(|(at, _)| at.elapsed() < RECENT)
                    .map(|(_, v)| v),
            )
            .find(|v| v.id == id)
            .map(|v| v.metainfo.clone())
    }

    pub(super) fn record(&self, uri: &str) -> Option<MutableRecord> {
        let uri =
            feedtorrent_bep::bep46::format_magnet(&feedtorrent_bep::bep46::parse_magnet(uri).ok()?);
        self.cached_source(&uri)?.record
    }

    fn remember(
        &self,
        catalog: Arc<Catalog>,
        mut value: Verified,
        source: &Source,
    ) -> Result<Value> {
        let mut cache = self.cache.lock().unwrap();
        cache.check(&mut value)?;
        cache.pending.retain(|(s, _)| s != source);
        cache.recent.retain(|(_, v)| v.uri != value.uri);
        if let Some(record) = value.record {
            cache.roots.insert(value.uri, (catalog.id.clone(), record));
        }
        let result = catalog.summary();
        cache.entries.retain(|row| row.id != catalog.id);
        cache.entries.push_back(catalog);
        while cache.entries.len() > 1
            && cache.entries.iter().map(|row| row.cost()).sum::<u64>() > post_read::CACHE_BYTES
        {
            cache.entries.pop_front();
        }
        let Cache { roots, entries, .. } = &mut *cache;
        roots.retain(|_, (id, _)| entries.iter().any(|row| row.id == *id));
        Ok(result)
    }

    // Another tab can finish the download while this button is still visible.
    // A consumed approval may only read a verified, local copy.
    fn completed(&self, source: &Source, approved: &str) -> Option<Arc<Catalog>> {
        let cache = self.cache.lock().ok()?;
        let find = |id: &str| cache.entries.iter().find(|row| row.id == id);
        let catalog = find(approved)?;
        match source {
            Source::Post { uri } => (cache.roots.get(uri)?.0 == approved).then(|| catalog.clone()),
            Source::Entry { parent, id, index } if id == approved => {
                let parent = find(parent)?.clone();
                drop(cache);
                parent.reference(id, *index).ok()?;
                // This read can outlast the cached child.
                self.get(id)
            }
            _ => None,
        }
    }

    fn set_progress(&self, token: &str, value: Value) {
        if let Ok(mut progress) = self.progress.lock() {
            progress.insert(token.into(), value);
        }
    }

    fn load(
        &self,
        app: &App,
        source: Source,
        approved: Option<String>,
        refresh: bool,
        job: &Registration,
    ) -> Result<Value> {
        let token = job.token();
        let source = match source {
            Source::Post { uri } => {
                if uri.len() > 16384 {
                    bail!("Magnet exceeds limit")
                }
                let key = feedtorrent_bep::bep46::parse_magnet(&uri)?;
                Source::Post {
                    uri: feedtorrent_bep::bep46::format_magnet(&key),
                }
            }
            source => source,
        };
        let pending = self
            .cache
            .lock()
            .unwrap()
            .pending
            .iter()
            .find(|(s, _)| s == &source)
            .map(|(_, v)| v.clone());
        let deadline = Instant::now() + Duration::from_secs(30);
        let check = || job.check(deadline);
        if let Some(id) = &approved {
            if !refresh && pending.is_none() {
                let catalog = self.completed(&source, id);
                check()?;
                if let Some(catalog) = catalog {
                    return Ok(catalog.summary());
                }
            }
            if refresh || pending.as_ref().is_none_or(|p| p.id != *id) {
                bail!("Approval expired. Refresh the post.")
            }
        } else if !refresh {
            if let Some(value) = &pending {
                if let Some(catalog) = self.get(&value.id) {
                    return self.remember(catalog, value.clone(), &source);
                }
                return Ok(value.approval());
            }
        }
        let settings = app.view.borrow().settings.clone();
        let create = || {
            check()?;
            app.source_preview.open_probe(&self.root, &settings)
        };
        let mut probe = None;
        let (uri, id, record, known) = match &source {
            _ if approved.is_some() => {
                let p = pending.context("Approval expired. Refresh the post.")?;
                (p.uri, p.id, p.record, Some(p.metainfo))
            }
            Source::Post { uri } => {
                let old = self.cached_source(uri);
                if !refresh {
                    if let Some(v) = &old {
                        if let Some(c) = self.get(&v.id) {
                            return Ok(c.summary());
                        }
                    }
                }
                let (id, record) = if let Some(v) = old.as_ref().filter(|_| !refresh) {
                    (v.id.clone(), v.record.clone().context("Post unavailable")?)
                } else {
                    self.set_progress(token, json!({"phase":"resolving"}));
                    let mut lookup = create()?;
                    let record =
                        source_preview::resolve_record(&mut lookup.backend, uri, &check, deadline)?
                            .context("Post unavailable")?;
                    let target =
                        feedtorrent_core::source_preview::target(uri, Some(record.clone()))?;
                    probe = Some(lookup);
                    if let Some(mut v) = old {
                        let seq = v.record.as_ref().context("Post unavailable")?.sequence();
                        v.check_revision(&target.id, &record)?;
                        if record.sequence() < seq || v.id == target.id {
                            if record.sequence() >= seq {
                                v.record = Some(record);
                            }
                            if let Some(c) = self.get(&v.id) {
                                return self.remember(c, v, &source);
                            }
                            if pending.as_ref().is_some_and(|p| p.id == v.id) {
                                self.cache.lock().unwrap().keep(v.clone(), Some(&source))?;
                                return Ok(v.approval());
                            }
                            (v.id, v.record.context("Post unavailable")?)
                        } else {
                            (target.id, record)
                        }
                    } else {
                        (target.id, record)
                    }
                };
                let bytes = self.metainfo(&id);
                (uri.clone(), id, Some(record), bytes)
            }
            Source::Entry { parent, id, index } => {
                let parent = self
                    .get(parent)
                    .context("Parent catalog is no longer cached")?;
                // An indexed link names a particular file, even if another
                // reference to this content has already been opened.
                if index.is_none() && parent.reference_index(id).is_some() {
                    if let Some(catalog) = self.get(id) {
                        return Ok(catalog.summary());
                    }
                }
                let bytes = parent.reference(id, *index)?;
                check()?;
                if let Some(catalog) = self.get(id) {
                    return Ok(catalog.summary());
                }
                (
                    format!("magnet:?xt=urn:btih:{id}"),
                    id.clone(),
                    None,
                    Some(Arc::from(bytes)),
                )
            }
        };
        check()?;
        let staged = known.is_none();
        let metainfo = if let Some(bytes) = known {
            bytes
        } else {
            self.set_progress(token, json!({"phase":"metadata"}));
            let lookup = probe.as_mut().context("Missing post lookup")?;
            let magnet = format!("magnet:?xt=urn:btih:{id}");
            Arc::from(lookup.fetch_metadata(&id, &magnet, &check)?)
        };
        let meta = post_read::inspect(&uri, &id, &metainfo, approved.as_deref())?;
        let name = meta["name"].as_str().context("Missing title")?.to_owned();
        let total = meta["total"].as_u64().context("Missing size")?;
        let verified = Verified {
            uri,
            id: id.clone(),
            name: name.clone(),
            total,
            metainfo: metainfo.clone(),
            record,
        };
        check()?;
        // Inspection binds a cached child to the requested post. The size
        // limit only applies if its payload still needs to be downloaded.
        if let Some(catalog) = self.get(&id) {
            return self.remember(catalog, verified, &source);
        }
        if meta["allowed"] != true {
            self.cache
                .lock()
                .unwrap()
                .keep(verified.clone(), Some(&source))?;
            return Ok(verified.approval());
        }
        if approved.is_none() && verified.record.is_some() {
            self.remember_title(verified.clone())?;
        }
        let mut probe = match probe {
            Some(p) => p,
            None => create()?,
        };
        let backend = &mut probe.backend;
        if !staged {
            check()?;
            backend.stage(AddTransfer {
                id: &id,
                source: TorrentSource::Torrent(&metainfo),
                save_path: probe
                    .dir
                    .0
                    .join("payload")
                    .to_str()
                    .context("Invalid cache path")?,
                active: true,
                restore: false,
            })?;
        }
        check()?;
        let idle_limit = Duration::from_secs(180);
        let mut deadline = Instant::now() + idle_limit;
        let mut last_verified = 0;
        backend.allow_download(&id)?;
        self.set_progress(
            token,
            json!({"phase":"downloading","name":name,"total":total,"verified":0}),
        );
        loop {
            job.check(deadline)?;
            let view = backend.snapshot()?;
            if let Some(row) = view.transfers.iter().find(|row| row.id == id) {
                if !row.error.is_empty() {
                    bail!("{}", row.error);
                }
                self.set_progress(token, json!({"phase":"downloading","name":name,"total":total,"verified":row.verified}));
                if row.verified > last_verified {
                    last_verified = row.verified;
                    deadline = Instant::now() + idle_limit;
                }
                if row.finished {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let files = post_read::files(&meta)?;
        let disk_files = backend.file_snapshot(&id)?;
        backend.remove(&id)?;
        drop(probe.backend);
        let catalog = Arc::new(Catalog {
            dir: probe.dir,
            references: Default::default(),
            id,
            name,
            total,
            metainfo,
            files,
            disk_files,
        });
        job.check(deadline)?;
        self.remember(catalog, verified, &source)
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        if let Ok(cache) = self.cache.get_mut() {
            cache.entries.clear();
        }
        let _ = fs::remove_dir(&self.root);
    }
}

impl Catalog {
    pub(super) fn reusable(&self, limit: Option<u64>) -> bool {
        limit.is_none_or(|limit| self.total <= limit)
    }

    pub(super) fn copy_payload(&self, root: &FsPath) {
        let Ok(external) = crate::publishing::files::external(root) else {
            return;
        };
        for (index, disk) in self.disk_files.iter().enumerate() {
            let Some(disk) = disk else { continue };
            if external.contains_key(&disk.name) {
                continue;
            }
            let copy = || -> Result<()> {
                let (mut source, _) = self.file(index)?;
                let dest = root.join(disk.disk_name());
                let parent = dest.parent().context("Catalog parent unavailable")?;
                fs::create_dir_all(parent)?;
                if !parent.canonicalize()?.starts_with(root.canonicalize()?) {
                    bail!("Unsafe catalog file path");
                }
                let mut target = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&dest)?;
                if let Err(error) = std::io::copy(&mut source, &mut target) {
                    drop(target);
                    let _ = fs::remove_file(dest);
                    return Err(error.into());
                }
                Ok(())
            };
            let _ = copy();
        }
    }

    fn cost(&self) -> u64 {
        self.total.saturating_add(self.metainfo.len() as u64)
    }
    fn summary(&self) -> Value {
        json!({"id":self.id,"name":self.name,"total":self.total,"phase":"ready"})
    }

    fn file(&self, index: usize) -> Result<(fs::File, &TorrentFile)> {
        let file = self
            .files
            .get(index)
            .filter(|file| file.ready)
            .context("File unavailable")?;
        feedtorrent_core::images::relative(&file.name)?;
        crate::platform_fs::validate_member(FsPath::new(&file.name))?;
        let name = self
            .disk_files
            .get(index)
            .and_then(Option::as_ref)
            .context("File unavailable")?
            .disk_name();
        crate::platform_fs::validate_member(FsPath::new(name))?;
        let root = self.dir.0.join("payload").canonicalize()?;
        let path = root.join(name).canonicalize()?;
        if !path.starts_with(&root) {
            bail!("Unsafe catalog file path");
        }
        let handle = fs::File::open(path)?;
        if !handle.metadata()?.is_file() || handle.metadata()?.len() != file.length {
            bail!("File unavailable");
        }
        Ok((handle, file))
    }

    fn bytes(&self, index: usize, limit: usize) -> Result<Vec<u8>> {
        let (handle, file) = self.file(index)?;
        if file.length > limit as u64 {
            bail!("Content metadata exceeds limit");
        }
        let mut bytes = Vec::new();
        handle.take(file.length + 1).read_to_end(&mut bytes)?;
        Ok(bytes)
    }

    fn reference_index(&self, id: &str) -> Option<usize> {
        self.references.lock().ok()?.get(id).copied()
    }

    fn read(&self, query: Query) -> Result<post_read::Answer> {
        post_read::query(
            self.metainfo.to_vec(),
            &self.id,
            &self.name,
            self.total,
            self.files.clone(),
            post_read::Source::Local(&|index, limit| self.bytes(index, limit)),
            query,
        )
    }

    fn reference(&self, id: &str, index: Option<usize>) -> Result<Vec<u8>> {
        let query = Query::Reference {
            id: id.to_owned(),
            index: index.or_else(|| self.reference_index(id)),
        };
        let post_read::Answer::Reference { index, metainfo } = self.read(query)? else {
            bail!("Catalog entry has no verified metainfo");
        };
        self.references.lock().unwrap().insert(id.to_owned(), index);
        Ok(metainfo)
    }

    fn query(&self, query: Query) -> Result<Value> {
        if let Query::Reference { id, index } = query {
            return Ok(json!(self.reference(&id, index)?));
        }
        let post_read::Answer::Value(value) = self.read(query)? else {
            bail!("Catalog data unavailable");
        };
        let mut refs = self.references.lock().unwrap();
        let mut remember = |entry: &Value| {
            if let (Some(id), Some(index)) = (entry["infohash"].as_str(), entry["index"].as_u64()) {
                refs.insert(id.to_owned(), index as usize);
            }
        };
        if let Some(entries) = value["entries"].as_array() {
            for entry in entries {
                remember(entry);
            }
        } else {
            remember(&value);
        }
        Ok(value)
    }
}

pub async fn execute(State(app): State<Arc<App>>, Json(request): Json<Request>) -> Response {
    match request {
        Request::Load {
            token,
            source,
            approved,
            refresh,
        } => {
            source_preview::run(app, token, move |app, job| {
                let result = app.post_read.load(app, source, approved, refresh, job);
                if let Ok(mut progress) = app.post_read.progress.lock() {
                    progress.remove(job.token());
                }
                result
            })
            .await
        }
        Request::Query { id, query } => {
            source_preview::blocking(move || {
                app.post_read
                    .get(&id)
                    .context("Catalog is no longer cached")?
                    .query(query)
            })
            .await
        }
    }
}

pub async fn progress(State(app): State<Arc<App>>, Path(token): Path<String>) -> Response {
    let value = app
        .post_read
        .progress
        .lock()
        .ok()
        .and_then(|progress| progress.get(&token).cloned());
    ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Asset {
    #[serde(rename = "type")]
    kind: String,
    index: Option<usize>,
    path: Option<String>,
    #[serde(default)]
    inspect: bool,
}

pub async fn asset(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    HttpQuery(asset): HttpQuery<Asset>,
) -> Response {
    let result: Result<Response> = async {
        let catalog = app
            .post_read
            .get(&id)
            .context("Catalog is no longer cached")?;
        let (index, image_path) = match (asset.kind.as_str(), asset.index, asset.path) {
            ("file", Some(index), None) => (index, None),
            ("image", None, Some(path)) => {
                feedtorrent_core::images::relative(&path)?;
                let (index, _): (usize, u64) =
                    serde_json::from_value(catalog.query(Query::Image { path: path.clone() })?)?;
                (index, Some(path))
            }
            _ => bail!("Invalid post resource"),
        };
        if image_path.is_none()
            && catalog.disk_files.get(index).is_some_and(Option::is_some)
            && catalog
                .files
                .get(index)
                .is_some_and(|file| file.ready && file.length == 0)
        {
            return Ok(Response::builder()
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .header(header::CONTENT_DISPOSITION, "attachment")
                .header(header::CONTENT_LENGTH, 0)
                .body(Body::empty())?);
        }
        let (mut file, info) = catalog.file(index)?;
        let mut response = Response::builder()
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::CONTENT_LENGTH, info.length)
            .header("X-Content-Type-Options", "nosniff");
        if let Some(path) = image_path {
            use feedtorrent_bep::bep49::{inspect_item, ItemContent};
            use std::io::{Seek, SeekFrom};
            let ItemContent::Torrent(item) = inspect_item(&catalog.metainfo) else {
                bail!("Invalid catalog metainfo");
            };
            feedtorrent_core::images::verify_attachment(Some(item.info()), &path, &mut file)?;
            file.rewind()?;
            let mut signature = [0; 64];
            let length = file.read(&mut signature)?;
            let mime = feedtorrent_core::images::mime(&signature[..length])
                .context("Unsupported image attachment")?;
            if asset.inspect {
                return Ok(Json(json!({"state":"ready"})).into_response());
            }
            file.seek(SeekFrom::Start(0))?;
            response = response.header(header::CONTENT_TYPE, mime);
        } else {
            response = response.header(header::CONTENT_DISPOSITION, "attachment");
        }
        let mut file = tokio::fs::File::from_std(file);
        use tokio::io::AsyncReadExt;
        let stream = async_stream::stream! {
            let _catalog = catalog;
            let mut buffer = vec![0u8; 64 * 1024];
            loop {
                match file.read(&mut buffer).await {
                    Ok(0) => break,
                    Ok(n) => yield Ok(axum::body::Bytes::copy_from_slice(&buffer[..n])),
                    Err(e) => { yield Err(e); break; }
                }
            }
        };
        Ok(response.body(Body::from_stream(stream))?)
    }
    .await;
    match result {
        Ok(response) => response,
        Err(error) => api_error(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use feedtorrent_bep::{
        bep44::Bep44Signer,
        bep46::{format_magnet, TorrentPointer},
    };

    #[test]
    fn a_late_download_keeps_the_latest_pointer_and_cannot_replace_another_revision() {
        let signer = Bep44Signer::from_seed(&[34; 32]);
        let verified = |byte: u8, sequence| {
            let pointer = TorrentPointer::sign(&signer, [byte; 20], sequence, vec![2]).unwrap();
            Verified {
                uri: format_magnet(pointer.key()),
                id: feedtorrent_posts::hex(&pointer.infohash()),
                name: "Latest".into(),
                metainfo: Arc::from([byte; 8]),
                total: post_read::AUTOMATIC_BYTES + 1,
                record: Some(pointer.record().clone()),
            }
        };
        let mut cache = Cache::default();
        let latest = verified(3, 2);
        let source = Source::Post {
            uri: latest.uri.clone(),
        };
        cache.keep(latest.clone(), Some(&source)).unwrap();
        let mut late = verified(3, 1);
        cache.check(&mut late).unwrap();
        assert_eq!(late.record.unwrap().sequence(), 2);
        // A BEP 46 extension can change the signed value without changing ih.
        let mut extension = latest.clone();
        let value = [b"d2:ih20:".as_slice(), &[3; 20], b"1:xi1ee"].concat();
        let record = signer
            .sign(
                feedtorrent_bep::bep44::BencodedValue::parse(&value).unwrap(),
                2,
                vec![2],
            )
            .unwrap();
        let pointer =
            TorrentPointer::from_record(latest.record.as_ref().unwrap().key(), record.clone())
                .unwrap();
        assert_eq!(feedtorrent_posts::hex(&pointer.infohash()), latest.id);
        extension.record = Some(record);
        assert!(cache.keep(extension, Some(&source)).is_err());
        assert_eq!(cache.source(&latest.uri).unwrap().record, latest.record);
        assert!(cache.keep(verified(4, 2), Some(&source)).is_err());
        assert!(cache.keep(verified(4, 1), Some(&source)).is_err());
        assert_eq!(cache.source(&latest.uri).unwrap().id, latest.id);
        cache.keep(verified(4, 3), Some(&source)).unwrap();
        assert_eq!(cache.pending.len(), 1);
        assert!(cache.check(&mut verified(3, 2)).is_err());
        assert_eq!(
            cache
                .source(&latest.uri)
                .unwrap()
                .record
                .unwrap()
                .sequence(),
            3
        );
    }
}
