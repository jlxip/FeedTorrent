pub(crate) struct BridgeWake(pub(crate) std::sync::mpsc::SyncSender<()>);

impl BridgeWake {
    fn notify(&self) {
        let _ = self.0.try_send(());
    }
}

#[allow(clippy::too_many_arguments)]
#[cxx::bridge(namespace = "ft")]
pub mod ffi {
    struct NativeReplicaScope {
        root: String,
        components: Vec<String>,
    }
    struct NativeInput {
        name: String,
        source: String,
        length: u64,
    }
    struct NativeFile {
        name: String,
        length: u64,
        verified: u64,
        padding: bool,
    }
    struct NativeDescription {
        is_private: bool,
        has_creation_date: bool,
        creation_date: i64,
        id: String,
        name: String,
        total: u64,
        files: Vec<NativeFile>,
        info: Vec<u8>,
        error: String,
    }
    struct NativeTransfer {
        is_private: bool,
        id: String,
        name: String,
        state: String,
        error: String,
        warning: String,
        verified: u64,
        total: u64,
        down: u64,
        up: u64,
        peers: u32,
        files: Vec<NativeFile>,
        finished: bool,
    }
    struct NativePeer {
        address: String,
        port: u16,
        connected: bool,
        down: u64,
        up: u64,
    }
    struct NativeSnapshot {
        transfers: Vec<NativeTransfer>,
        dht_nodes: u32,
        listen_port: u16,
        warning: String,
    }
    struct BridgeRequest {
        token: u64,
        key: Vec<u8>,
        salt: Vec<u8>,
        publish: bool,
        sequence: Vec<u8>,
        signature: Vec<u8>,
        value: Vec<u8>,
    }
    struct BridgeResult {
        token: u64,
        status: String,
        target: Vec<u8>,
        acknowledgements: u32,
        sequence: i64,
        signature: Vec<u8>,
        value: Vec<u8>,
    }
    struct NativeDhtRequest {
        id: u64,
        kind: u8,
        target: Vec<u8>,
        key: Vec<u8>,
        signature: Vec<u8>,
        salt: Vec<u8>,
        value: Vec<u8>,
        sequence: i64,
    }
    struct NativeDhtEvent {
        id: u64,
        terminal: bool,
        has_value: bool,
        value: Vec<u8>,
        key: Vec<u8>,
        signature: Vec<u8>,
        salt: Vec<u8>,
        sequence: i64,
        acknowledged_nodes: u32,
        conflict: bool,
    }
    struct NativePeerHints {
        target: Vec<u8>,
        peers: Vec<String>,
    }
    extern "Rust" {
        type BridgeWake;
        fn notify(self: &BridgeWake);
    }
    unsafe extern "C++" {
        include!("src/native/engine.h");
        type Session;
        type TorrentBuilder;
        fn torrent_builder(name: &str, files: &[NativeInput]) -> Result<UniquePtr<TorrentBuilder>>;
        fn torrent_verifier(
            data: &[u8],
            files: &[NativeInput],
        ) -> Result<UniquePtr<TorrentBuilder>>;
        fn step(self: Pin<&mut TorrentBuilder>) -> Result<u64>;
        fn finish(self: &TorrentBuilder) -> Result<Vec<u8>>;
        fn new_session(
            state_dir: &str,
            port: u16,
            bootstrap: &str,
            isolated: bool,
            ipv6_only: bool,
        ) -> Result<UniquePtr<Session>>;
        fn configure_webtorrent(
            self: Pin<&mut Session>,
            trackers: &[String],
            stun: &str,
        ) -> Result<()>;
        fn inspect_magnet(uri: &str) -> Result<String>;
        fn inspect_torrent(data: &[u8]) -> Result<String>;
        fn describe_torrent(data: &[u8]) -> Result<NativeDescription>;
        fn description(self: &Session, id: &str) -> Result<NativeDescription>;
        fn file_snapshot(self: &Session, id: &str) -> Result<Vec<NativeFile>>;
        fn file_at(self: &Session, id: &str, index: u32) -> Result<NativeFile>;
        fn allow_download(self: Pin<&mut Session>, id: &str) -> Result<()>;
        fn add(
            self: Pin<&mut Session>,
            id: &str,
            source: &[u8],
            magnet: bool,
            path: &str,
            active: bool,
            restore: bool,
            held: bool,
            metainfo: &[u8],
        ) -> Result<()>;
        fn pause(self: Pin<&mut Session>, id: &str) -> Result<()>;
        fn resume(self: Pin<&mut Session>, id: &str) -> Result<()>;
        fn remove(self: Pin<&mut Session>, id: &str) -> Result<()>;
        fn snapshot(self: Pin<&mut Session>) -> Result<NativeSnapshot>;
        fn replica_scopes(self: Pin<&mut Session>, scopes: &[NativeReplicaScope]) -> Result<()>;
        fn read_peers(self: &Session, id: &str) -> Result<Vec<NativePeer>>;
        fn checkpoint(self: Pin<&mut Session>) -> Result<()>;
        fn shutdown(self: Pin<&mut Session>) -> Result<()>;
        fn info_bytes(self: &Session, id: &str) -> Result<Vec<u8>>;
        fn peer_discover(self: Pin<&mut Session>, target: &[u8], port: u16) -> Result<()>;
        fn peer_hints(self: Pin<&mut Session>) -> Result<Vec<NativePeerHints>>;
        fn is_closed(self: &Session) -> bool;
        fn set_bridge_wake(self: Pin<&mut Session>, wake: Box<BridgeWake>) -> Result<()>;
        fn start_bridge(
            self: Pin<&mut Session>,
            metainfo: &[u8],
            allow_publish: bool,
        ) -> Result<()>;
        fn stop_bridge(self: Pin<&mut Session>);
        fn bridge_requests_poll(self: Pin<&mut Session>) -> Vec<BridgeRequest>;
        fn bridge_pending(self: &Session, token: u64) -> bool;
        fn bridge_reply(self: Pin<&mut Session>, result: &BridgeResult);
        fn dht_ready(self: &Session) -> bool;
        fn dht_start(self: Pin<&mut Session>, request: &NativeDhtRequest) -> Result<()>;
        fn dht_poll(self: Pin<&mut Session>) -> Result<Vec<NativeDhtEvent>>;
        fn dht_release(self: Pin<&mut Session>, id: u64);
    }
}
