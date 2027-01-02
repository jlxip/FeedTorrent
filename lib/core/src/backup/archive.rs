use super::*;
use crate::{
    publishing::{Owned, PageRef, Published},
    synchronization,
};
use anyhow::Context;
use feedtorrent_keys::Vault;
use feedtorrent_posts::SignedRecord;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Cursor, Read, Seek, SeekFrom, Write},
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

const VERSION: u32 = 4;
pub const MANIFEST: &str = "manifest.json";
pub const MAX_KEYS: u64 = 32 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Keys,
    Author,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    version: u32,
    kind: Kind,
    vault: Option<Vault>,
    posts: Vec<Reference>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    drafts: Vec<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Reference {
    id: String,
    magnet: String,
    title: String,
    revision: u64,
    changed_at_us: u64,
    signed_revision: u64,
    record: Option<SignedRecord>,
    published_revision: u64,
    published_sequence: Option<i64>,
}

impl Reference {
    fn export(post: &Owned) -> Self {
        Self {
            id: post.id.clone(),
            magnet: post.magnet.clone(),
            title: post.title.clone(),
            revision: post.revision,
            changed_at_us: post.changed_at_us,
            signed_revision: post.signed_revision,
            record: post.record.clone(),
            published_revision: post.published_revision,
            published_sequence: post.published_sequence,
        }
    }

