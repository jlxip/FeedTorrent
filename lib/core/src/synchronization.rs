use crate::{
    publishing::{self, Library, Owned},
    restoration::Job,
};
use anyhow::{bail, Context, Result};
use feedtorrent_bep::{
    bep44::{select_mutable, ValidationError},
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
    // A canceled first signature can reappear with a higher sequence.
    // It constrains the next signature, but supplies no published draft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) before_ack: Option<SignedRecord>,
    #[serde(default)]
    pub(crate) target: Option<SignedRecord>,
    // A verified update need not point to a readable catalog. Keep it
    // separate from the revision that can be downloaded and adopted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) unreadable: Option<SignedRecord>,
    // Neither branch of an unadopted fork is a synchronization target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) disputed: Option<[SignedRecord; 2]>,
    #[serde(default)]
    pub(crate) adopted_from: Option<u64>,
    // A resumed legacy edit has a verified draft, but no evidence yet
    // that the reader has seen its signature independently.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) awaiting_observation: bool,
    #[serde(default)]
    pub(crate) externally_adopted: bool,
}

impl State {
    /// Only a differing, known baseline can require a storage migration.
    pub fn needs_rebase(&self, draft: &feedtorrent_posts::publishing::Draft) -> bool {
        self.baseline
            .as_ref()
            .is_some_and(|baseline| baseline != &draft.fingerprint())
    }

    pub fn rebase(&mut self, before: &str, after: String) {
        if self.baseline.as_deref() == Some(before) {
            self.baseline = Some(after);
        }
    }

    pub fn forget_baseline(&mut self) {
        self.baseline = None;
    }

    pub(crate) fn blocked_through(&self) -> Option<i64> {
        self.unreadable
            .as_ref()
            .map(|r| r.sequence)
            .or_else(|| self.disputed.as_ref().map(|[a, _]| a.sequence))
    }

    pub(crate) fn unconfirmed_through(&self) -> Option<i64> {
        self.blocked_through()
            .max(self.before_ack.as_ref().map(|r| r.sequence))
    }

