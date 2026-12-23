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
    pub(super) isolated: bool,
    pub(super) bootstrap: String,
    active: Arc<Mutex<BTreeMap<String, Arc<AtomicBool>>>>,
    canceled: Arc<Mutex<BTreeMap<String, Instant>>>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    token: String,
    uri: String,
}
pub(super) struct Registration {
    token: String,
    active: Arc<Mutex<BTreeMap<String, Arc<AtomicBool>>>>,
    canceled: Arc<AtomicBool>,
}
impl Drop for Registration {
    fn drop(&mut self) {
        self.canceled.store(true, Ordering::Relaxed);
        if let Ok(mut active) = self.active.lock() {
            active.remove(&self.token);
        }
    }
}
pub(super) struct Probe {
    pub(super) backend: Option<LibtorrentBackend>,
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
impl Service {
    pub fn new(isolated: bool, bootstrap: String) -> Self {
        Self {
            isolated,
            bootstrap,
            active: Default::default(),
            canceled: Default::default(),
        }
    }
    pub(super) fn register(&self, token: &str) -> Result<(Registration, Arc<AtomicBool>)> {
        if token.len() != 32 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
            bail!("Invalid preview token");
        }
        let mut active = self
            .active
            .lock()
            .map_err(|_| anyhow::anyhow!("Preview unavailable"))?;
        let mut canceled = self
            .canceled
            .lock()
            .map_err(|_| anyhow::anyhow!("Preview unavailable"))?;
        canceled.retain(|_, when| when.elapsed() < Duration::from_secs(30));
        if canceled.remove(token).is_some() {
            bail!("Preview canceled");
        }
        if active.len() >= 4 || active.contains_key(token) {
            bail!("Preview is busy");
        }
        let canceled = Arc::new(AtomicBool::new(false));
        active.insert(token.into(), canceled.clone());
        Ok((
            Registration {
                token: token.into(),
                active: self.active.clone(),
                canceled: canceled.clone(),
            },
            canceled,
        ))
    }
}
pub async fn cancel(State(app): State<Arc<App>>, Path(token): Path<String>) -> StatusCode {
    if let Ok(active) = app.source_preview.active.lock() {
        if let Some(canceled) = active.get(&token) {
            canceled.store(true, Ordering::Relaxed);
        } else if token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit()) {
            if let Ok(mut canceled) = app.source_preview.canceled.lock() {
                canceled.retain(|_, when| when.elapsed() < Duration::from_secs(30));
                if canceled.len() < 64 {
                    canceled.insert(token, Instant::now());
                }
            }
        }
    }
    StatusCode::NO_CONTENT
}
pub async fn resolve(State(app): State<Arc<App>>, Json(request): Json<Request>) -> Response {
    if request.uri.len() > 16384 {
        return api_error(StatusCode::BAD_REQUEST, "Magnet exceeds limit");
    }
    let (registration, canceled) = match app.source_preview.register(&request.token) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::TOO_MANY_REQUESTS, e.to_string()),
    };
    let result = tokio::task::spawn_blocking(move || {
        let _registration = registration;
        let uri = if let Ok(key) = bep46::parse_magnet(&request.uri) {
            bep46::format_magnet(&key)
        } else {
            feedtorrent_bep::normalize_magnet_input(&request.uri)?
        };
        let value = if let Some(cached) = app.post_read.cached_source(&uri) {
            cached
        } else {
            let value = probe(&app, uri, canceled)?;
            app.post_read.remember_title(value.clone())?;
            value
        };
        Ok::<_, anyhow::Error>((!value.name.trim().is_empty()).then_some(value.name))
    })
    .await;
    match result {
        Ok(Ok(title)) => Json(serde_json::json!({"title":title})).into_response(),
        Ok(Err(error)) => api_error(StatusCode::BAD_REQUEST, error.to_string()),
        Err(error) => api_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}
fn probe(app: &App, uri: String, canceled: Arc<AtomicBool>) -> Result<Verified> {
    let deadline = Instant::now() + Duration::from_secs(30);
    let check = || check_probe(&canceled, deadline);
    let settings = app.view.borrow().settings.clone();
    let create = || {
        Probe::new(
            &std::env::temp_dir(),
            app.source_preview.isolated,
            &app.source_preview.bootstrap,
            &settings,
        )
    };
    let mut probe = None;
    let record = if bep46::parse_magnet(&uri).is_ok() {
        let backend = probe.insert(create()?).backend.as_mut().unwrap();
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

pub(super) fn check_probe(canceled: &AtomicBool, deadline: Instant) -> Result<()> {
    if canceled.load(Ordering::Relaxed) {
        bail!("Request canceled");
    }
    if Instant::now() >= deadline {
        bail!("Torrent unavailable or timed out");
    }
    Ok(())
}

impl Probe {
    pub(super) fn fetch_metadata(
        &mut self,
        id: &str,
        uri: &str,
        check: &impl Fn() -> Result<()>,
    ) -> Result<Vec<u8>> {
        let backend = self.backend.as_mut().unwrap();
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

    pub(super) fn new(
        root: &std::path::Path,
        isolated: bool,
        bootstrap: &str,
        settings: &Settings,
    ) -> Result<Self> {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|e| anyhow::anyhow!("{e}"))?;
        let dir = root.join(format!(
            "feedtorrent-preview-{}",
            feedtorrent_posts::hex(&random)
        ));
        std::fs::create_dir(&dir)?;
        let mut probe = Probe {
            backend: None,
            dir: ProbeDirectory(dir),
        };
        probe.backend = Some(LibtorrentBackend::new(
            probe.dir.0.to_str().context("Invalid preview directory")?,
            0,
            bootstrap,
            isolated,
        )?);
        probe.backend.as_mut().unwrap().configure_webtorrent(
            &settings.webtorrent_trackers,
            &settings.webtorrent_stun_server,
        )?;
        Ok(probe)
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
