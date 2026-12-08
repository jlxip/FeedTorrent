use crate::{api_error, App, Settings};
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
    isolated: bool,
    bootstrap: String,
    active: Arc<Mutex<BTreeMap<String, Arc<AtomicBool>>>>,
    canceled: Arc<Mutex<BTreeMap<String, Instant>>>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    token: String,
    uri: String,
}
struct Registration {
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
struct Probe {
    backend: Option<LibtorrentBackend>,
    dir: PathBuf,
}
impl Drop for Probe {
    fn drop(&mut self) {
        drop(self.backend.take());
        if let Err(error) = std::fs::remove_dir_all(&self.dir) {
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
    fn register(&self, token: &str) -> Result<(Registration, Arc<AtomicBool>)> {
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
    let settings = app.view.borrow().settings.clone();
    let isolated = app.source_preview.isolated;
    let bootstrap = app.source_preview.bootstrap.clone();
    let result = tokio::task::spawn_blocking(move || {
        let _registration = registration;
        probe(&request.uri, isolated, &bootstrap, &settings, canceled)
    })
    .await;
    match result {
        Ok(Ok(title)) => Json(serde_json::json!({"title":title})).into_response(),
        Ok(Err(error)) => api_error(StatusCode::BAD_REQUEST, error.to_string()),
        Err(error) => api_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}
fn probe(
    uri: &str,
    isolated: bool,
    bootstrap: &str,
    settings: &Settings,
    canceled: Arc<AtomicBool>,
) -> Result<Option<String>> {
    let deadline = Instant::now() + Duration::from_secs(30);
    let check = || -> Result<()> {
        if canceled.load(Ordering::Relaxed) {
            bail!("Preview canceled");
        }
        if Instant::now() >= deadline {
            bail!("Title unavailable");
        }
        Ok(())
    };
    check()?;
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|e| anyhow::anyhow!("{e}"))?;
    let dir = std::env::temp_dir().join(format!(
        "feedtorrent-preview-{}",
        feedtorrent_posts::hex(&random)
    ));
    std::fs::create_dir(&dir)?;
    let mut probe = Probe { backend: None, dir };
    probe.backend = Some(LibtorrentBackend::new(
        probe.dir.to_str().context("Invalid preview directory")?,
        0,
        bootstrap,
        isolated,
    )?);
    let backend = probe.backend.as_mut().unwrap();
    backend.configure_webtorrent(
        &settings.webtorrent_trackers,
        &settings.webtorrent_stun_server,
    )?;
    let record = if let Ok(key) = bep46::parse_magnet(uri) {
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
    };
    let target = source_preview::target(uri, record)?;
    let save = probe.dir.join("payload");
    backend.stage(AddTransfer {
        id: &target.id,
        source: TorrentSource::Magnet(&target.uri),
        save_path: save.to_str().context("Invalid preview directory")?,
        active: true,
        restore: false,
    })?;
    loop {
        check()?;
        backend.snapshot()?;
        if let Some(info) = backend.info_bytes(&target.id)? {
            let mut bytes = b"d4:info".to_vec();
            bytes.extend_from_slice(&info);
            bytes.push(b'e');
            return source_preview::title(uri, &target.id, &bytes);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}