    pub fn is_empty(&self) -> bool {
        self.baseline.is_none()
            && self.uncertain_revision.is_none()
            && self.before_ack.is_none()
            && self.target.is_none()
            && self.unreadable.is_none()
            && self.disputed.is_none()
            && self.adopted_from.is_none()
            && !self.awaiting_observation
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
    if post.synchronization.awaiting_observation {
        return post.synchronization.target.is_some() && post.revision == post.signed_revision;
    }
    publishing::confirmed(post).is_some() && matches_published_draft(post)
}

// The caller has already established that a publication was acknowledged.
pub(crate) fn matches_published_draft(post: &Owned) -> bool {
    post.synchronization.uncertain_revision != Some(post.revision)
        && (post.revision == post.published_revision
            || post
                .synchronization
                .baseline
                .as_ref()
                .is_some_and(|baseline| baseline == &post.draft.fingerprint()))
}

// A verified but unusable update belongs to this post. Keep its published
// edition readable and prevent automatic renewal of the stale signature.
fn pause_publication(post: &mut Owned, error: String) -> bool {
    if !post.active && post.error == error {
        return false;
    }
    post.active = false;
    post.state = "Error".into();
    post.error = error;
    true
}

pub(crate) fn unsupported(post: &mut Owned, incoming: SignedRecord, error: impl std::fmt::Display) {
    post.synchronization.disputed = None;
    post.synchronization.unreadable = Some(incoming);
    pause_publication(post, format!("Unsupported post update: {error}"));
}

// An interrupted lookup can still show that the identity is occupied.
// Only an active first publication can be stopped by a different catalog.
pub(crate) fn relevant_to_first(
    known: Option<&SignedRecord>,
    through: Option<i64>,
    pending: bool,
    incoming: &SignedRecord,
) -> bool {
    let Some(known) = known else {
        return pending;
    };
    let floor = known.sequence.max(through.unwrap_or(known.sequence));
    if incoming.value == known.value {
        incoming.sequence > floor
    } else {
        pending && incoming.sequence >= floor
    }
}

pub(crate) fn conflicts(a: &SignedRecord, b: &SignedRecord) -> bool {
    a.sequence == b.sequence && a.value != b.value
}

// Neither of two verified, conflicting updates can be a download target.
// A keys-only restore can still recover the original backed-up catalog.
fn dispute(library: &mut Library, id: &str, pair: [SignedRecord; 2]) -> Result<bool> {
    let restoring = library
        .recoveries
        .get(id)
        .is_some_and(|job| !job.is_synchronization());
    let fallback = if restoring {
        let record = library.posts[id]
            .record
            .clone()
            .context("Missing recovery reference")?;
        Some((publishing::allocate(library)?, record))
    } else {
        None
    };
    let post = library.posts.get_mut(id).unwrap();
    post.pending = None;
    post.synchronization.target = None;
    // A lower fork withdraws the download, but cannot lower the signing floor.
    if post
        .synchronization
        .unreadable
        .as_ref()
        .is_none_or(|r| r.sequence <= pair[0].sequence)
    {
        post.synchronization.unreadable = None;
        post.synchronization.disputed = Some(pair);
        pause_publication(post, ValidationError::Conflict.to_string());
    }
    if let Some((operation, record)) = fallback {
        let job = library.recoveries.get_mut(id).unwrap();
        job.select_catalog(record, None);
        job.restart(operation, post);
    } else {
        library.recoveries.remove(id);
    }
    Ok(true)
}

pub fn observe(library: &mut Library, id: &str, incoming: SignedRecord) -> Result<bool> {
    let Some(post) = library.posts.get_mut(id) else {
        return Ok(false);
    };
    // Before the first catalog is materialized the recovery holds the
    // newest lookup. The empty draft is not an edit to synchronize.
    let restoring = post.pages.is_empty()
        && library
            .recoveries
            .get(id)
            .is_some_and(|job| !job.is_synchronization());
    let awaiting = post.synchronization.awaiting_observation;
    let local = post.record.as_ref();
    if !restoring && post.published_revision == 0 && !awaiting {
        if !relevant_to_first(
            local,
            post.synchronization.unconfirmed_through(),
            post.pending.is_some(),
            &incoming,
        ) {
            return Ok(false);
        }
        let key = bep46::parse_magnet(&post.magnet)?;
        incoming.verify(&key)?;
        if local.is_none_or(|known| known.value != incoming.value) {
            post.pending = None;
            pause_publication(post, publishing::occupied(&key).into());
            return Ok(true);
        }
        // A later signature for this catalog supersedes the recovery error.
        // It sets the next sequence without acknowledging the restored draft.
        let blocked = post.synchronization.blocked_through().is_some();
        post.synchronization.unreadable = None;
        post.synchronization.disputed = None;
        post.synchronization.before_ack = Some(incoming);
        if post.pending.take().is_some() || post.active || blocked {
            pause_publication(
                post,
                "A later signed revision was found. Publish the draft again.".into(),
            );
        }
        return Ok(true);
    }
    let Some(known) = local else {
        return Ok(false);
    };
    let competing = [
        post.synchronization.unreadable.as_ref(),
        post.fallback_catalog(library.recoveries.get(id)),
    ]
    .into_iter()
    .flatten()
    .find(|r| conflicts(r, &incoming));
    if let Some(first) = competing.cloned() {
        incoming.verify(&bep46::parse_magnet(&post.magnet)?)?;
        return dispute(library, id, [first, incoming]);
    }
    if post
        .synchronization
        .blocked_through()
        .is_some_and(|seq| incoming.sequence <= seq)
    {
        return Ok(false);
    }
    if restoring {
        return observe_restoration(library, id, incoming);
    }
    let baseline = post.synchronization.target.as_ref().unwrap_or(known);
    if incoming.sequence < baseline.sequence
        || !awaiting
            && post.synchronization.target.is_none()
            && post.published_sequence.is_none()
            && publishing::confirmed(post).is_none()
    {
        return Ok(false);
    }
    if incoming.sequence == baseline.sequence && incoming.value == baseline.value {
        if !awaiting || post.synchronization.target.is_some() || post.pending.is_some() {
            return Ok(false);
        }
        let key = bep46::parse_magnet(&post.magnet)?;
        TorrentPointer::from_record(&key, incoming.verify(&key)?)?;
        post.published_sequence = Some(incoming.sequence);
        post.published_revision = post.signed_revision;
        post.synchronization.externally_adopted = true;
        post.synchronization.awaiting_observation = false;
        return Ok(true);
    }
    let key = bep46::parse_magnet(&post.magnet)?;
    // A verified update also supersedes a publication in progress. Never
    // release that operation or its snapshot on an unverified observation.
    let verified = select_mutable(Some(&baseline.verify(&key)?), incoming.verify(&key)?);
    let next = match verified {
        Err(ValidationError::Conflict) => {
            let first = baseline.clone();
            return dispute(library, id, [first, incoming]);
        }
        next => next?,
    };
    post.synchronization.disputed = None;
    if post.pending.take().is_some() {
        // Legacy recovery treats "Published" with no sequence as an ACK
        // for the local record. This lookup superseded the job instead.
        post.state = if post.published_sequence.is_some() {
            "Published"
        } else {
            "Canceled"
        }
        .into();
    }
    if let Err(error) = bep46::decode_payload(next.value()) {
        unsupported(post, incoming, error);
        return Ok(true);
    }
    post.active = false;
    post.error.clear();
    post.synchronization.unreadable = None;
    post.synchronization.target = Some(incoming);
    library.recoveries.remove(id);
    schedule(library, id, false, false)?;
    Ok(true)
}

fn observe_restoration(library: &mut Library, id: &str, incoming: SignedRecord) -> Result<bool> {
    let post = &library.posts[id];
    let job = &library.recoveries[id];
    if !job.reference(post).needs_observation(&incoming) {
        return Ok(false);
    }
    let key = bep46::parse_magnet(&post.magnet)?;
    let selected = match select_mutable(Some(&job.record.verify(&key)?), incoming.verify(&key)?) {
        Err(ValidationError::Conflict) => {
            let first = job.record.clone();
            return dispute(library, id, [first, incoming]);
        }
        result => result?,
    };
    let operation = publishing::allocate(library)?;
    let job = library.recoveries.get_mut(id).unwrap();
    let post = library.posts.get_mut(id).unwrap();
    match bep46::decode_payload(selected.value()) {
        Err(error) => unsupported(post, incoming, error),
        Ok(_) => {
            post.synchronization.disputed = None;
            post.synchronization.unreadable = None;
            post.error.clear();
            post.state = "Restored; publishing disabled".into();
            job.select_catalog(incoming, Some(true));
        }
    }
    // Invalidate workers holding the old reference, including their
    // completions and retry timers.
    job.restart(operation, post);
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

/// Recheck an observed edition without replacing a recovery already in progress.
pub fn resume(library: &mut Library, id: &str) -> Result<()> {
    schedule(library, id, false, false)
}

pub(crate) fn saved(library: &mut Library, id: &str) -> Result<()> {
    if library
        .recoveries
        .get(id)
        .is_some_and(Job::is_synchronization)
    {
        library.recoveries.remove(id);
    }
    resume(library, id)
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
    if let Some(record) = &post.synchronization.before_ack {
        let known = post
            .record
            .as_ref()
            .context("Missing first publication record")?;
        record.verify(&bep46::parse_magnet(&post.magnet)?)?;
        if post.published_revision != 0
            || post.synchronization.awaiting_observation
            || record.sequence <= known.sequence
            || record.value != known.value
            || post.synchronization.target.is_some()
        {
            bail!("Invalid sequence before first acknowledgement");
        }
    }
    if post.synchronization.awaiting_observation
        && (post.published_revision != 0
            || post.signed_revision == 0
            || post.record.is_none()
            || post.pages.is_empty())
    {
        bail!("Invalid unconfirmed editor recovery");
    }
    if let Some([a, b]) = &post.synchronization.disputed {
        let key = bep46::parse_magnet(&post.magnet)?;
        let known = post.record.as_ref().context("Missing publication record")?;
        if post.synchronization.target.is_some()
            || post.synchronization.unreadable.is_some()
            || a.sequence < known.sequence
            || !matches!(
                select_mutable(Some(&a.verify(&key)?), b.verify(&key)?),
                Err(ValidationError::Conflict)
            )
        {
            bail!("Invalid post conflict evidence");
        }
    }
    if let Some(record) = &post.synchronization.unreadable {
        let key = bep46::parse_magnet(&post.magnet)?;
        let known = post
            .synchronization
            .target
            .as_ref()
            .or(post.record.as_ref())
            .context("Missing publication record")?;
        if record.sequence <= known.sequence
            || bep46::decode_payload(record.verify(&key)?.value()).is_ok()
        {
            bail!("Invalid unsupported post update");
        }
    }
    if let Some(record) = &post.synchronization.target {
        let key = bep46::parse_magnet(&post.magnet)?;
        let _ = TorrentPointer::from_record(&key, record.verify(&key)?)?;
        let known = post.record.as_ref().context("Missing publication record")?;
        select_mutable(Some(&known.verify(&key)?), record.verify(&key)?)?;
    }
    Ok(())
}
