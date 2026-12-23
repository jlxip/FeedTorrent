use anyhow::{bail, Result};
use feedtorrent_posts::{
    publishing::{Draft, Entry},
    Config, Mode,
};
use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Capabilities {
    pub mirror: bool,
    pub private_torrents: bool,
    pub external_files: bool,
    pub file_action: String,
    pub full_backup: bool,
    pub seed_setting: bool,
    pub peer_port: bool,
    pub download_directory: bool,
    pub gateway_server: bool,
    pub gateway_client: bool,
    pub application_update: bool,
}
impl Capabilities {
    pub fn native() -> Self {
        Self {
            mirror: true,
            private_torrents: true,
            external_files: true,
            file_action: "reveal".into(),
            full_backup: true,
            seed_setting: true,
            peer_port: true,
            download_directory: true,
            gateway_server: true,
            gateway_client: false,
            application_update: true,
        }
    }
    pub fn web() -> Self {
        Self {
            mirror: false,
            private_torrents: false,
            external_files: false,
            file_action: "download".into(),
            full_backup: false,
            seed_setting: false,
            peer_port: false,
            download_directory: false,
            gateway_server: false,
            gateway_client: true,
            application_update: false,
        }
    }
    pub fn check_follow(&self, config: &Config) -> Result<()> {
        if !self.mirror && config.mode != Mode::CurrentCatalog {
            bail!("Mirror modes are not supported by this backend");
        }
        Ok(())
    }
    pub fn check_private(&self, private: bool) -> Result<()> {
        if private && !self.private_torrents {
            bail!("Private torrents are not supported by this backend");
        }
        Ok(())
    }
    pub fn check_draft(&self, draft: &Draft) -> Result<()> {
        draft.validate()?;
        for page in &draft.pages {
            for e in &page.entries {
                if let Entry::Torrent { data, .. } = e {
                    if let feedtorrent_bep::bep49::ItemContent::Torrent(item) =
                        feedtorrent_bep::bep49::inspect_item(data)
                    {
                        self.check_private(item.is_private())?;
                    }
                }
            }
        }
        if !self.external_files {
            let copied = |file: &feedtorrent_posts::publishing::SourceFile| {
                file.source.strip_prefix("sources/").is_some_and(|s| {
                    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
            };
            for page in &draft.pages {
                for entry in &page.entries {
                    let valid = match entry {
                        Entry::Files { copy, files, .. } => *copy && files.iter().all(&copied),
                        Entry::Torrent {
                            original: Some(file),
                            ..
                        } => copied(file),
                        _ => true,
                    };
                    if !valid {
                        bail!("This backend requires files copied into its own storage");
                    }
                }
            }
        }
        Ok(())
    }
}
