use crate::organization::Organization;
use crate::storage::location;
use crate::{atomic, platform_fs, read_limited, Record, Store};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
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
    Ok(load_existing(dir)?.unwrap_or_default())
}

pub fn load_existing(dir: &Path) -> Result<Option<PostState>> {
    let path = dir.join("posts.json");
    if !path.try_exists()? {
        return Ok(None);
    }
    let state: PostState = serde_json::from_slice(&read_limited(&path)?)?;
    if state.version != 1 {
        bail!("Unsupported post state version");
    }
    state.organization.validate()?;
    Ok(Some(state))
}

impl PostState {
    pub fn save(&self, dir: &Path) -> Result<()> {
        atomic(
            &dir.join("posts.json"),
            &self.encode(crate::MAX_SAVED_STATE_BYTES)?,
        )
    }

    // The limit on the next read includes the organization and whitespace,
    // not just the compact checkpoint checked by the post manager.
    fn encode(&self, limit: usize) -> Result<Vec<u8>> {
        let pretty = serde_json::to_vec_pretty(self)?;
        if pretty.len() <= limit {
            return Ok(pretty);
        }
        drop(pretty);
        let compact = serde_json::to_vec(self)?;
        if compact.len() > limit {
            bail!("Saved state exceeds 32 MiB");
        }
        Ok(compact)
    }
}

// Write posts.json before the corresponding transfer change. On restart
// the registry decides whether the permission change reached its commit.
const UNDO: &str = ".post-transfer-undo.json";
const MAX_UNDO: usize = crate::MAX_SAVED_STATE_BYTES + 1024;

#[derive(Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum TransferState {
    Existing {
        id: String,
        active: bool,
        held: bool,
        proposed: [u8; 32],
    },
    Adding {
        id: String,
        proposed: [u8; 32],
    },
    Removing {
        id: String,
        job: u64,
    },
}

impl TransferState {
    // Capture the proposed record before the write. A backend refusal
    // can coincide with losing both read and write access to the registry.
    pub(super) fn changing(before: &Record, after: &Record) -> Result<Self> {
        Ok(Self::Existing {
            id: before.id.clone(),
            active: before.active,
            held: before.held,
            proposed: fingerprint(after)?,
        })
    }

    pub(super) fn adding(reservation: &Record) -> Result<Self> {
        let mut installed = reservation.clone();
        installed.active = true;
        Ok(Self::Adding {
            id: installed.id.clone(),
            proposed: fingerprint(&installed)?,
        })
    }

    fn rollback(&self, store: &mut Store) -> Result<bool> {
        let (id, proposed, active, held) = match self {
            Self::Existing {
                id,
                proposed,
                active,
                held,
            } => (id, proposed, *active, *held),
            Self::Adding { id, proposed } => (id, proposed, false, false),
            Self::Removing { .. } => return Ok(false),
        };
        let Some(record) = store.records.iter_mut().find(|r| r.id == *id) else {
            return Ok(false);
        };
        // A separate repair or replacement takes precedence over this rollback.
        if fingerprint(record)? != *proposed {
            return Ok(false);
        }
        record.active = active;
        record.held = held;
        Ok(true)
    }

