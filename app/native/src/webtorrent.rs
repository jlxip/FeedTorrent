use crate::{Result, Settings};

pub use feedtorrent_core::settings::{default_stun, default_trackers};
pub fn validate(settings: &mut Settings) -> Result<()> {
    settings.validate(&feedtorrent_core::capabilities::Capabilities::native())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn old_settings_get_defaults_but_explicit_empty_stays_empty() {
        let old: Settings =
            serde_json::from_str(r#"{"download_dir":"downloads","peer_port":0}"#).unwrap();
        assert_eq!(old.webtorrent_trackers, default_trackers());
        assert_eq!(old.webtorrent_stun_server, default_stun());
        let mut empty = old.clone();
        empty.webtorrent_trackers.clear();
        empty.webtorrent_stun_server.clear();
        let roundtrip: Settings =
            serde_json::from_slice(&serde_json::to_vec(&empty).unwrap()).unwrap();
        assert!(roundtrip.webtorrent_trackers.is_empty());
        assert!(roundtrip.webtorrent_stun_server.is_empty());
    }
    #[test]
    fn signaling_validation_preserves_paths_queries_and_deduplicates() {
        let mut s = crate::default_store().settings;
        s.webtorrent_trackers = vec![
            " wss://localhost:8443/announce?token=x ".into(),
            "wss://localhost:8443/announce?token=x".into(),
        ];
        s.webtorrent_stun_server = " [::1]:3478 ".into();
        validate(&mut s).unwrap();
        assert_eq!(
            s.webtorrent_trackers,
            ["wss://localhost:8443/announce?token=x"]
        );
        assert_eq!(s.webtorrent_stun_server, "[::1]:3478");
        for bad in [
            "ws://localhost/announce",
            "https://tracker.test",
            "wss://user:secret@tracker.test",
            "wss://tracker.test/#fragment",
            "wss://:443",
            "wss://tracker.test:nope",
            "wss://tracker.test:65536",
        ] {
            s.webtorrent_trackers = vec![bad.into()];
            assert!(validate(&mut s).is_err(), "{bad}");
        }
        s.webtorrent_trackers.clear();
        for bad in [
            "host",
            "host:0",
            "stun://host:3478",
            "host:3478/path",
            "user@host:3478",
            "host:65536",
            ":19302",
        ] {
            s.webtorrent_stun_server = bad.into();
            assert!(validate(&mut s).is_err(), "{bad}");
        }
    }
}