    fn import(self) -> Owned {
        Owned {
            synchronization: Default::default(),
            id: self.id,
            magnet: self.magnet,
            draft: Draft::new(self.title.clone()),
            title: self.title,
            revision: self.revision,
            changed_at_us: self.changed_at_us,
            signed_revision: self.signed_revision,
            record: self.record,
            published_revision: self.published_revision,
            published_sequence: self.published_sequence,
            published: None,
            pages: BTreeMap::new(),
            history: vec![],
            pending: None,
            active: false,
            state: "Restored; publishing disabled".into(),
            error: String::new(),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuthorPost {
    pub draft: Draft,
    pages: BTreeMap<u64, PageRef>,
    published: Option<Published>,
    history: Vec<String>,
    baseline: Option<String>,
    uncertain_revision: Option<u64>,
    target: Option<SignedRecord>,
    externally_adopted: bool,
}

impl AuthorPost {
    pub fn export(post: &Owned, draft: Draft) -> Self {
        let mut sync = post.synchronization.clone();
        sync.rebase(&post.draft.fingerprint(), draft.fingerprint());
        Self {
            draft,
            pages: post.pages.clone(),
            published: post.published.clone(),
            history: post.history.clone(),
            baseline: sync.baseline,
            uncertain_revision: sync.uncertain_revision,
            // The strict v4 author format carries a recoverable catalog target.
            // Unsupported network observations stay in the local profile.
            target: sync.target,
            externally_adopted: sync.externally_adopted,
        }
    }

    pub fn apply(self, post: &mut Owned) {
        post.draft = self.draft;
        post.pages = self.pages;
        post.published = self.published;
        post.history = self.history;
        post.synchronization = synchronization::State {
            baseline: self.baseline,
            uncertain_revision: self.uncertain_revision,
            target: self.target,
            externally_adopted: self.externally_adopted,
            ..Default::default()
        };
    }
}

pub fn write_header<W: Write + Seek>(
    zip: &mut ZipWriter<W>,
    lib: &Library,
    drafts: Option<Vec<String>>,
) -> Result<()> {
    publishing::validate(lib)?;
    if drafts.is_none() && lib.vault.is_none() {
        bail!("No publishing key to export");
    }
    let mut posts = Vec::with_capacity(lib.posts.len());
    for post in lib.posts.values() {
        let mut reference = Reference::export(post);
        if reference.published_sequence.is_none() && post.state == "Published" {
            let mut legacy = post.clone();
            publishing::recover_published_sequence(&mut legacy)?;
            reference.published_sequence = legacy.published_sequence;
        }
        posts.push(reference);
    }
    let header = Header {
        version: VERSION,
        kind: if drafts.is_some() {
            Kind::Author
        } else {
            Kind::Keys
        },
        vault: lib.vault.clone(),
        posts,
        drafts: drafts.unwrap_or_default(),
    };
    let bytes = serde_json::to_vec(&header)?;
    if bytes.len() as u64 > MAX_KEYS {
        bail!("Backup header exceeds 32 MiB");
    }
    zip.start_file(
        MANIFEST,
        SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .unix_permissions(0o600),
    )?;
    zip.write_all(&bytes)?;
    Ok(())
}

pub fn decode_header(bytes: &[u8]) -> Result<(Library, Option<Vec<String>>)> {
    #[derive(Deserialize)]
    struct Version {
        version: u32,
    }
    let version = serde_json::from_slice::<Version>(bytes)?.version;
    if version != VERSION {
        bail!("Unsupported backup version {version}; this client reads ZIP version {VERSION}");
    }
    let header: Header = serde_json::from_slice(bytes)?;
    let drafts = match header.kind {
        Kind::Keys => {
            if header.vault.is_none() || !header.drafts.is_empty() {
                bail!("Invalid keys-only backup");
            }
            None
        }
        Kind::Author => {
            let mut seen = BTreeSet::new();
            if header.drafts.len() > 256
                || header
                    .drafts
                    .iter()
                    .any(|id| !crate::valid_id(id) || !seen.insert(id))
            {
                bail!("Invalid or duplicate backup draft identifier");
            }
            Some(header.drafts)
        }
    };
    let mut library = Library {
        vault: header.vault,
        ..Library::default()
    };
    for reference in header.posts {
        if library
            .posts
            .insert(reference.id.clone(), reference.import())
            .is_some()
        {
            bail!("Duplicate backup post identifier");
        }
    }
    publishing::validate(&library)?;
    Ok((library, drafts))
}

// Bound the central directory before the ZIP reader reserves memory. Its
// name index collapses duplicates, so also compare the original entry count.
fn entry_count(input: &mut (impl Read + Seek)) -> Result<u64> {
    let mut tail = [0; 42];
    input.seek(SeekFrom::End(-42))?;
    input.read_exact(&mut tail)?;
    if &tail[20..24] != b"PK\x05\x06" || tail[40..] != [0, 0] {
        bail!("Invalid or incomplete ZIP backup");
    }
    if &tail[..4] == b"PK\x06\x07" {
        let offset = u64::from_le_bytes(tail[8..16].try_into().unwrap());
        input.seek(SeekFrom::Start(offset))?;
        let mut footer = [0; 40];
        input.read_exact(&mut footer)?;
        if &footer[..4] != b"PK\x06\x06" {
            bail!("Invalid ZIP64 backup");
        }
        Ok(u64::from_le_bytes(footer[32..40].try_into().unwrap()))
    } else {
        Ok(u16::from_le_bytes([tail[30], tail[31]]).into())
    }
}

pub fn checked_zip<R: Read + Seek>(mut input: R, max_entries: usize) -> Result<ZipArchive<R>> {
    let count = entry_count(&mut input).context("Invalid ZIP backup")?;
    if count == 0 || count > max_entries as u64 {
        bail!("Unexpected entry count in ZIP backup");
    }
    let mut zip = ZipArchive::new(input).context("Invalid ZIP backup")?;
    if zip.len() as u64 != count || zip.offset() != 0 {
        bail!("Unexpected ZIP backup contents");
    }
    // Our seekable writer emits one contiguous local record per directory entry.
    let mut next = 0;
    for i in 0..zip.len() {
        let entry = zip.by_index_raw(i)?;
        if entry.header_start() != next
            || !entry.is_file()
            || entry.encrypted()
            || entry
                .unix_mode()
                .is_some_and(|mode| !matches!(mode & 0o170000, 0 | 0o100000))
            || entry.name_raw() != entry.name()?.as_bytes()
            || !matches!(
                entry.compression(),
                CompressionMethod::Stored | CompressionMethod::Deflated
            )
        {
            bail!("Unsafe or duplicate ZIP backup entry");
        }
        next = entry
            .data_start()
            .and_then(|offset| offset.checked_add(entry.compressed_size()))
            .context("Invalid backup entry length")?;
    }
    if next != zip.central_directory_start() {
        bail!("Unexpected data between ZIP backup entries");
    }
    Ok(zip)
}

pub fn export_keys(lib: &Library) -> Result<Vec<u8>> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    write_header(&mut zip, lib, None)?;
    Ok(zip.finish()?.into_inner())
}

pub fn keys_header(bytes: &[u8]) -> Result<String> {
    if bytes.len() as u64 > MAX_KEYS {
        bail!("Use a keys-only FeedTorrent backup (maximum 32 MiB)");
    }
    let mut zip = checked_zip(Cursor::new(bytes), 1)?;
    let entry = zip.by_index(0)?;
    let size = entry.size();
    if entry.name()? != MANIFEST || size > MAX_KEYS {
        bail!("Use a keys-only FeedTorrent backup");
    }
    let mut value = String::new();
    entry.take(size + 1).read_to_string(&mut value)?;
    if value.len() as u64 != size {
        bail!("Incomplete backup manifest");
    }
    if decode_header(value.as_bytes())?.1.is_some() {
        bail!("Use a keys-only FeedTorrent backup");
    }
    Ok(value)
}
