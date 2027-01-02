use anyhow::{bail, Context, Result};
use http::Uri;
use serde::{Deserialize, Serialize};
const LEGACY_TRACKERS: [&str; 3] = [
    "wss://tracker.btorrent.xyz",
    "wss://tracker.openwebtorrent.com",
    "wss://tracker.webtorrent.dev",
];
pub fn default_trackers() -> Vec<String> {
    LEGACY_TRACKERS
        .into_iter()
        .chain(["wss://tracker.feedtorrent.net"])
        .map(str::to_owned)
        .collect()
}
pub fn default_stun() -> String {
    "stun.l.google.com:19302".into()
}

pub fn validate(
    trackers: &mut Vec<String>,
    stun_server: &mut String,
    allow_local_ws: bool,
) -> Result<()> {
    if trackers.len() > 32 {
        bail!("Use at most 32 WebRTC trackers");
    }
    let mut normalized = Vec::new();
    for value in &*trackers {
        let value = value.trim();
        let uri: Uri = value.parse().context("Enter a valid wss:// tracker URL")?;
        if value.contains('#')
            || value.len() > 2048
            || !(uri.scheme_str() == Some("wss")
                || allow_local_ws
                    && uri.scheme_str() == Some("ws")
                    && uri
                        .host()
                        .is_some_and(|h| matches!(h, "localhost" | "127.0.0.1" | "[::1]" | "::1")))
            || uri.host().is_none_or(str::is_empty)
            || uri.authority().is_some_and(|a| {
                a.as_str().contains('@')
                    || (a.as_str() != uri.host().unwrap_or_default() && uri.port_u16().is_none())
            })
            || value.chars().any(char::is_whitespace)
        {
            bail!("Enter a valid wss:// tracker URL");
        }
        if !normalized.iter().any(|t| t == value) {
            normalized.push(value.to_owned());
        }
    }
    let stun = stun_server.trim();
    if !stun.is_empty() {
        let uri: Uri = format!("http://{stun}")
            .parse()
            .context("Enter a STUN server as host:port")?;
        if stun.len() > 253
            || uri.host().is_none_or(str::is_empty)
            || uri.port_u16().is_none_or(|p| p == 0)
            || uri.authority().is_some_and(|a| a.as_str().contains('@'))
            || uri.path() != "/"
            || uri.query().is_some()
            || stun.contains('/')
            || stun.contains('#')
            || stun.chars().any(char::is_whitespace)
        {
            bail!("Enter a STUN server as host:port");
        }
    }
    *trackers = normalized;
    *stun_server = stun.to_owned();
    Ok(())
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DhtBridge {
    #[default]
    Disabled,
    ReadOnly,
    ReadWrite,
}
impl DhtBridge {
    pub fn is_disabled(&self) -> bool {
        *self == Self::Disabled
    }

    pub fn publication_permission(self) -> Option<bool> {
        match self {
            Self::Disabled => None,
            Self::ReadOnly => Some(false),
            Self::ReadWrite => Some(true),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default, skip_serializing_if = "DhtBridge::is_disabled")]
    pub dht_bridge: DhtBridge,
    pub download_dir: String,
    pub peer_port: u16,
    #[serde(default = "default_seed")]
    pub seed_by_default: bool,
    #[serde(default = "default_trackers")]
    pub webtorrent_trackers: Vec<String>,
    #[serde(default = "default_stun")]
    pub webtorrent_stun_server: String,
}
fn default_seed() -> bool {
    true
}
impl Settings {
    pub fn web() -> Self {
        Self {
            dht_bridge: DhtBridge::Disabled,
            download_dir: "Browser storage".into(),
            peer_port: 0,
            seed_by_default: true,
            webtorrent_trackers: default_trackers(),
            webtorrent_stun_server: default_stun(),
        }
    }
    pub fn validate(&mut self, caps: &crate::capabilities::Capabilities) -> Result<()> {
        validate(
            &mut self.webtorrent_trackers,
            &mut self.webtorrent_stun_server,
            caps.browser,
        )?;
        if !caps.seed_setting && !self.seed_by_default {
            bail!("This backend automatically shares downloaded files");
        }
        if !caps.peer_port && self.peer_port != 0 {
            bail!("Peer ports are managed by the browser");
        }
        if !caps.download_directory && self.download_dir != "Browser storage" {
            bail!("Files are stored in browser storage");
        }
        if !caps.dht_bridge && !self.dht_bridge.is_disabled() {
            bail!("This backend cannot offer DHT access over WebRTC");
        }
        Ok(())
    }

    pub fn migrate_trackers(&mut self, updated: &mut bool) {
        if !*updated && self.webtorrent_trackers == LEGACY_TRACKERS {
            self.webtorrent_trackers = default_trackers();
        }
        *updated = true;
    }
}

#[cfg(test)]
mod tests {
    use super::{DhtBridge, Settings};
    use crate::capabilities::Capabilities;

    #[test]
    fn web_tracker_defaults_migrate_once_without_replacing_custom_lists() {
        use crate::{application::State, migration::web_legacy};
        use serde_json::json;

        let old = super::LEGACY_TRACKERS;
        let defaults = Settings::web().webtorrent_trackers;
        assert_eq!(
            defaults,
            [old[0], old[1], old[2], "wss://tracker.feedtorrent.net"]
        );
        for (urls, expected) in [
            (old.to_vec(), defaults.clone()),
            (vec![], vec![]),
            (vec![old[0]], vec![old[0].to_owned()]),
            (
                vec![old[1], old[0], old[2]],
                vec![old[1].into(), old[0].into(), old[2].into()],
            ),
            (
                vec!["wss://custom.test/a?b=c"],
                vec!["wss://custom.test/a?b=c".into()],
            ),
        ] {
            let mut saved = json!(State::web());
            saved
                .as_object_mut()
                .unwrap()
                .remove("webtorrent_defaults_updated");
            saved["settings"]["webtorrent_trackers"] = json!(urls);
            let mut state: State = serde_json::from_value(saved).unwrap();
            state.restore(0, &Capabilities::web()).unwrap();
            assert_eq!(state.settings.webtorrent_trackers, expected);
            let legacy = json!({"version":1,"settings":{"webtorrent_trackers":urls}});
            assert_eq!(
                web_legacy(&legacy, 0).unwrap().settings.webtorrent_trackers,
                expected
            );

            state.settings.webtorrent_trackers = old.map(String::from).to_vec();
            let mut reopened: State = serde_json::from_value(json!(state)).unwrap();
            reopened.restore(0, &Capabilities::web()).unwrap();
            assert_eq!(reopened.settings.webtorrent_trackers, old);
        }
    }

    #[test]
    fn retired_settings_never_authorize_bridge_access() {
        use serde_json::json;
        let mut saved = json!(Settings::web());
        saved["dht_gateway"] = json!({"enabled":true, "allow_publish":true});
        saved["browser_gateways"] = json!(["https://retired.invalid"]);
        saved["browser_dht_mode"] = json!("manual");
        let mut settings: Settings = serde_json::from_value(saved.clone()).unwrap();
        settings.validate(&Capabilities::web()).unwrap();
        assert_eq!(json!(settings), json!(Settings::web()));
        assert_eq!(settings.dht_bridge, DhtBridge::Disabled);
        saved["dht_bridge"] = json!("read_only");
        let mut settings: Settings = serde_json::from_value(saved).unwrap();
        assert!(settings.validate(&Capabilities::web()).is_err());
        settings.validate(&Capabilities::native()).unwrap();
        assert_eq!(settings.dht_bridge, DhtBridge::ReadOnly);
    }
}
