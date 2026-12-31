use super::*;
use feedtorrent_core::{
    creation::{self as drafts, DraftView},
    publishing::{Library, Owned, PageRef, Pending, Published},
    restoration::Job,
    synchronization,
};
use feedtorrent_posts::{
    hex,
    publishing::{Draft, Entry},
    SignedRecord,
};
use std::collections::BTreeSet;

mod assets;
mod transaction;
use assets::Assets;
pub(crate) use assets::{materialize, recover_files, resolve, torrent};
use std::sync::Mutex;
use transaction::Transaction;

const VERSION: u32 = 1;
const RETIRED: &str = "retired.json";
const MAX_METADATA: usize = 256 * 1024 * 1024;

#[cfg(not(test))]
fn writer(_dir: &Path) -> &'static Mutex<()> {
    static WRITER: Mutex<()> = Mutex::new(());
    &WRITER
}

// The application serves one profile per process. The test binary runs
// several independent profiles at once, each with its own journal.
#[cfg(test)]
fn writer(dir: &Path) -> Arc<Mutex<()>> {
    static PROFILES: Mutex<BTreeMap<PathBuf, Arc<Mutex<()>>>> = Mutex::new(BTreeMap::new());
    PROFILES
        .lock()
        .unwrap()
        .entry(dir.to_owned())
        .or_default()
        .clone()
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Index {
    version: u32,
    vault: Option<feedtorrent_keys::Vault>,
    next_operation: u64,
    posts: Vec<String>,
    local_records: BTreeMap<String, SignedRecord>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Post {
    version: u32,
    id: String,
    magnet: String,
    title: String,
    revision: u64,
    published_revision: u64,
    published_sequence: Option<i64>,
    published: Option<Published>,
    changed_at_us: u64,
    signed_revision: u64,
    pages: BTreeMap<u64, PageRef>,
    record: Option<SignedRecord>,
    history: Vec<String>,
    active: bool,
    state: String,
    error: String,
    pending: Option<Pending>,
    synchronization: synchronization::State,
}

impl From<&Owned> for Post {
    fn from(p: &Owned) -> Self {
        Self {
            version: VERSION,
            id: p.id.clone(),
            magnet: p.magnet.clone(),
            title: p.title.clone(),
            revision: p.revision,
            published_revision: p.published_revision,
            published_sequence: p.published_sequence,
            published: p.published.clone(),
            changed_at_us: p.changed_at_us,
            signed_revision: p.signed_revision,
            pages: p.pages.clone(),
            record: p.record.clone(),
            history: p.history.clone(),
            active: p.active,
            state: p.state.clone(),
            error: p.error.clone(),
            pending: p.pending.clone(),
            synchronization: p.synchronization.clone(),
        }
    }
}

impl Post {
    fn with_draft(self, draft: Draft) -> Owned {
        Owned {
            id: self.id,
            magnet: self.magnet,
            title: self.title,
            draft,
            revision: self.revision,
            published_revision: self.published_revision,
            published_sequence: self.published_sequence,
            published: self.published,
            changed_at_us: self.changed_at_us,
            signed_revision: self.signed_revision,
            pages: self.pages,
            record: self.record,
            history: self.history,
            active: self.active,
            state: self.state,
            error: self.error,
            pending: self.pending,
            synchronization: self.synchronization,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Editable {
    version: u32,
    draft: Draft,
}

#[derive(Serialize, Deserialize)]
struct Unbound {
    version: u32,
    #[serde(flatten)]
    view: DraftView,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Recovery {
    version: u32,
    job: Job,
    pending: BTreeMap<String, String>,
}

fn version(version: u32) -> Result<()> {
    if version != VERSION {
        bail!("Unsupported author format {version}; open with a FeedTorrent version supporting this format")
    }
    Ok(())
}

pub(crate) fn files(dir: &Path, id: &str, owned: bool) -> PathBuf {
    if owned {
        dir.join("posts").join(id).join("draft/files")
    } else {
        dir.join("posts/drafts").join(id).join("files")
    }
}

fn read<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T> {
    let source = creation::source_path(path)?;
    serde_json::from_slice(&publishing::read(&source)?)
        .with_context(|| format!("Cannot decode {}", path.display()))
}

pub(crate) fn recover(dir: &Path) -> Result<()> {
    let writer = writer(dir);
    let _guard = writer
        .lock()
        .map_err(|_| anyhow!("Author storage stopped"))?;
    transaction::recover(dir)
}

pub(crate) fn load(dir: &Path) -> Result<Library> {
    let path = dir.join("author.json");
    if !path.try_exists()? {
        return Ok(Library::default());
    }
    let index: Index = read(&path)?;
    version(index.version)?;
    let mut lib = Library {
        vault: index.vault,
        next_operation: index.next_operation,
        local_records: index.local_records,
        ..Library::default()
    };
    for id in index.posts {
        if !valid_id(&id) || lib.posts.contains_key(&id) {
            bail!("Invalid or duplicate post identity")
        }
        let root = dir.join("posts").join(&id);
        let post: Post = read(&root.join("post.json"))?;
        let editable: Editable = read(&root.join("draft/draft.json"))?;
        version(post.version)?;
        version(editable.version)?;
        lib.posts
            .insert(id.clone(), post.with_draft(editable.draft));
        let recovery = root.join("recovery.json");
        if recovery.try_exists()? {
            let Recovery {
                version: v,
                mut job,
                pending,
            } = read(&recovery)?;
            version(v)?;
            let mut size = 0usize;
            for (hash, digest) in pending {
                let value = job
                    .wanted
                    .get_mut(&hash)
                    .context("Unknown recovery reference")?;
                let bytes = assets::read_pending(&files(dir, &id, true), &hash, &digest)?;
                size = size.saturating_add(bytes.len());
                if size > 32 * 1024 * 1024 {
                    bail!("Recovery metadata exceeds 32 MiB")
                }
                *value = Some(bytes);
            }
            lib.recoveries.insert(id, job);
        }
    }
    publishing::validate(&lib)?;
    Ok(lib)
}

pub(crate) fn load_creation(dir: &Path) -> Result<drafts::Library> {
    Ok(read_creation(dir)?.0)
}

fn read_creation(dir: &Path) -> Result<(drafts::Library, Vec<String>)> {
    let mut state = drafts::Library::default();
    let mut retired = Vec::new();
    let root = dir.join("posts/drafts");
    if root.try_exists()? {
        for entry in fs::read_dir(creation::source_path(&root)?)? {
            let entry = entry?;
            let Some(id) = entry
                .file_name()
                .to_str()
                .filter(|s| valid_id(s))
                .map(str::to_string)
            else {
                continue;
            };
            if !entry.file_type()?.is_dir() {
                bail!("Invalid draft directory")
            }
            let path = entry.path().join("draft.json");
            if path.try_exists()? {
                let draft: Unbound = read(&path)?;
                version(draft.version)?;
                state.drafts.insert(id, draft.view);
            } else if entry.path().join(RETIRED).is_file() {
                retired.push(id);
            }
        }
    }
    drafts::validate(&state)?;
    Ok((state, retired))
}

// Backup readers only load manifests. Retry deferred cleanup at startup
// or after an import, once the new generation has been validated.
pub(crate) fn open_creation(dir: &Path) -> Result<drafts::Library> {
    let writer = writer(dir);
    let _guard = writer
        .lock()
        .map_err(|_| anyhow!("Author storage stopped"))?;
    let (mut state, retired) = read_creation(dir)?;
    drafts::recover(&mut state)?;
    for draft in state.drafts.values().filter(|d| completed(d)) {
        collect_created(dir, draft);
    }
    for id in retired {
        let folder = files(dir, &id, false);
        let marker = folder.with_file_name(RETIRED);
        if read::<String>(&marker).is_ok_and(|token| token == id) {
            if let Err(error) =
                assets::collect(&folder, &[]).and_then(|_| Ok(fs::remove_file(marker)?))
            {
                eprintln!("Retired draft cleanup: {error:#}");
                continue;
            }
            let _ = fs::remove_dir(&folder);
            let _ = fs::remove_dir(folder.parent().unwrap());
        }
    }
    Ok(state)
}

fn stage_posts(
    tx: &mut Transaction<'_>,
    dir: &Path,
    library: &mut Library,
    previous: Option<&Library>,
    bind: Option<(&str, &str)>,
    staged: &BTreeMap<String, PathBuf>,
) -> Result<()> {
    for (id, post) in &mut library.posts {
        if !valid_id(id) || id != &post.id {
            bail!("Invalid author identity")
        }
        let root = dir.join("posts").join(id);
        let token = bind
            .filter(|(_, bound)| bound == id)
            .map(|(token, _)| token);
        let folder = if let Some(token) = token {
            if !valid_id(token) || root.join("post.json").try_exists()? {
                bail!("Post already exists")
            }
            files(dir, token, false)
        } else {
            files(dir, id, true)
        };
        let assets = Assets {
            dir,
            folder,
            staged,
        };
        let old = previous.and_then(|lib| lib.posts.get(id));
        if old.is_none_or(|prior| prior.draft != post.draft) {
            let before = if needs_conversion(&post.draft) && !post.synchronization.is_empty() {
                Some(post.draft.fingerprint())
            } else {
                None
            };
            assets.draft(tx, &mut post.draft)?;
            if let Some(before) = before {
                post.synchronization
                    .rebase(&before, post.draft.fingerprint());
            }
            tx.write(
                root.join("draft/draft.json"),
                &Editable {
                    version: VERSION,
                    draft: post.draft.clone(),
                },
            )?;
        }
        if let Some(pending) = &mut post.pending {
            if old
                .and_then(|p| p.pending.as_ref())
                .is_none_or(|p| p.draft != pending.draft)
                && old.is_none_or(|p| p.draft != pending.draft)
            {
                assets.draft(tx, &mut pending.draft)?;
            }
        }
        let checkpoint = root.join("recovery.json");
        if let Some(job) = library.recoveries.get_mut(id) {
            for entry in job.entries_mut() {
                assets.entry(tx, entry, true)?;
            }
            let mut snapshot = job.clone();
            let mut pending = BTreeMap::new();
            for (key, value) in &mut snapshot.wanted {
                if let Some(data) = value.take() {
                    assets.prepare()?;
                    pending.insert(key.clone(), assets::put(tx, &assets.folder, &data)?);
                }
            }
            tx.write(
                checkpoint,
                &Recovery {
                    version: VERSION,
                    job: snapshot,
                    pending,
                },
            )?;
        } else {
            tx.remove(checkpoint)?;
        }
        if let Some(token) = token {
            tx.bind(token, id)?;
        }
        tx.write(root.join("post.json"), &Post::from(&*post))?;
    }
    publishing::validate(library)?;
    tx.write(
        dir.join("author.json"),
        &Index {
            version: VERSION,
            vault: library.vault.clone(),
            next_operation: library.next_operation,
            posts: library.posts.keys().cloned().collect(),
            local_records: library.local_records.clone(),
        },
    )
}

fn needs_conversion(draft: &Draft) -> bool {
    draft
        .pages
        .iter()
        .flat_map(|p| &p.entries)
        .any(|e| match e {
            Entry::Torrent { .. } => true,
            Entry::Files { files, .. } => files.iter().any(|f| Path::new(&f.source).is_absolute()),
            _ => false,
        })
}

fn stage_creation(
    tx: &mut Transaction<'_>,
    dir: &Path,
    state: &mut drafts::Library,
    previous: Option<&drafts::Library>,
    staged: &BTreeMap<String, PathBuf>,
) -> Result<()> {
    for (id, d) in &mut state.drafts {
        if !valid_id(id) || &d.id != id {
            bail!("Invalid draft identity")
        }
        if (d.phase == "Bound" && d.result.is_some())
            || previous.and_then(|s| s.drafts.get(id)) == Some(d)
        {
            continue;
        }
        let folder = files(dir, id, false);
        Assets {
            dir,
            folder: folder.clone(),
            staged,
        }
        .draft(tx, &mut d.draft)?;
        tx.write(
            folder.with_file_name("draft.json"),
            &Unbound {
                version: VERSION,
                view: d.clone(),
            },
        )?;
    }
    drafts::validate(state)
}

pub(crate) fn install(
    dir: &Path,
    library: &mut Library,
    state: &mut drafts::Library,
    staged: &BTreeMap<String, PathBuf>,
) -> Result<()> {
    let writer = writer(dir);
    let _guard = writer
        .lock()
        .map_err(|_| anyhow!("Author storage stopped"))?;
    let mut tx = Transaction::new(dir)?;
    let mut created = Vec::new();
    for (id, owned) in library
        .posts
        .keys()
        .map(|id| (id, true))
        .chain(state.drafts.keys().map(|id| (id, false)))
    {
        if !valid_id(id) {
            bail!("Invalid author identity")
        }
        let path = files(dir, id, owned);
        if !path.try_exists()? {
            created.push(path);
        }
    }
    let result = (|| -> Result<()> {
        stage_creation(&mut tx, dir, state, None, staged)?;
        stage_posts(&mut tx, dir, library, None, None, staged)?;
        tx.commit()
    })();
    if result.is_err() && transaction::recover(dir).is_ok() {
        for path in created {
            let _ = fs::remove_dir(&path);
            let _ = fs::remove_dir(path.parent().unwrap());
        }
    }
    result
}

// Repeating a binding after restore discards the restored draft. Make
// sure its installed counterpart is still readable before consuming it.
fn check_installed_draft(dir: &Path, id: &str, draft: &Draft) -> Result<()> {
    let folder = files(dir, id, true);
    let installed: Editable = read(&folder.with_file_name("draft.json"))?;
    version(installed.version)?;
    if installed.draft != *draft {
        bail!("The installed draft changed; both drafts were preserved")
    }
    // Drop each torrent's bytes before opening the next one.
    for mut entry in installed.draft.pages.into_iter().flat_map(|p| p.entries) {
        assets::materialize_entry(&folder, &mut entry)?;
    }
    Ok(())
}

pub(crate) fn save_posts(
    dir: &Path,
    previous: &Library,
    library: &mut Library,
    bind: Option<(&str, &str)>,
) -> Result<()> {
    let writer = writer(dir);
    let _guard = writer
        .lock()
        .map_err(|_| anyhow!("Author storage stopped"))?;
    let mut tx = Transaction::new(dir)?;
    for id in previous
        .posts
        .keys()
        .filter(|id| !library.posts.contains_key(*id))
    {
        let root = dir.join("posts").join(id);
        for name in ["draft/draft.json", "post.json", "recovery.json"] {
            tx.remove(root.join(name))?;
        }
    }
    // A replay can find the same post already installed. Consume the
    // unbound draft in this commit without moving files over that post.
    let replay = bind.filter(|(_, id)| previous.posts.contains_key(*id));
    if let Some((token, id)) = replay {
        check_installed_draft(dir, id, &previous.posts[id].draft)?;
        let folder = files(dir, token, false);
        tx.remove(folder.with_file_name("draft.json"))?;
        assets::unused(&folder, &[], |file| tx.remove(file))?;
    }
    stage_posts(
        &mut tx,
        dir,
        library,
        Some(previous),
        bind.filter(|_| replay.is_none()),
        &BTreeMap::new(),
    )?;
    tx.commit()?;
    if let Some((token, _)) = bind {
        if replay.is_some() {
            let _ = fs::remove_dir(files(dir, token, false));
        }
        let _ = fs::remove_dir(dir.join("posts/drafts").join(token));
    }
    Ok(())
}

fn completed(draft: &DraftView) -> bool {
    draft.phase == "Created" && draft.result.is_some() && !draft.post
}

// An adopted torrent already owns its payload. The completed manifest
// must survive a cleanup error and lets startup retry just these copies.
fn collect_created(dir: &Path, draft: &DraftView) -> bool {
    if let Err(error) = assets::collect(&files(dir, &draft.id, false), &[&draft.draft]) {
        eprintln!("Retrying completed draft cleanup on restart: {error:#}");
        return false;
    }
    true
}

pub(crate) fn save_creation(
    dir: &Path,
    old: &drafts::Library,
    state: &mut drafts::Library,
) -> Result<()> {
    let writer = writer(dir);
    let _guard = writer
        .lock()
        .map_err(|_| anyhow!("Author storage stopped"))?;
    let mut tx = Transaction::new(dir)?;
    stage_creation(&mut tx, dir, state, Some(old), &BTreeMap::new())?;
    let mut created = Vec::new();
    let creating = state.drafts.keys().any(|id| !old.drafts.contains_key(id));
    for (id, prior) in &old.drafts {
        let next = state.drafts.get(id);
        if let Some(draft) = next.filter(|d| completed(d) && d.result != prior.result) {
            created.push(draft);
            continue;
        }
        let keep = next.map(|d| &d.draft);
        if keep == Some(&prior.draft) {
            continue;
        }
        let folder = files(dir, id, false);
        if keep.is_none() {
            tx.remove(folder.with_file_name("draft.json"))?;
            // Creating a draft discards previous results. Retire a blocked
            // copy without coupling this new draft to the previous upload.
            if creating && completed(prior) {
                if !collect_created(dir, prior) {
                    let marker = folder.with_file_name(RETIRED);
                    if marker.try_exists()? {
                        bail!("Retired draft marker already exists");
                    }
                    tx.write(marker, id)?;
                }
                continue;
            }
        }
        // Unbound drafts have no background collector. Move obsolete
        // managed files into the same undo journal as their manifest.
        assets::unused(&folder, keep.as_slice(), |file| tx.remove(file))?;
    }
    tx.commit()?;
    for draft in created {
        collect_created(dir, draft);
    }
    for id in old
        .drafts
        .keys()
        .filter(|id| !state.drafts.contains_key(*id))
    {
        let folder = files(dir, id, false);
        let _ = fs::remove_dir(&folder);
        let _ = fs::remove_dir(folder.parent().unwrap());
    }
    Ok(())
}

pub(crate) fn collect_post(dir: &Path, post: &Owned) -> Result<()> {
    let writer = writer(dir);
    let _guard = writer
        .lock()
        .map_err(|_| anyhow!("Author storage stopped"))?;
    if !valid_id(&post.id) {
        bail!("Invalid author identity");
    }
    let mut keep = vec![&post.draft];
    if let Some(op) = &post.pending {
        keep.push(&op.draft);
    }
    assets::collect(&files(dir, &post.id, true), &keep)
}

// Only the durable, detached deletion job owns a removed post's files.
pub(crate) fn collect_removed_post(dir: &Path, id: &str) -> Result<()> {
    let writer = writer(dir);
    let _guard = writer
        .lock()
        .map_err(|_| anyhow!("Author storage stopped"))?;
    if !valid_id(id) {
        bail!("Invalid author identity");
    }
    let root = dir.join("posts").join(id);
    if !root.try_exists()? {
        return Ok(());
    }
    // A restore can commit before the publisher sends its new view.
    for name in ["post.json", "draft/draft.json", "recovery.json"] {
        if root.join(name).try_exists()? {
            bail!("Unregistered author manifest; files preserved")
        }
    }
    let folder = files(dir, id, true);
    assets::collect(&folder, &[])?;
    let _ = fs::remove_dir(&folder);
    let _ = fs::remove_dir(folder.parent().unwrap());
    let _ = fs::remove_dir(root);
    Ok(())
}

#[test]
fn separate_profiles_in_one_test_process_have_independent_journals() {
    let a = Path::new("author-profile-a");
    let b = Path::new("author-profile-b");
    let first = writer(a);
    let _guard = first.lock().unwrap();
    assert!(writer(a).try_lock().is_err());
    assert!(writer(b).try_lock().is_ok());
}
