//! Host-driven publication building. No filesystem, keys, network or OS clock.
use crate::{err, hex, Result};
use feedtorrent_bep::{bep44::MutableKey, bep49::*};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    io::Cursor,
};

pub const MAX_BODY: usize = 1024 * 1024;
pub const MAX_DRAFT_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_DRAFT_PAGES: usize = 256;
pub const MAX_PAGE_ITEMS: usize = 1024;

#[derive(Default)]
pub struct DraftContentSize(usize);

impl DraftContentSize {
    pub fn add_body(&mut self, body: &str) -> Result<()> {
        self.add(body.len())
    }

    pub fn add_entry(&mut self, entry: &Entry) -> Result<()> {
        match entry {
            Entry::Page { .. } => Ok(()),
            Entry::StoredTorrent { data, original, .. } => {
                self.add(data.length)?;
                if let Some(file) = original {
                    self.add_file(file)?;
                }
                Ok(())
            }
            Entry::Torrent { data, original, .. } => {
                self.add(data.len())?;
                if let Some(file) = original {
                    self.add_file(file)?;
                }
                Ok(())
            }
            Entry::Files { files, .. } => {
                for file in files {
                    self.add_file(file)?;
                }
                Ok(())
            }
        }
    }

    fn add_file(&mut self, file: &SourceFile) -> Result<()> {
        self.add(file.source.len() + file.path.iter().map(String::len).sum::<usize>() + 64)
    }

