use anyhow::{bail, Context, Result};
use feedtorrent_bep::valid_id;
use feedtorrent_posts::publishing::{Draft, Entry};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DraftView {
    pub id: String,
    pub revision: u64,
    pub post: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub profile: bool,
    pub copy_files: bool,
    pub draft: Draft,
    pub phase: String,
    pub error: String,
    pub done: u64,
    pub total: u64,
    pub operation: u64,
    pub result: Option<String>,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Library {
    pub drafts: BTreeMap<String, DraftView>,
}
pub fn check(d: &DraftView, revision: u64) -> Result<()> {
    if d.revision != revision {
        bail!("Draft changed; reload it before continuing");
    }
    if !matches!(d.phase.as_str(), "Draft" | "Created" | "Bound") {
        bail!("Wait for the current operation or cancel it");
    }
    Ok(())
}

// A bound draft can still be deleted. Its content has already moved to
// the post, so binding it again would reuse the identity with an empty body.
pub fn check_binding(d: &DraftView, revision: u64) -> Result<()> {
    check(d, revision)?;
    if !d.post {
        bail!("Use Create torrent for common torrents");
    }
    if d.result.is_some() {
        bail!("Completed drafts cannot be bound again");
    }
    Ok(())
}

pub fn recover(state: &mut Library) -> Result<()> {
    validate(state)?;
    for d in state.drafts.values_mut() {
        if !matches!(d.phase.as_str(), "Draft" | "Created" | "Bound") {
            d.phase = "Draft".into();
            d.error = "Creation interrupted; draft preserved. Retry to prepare files again.".into();
        }
    }
    Ok(())
}
pub fn validate(state: &Library) -> Result<()> {
    if state.drafts.len() > 256 {
        bail!("Backup has too many creation drafts");
    }
    let mut profile = false;
    for (id, d) in &state.drafts {
        if d.profile && (!d.post || std::mem::replace(&mut profile, true)) {
            bail!("Invalid or duplicate profile draft");
        }
        if !valid_id(id)
            || id != &d.id
            || d.revision == 0
            || d.result.as_ref().is_some_and(|id| !valid_id(id))
        {
            bail!("Invalid creation draft identity");
        }
        d.draft.validate()?;
    }
    Ok(())
}
pub fn create(state: &mut Library, entropy: [u8; 20], profile: bool) -> Result<DraftView> {
    if profile {
        if let Some(draft) = state
            .drafts
            .values()
            .find(|d| d.profile && d.result.is_none())
        {
            return Ok(draft.clone());
        }
    }
    state.drafts.retain(|_, d| d.result.is_none());
    if state.drafts.len() >= 256 {
        bail!("There are 256 unfinished drafts");
    }
    let id = feedtorrent_posts::hex(&entropy);
    if state.drafts.contains_key(&id) {
        bail!("Draft identity collision");
    }
    let d = DraftView {
        id: id.clone(),
        revision: 1,
        post: true,
        profile,
        copy_files: true,
        draft: Draft::new(if profile { "Profile" } else { "Untitled" }.into()),
        phase: "Draft".into(),
        error: String::new(),
        done: 0,
        total: 0,
        operation: 0,
        result: None,
    };
    state.drafts.insert(id, d.clone());
    Ok(d)
}
pub fn get<'a>(state: &'a Library, id: &str) -> Result<&'a DraftView> {
    state.drafts.get(id).context("Draft unavailable")
}
pub fn import(state: &mut Library, id: &str, revision: u64, draft: Draft) -> Result<DraftView> {
    draft.validate()?;
    let d = state.drafts.get_mut(id).context("Draft unavailable")?;
    check(d, revision)?;
    if d.result.is_some() {
        bail!("Completed draft");
    }
    d.draft = draft;
    d.revision = d
        .revision
        .checked_add(1)
        .context("Draft revision exhausted")?;
    d.error.clear();
    Ok(d.clone())
}
pub fn save(
    state: &mut Library,
    id: &str,
    revision: u64,
    post: bool,
    copy_files: bool,
    mut draft: Draft,
) -> Result<DraftView> {
    draft.validate()?;
    let d = state.drafts.get_mut(id).context("Draft unavailable")?;
    check(d, revision)?;
    if d.result.is_some() {
        bail!("Completed drafts cannot be changed");
    }
    if d.profile && !post {
        bail!("A profile must be a post");
    }
    for p in &mut draft.pages {
        for e in &mut p.entries {
            if let Entry::Files { copy, .. } = e {
                *copy = copy_files;
            }
        }
    }
    d.draft = draft;
    d.post = post;
    d.copy_files = copy_files;
    d.revision = d
        .revision
        .checked_add(1)
        .context("Draft revision exhausted")?;
    d.error.clear();
    Ok(d.clone())
}
pub fn delete(
    state: &mut Library,
    id: &str,
    revision: u64,
    expected_result: Option<&str>,
) -> Result<()> {
    if let Some(d) = state.drafts.get(id) {
        check(d, revision)?;
        // A backup can restore an unfinished draft with the same ID and revision.
        if expected_result.is_some() && d.result.as_deref() != expected_result {
            bail!("Draft changed; reload it before continuing");
        }
    }
    state.drafts.remove(id);
    Ok(())
}
pub fn preparing(
    state: &mut Library,
    id: &str,
    revision: u64,
    running: usize,
) -> Result<DraftView> {
    if running >= 2 {
        bail!("Two torrents are already being prepared; wait or cancel one");
    }
    let d = state.drafts.get_mut(id).context("Draft unavailable")?;
    check(d, revision)?;
    if d.post {
        bail!("Use Publish for posts");
    }
    if d.result.is_some() {
        bail!("Torrent already created");
    }
    d.operation = d
        .operation
        .checked_add(1)
        .context("Creation operation exhausted")?;
    d.phase = "Preparing".into();
    d.error.clear();
    Ok(d.clone())
}
pub fn complete(
    state: &mut Library,
    id: &str,
    operation: u64,
    outcome: std::result::Result<String, String>,
) -> Result<()> {
    let d = state.drafts.get_mut(id).context("Draft unavailable")?;
    if d.operation != operation {
        bail!("Creation superseded");
    }
    match outcome {
        Ok(hash) => {
            if !valid_id(&hash) {
                bail!("Invalid torrent identity");
            }
            d.phase = "Created".into();
            d.result = Some(hash);
            let title = d
                .draft
                .pages
                .iter()
                .find(|p| p.id == d.draft.root)
                .context("Root unavailable")?
                .title
                .clone();
            d.draft = Draft::new(title);
            d.error.clear();
        }
        Err(error) => {
            d.phase = "Draft".into();
            d.error = error;
        }
    }
    Ok(())
}
pub fn bound(state: &mut Library, id: &str, revision: u64, bound: String) -> Result<()> {
    if !valid_id(&bound) {
        bail!("Invalid post identity");
    }
    let d = state.drafts.get_mut(id).context("Draft unavailable")?;
    check_binding(d, revision)?;
    d.phase = "Bound".into();
    d.result = Some(bound);
    let title = d
        .draft
        .pages
        .iter()
        .find(|p| p.id == d.draft.root)
        .context("Root unavailable")?
        .title
        .clone();
    d.draft = Draft::new(title);
    Ok(())
}
pub fn summary(d: &DraftView) -> Value {
    let title = d
        .draft
        .pages
        .iter()
        .find(|p| p.id == d.draft.root)
        .map(|p| p.title.as_str())
        .unwrap_or("Untitled");
    json!({
        "id": d.id, "revision": d.revision, "post": d.post, "profile": d.profile,
        "copy_files": d.copy_files, "phase": d.phase, "error": d.error,
        "done": d.done, "total": d.total, "operation": d.operation, "result": d.result,
        "draft": {"root": d.draft.root, "pages": [{
            "id": d.draft.root, "title": title, "body": "", "entries": []
        }]}
    })
}
pub fn list(state: &Library) -> Value {
    json!({"drafts":state.drafts.values().map(summary).collect::<Vec<_>>()})
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    List,
    CreateDraft {
        #[serde(default)]
        profile: bool,
    },
    GetDraft {
        id: String,
    },
    SaveDraft {
        id: String,
        revision: u64,
        post: bool,
        copy_files: bool,
        draft: Draft,
    },
    DeleteDraft {
        id: String,
        revision: u64,
        expected_result: Option<String>,
    },
    CreateTorrent {
        id: String,
        revision: u64,
    },
    Cancel {
        id: String,
        operation: u64,
    },
    BindPost {
        id: String,
        revision: u64,
        password: feedtorrent_keys::Password,
        confirmation: feedtorrent_keys::Password,
    },
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CommonFile {
    Source {
        file: feedtorrent_posts::publishing::SourceFile,
    },
    Inline {
        path: Vec<String>,
        data: Vec<u8>,
    },
}
impl CommonFile {
    pub fn path(&self) -> &[String] {
        match self {
            Self::Source { file } => &file.path,
            Self::Inline { path, .. } => path,
        }
    }
    pub fn length(&self) -> u64 {
        match self {
            Self::Source { file } => file.length,
            Self::Inline { data, .. } => data.len() as u64,
        }
    }
}
pub fn common_files(draft: &Draft) -> Result<Vec<CommonFile>> {
    draft.validate()?;
    let mut files = Vec::new();
    for entry in draft.pages.iter().flat_map(|p| &p.entries) {
        match entry {
            Entry::Files {
                files: selected, ..
            } => files.extend(
                selected
                    .iter()
                    .cloned()
                    .map(|file| CommonFile::Source { file }),
            ),
            Entry::Torrent {
                original: Some(file),
                ..
            } => files.push(CommonFile::Source { file: file.clone() }),
            Entry::Torrent {
                name,
                data,
                original: None,
            } => files.push(CommonFile::Inline {
                path: vec![name.clone()],
                data: data.clone(),
            }),
            Entry::StoredTorrent { .. } => bail!("Load torrent metadata before building"),
            Entry::Page { .. } => {}
        }
    }
    if files.is_empty() {
        bail!("Add files before creating a torrent");
    }
    let mut paths = std::collections::BTreeSet::new();
    let mut total = 0u64;
    for file in &files {
        if !paths.insert(file.path()) {
            bail!("Duplicate torrent path: {}", file.path().join("/"));
        }
        total = total
            .checked_add(file.length())
            .context("Total size overflow")?;
    }
    if total == 0 {
        bail!("Torrent has no downloadable bytes");
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completion_cleanup_only_removes_the_result_it_observed() {
        let mut library = Library::default();
        let draft = create(&mut library, [1; 20], false).unwrap();
        let id = draft.id.as_str();
        let revision = draft.revision;
        let result = "23".repeat(20);
        assert!(delete(&mut library, id, revision, Some(&result)).is_err());
        assert_eq!(get(&library, id).unwrap().phase, "Draft");
        bound(&mut library, id, revision, result.clone()).unwrap();
        assert!(delete(&mut library, id, revision, Some(&"45".repeat(20))).is_err());
        assert!(delete(&mut library, id, revision + 1, Some(&result)).is_err());
        delete(&mut library, id, revision, Some(&result)).unwrap();
        assert!(!library.drafts.contains_key(id));
        delete(&mut library, id, revision, Some(&result)).unwrap();
        library.drafts.insert(id.to_owned(), draft.clone());
        delete(&mut library, id, revision, None).unwrap();
        assert!(library.drafts.is_empty());
    }

    #[test]
    fn one_profile_draft_survives_reload_and_cannot_become_a_torrent() {
        let mut library = Library::default();
        let normal = create(&mut library, [1; 20], false).unwrap();
        let profile = create(&mut library, [2; 20], true).unwrap();
        let mut library: Library =
            serde_json::from_slice(&serde_json::to_vec(&library).unwrap()).unwrap();
        validate(&library).unwrap();
        assert_eq!(create(&mut library, [3; 20], true).unwrap().id, profile.id);
        assert_eq!(library.drafts.len(), 2);
        assert!(!get(&library, &normal.id).unwrap().profile);
        assert_eq!(profile.draft.pages[0].title, "Profile");
        assert!(save(
            &mut library,
            &profile.id,
            profile.revision,
            false,
            true,
            profile.draft
        )
        .is_err());
    }
}
