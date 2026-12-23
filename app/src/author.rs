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
use transaction::Transaction;

const VERSION: u32 = 1;
const MAX_METADATA: usize = 256 * 1024 * 1024;
static WRITER: std::sync::Mutex<()> = std::sync::Mutex::new(());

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
    let _guard = WRITER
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
    let mut state = drafts::Library::default();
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
            }
        }
    }
    drafts::validate(&state)?;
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
            assets.draft(&mut post.draft, false)?;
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
                assets.draft(&mut pending.draft, false)?;
            }
        }
        let checkpoint = root.join("recovery.json");
        if let Some(job) = library.recoveries.get_mut(id) {
            for entry in job.entries_mut() {
                assets.entry(entry, true)?;
            }
            let mut snapshot = job.clone();
            let mut pending = BTreeMap::new();
            for (key, value) in &mut snapshot.wanted {
                if let Some(data) = value.take() {
                    assets.prepare()?;
                    pending.insert(key.clone(), assets::put(&assets.folder, &data)?);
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
        .draft(&mut d.draft, false)?;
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
    let _guard = WRITER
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
            let _ = assets::collect(&path, &[]);
            let _ = fs::remove_dir(&path);
            let _ = fs::remove_dir(path.parent().unwrap());
        }
    }
    result
}

pub(crate) fn save_posts(
    dir: &Path,
    previous: &Library,
    library: &mut Library,
    bind: Option<(&str, &str)>,
) -> Result<()> {
    let _guard = WRITER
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
    stage_posts(
        &mut tx,
        dir,
        library,
        Some(previous),
        bind,
        &BTreeMap::new(),
    )?;
    tx.commit()?;
    if let Some((token, _)) = bind {
        let _ = fs::remove_dir(dir.join("posts/drafts").join(token));
    }
    Ok(())
}

pub(crate) fn save_creation(
    dir: &Path,
    old: &drafts::Library,
    state: &mut drafts::Library,
) -> Result<()> {
    let _guard = WRITER
        .lock()
        .map_err(|_| anyhow!("Author storage stopped"))?;
    let mut tx = Transaction::new(dir)?;
    for id in old
        .drafts
        .keys()
        .filter(|id| !state.drafts.contains_key(*id))
    {
        tx.remove(files(dir, id, false).with_file_name("draft.json"))?;
    }
    for (id, d) in &state.drafts {
        if d.phase == "Bound" && d.result.is_some() && valid_id(id) {
            tx.remove(files(dir, id, false).with_file_name("draft.json"))?;
        }
    }
    stage_creation(&mut tx, dir, state, Some(old), &BTreeMap::new())?;
    tx.commit()?;
    for (id, prior) in &old.drafts {
        if state.drafts.get(id).is_some_and(|d| d.draft == prior.draft) {
            continue;
        }
        let folder = files(dir, id, false);
        let keep = state.drafts.get(id).map(|d| &d.draft);
        let _ = assets::collect(&folder, keep.as_slice());
        if keep.is_none() {
            let _ = fs::remove_dir(&folder);
            let _ = fs::remove_dir(folder.parent().unwrap());
        }
    }
    Ok(())
}

pub(crate) fn collect_post(dir: &Path, library: &Library, id: &str) -> Result<()> {
    let _guard = WRITER
        .lock()
        .map_err(|_| anyhow!("Author storage stopped"))?;
    if !valid_id(id) {
        bail!("Invalid author identity");
    }
    let folder = files(dir, id, true);
    if let Some(p) = library.posts.get(id) {
        let mut keep = vec![&p.draft];
        if let Some(op) = &p.pending {
            keep.push(&op.draft);
        }
        assets::collect(&folder, &keep)?;
    } else {
        // Only a committed removal can enqueue this identity for cleanup.
        let root = dir.join("posts").join(id);
        if root.join("post.json").try_exists()? {
            bail!("Unregistered author manifest; files preserved")
        }
        assets::collect(&folder, &[])?;
        let _ = fs::remove_dir(&folder);
        let _ = fs::remove_dir(folder.parent().unwrap());
        let _ = fs::remove_dir(root);
    }
    Ok(())
}