    fn pending(&self, store: &Store) -> bool {
        let record = |id: &str| store.records.iter().find(|r| r.id == id);
        match self {
            Self::Existing {
                id, active, held, ..
            } => record(id).is_some_and(|r| r.active == *active && r.held == *held),
            // An unsuccessful install can leave an inactive reservation for repair.
            Self::Adding { id, .. } => !record(id).is_some_and(|r| r.active && !r.held),
            // A job disappears after either cancellation or successful cleanup.
            Self::Removing { id, job } => match store.retention.jobs.get(job) {
                Some(work) => !work.detached,
                None => record(id).is_some(),
            },
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckpointUndo {
    created: bool,
    previous: Option<serde_json::Value>,
    written: [u8; 32],
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Undo {
    post: Option<CheckpointUndo>,
    rejected: bool,
}

fn fingerprint(record: &Record) -> Result<[u8; 32]> {
    Ok(Sha256::digest(serde_json::to_vec(record)?).into())
}

impl Undo {
    fn prepare(
        &mut self,
        dir: &Path,
        checkpoint: Option<serde_json::Value>,
    ) -> Result<Option<Vec<u8>>> {
        let Some(checkpoint) = checkpoint else {
            return Ok(None);
        };
        let saved = load_existing(dir)?;
        let created = saved.is_none();
        let mut state = saved.unwrap_or_default();
        if state.checkpoint.as_ref() == Some(&checkpoint) {
            return Ok(None);
        }
        let previous = state.checkpoint.replace(checkpoint);
        let bytes = state.encode(crate::MAX_SAVED_STATE_BYTES)?;
        self.post = Some(CheckpointUndo {
            created,
            previous,
            written: Sha256::digest(&bytes).into(),
        });
        Ok(Some(bytes))
    }

    fn plan(&self, old: &TransferState) -> Result<Vec<u8>> {
        let plan = serde_json::to_vec(&(old, self))?;
        if plan.len() > MAX_UNDO {
            bail!("Cannot prepare post transfer recovery")
        }
        Ok(plan)
    }

    fn remember_rejection(&mut self, dir: &Path, old: &TransferState) -> Result<()> {
        if matches!(old, TransferState::Removing { .. })
            || location::read_registry(dir).is_ok_and(|store| old.pending(&store))
        {
            return Ok(());
        }
        self.rejected = true;
        atomic(&dir.join(UNDO), &self.plan(old)?)
    }

    fn restore(self, dir: &Path) -> Result<()> {
        let Some(post) = self.post else { return Ok(()) };
        let path = dir.join("posts.json");
        // A sync failure can follow the replacement. Never overwrite an
        // unrelated checkpoint or turn a missing file into a default index.
        if !path.try_exists()? {
            return Ok(());
        }
        let bytes = read_limited(&path)?;
        if post.written != <[u8; 32]>::from(Sha256::digest(&bytes)) {
            return Ok(());
        }
        if post.created {
            fs::remove_file(path)?;
            platform_fs::sync_dir(dir)?;
        } else {
            let mut state: PostState = serde_json::from_slice(&bytes)?;
            state.checkpoint = post.previous;
            state.save(dir)?;
        }
        Ok(())
    }
}

fn clear_undo(dir: &Path) -> Result<()> {
    fs::remove_file(dir.join(UNDO))?;
    platform_fs::sync_dir(dir)?;
    Ok(())
}

pub(super) fn recover(dir: &Path, store: &mut Store) -> Result<()> {
    let path = dir.join(UNDO);
    if !path.try_exists()? {
        return Ok(());
    }
    let file = crate::creation::source_path(&path)?;
    if fs::metadata(&file)?.len() > MAX_UNDO as u64 {
        bail!("Invalid post transfer recovery file")
    }
    let (old, undo): (TransferState, Undo) = serde_json::from_slice(&fs::read(file)?)?;
    if undo.rejected && old.rollback(store)? {
        location::write_registry(dir, store)?;
    }
    if old.pending(store) {
        undo.restore(dir)?;
    }
    clear_undo(dir)
}

pub(super) fn commit_change(
    dir: &Path,
    checkpoint: Option<serde_json::Value>,
    transfer: Option<TransferState>,
    apply: impl FnOnce() -> Result<()>,
) -> Result<()> {
    // A previous command may have failed to restore the registry.
    // Retry that recovery before accepting a new permission decision.
    if transfer.is_some() && dir.join(UNDO).try_exists()? {
        recover(dir, &mut location::read_registry(dir)?)?;
    }
    let mut undo = Undo::default();
    let bytes = undo.prepare(dir, checkpoint)?;
    // Only a change to both files needs a plan before the write.
    // A transfer alone can still need recovery after a failed rollback.
    let coupled = transfer.as_ref().filter(|_| bytes.is_some());
    if let Some(old) = coupled {
        let path = dir.join(UNDO);
        let plan = undo.plan(old)?;
        if let Err(error) = atomic(&path, &plan) {
            // The replacement itself can succeed before the directory sync fails.
            if fs::read(&path).is_ok_and(|bytes| bytes == plan) {
                clear_undo(dir)?;
            }
            return Err(error);
        }
    }
    let result = match bytes {
        Some(bytes) => atomic(&dir.join("posts.json"), &bytes),
        None => Ok(()),
    }
    .and_then(|_| apply());
    if let Err(error) = &result {
        if let Some(old) = &transfer {
            undo.remember_rejection(dir, old)?;
        }
        let deferred = undo.rejected;
        if let Err(restore) = undo.restore(dir) {
            return Err(restore.context(format!("Restoring post permission after {error:#}")));
        }
        if deferred {
            return result.context(
                "Repair storage, then retry or restart FeedTorrent to restore the transfer",
            );
        }
    }
    if coupled.is_some() {
        // Both stores are already consistent. A cleanup error must not
        // report a committed operation as rejected.
        if let Err(error) = clear_undo(dir) {
            eprintln!("Post transfer cleanup on restart: {error:#}");
        }
    }
    result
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

#[cfg(test)]
mod tests {
    use super::*;
    fn held_catalog(dir: &Path) -> (Store, String) {
        let mut store = crate::default_store();
        let id = "ab".repeat(20);
        store.records.push(Record {
            id: id.clone(),
            magnet: true,
            path: dir.join(&id),
            active: true,
            seed: true,
            held: true,
            kind: "catalog".into(),
            post: None,
        });
        (store, id)
    }

    #[test]
    fn only_a_pending_transfer_can_undo_a_matching_checkpoint() {
        let dir = crate::ensure_directory(
            &std::env::temp_dir().join(format!("feedtorrent-post-undo-{}", std::process::id())),
        )
        .unwrap();
        let (mut store, id) = held_catalog(&dir);
        let initial = serde_json::json!({"version":3,"posts":{}, "suppressed":[], "approvals":[]});
        let paused = serde_json::json!({"suppressed":[id], "approvals":[],"posts":{},"version":3});
        let state = PostState {
            checkpoint: Some(initial.clone()),
            ..Default::default()
        };
        state.save(&dir).unwrap();
        // Keep the exact recovery record at the point where posts.json has
        // changed but the transfer registry has not yet been replaced.
        let mut plan = Vec::new();
        let file = dir.join(UNDO);
        commit_change(
            &dir,
            Some(paused.clone()),
            Some(
                TransferState::changing(
                    &store.records[0],
                    &Record {
                        active: false,
                        ..store.records[0].clone()
                    },
                )
                .unwrap(),
            ),
            || {
                plan = fs::read(&file)?;
                Ok(())
            },
        )
        .unwrap();
        assert!(!file.exists());
        fs::write(&file, &plan).unwrap();
        store.records[0].active = false;
        recover(&dir, &mut store).unwrap();
        assert_eq!(load(&dir).unwrap().checkpoint.as_ref(), Some(&paused));
        fs::write(&file, &plan).unwrap();
        store.records[0].active = true;
        recover(&dir, &mut store).unwrap();
        assert_eq!(load(&dir).unwrap().checkpoint.as_ref(), Some(&initial));
        let other = PostState {
            checkpoint: Some(paused.clone()),
            initial_post: Some("later".into()),
            ..Default::default()
        };
        other.save(&dir).unwrap();
        fs::write(&file, &plan).unwrap();
        recover(&dir, &mut store).unwrap();
        assert_eq!(load(&dir).unwrap().checkpoint, other.checkpoint);
        assert!(!file.exists());

        // Reserving a path for a previously removed torrent is not
        // approval. Only activation after writing its source commits it.
        let approved = serde_json::json!({"suppressed":[],"approvals":[id],"posts":{},"version":3});
        let removed = PostState {
            checkpoint: Some(paused.clone()),
            ..Default::default()
        };
        store.records[0].held = false;
        for active in [false, true] {
            store.records[0].active = active;
            removed.save(&dir).unwrap();
            commit_change(
                &dir,
                Some(approved.clone()),
                Some(TransferState::adding(&store.records[0]).unwrap()),
                || {
                    plan = fs::read(&file)?;
                    Ok(())
                },
            )
            .unwrap();
            fs::write(&file, &plan).unwrap();
            recover(&dir, &mut store).unwrap();
            let expected = if active { &approved } else { &paused };
            assert_eq!(load(&dir).unwrap().checkpoint.as_ref(), Some(expected));
            assert!(!file.exists());
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rejected_approval_survives_a_failed_registry_rollback() -> Result<()> {
        let dir = crate::ensure_directory(&std::env::temp_dir().join(format!(
            "feedtorrent-rejected-{}-{}",
            std::process::id(),
            crate::organization::now_us()
        )))?;
        let registry = dir.join("transfers.json");
        let hidden = dir.join("temporarily-unavailable");
        for (unavailable, repaired) in [(false, false), (true, false), (true, true)] {
            let (mut store, id) = held_catalog(&dir);
            let initial = serde_json::json!({"approvals":[]});
            let approved = serde_json::json!({"approvals":[id]});
            PostState {
                checkpoint: Some(initial.clone()),
                ..Default::default()
            }
            .save(&dir)?;
            let before = store.records[0].clone();
            store.records[0].held = false;
            let old = TransferState::changing(&before, &store.records[0])?;
            let result = commit_change(&dir, Some(approved), Some(old), || {
                location::write_registry(&dir, &store)?;
                if unavailable {
                    fs::rename(&registry, &hidden)?;
                }
                bail!("Native refusal with registry rollback unavailable")
            });
            assert!(result.is_err());
            if unavailable {
                fs::rename(&hidden, &registry)?;
            }
            if repaired {
                store.records[0].seed = false;
                location::write_registry(&dir, &store)?;
            }
            let mut disk = location::read_registry(&dir)?;
            assert!(!disk.records[0].held);
            recover(&dir, &mut disk)?;
            let saved = location::read_registry(&dir)?;
            assert_eq!(disk.records[0].held, !repaired);
            assert_eq!(saved.records[0].held, !repaired);
            assert_eq!(saved.records[0].seed, !repaired);
            assert_eq!(load(&dir)?.checkpoint, Some(initial));
            assert!(!dir.join(UNDO).exists());
        }
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn refused_resume_restores_inactivity_without_changing_existing_approval() -> Result<()> {
        let dir = crate::ensure_directory(&std::env::temp_dir().join(format!(
            "feedtorrent-resume-{}-{}",
            std::process::id(),
            crate::organization::now_us()
        )))?;
        let (mut store, id) = held_catalog(&dir);
        store.records[0].held = false;
        store.records[0].active = false;
        // A failed restore can leave a previously approved transfer inactive.
        let approved = serde_json::json!({"approvals":[id]});
        PostState {
            checkpoint: Some(approved.clone()),
            ..Default::default()
        }
        .save(&dir)?;
        let posts = dir.join("posts.json");
        let original = fs::read(&posts)?;
        fs::create_dir(dir.join("posts.tmp"))?;
        let before = store.records[0].clone();
        store.records[0].active = true;
        let old = TransferState::changing(&before, &store.records[0])?;
        let result = commit_change(&dir, Some(approved), Some(old), || {
            assert!(!dir.join(UNDO).exists());
            location::write_registry(&dir, &store)?;
            bail!("Native resume refused")
        });
        assert!(result.is_err());
        let mut disk = location::read_registry(&dir)?;
        assert!(disk.records[0].active);
        recover(&dir, &mut disk)?;
        let restored = location::read_registry(&dir)?;
        assert_eq!(fs::read(posts)?, original);
        fs::remove_dir_all(dir)?;
        assert!(!restored.records[0].active);
        Ok(())
    }

    #[test]
    fn size_limit_includes_the_entire_post_state() {
        let state = PostState {
            checkpoint: Some(
                serde_json::json!({"version":3,"posts":{}, "suppressed":[], "approvals":[]}),
            ),
            ..Default::default()
        };
        let compact = serde_json::to_vec(&state).unwrap();
        let pretty = serde_json::to_vec_pretty(&state).unwrap();
        assert_eq!(state.encode(pretty.len()).unwrap(), pretty);
        assert_eq!(state.encode(compact.len()).unwrap(), compact);
        assert!(state.encode(compact.len() - 1).is_err());
    }
}
