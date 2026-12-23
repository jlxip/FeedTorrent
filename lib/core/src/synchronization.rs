use crate::{
    publishing::{self, Library, Owned},
    restoration::Job,
};
use anyhow::{bail, Context, Result};
use feedtorrent_bep::{
    bep44::select_mutable,
    bep46::{self, TorrentPointer},
};
use feedtorrent_posts::SignedRecord;
use serde::{Deserialize, Serialize};

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct State {
    #[serde(default)]
    pub(crate) baseline: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) uncertain_revision: Option<u64>,
    #[serde(default)]
    pub(crate) target: Option<SignedRecord>,
    #[serde(default)]
    pub(crate) adopted_from: Option<u64>,
    #[serde(default)]
    pub(crate) externally_adopted: bool,
}

impl State {
    pub fn rebase(&mut self, before: &str, after: String) {
        if self.baseline.as_deref() == Some(before) {
            self.baseline = Some(after);
        }
    }

    pub fn forget_baseline(&mut self) {
        self.baseline = None;
    }

    pub fn is_empty(&self) -> bool {
        self.baseline.is_none()
            && self.uncertain_revision.is_none()
            && self.target.is_none()
            && self.adopted_from.is_none()
            && !self.externally_adopted
    }
}

// Legacy renewals could copy a later edit into the acknowledged fingerprint.
pub fn discard_uncertain_baselines(library: &mut Library) {
    for (id, post) in &mut library.posts {
        if post.revision != post.published_revision && post.synchronization.baseline.is_some() {
            post.synchronization.forget_baseline();
            if library
                .recoveries
                .get(id)
                .is_some_and(|job| job.is_synchronization() && !job.can_finish(post))
            {
                library.recoveries.remove(id);
            }
        }
    }
}

pub(crate) fn clean(post: &Owned) -> bool {
    publishing::confirmed(post).is_some()
        && post.synchronization.uncertain_revision != Some(post.revision)
        && (post.revision == post.published_revision
            || post
                .synchronization
                .baseline
                .as_ref()
                .is_some_and(|baseline| baseline == &post.draft.fingerprint()))
}

pub fn observe(library: &mut Library, id: &str, incoming: SignedRecord) -> Result<bool> {
    let Some(post) = library.posts.get_mut(id) else {
        return Ok(false);
    };
    if post.published_revision == 0 || post.pending.is_some() {
        return Ok(false);
    }
    let Some(known) = post.record.as_ref() else {
        return Ok(false);
    };
    let baseline = post.synchronization.target.as_ref().unwrap_or(known);
    if incoming.sequence < baseline.sequence
        || incoming.sequence == baseline.sequence && incoming.value == baseline.value
        || publishing::confirmed(post).is_none()
    {
        return Ok(false);
    }
    let key = bep46::parse_magnet(&post.magnet)?;
    let next = incoming.verify(&key)?;
    let _ = TorrentPointer::from_record(&key, next.clone())?;
    select_mutable(Some(&baseline.verify(&key)?), next)?;
    if incoming.sequence == baseline.sequence {
        return Ok(false);
    }
    post.active = false;
    post.error.clear();
    post.synchronization.target = Some(incoming);
    library.recoveries.remove(id);
    schedule(library, id, false, false)?;
    Ok(true)
}

pub(crate) fn schedule(
    library: &mut Library,
    id: &str,
    explicit: bool,
    discard: bool,
) -> Result<()> {
    let post = library.posts.get(id).context("Own post not found")?;
    let Some(record) = post.synchronization.target.clone() else {
        return Ok(());
    };
    if post.pending.is_some() || (!discard && !clean(post)) {
        if explicit {
            bail!("Unpublished local changes");
        }
        return Ok(());
    }
    if !explicit && library.recoveries.contains_key(id) {
        return Ok(());
    }
    let revision = post.revision;
    let operation = publishing::allocate(library)?;
    let job = Job::synchronize(operation, revision, record, explicit, discard);
    library.recoveries.insert(id.into(), job);
    Ok(())
}

pub(crate) fn saved(library: &mut Library, id: &str) -> Result<()> {
    if library
        .recoveries
        .get(id)
        .is_some_and(Job::is_synchronization)
    {
        library.recoveries.remove(id);
    }
    schedule(library, id, false, false)
}

pub(crate) fn request(
    library: &mut Library,
    id: &str,
    revision: u64,
    sequence: &str,
    discard: bool,
) -> Result<()> {
    let post = library.posts.get(id).context("Own post not found")?;
    let target = post
        .synchronization
        .target
        .as_ref()
        .context("No update available")?;
    if post.revision != revision || target.sequence.to_string() != sequence {
        bail!("Post changed; review the update again");
    }
    schedule(library, id, true, discard)
}

pub(crate) fn verify(post: &Owned) -> Result<()> {
    if let Some(record) = &post.synchronization.target {
        let key = bep46::parse_magnet(&post.magnet)?;
        let _ = TorrentPointer::from_record(&key, record.verify(&key)?)?;
        let known = post.record.as_ref().context("Missing publication record")?;
        select_mutable(Some(&known.verify(&key)?), record.verify(&key)?)?;
    }
    Ok(())
}
