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
pub fn default_trackers() -> Vec<String> {
    [
        "wss://tracker.btorrent.xyz",
        "wss://tracker.openwebtorrent.com",
        "wss://tracker.webtorrent.dev",
    ]
    .into_iter()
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

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default)]
    pub dht_gateway: Gateway,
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
}
fn default_seed() -> bool {
    true
}
impl Settings {
    pub fn web() -> Self {
        Self {
            dht_gateway: Gateway::default(),
            download_dir: "Browser storage".into(),
            peer_port: 0,
            seed_by_default: true,
            webtorrent_trackers: default_trackers(),
            webtorrent_stun_server: default_stun(),
            browser_gateways: vec!["https://piensa.jlxip.net:8445".into()],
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
        if !caps.gateway_client && !self.browser_gateways.is_empty() {
            bail!("Remote DHT gateways are not used by this backend");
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
        Ok(())
    }
}