    fn add(&mut self, bytes: usize) -> Result<()> {
        let total = self.0.saturating_add(bytes);
        if total > MAX_DRAFT_BYTES {
            return Err(err("Draft content exceeds 32 MiB"));
        }
        self.0 = total;
        Ok(())
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub root: u64,
    pub pages: Vec<Page>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Page {
    pub id: u64,
    pub title: String,
    pub body: String,
    pub entries: Vec<Entry>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Entry {
    Page {
        page: u64,
    },
    StoredTorrent {
        name: String,
        data: StoredMetainfo,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        original: Option<SourceFile>,
    },
    Torrent {
        name: String,
        data: Vec<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        original: Option<SourceFile>,
    },
    Files {
        name: String,
        files: Vec<SourceFile>,
        linked: bool,
        copy: bool,
    },
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredMetainfo {
    pub source: String,
    pub length: usize,
    pub infohash: String,
    pub sha256: String,
}
impl StoredMetainfo {
    pub fn validate(&self) -> Result<()> {
        if self.length == 0
            || self.length > MAX_METAINFO
            || !self.source.strip_prefix("sources/").is_some_and(|s| {
                !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
            || self.infohash.len() != 40
            || self.sha256.len() != 64
            || !self
                .infohash
                .bytes()
                .chain(self.sha256.bytes())
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err(err("Invalid stored torrent reference"));
        }
        Ok(())
    }
}
/// Local host references only. Absolute source paths never enter shared metainfo.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceFile {
    pub path: Vec<String>,
    pub source: String,
    pub length: u64,
    pub modified: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Previous {
    pub fingerprint: String,
    pub metainfo: Vec<u8>,
    /// Read only from a verified previous package; absent for legacy catalogs.
    #[serde(default)]
    pub dates: Option<crate::dates::Dates>,
}
#[derive(Clone, Debug)]
pub struct Payload {
    pub path: Vec<String>,
    pub data: Vec<u8>,
}
#[derive(Clone, Debug)]
pub struct BuiltCatalog {
    pub page: u64,
    pub fingerprint: String,
    pub metainfo: Vec<u8>,
    pub files: Vec<Payload>,
}
#[derive(Clone, Debug)]
pub struct Publication {
    pub root: [u8; 20],
    pub catalogs: Vec<BuiltCatalog>,
    pub pages: BTreeMap<u64, Previous>,
}
#[derive(Clone, Debug)]
pub enum StreamData {
    Bytes(Vec<u8>),
    File { file: SourceFile, copy: bool },
}
#[derive(Clone, Debug)]
pub struct StreamPayload {
    pub path: Vec<String>,
    pub data: StreamData,
}
const NEEDS_HOST: &str = "File references require the host streaming builder";

impl StreamPayload {
    fn dates(dates: crate::dates::Dates) -> Result<Self> {
        Ok(Self {
            path: vec!["metadata".into(), "dates.json".into()],
            data: StreamData::Bytes(serde_json::to_vec(&dates).map_err(err)?),
        })
    }

    fn bytes(&self) -> Option<&[u8]> {
        match &self.data {
            StreamData::Bytes(bytes) => Some(bytes),
            StreamData::File { .. } => None,
        }
    }

    fn length(&self) -> u64 {
        match &self.data {
            StreamData::Bytes(data) => data.len() as u64,
            StreamData::File { file, .. } => file.length,
        }
    }
}

#[derive(Clone, Debug)]
pub struct StreamCatalog {
    pub page: u64,
    pub metainfo: Vec<u8>,
    pub files: Vec<StreamPayload>,
}
pub struct StreamPublication {
    pub root: [u8; 20],
    pub pages: BTreeMap<u64, Previous>,
    pub catalogs: Vec<StreamCatalog>,
}

mod build;
mod fingerprint;
pub use fingerprint::fingerprint_readers;

impl Draft {
    pub fn fingerprint(&self) -> String {
        hex(&Sha1::digest(
            serde_json::to_vec(self).expect("serializable draft"),
        ))
    }
}

/// Verify piece hashes and individual file hashes with bounded host readers.
pub fn verify_readers<F, R>(metainfo: &[u8], open: F) -> Result<()>
where
    F: FnMut(&FeedEntry) -> std::io::Result<R>,
    R: std::io::Read,
{
    let post = Feed::from_metainfo(metainfo).map_err(err)?;
    verify_feed(&post, open)
}

fn verify_feed<F, R>(post: &Feed, mut open: F) -> Result<()>
where
    F: FnMut(&FeedEntry) -> std::io::Result<R>,
    R: std::io::Read,
{
    let mut piece = Sha1::new();
    let mut filled = 0usize;
    let mut hashes = vec![];
    let mut buffer = [0; 32768];
    for entry in post.entries() {
        let padding = entry.kind() == EntryKind::Padding;
        let mut reader = if padding {
            None
        } else {
            Some(open(entry).map_err(err)?)
        };
        let mut file_hash = Sha1::new();
        let mut offset = 0u64;
        while offset < entry.length() {
            let n = (entry.length() - offset)
                .min(buffer.len() as u64)
                .min((post.piece_length() as usize - filled) as u64) as usize;
            if let Some(r) = &mut reader {
                std::io::Read::read_exact(r, &mut buffer[..n]).map_err(err)?;
            } else {
                buffer[..n].fill(0);
            }
            piece.update(&buffer[..n]);
            file_hash.update(&buffer[..n]);
            offset += n as u64;
            filled += n;
            if filled == post.piece_length() as usize {
                hashes.extend_from_slice(&piece.finalize_reset());
                filled = 0;
            }
        }
        if let Some(r) = &mut reader {
            if std::io::Read::read(r, &mut buffer[..1]).map_err(err)? != 0 {
                return Err(err("Catalog file length mismatch"));
            }
        }
        if !padding
            && entry
                .sha1()
                .is_some_and(|h| h != <[u8; 20]>::from(file_hash.finalize()))
        {
            return Err(err("Catalog file hash mismatch"));
        }
    }
    if filled > 0 {
        hashes.extend_from_slice(&piece.finalize());
    }
    if hashes != post.pieces() {
        return Err(err("Catalog piece hashes do not match payload"));
    }
    Ok(())
}
fn component(s: &str) -> Result<()> {
    if s.is_empty()
        || s.len() > 256
        || s == "."
        || s == ".."
        || s.chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
    {
        return Err(err(
            "Title or filename is not a safe path component (maximum 256 bytes)",
        ));
    }
    Ok(())
}
impl Draft {
    pub fn new(title: String) -> Self {
        Self {
            root: 1,
            pages: vec![Page {
                id: 1,
                title,
                body: String::new(),
                entries: vec![],
            }],
        }
    }
    pub fn validate(&self) -> Result<()> {
        if self.pages.is_empty() || self.pages.len() > MAX_DRAFT_PAGES {
            return Err(err("A draft needs between 1 and 256 pages"));
        }
        let pages: BTreeMap<_, _> = self.pages.iter().map(|p| (p.id, p)).collect();
        if pages.len() != self.pages.len() {
            return Err(err("Duplicate page identifier"));
        }
        let mut content = DraftContentSize::default();
        for p in &self.pages {
            component(&p.title)?;
            if p.body.len() > MAX_BODY || p.entries.len() > MAX_PAGE_ITEMS {
                return Err(err("Page exceeds body or item limit"));
            }
            content.add_body(&p.body)?;
            for entry in &p.entries {
                if let Entry::Files { name, files, .. } = entry {
                    component(name)?;
                    if files.is_empty() || files.len() > 100_000 {
                        return Err(err("Invalid file selection"));
                    }
                    let mut seen = BTreeSet::new();
                    for f in files {
                        if f.path.is_empty()
                            || !seen.insert(&f.path)
                            || f.source.is_empty()
                            || f.source.chars().any(char::is_control)
                        {
                            return Err(err("Invalid file reference"));
                        }
                        for c in &f.path {
                            component(c)?;
                        }
                    }
                }
                let torrent = match entry {
                    Entry::Torrent {
                        name,
                        data,
                        original,
                    } => {
                        if data.len() > MAX_METAINFO
                            || !matches!(inspect_item(data), ItemContent::Torrent(_))
                        {
                            return Err(err("Expected a valid .torrent, at most 8 MiB"));
                        }
                        Some((name, data.len(), original))
                    }
                    Entry::StoredTorrent {
                        name,
                        data,
                        original,
                    } => {
                        data.validate()?;
                        if original.as_ref().is_some_and(|f| f.source != data.source) {
                            return Err(err("Mismatched torrent source"));
                        }
                        Some((name, data.length, original))
                    }
                    _ => None,
                };
                if let Some((name, length, original)) = torrent {
                    component(name)?;
                    if let Some(f) = original {
                        if f.path.is_empty()
                            || f.source.is_empty()
                            || f.source.chars().any(char::is_control)
                            || f.modified.is_empty()
                            || f.length != length as u64
                        {
                            return Err(err("Invalid original metainfo reference"));
                        }
                        for c in &f.path {
                            component(c)?;
                        }
                    }
                }
                content.add_entry(entry)?;
            }
        }
        fn walk(
            id: u64,
            pages: &BTreeMap<u64, &Page>,
            seen: &mut BTreeSet<u64>,
            depth: usize,
        ) -> Result<()> {
            if depth > 64 || !seen.insert(id) {
                return Err(err(
                    "Page cycle, repeated parent or nesting beyond 64 levels",
                ));
            }
            let p = pages.get(&id).ok_or_else(|| err("Unknown page"))?;
            for e in &p.entries {
                if let Entry::Page { page } = e {
                    walk(*page, pages, seen, depth + 1)?
                }
            }
            Ok(())
        }
        let mut seen = BTreeSet::new();
        walk(self.root, &pages, &mut seen, 1)?;
        if seen.len() != pages.len() {
            return Err(err("Draft contains unreachable pages"));
        }
        Ok(())
    }
}

/// Check every payload and padding byte before accepting an imported catalog.
pub fn verify_payload(metainfo: &[u8], files: &[(Vec<String>, Vec<u8>)]) -> Result<()> {
    let post = Feed::from_metainfo(metainfo).map_err(err)?;
    let mut piece = Sha1::new();
    let mut filled = 0usize;
    let mut hashes = vec![];
    let zeros = [0u8; 32768];
    let mut seen = 0;
    for entry in post.entries() {
        let padding = entry.kind() == EntryKind::Padding;
        let data = if padding {
            None
        } else {
            seen += 1;
            Some(
                &files
                    .iter()
                    .find(|(p, _)| *p == entry.path())
                    .ok_or_else(|| err("Missing catalog payload"))?
                    .1,
            )
        };
        if let Some(data) = data {
            if data.len() as u64 != entry.length()
                || entry
                    .sha1()
                    .is_some_and(|h| h != <[u8; 20]>::from(Sha1::digest(data)))
            {
                return Err(err("Catalog file hash or length mismatch"));
            }
        }
        let mut offset = 0u64;
        while offset < entry.length() {
            let len = (entry.length() - offset)
                .min(zeros.len() as u64)
                .min((post.piece_length() as usize - filled) as u64) as usize;
            if let Some(data) = data {
                piece.update(&data[offset as usize..offset as usize + len])
            } else {
                piece.update(&zeros[..len])
            }
            offset += len as u64;
            filled += len;
            if filled == post.piece_length() as usize {
                hashes.extend_from_slice(&piece.finalize_reset());
                filled = 0;
            }
        }
    }
    if filled > 0 {
        hashes.extend_from_slice(&piece.finalize())
    }
    if seen != files.len() || hashes != post.pieces() {
        return Err(err("Catalog piece hashes do not match payload"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use feedtorrent_bep::bep44::Bep44Signer;
    #[test]
    fn nested_revisions_reuse_and_exact_outer_bytes() {
        let key =
            MutableKey::new(Bep44Signer::from_seed(&[3; 32]).public_key(), vec![1; 32]).unwrap();
        let mut d = Draft::new("root".into());
        d.pages[0].entries.push(Entry::Page { page: 2 });
        d.pages.push(Page {
            id: 2,
            title: "child".into(),
            body: "hello".into(),
            entries: vec![],
        });
        let a = d.build(&key, &BTreeMap::new(), 1_700_000_000).unwrap();
        assert_eq!(a.catalogs.len(), 2);
        let b = d.build(&key, &a.pages, 1_700_000_100).unwrap();
        assert_eq!(a.root, b.root);
        assert!(b.catalogs.is_empty());
        d.pages[1].body = "updated".into();
        let c = d.build(&key, &a.pages, 1_700_000_100).unwrap();
        assert_ne!(a.root, c.root);
        assert_eq!(c.catalogs.len(), 2);
        let root = Feed::from_metainfo(&c.pages[&1].metainfo).unwrap();
        assert_eq!(root.fields().previous.as_ref().unwrap().infohash(), a.root);
        assert!(Feed::from_metainfo(&c.pages[&2].metainfo)
            .unwrap()
            .fields()
            .source
            .is_none());
        let child = &c.catalogs[1].files[0].data;
        assert_eq!(child, &c.pages[&2].metainfo);
    }
    #[test]
    fn unsafe_cycle_empty_and_unreachable() {
        let mut d = Draft::new("root".into());
        assert!(d.validate().is_ok());
        d.pages[0].entries.push(Entry::Page { page: 1 });
        assert!(d.validate().is_err());
        d.pages[0].entries.clear();
        d.pages[0].title = "../escape".into();
        assert!(d.validate().is_err());
    }

    #[test]
    fn duplicate_names_outer_bytes_and_large_piece_corruption() {
        use std::borrow::Cow;
        let key = MutableKey::new(Bep44Signer::from_seed(&[8; 32]).public_key(), vec![1]).unwrap();
        let mut b = FeedBuilder::new("item");
        b.entries.push(BuildEntry::file(vec!["data".into()], 40000));
        let data = vec![7; 40000];
        b.outer.insert(
            Cow::Borrowed(b"comment"),
            OuterValue::Bytes(Cow::Borrowed(b"first")),
        );
        let a = b.build(|_| Ok(Cursor::new(&data))).unwrap();
        b.outer.insert(
            Cow::Borrowed(b"comment"),
            OuterValue::Bytes(Cow::Borrowed(b"second")),
        );
        let c = b.build(|_| Ok(Cursor::new(&data))).unwrap();
        assert_eq!(a.feed.infohash(), c.feed.infohash());
        assert_ne!(a.metainfo, c.metainfo);
        let mut d = Draft::new("large".into());
        d.pages[0].body = "x".repeat(900000);
        d.pages[0].entries = vec![
            Entry::Torrent {
                original: None,
                name: "x.torrent".into(),
                data: a.metainfo.clone(),
            },
            Entry::Torrent {
                original: None,
                name: "3-x.torrent".into(),
                data: c.metainfo.clone(),
            },
            Entry::Torrent {
                original: None,
                name: "x.torrent".into(),
                data: a.metainfo,
            },
        ];
        let built = d.build(&key, &BTreeMap::new(), 1_700_000_000).unwrap();
        let package = &built.catalogs[0];
        let files: Vec<_> = package
            .files
            .iter()
            .map(|f| (f.path.clone(), f.data.clone()))
            .collect();
        verify_payload(&package.metainfo, &files).unwrap();
        let paths: BTreeSet<_> = files.iter().map(|f| &f.0).collect();
        assert_eq!(paths.len(), files.len());
        assert_eq!(files[2].1, c.metainfo);
        let mut corrupt = files;
        corrupt[0].1[32769] ^= 1;
        assert!(verify_payload(&package.metainfo, &corrupt).is_err());
    }

    #[test]
    fn restored_root_keeps_previous_link_without_cached_metadata() {
        let key = MutableKey::new(Bep44Signer::from_seed(&[9; 32]).public_key(), vec![3]).unwrap();
        let mut d = Draft::new("restored".into());
        d.pages[0].body = "Recovered text".into();
        let built = d
            .build_with_previous_root(&key, &BTreeMap::new(), Some([42; 20]), 1_700_000_000)
            .unwrap();
        let root = Feed::from_metainfo(&built.catalogs[0].metainfo).unwrap();
        assert_eq!(
            root.fields().previous.as_ref().unwrap().infohash(),
            [42; 20]
        );
        let other =
            MutableKey::new(Bep44Signer::from_seed(&[10; 32]).public_key(), vec![3]).unwrap();
        let changed = d.build(&other, &built.pages, 1_700_000_100).unwrap();
        assert_ne!(built.root, changed.root);
    }
}

#[cfg(test)]
#[path = "publishing_dates_tests.rs"]
mod dates_tests;
