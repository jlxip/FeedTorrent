//! Native libtorrent adapter. CXX types remain private to this crate.
mod bridge;
pub mod creation;
mod dht;
use bridge::ffi;
use feedtorrent_bep::{
    AddTransfer, BackendError, BackendFile, BackendSnapshot, BackendTransfer, Result,
    TorrentBackend, TorrentSource,
};

/// Native transfer and DHT backend.
///
/// libtorrent retains its wire decoder limits (10 levels and 500 tokens for the
/// complete KRPC packet). Highly nested/token-dense values accepted by the core
/// may therefore fail to propagate. Publication acknowledgements report only
/// what this operation observed; they do not promise durable availability.
/// Without CAS, conflict detection cannot roll back a partial publication on a
/// different address-family traversal that had not observed the conflicting item.
pub struct LibtorrentBackend {
    session: cxx::UniquePtr<ffi::Session>,
    dht: dht::DhtState,
    isolated: bool,
    private_ids: std::collections::HashSet<String>,
}
fn error(e: impl std::fmt::Display) -> BackendError {
    BackendError::new(e.to_string())
}
fn inspect(source: TorrentSource<'_>) -> Result<String> {
    match source {
        TorrentSource::Magnet(uri) => ffi::inspect_magnet(uri).map_err(error),
        TorrentSource::Torrent(bytes) => ffi::inspect_torrent(bytes).map_err(error),
    }
}
/// A known peer, its connection status and payload rates in bytes per second.
#[derive(Debug)]
pub struct Peer {
    pub address: String,
    pub port: u16,
    pub connected: bool,
    pub down: u64,
    pub up: u64,
}
impl LibtorrentBackend {
    /// Metadata-confirmed private transfers, cached outside the frozen backend contract.
    pub fn is_private(&self, id: &str) -> bool {
        self.private_ids.contains(id)
    }
    /// Authorize only the application's fully verified flat catalog manifests.
    pub fn replica_scopes(&mut self, scopes: &[(String, Vec<String>)]) -> Result<()> {
        let scopes: Vec<_> = scopes
            .iter()
            .map(|(root, components)| ffi::NativeReplicaScope {
                root: root.clone(),
                components: components.clone(),
            })
            .collect();
        self.session
            .pin_mut()
            .replica_scopes(&scopes)
            .map_err(error)
    }
    /// Configure WebRTC discovery without changing the original torrent source.
    /// Test sessions never contact external signaling or STUN servers.
    pub fn configure_webtorrent(&mut self, trackers: &[String], stun: &str) -> Result<()> {
        let local_tracker = |t: &&String| {
            !self.isolated
                || t.starts_with("wss://127.0.0.1:")
                || t.starts_with("wss://localhost:")
                || t.starts_with("wss://[::1]:")
        };
        let trackers: Vec<String> = trackers.iter().filter(local_tracker).cloned().collect();
        let stun = if self.isolated
            && !(stun.starts_with("127.0.0.1:")
                || stun.starts_with("localhost:")
                || stun.starts_with("[::1]:"))
        {
            ""
        } else {
            stun
        };
        self.session
            .pin_mut()
            .configure_webtorrent(&trackers, stun)
            .map_err(error)
    }
    /// Read connection details without refreshing or persisting torrent state.
    pub fn read_peers(&self, id: &str) -> Result<Vec<Peer>> {
        Ok(self
            .session
            .read_peers(id)
            .map_err(error)?
            .into_iter()
            .map(|p| Peer {
                address: p.address,
                port: p.port,
                connected: p.connected,
                down: p.down,
                up: p.up,
            })
            .collect())
    }

    pub fn new(state_dir: &str, port: u16, bootstrap: &str, isolated: bool) -> Result<Self> {
        Self::create(state_dir, port, bootstrap, isolated, false)
    }
    /// Isolated IPv6 loopback session for hosts testing IPv6 without IPv4 fallback.
    pub fn new_isolated_ipv6(state_dir: &str, port: u16, bootstrap: &str) -> Result<Self> {
        Self::create(state_dir, port, bootstrap, true, true)
    }
    fn create(
        state_dir: &str,
        port: u16,
        bootstrap: &str,
        isolated: bool,
        ipv6_only: bool,
    ) -> Result<Self> {
        Ok(Self {
            session: ffi::new_session(state_dir, port, bootstrap, isolated, ipv6_only)
                .map_err(error)?,
            dht: dht::DhtState::default(),
            isolated,
            private_ids: Default::default(),
        })
    }
}
impl TorrentBackend for LibtorrentBackend {
    fn inspect(&self, source: TorrentSource<'_>) -> Result<String> {
        inspect(source)
    }
    fn add(&mut self, transfer: AddTransfer<'_>) -> Result<()> {
        let (bytes, magnet) = match transfer.source {
            TorrentSource::Magnet(uri) => (uri.as_bytes(), true),
            TorrentSource::Torrent(bytes) => (bytes, false),
        };
        self.session
            .pin_mut()
            .add(
                transfer.id,
                bytes,
                magnet,
                transfer.save_path,
                transfer.active,
                transfer.restore,
                false,
            )
            .map_err(error)
    }
    fn pause(&mut self, id: &str) -> Result<()> {
        self.session.pin_mut().pause(id).map_err(error)
    }
    fn resume(&mut self, id: &str) -> Result<()> {
        self.session.pin_mut().resume(id).map_err(error)
    }
    fn remove(&mut self, id: &str) -> Result<()> {
        self.session.pin_mut().remove(id).map_err(error)
    }
    fn snapshot(&mut self) -> Result<BackendSnapshot> {
        let s = self.session.pin_mut().snapshot().map_err(error)?;
        self.private_ids = s
            .transfers
            .iter()
            .filter(|t| t.is_private)
            .map(|t| t.id.clone())
            .collect();
        Ok(BackendSnapshot {
            dht_nodes: s.dht_nodes,
            listen_port: s.listen_port,
            warning: s.warning,
            transfers: s
                .transfers
                .into_iter()
                .map(|t| BackendTransfer {
                    id: t.id,
                    name: t.name,
                    state: t.state,
                    error: t.error,
                    warning: t.warning,
                    verified: t.verified,
                    total: t.total,
                    down: t.down,
                    up: t.up,
                    peers: t.peers,
                    finished: t.finished,
                    files: t
                        .files
                        .into_iter()
                        .map(|f| BackendFile {
                            name: f.name,
                            length: f.length,
                            verified: f.verified,
                        })
                        .collect(),
                })
                .collect(),
        })
    }
    fn checkpoint(&mut self) -> Result<()> {
        self.session.pin_mut().checkpoint().map_err(error)
    }
    fn shutdown(&mut self) -> Result<()> {
        self.close_dht();
        self.session.pin_mut().shutdown().map_err(error)
    }
}

impl feedtorrent_bep::TorrentMetadataBackend for LibtorrentBackend {
    fn info_bytes(&self, id: &str) -> Result<Option<Vec<u8>>> {
        let bytes = self.session.info_bytes(id).map_err(error)?;
        Ok((!bytes.is_empty()).then_some(bytes))
    }
}

#[cfg(test)]
mod tests;

mod discovery;
mod metadata;
pub use metadata::TorrentDescription;
