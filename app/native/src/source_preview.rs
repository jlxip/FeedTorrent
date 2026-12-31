use crate::{api_error, post_read::Verified, App, Settings};
use anyhow::{bail, Context, Result};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use feedtorrent_bep::{
    bep44::{DhtBackend, DhtError, DhtOptions, DhtOutcome, DhtRequest},
    bep46, AddTransfer, TorrentBackend, TorrentMetadataBackend, TorrentSource,
};
use feedtorrent_core::source_preview;
use feedtorrent_libtorrent::LibtorrentBackend;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

#[derive(Clone)]
pub struct Service {
    isolated: bool,
    bootstrap: String,
    closing: Arc<AtomicBool>,
    requests: Arc<Mutex<Requests>>,
}

#[derive(Default)]
struct Requests {
    active: BTreeMap<String, Arc<AtomicBool>>,
    // The client's DELETE may arrive before the corresponding POST.
    canceled: BTreeMap<String, Instant>,
}

fn valid_token(token: &str) -> bool {
    token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Requests {
    fn expire_cancellations(&mut self) {
        self.canceled
            .retain(|_, when| when.elapsed() < Duration::from_secs(30));
    }

    fn cancel(&mut self, token: String) {
        if let Some(flag) = self.active.get(&token) {
            flag.store(true, Ordering::Relaxed);
        } else if valid_token(&token) {
            self.expire_cancellations();
            if self.canceled.len() < 64 {
                self.canceled.insert(token, Instant::now());
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    token: String,
    uri: String,
}

// The blocking job owns its slot until it has actually stopped.
// The HTTP handler can be dropped earlier if the client disconnects.
pub(super) struct Registration {
    token: String,
    requests: Arc<Mutex<Requests>>,
    canceled: Arc<AtomicBool>,
    closing: Arc<AtomicBool>,
}

struct CancelOnDisconnect(Arc<AtomicBool>);

impl Drop for CancelOnDisconnect {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

impl Registration {
    pub(super) fn token(&self) -> &str {
        &self.token
    }

    fn cancel_on_disconnect(&self) -> CancelOnDisconnect {
        CancelOnDisconnect(self.canceled.clone())
    }

    fn check_canceled(&self) -> Result<()> {
        if self.closing.load(Ordering::Acquire) || self.canceled.load(Ordering::Relaxed) {
            bail!("Request canceled");
        }
        Ok(())
    }

    pub(super) fn check(&self, deadline: Instant) -> Result<()> {
        self.check_canceled()?;
        if Instant::now() >= deadline {
            bail!("Torrent unavailable or timed out");
        }
        Ok(())
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.canceled.store(true, Ordering::Relaxed);
        if let Ok(mut requests) = self.requests.lock() {
            requests.active.remove(&self.token);
        }
    }
}

impl Service {
    pub fn new(isolated: bool, bootstrap: String, closing: Arc<AtomicBool>) -> Self {
        Self {
            isolated,
            bootstrap,
            closing,
            requests: Default::default(),
        }
    }

    fn register(&self, token: String) -> Result<Registration> {
        if self.closing.load(Ordering::Acquire) {
            bail!("Request canceled");
        }
        if !valid_token(&token) {
            bail!("Invalid preview token");
        }
        let mut requests = self
            .requests
            .lock()
            .map_err(|_| anyhow::anyhow!("Preview unavailable"))?;
        requests.expire_cancellations();
        if requests.canceled.remove(&token).is_some() {
            bail!("Preview canceled");
        }
        if requests.active.len() >= 4 || requests.active.contains_key(&token) {
            bail!("Preview is busy");
        }
        let canceled = Arc::new(AtomicBool::new(false));
        requests.active.insert(token.clone(), canceled.clone());
        Ok(Registration {
            token,
            requests: self.requests.clone(),
            canceled,
            closing: self.closing.clone(),
        })
    }

    pub(super) fn open_probe(&self, root: &std::path::Path, settings: &Settings) -> Result<Probe> {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|e| anyhow::anyhow!("{e}"))?;
        let path = root.join(format!(
            "feedtorrent-preview-{}",
            feedtorrent_posts::hex(&random)
        ));
        std::fs::create_dir(&path)?;
        let dir = ProbeDirectory(path);
        let mut backend = LibtorrentBackend::new(
            dir.0.to_str().context("Invalid preview directory")?,
            0,
            &self.bootstrap,
            self.isolated,
        )?;
        backend.configure_webtorrent(
            &settings.webtorrent_trackers,
            &settings.webtorrent_stun_server,
        )?;
        Ok(Probe { backend, dir })
    }
}

pub async fn cancel(State(app): State<Arc<App>>, Path(token): Path<String>) -> StatusCode {
    if let Ok(mut requests) = app.source_preview.requests.lock() {
        requests.cancel(token);
    }
    StatusCode::NO_CONTENT
}

pub(super) async fn blocking(work: impl FnOnce() -> Result<Value> + Send + 'static) -> Response {
    match tokio::task::spawn_blocking(work).await {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(error)) => api_error(StatusCode::BAD_REQUEST, error.to_string()),
        Err(error) => api_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub(super) async fn run(
    app: Arc<App>,
    token: String,
    work: impl FnOnce(&App, &Registration) -> Result<Value> + Send + 'static,
) -> Response {
    let registration = match app.source_preview.register(token) {
        Ok(job) => job,
        Err(error) => return api_error(StatusCode::TOO_MANY_REQUESTS, error.to_string()),
    };
    let _cancel_on_disconnect = registration.cancel_on_disconnect();
    blocking(move || {
        registration.check_canceled()?;
        work(&app, &registration)
    })
    .await
}

pub async fn resolve(State(app): State<Arc<App>>, Json(request): Json<Request>) -> Response {
    if request.uri.len() > 16384 {
        return api_error(StatusCode::BAD_REQUEST, "Magnet exceeds limit");
    }
    run(app, request.token, move |app, job| {
        let uri = if let Ok(key) = bep46::parse_magnet(&request.uri) {
            bep46::format_magnet(&key)
        } else {
            feedtorrent_bep::normalize_magnet_input(&request.uri)?
        };
        let value = if let Some(cached) = app.post_read.cached_source(&uri) {
            cached
        } else {
            let value = probe(app, uri, job)?;
            app.post_read.remember_title(value.clone())?;
            value
        };
        let title = (!value.name.trim().is_empty()).then_some(value.name);
        Ok(json!({"title":title}))
    })
    .await
}

pub(super) struct Probe {
    // Drop the backend before its files, including on early return.
    pub(super) backend: LibtorrentBackend,
    pub(super) dir: ProbeDirectory,
}

pub(super) struct ProbeDirectory(pub PathBuf);

impl Drop for ProbeDirectory {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.0) {
            eprintln!("Preview cleanup: {error}");
        }
    }
}

fn probe(app: &App, uri: String, job: &Registration) -> Result<Verified> {
    let deadline = Instant::now() + Duration::from_secs(30);
    let check = || job.check(deadline);
    let settings = app.view.borrow().settings.clone();
    let create = || {
        check()?;
        app.source_preview
            .open_probe(&std::env::temp_dir(), &settings)
    };
    let mut probe = None;
    let record = if bep46::parse_magnet(&uri).is_ok() {
        let backend = &mut probe.insert(create()?).backend;
        resolve_record(backend, &uri, &check, deadline)?
    } else {
        None
    };
    let target = source_preview::target(&uri, record.clone())?;
    let metainfo = match app.post_read.metainfo(&target.id) {
        Some(bytes) => bytes,
        None => {
            let mut probe = match probe {
                Some(p) => p,
                None => create()?,
            };
            Arc::from(probe.fetch_metadata(&target.id, &target.uri, &check)?)
        }
    };
    let meta = source_preview::metadata(&uri, &target.id, &metainfo)?;
    check()?;
    Ok(Verified {
        uri,
        id: target.id,
        metainfo,
        record,
        name: meta["name"].as_str().context("Missing title")?.to_owned(),
        total: meta["total"].as_u64().context("Missing size")?,
    })
}

impl Probe {
    pub(super) fn fetch_metadata(
        &mut self,
        id: &str,
        uri: &str,
        check: &impl Fn() -> Result<()>,
    ) -> Result<Vec<u8>> {
        check()?;
        let backend = &mut self.backend;
        backend.stage(AddTransfer {
            id,
            source: TorrentSource::Magnet(uri),
            save_path: self
                .dir
                .0
                .join("payload")
                .to_str()
                .context("Invalid preview directory")?,
            active: true,
            restore: false,
        })?;
        loop {
            check()?;
            backend.snapshot()?;
            if let Some(info) = backend.info_bytes(id)? {
                let mut bytes = b"d4:info".to_vec();
                bytes.extend_from_slice(&info);
                bytes.push(b'e');
                return Ok(bytes);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

pub(super) fn resolve_record(
    backend: &mut LibtorrentBackend,
    uri: &str,
    check: &impl Fn() -> Result<()>,
    deadline: Instant,
) -> Result<Option<feedtorrent_bep::bep44::MutableRecord>> {
    Ok(if let Ok(key) = bep46::parse_magnet(uri) {
        let request = loop {
            check()?;
            backend.snapshot()?;
            match backend.start_dht(
                DhtRequest::GetMutable(key.clone()),
                DhtOptions {
                    timeout: deadline.saturating_duration_since(Instant::now()),
                },
            ) {
                Ok(id) => break id,
                Err(DhtError::NotReady) => std::thread::sleep(Duration::from_millis(50)),
                Err(e) => return Err(e.into()),
            }
        };
        'lookup: loop {
            check()?;
            for event in backend.poll_dht() {
                if event.id == request {
                    match event.result? {
                        DhtOutcome::Mutable(record) => {
                            break 'lookup Some(record.context("Post unavailable")?)
                        }
                        _ => bail!("Unexpected DHT result"),
                    }
                }
            }
            if let Some(record) = backend.dht_mutable_observation(request) {
                break Some(record?);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    } else {
        None
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_disconnect_cancels_only_its_original_worker() {
        let service = Service::new(true, String::new(), Default::default());
        let token = "01".repeat(16);
        let first = service.register(token.clone()).unwrap();
        let connection = first.cancel_on_disconnect();
        drop(first);

        let next = service.register(token.clone()).unwrap();
        drop(connection);
        next.check_canceled().unwrap();

        // Dropping the new connection signals the worker, but cannot free
        // the slot until the worker has finished using its files.
        drop(next.cancel_on_disconnect());
        assert!(next.check_canceled().is_err());
        assert!(service.register(token.clone()).is_err());
        drop(next);
        assert!(service.register(token).is_ok());
    }
}
