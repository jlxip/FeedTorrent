use anyhow::{bail, Context, Result};
use http::Uri;
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Gateway {
    pub enabled: bool,
    pub allow_publish: bool,
    pub listen: String,
}
impl Default for Gateway {
    fn default() -> Self {
        Self {
            enabled: false,
            allow_publish: false,
            listen: "127.0.0.1:8793".into(),
        }
    }
}
impl Gateway {
    pub fn address(&self) -> anyhow::Result<SocketAddr> {
        let address: SocketAddr = self.listen.parse().map_err(|_| {
            anyhow::anyhow!(
                "Enter an IP address and port, for example 127.0.0.1:8793 or [::1]:8793"
            )
        })?;
        anyhow::ensure!(
            address.port() != 0,
            "DHT gateway port must be between 1 and 65535"
        );
        Ok(address)
    }
}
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

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WebDhtMode {
    Automatic,
    Manual,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default)]
    pub dht_gateway: Gateway,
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub browser_gateways: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_dht_mode: Option<WebDhtMode>,
}
fn default_seed() -> bool {
    true
}
impl Settings {
    pub fn web() -> Self {
        Self {
            dht_gateway: Gateway::default(),
            dht_bridge: DhtBridge::Disabled,
            download_dir: "Browser storage".into(),
            peer_port: 0,
            seed_by_default: true,
            webtorrent_trackers: default_trackers(),
            webtorrent_stun_server: default_stun(),
            browser_gateways: Vec::new(),
            browser_dht_mode: Some(WebDhtMode::Automatic),
        }
    }
    pub fn validate(&mut self, caps: &crate::capabilities::Capabilities) -> Result<()> {
        validate(
            &mut self.webtorrent_trackers,
            &mut self.webtorrent_stun_server,
            caps.gateway_client,
        )?;
        if !caps.seed_setting && !self.seed_by_default {
            bail!("This backend automatically shares downloaded files");
        }
        if !caps.peer_port && self.peer_port != 0 {
            bail!("Peer ports are managed by the browser");
        }
        if !caps.gateway_server && (self.dht_gateway.enabled || self.dht_gateway.allow_publish) {
            bail!("This backend cannot run a DHT gateway server");
        }
        if !caps.download_directory && self.download_dir != "Browser storage" {
            bail!("Files are stored in browser storage");
        }
        if !caps.gateway_client
            && (!self.browser_gateways.is_empty() || self.browser_dht_mode.is_some())
        {
            bail!("Remote DHT gateways are not used by this backend");
        }
        if !caps.gateway_server && !self.dht_bridge.is_disabled() {
            bail!("This backend cannot offer DHT access over WebRTC");
        }
        if self.browser_gateways.len() > 16 {
            bail!("Enter up to 16 DHT gateways");
        }
        let mut normalized = Vec::new();
        for value in &self.browser_gateways {
            let uri: Uri = value.parse().context("Use HTTPS DHT gateway URLs")?;
            if uri.host().is_none_or(str::is_empty)
                || value.len() > 2048
                || value.contains('#')
                || uri.query().is_some()
                || uri.authority().is_none_or(|a| a.as_str().contains('@'))
                || !(uri.scheme_str() == Some("https")
                    || uri.scheme_str() == Some("http")
                        && uri.host().is_some_and(|h| {
                            matches!(h, "localhost" | "127.0.0.1" | "[::1]" | "::1")
                        }))
            {
                bail!("Use HTTPS DHT gateway URLs");
            }
            let value = value.trim_end_matches('/').to_owned();
            if !normalized.contains(&value) {
                normalized.push(value);
            }
        }
        self.browser_gateways = normalized;
        if caps.gateway_client {
            self.migrate_browser_dht();
        }
        Ok(())
    }

    pub fn migrate_trackers(&mut self, updated: &mut bool) {
        if !*updated && self.webtorrent_trackers == LEGACY_TRACKERS {
            self.webtorrent_trackers = default_trackers();
        }
        *updated = true;
    }

    pub fn migrate_browser_dht(&mut self) {
        if self.browser_dht_mode.is_some() {
            return;
        }
        let inherited = self.browser_gateways.is_empty()
            || matches!(self.browser_gateways.as_slice(), [url]
                if url.trim_end_matches('/') == "https://piensa.jlxip.net:8445");
        if inherited {
            self.browser_gateways.clear();
        }
        self.browser_dht_mode = Some(if inherited {
            WebDhtMode::Automatic
        } else {
            WebDhtMode::Manual
        });
    }
}

#[cfg(test)]
mod tests {
    use super::{Settings, WebDhtMode};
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
    fn legacy_defaults_move_to_automatic_and_explicit_gateways_survive() {
        let pensa = "https://piensa.jlxip.net:8445";
        for urls in [vec![], vec![pensa.into()]] {
            let mut settings = Settings::web();
            settings.browser_dht_mode = None;
            settings.browser_gateways = urls;
            settings.validate(&Capabilities::web()).unwrap();
            assert_eq!(settings.browser_dht_mode, Some(WebDhtMode::Automatic));
            assert!(settings.browser_gateways.is_empty());
        }

        let mut settings = Settings::web();
        settings.browser_dht_mode = None;
        settings.browser_gateways = vec![pensa.into(), "https://example.test/dht".into()];
        settings.validate(&Capabilities::web()).unwrap();
        assert_eq!(settings.browser_dht_mode, Some(WebDhtMode::Manual));
        assert_eq!(
            settings.browser_gateways,
            [pensa, "https://example.test/dht"]
        );

        settings.browser_gateways = vec![pensa.into()];
        let mut decoded: Settings =
            serde_json::from_slice(&serde_json::to_vec(&settings).unwrap()).unwrap();
        decoded.validate(&Capabilities::web()).unwrap();
        assert_eq!(decoded.browser_dht_mode, Some(WebDhtMode::Manual));
        assert_eq!(decoded.browser_gateways, [pensa]);
    }
}
