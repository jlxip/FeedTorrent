use crate::organization::Organization;
use crate::{atomic, read_limited};
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PostState {
    version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint: Option<serde_json::Value>,
    pub organization: Organization,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_post: Option<String>,
}

impl Default for PostState {
    fn default() -> Self {
        Self {
            version: 1,
            checkpoint: None,
            organization: Organization::default(),
            initial_post: None,
        }
    }
}

pub fn load(dir: &Path) -> Result<PostState> {
    let path = dir.join("posts.json");
    if !path.exists() {
        return Ok(PostState::default());
    }
    let state: PostState = serde_json::from_slice(&read_limited(&path)?)?;
    if state.version != 1 {
        bail!("Unsupported post state version");
    }
    state.organization.validate()?;
    Ok(state)
}

impl PostState {
    pub fn save(&self, dir: &Path) -> Result<()> {
        atomic(&dir.join("posts.json"), &serde_json::to_vec_pretty(self)?)
    }
}

pub fn initialize(dir: &Path, downloads: &Path) -> Result<()> {
    // Any pre-existing state or recovery assets make this an existing install.
    if std::fs::read_dir(dir)?
        .any(|entry| entry.map_or(true, |entry| entry.file_name() != "instance.lock"))
    {
        return Ok(());
    }
    match std::fs::read_dir(downloads) {
        Ok(mut entries) => {
            if entries.next().is_some() {
                return Ok(());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let (id, checkpoint) = feedtorrent_core::first_run::prepare()?;
    PostState {
        checkpoint: Some(serde_json::from_str(&checkpoint)?),
        initial_post: Some(id),
        ..PostState::default()
    }
    .save(dir)
}

pub fn take_initial_post(dir: &Path) -> Result<Option<String>> {
    let mut state = load(dir)?;
    let Some(id) = state.initial_post.take() else {
        return Ok(None);
    };
    let followed = state
        .checkpoint
        .as_ref()
        .map(|value| {
            feedtorrent_posts::PostManager::restore(&serde_json::to_vec(value)?)
                .map(|manager| manager.followed(&id))
                .map_err(anyhow::Error::from)
        })
        .transpose()?
        .unwrap_or(false);
    state.save(dir)?;
    Ok(followed.then_some(id))
}
