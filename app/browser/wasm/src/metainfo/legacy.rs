//! Older recoveries fingerprinted the final catalog before its inline
//! torrents became OPFS references. Accept only the exact old fingerprint.
use super::*;
use feedtorrent_core::publishing::Owned;
use std::collections::BTreeSet;

// Process one post at a time before recovery decides which updates to start.
// Only unresolved baselines may need another comparison during editing.
pub(crate) struct Load {
    pub state: State,
    remaining: Vec<String>,
    pub unresolved: BTreeSet<String>,
}
impl Load {
    pub fn new(state: State) -> Self {
        let mut remaining = Vec::new();
        let mut unresolved = BTreeSet::new();
        for post in state.library.posts.values() {
            if post.synchronization.is_empty() || post.published.is_none() {
                continue;
            }
            if restored(post, &post.draft) {
                remaining.push(post.id.clone());
            } else if post.revision != post.published_revision {
                // Undo may bring back the last attachment after a restart.
                unresolved.insert(post.id.clone());
            }
        }
        Self {
            state,
            remaining,
            unresolved,
        }
    }
    pub fn advance(&mut self, mut ready: bool) -> Option<Value> {
        while let Some(id) = self.remaining.last() {
            let post = self.state.library.posts.get_mut(id)?;
            if post.synchronization.needs_rebase(&post.draft) {
                if !ready {
                    if let Some(request) = request(post, None, Vec::new()) {
                        return Some(request);
                    }
                    self.unresolved.insert(id.clone());
                } else if !repair(post, None) {
                    self.unresolved.insert(id.clone());
                }
            }
            self.remaining.pop();
            ready = false;
        }
        None
    }
}

// restore_job takes the first outstanding hash, adding children only as
// their parents arrive. All earlier catalogs were already stored by finish.
fn last_catalog<'a>(post: &'a Owned, draft: &Draft) -> Option<&'a str> {
    // A canceled attempt may already have replaced the last signed pages.
    let confirmed = &post.published.as_ref()?.pages;
    let pages: BTreeMap<_, _> = draft.pages.iter().map(|p| (p.id, p)).collect();
    let mut pending = BTreeMap::from([(confirmed.get(&draft.root)?.hash.as_str(), draft.root)]);
    let mut seen = BTreeSet::new();
    let mut last = None;
    while let Some((hash, id)) = pending.pop_first() {
        last = Some(hash);
        seen.insert(hash);
        for entry in &pages.get(&id)?.entries {
            if let Entry::Page { page } = entry {
                let child = confirmed.get(page)?.hash.as_str();
                if !seen.contains(child) {
                    pending.insert(child, *page);
                }
            }
        }
    }
    last
}

fn restored(post: &Owned, draft: &Draft) -> bool {
    let owner = format!("sources/restored-{}-", post.id);
    draft
        .pages
        .iter()
        .flat_map(|p| &p.entries)
        .any(|entry| match entry {
            Entry::StoredTorrent { data, .. } => data.source.starts_with(&owner),
            _ => false,
        })
}

fn prefix(post: &Owned, draft: &Draft) -> Option<String> {
    if !restored(post, draft) {
        return None;
    }
    Some(format!(
        "sources/restored-{}-{}-",
        post.id,
        last_catalog(post, draft)?
    ))
}

fn legacy(data: &StoredMetainfo, prefix: &str) -> bool {
    data.source
        .strip_prefix(prefix)
        .is_some_and(|index| index.parse::<usize>().is_ok())
}

// Required imports must be decoded first. A missing optional file from an
// older edition must not mask an import error or a different readable file.
pub(crate) fn request(
    post: &Owned,
    edit: Option<&Draft>,
    mut sources: Vec<Value>,
) -> Option<Value> {
    for draft in std::iter::once(&post.draft).chain(edit.filter(|d| *d != &post.draft)) {
        let Some(prefix) = prefix(post, draft) else {
            continue;
        };
        for entry in draft.pages.iter().flat_map(|p| &p.entries) {
            if let Entry::StoredTorrent { data, .. } = entry {
                if legacy(data, &prefix) {
                    sources
                        .push(json!({"source":data.source,"length":data.length,"optional":true}));
                }
            }
        }
    }
    (!sources.is_empty()).then(|| json!({"read_sources":sources}))
}

pub(crate) fn repair(post: &mut Owned, edit: Option<&Draft>) -> bool {
    // An attachment can return while the editor adds a page or imports
    // another file. The old and submitted drafts may have different trees.
    for draft in std::iter::once(&post.draft).chain(edit.filter(|d| *d != &post.draft)) {
        if !post.synchronization.needs_rebase(draft) {
            return true;
        }
        if let Some(before) = original_fingerprint(post, draft) {
            post.synchronization.rebase(&before, draft.fingerprint());
            if !post.synchronization.needs_rebase(draft) {
                return true;
            }
        }
    }
    false
}

fn original_fingerprint(post: &Owned, draft: &Draft) -> Option<String> {
    let prefix = prefix(post, draft)?;
    let mut old = draft.clone();
    let mut converted = false;
    for entry in old.pages.iter_mut().flat_map(|page| &mut page.entries) {
        if let Entry::StoredTorrent {
            name,
            data,
            original,
        } = entry
        {
            if legacy(data, &prefix) {
                // An unavailable or changed source cannot prove equivalence.
                let bytes = read(data).ok()?;
                *entry = Entry::Torrent {
                    name: std::mem::take(name),
                    data: bytes,
                    original: original.take(),
                };
                converted = true;
            }
        }
    }
    converted.then(|| old.fingerprint())
}
