//! Fingerprints persisted in publication history. Both formats exclude dates.
use super::*;
use std::io::{self, Read, Write};

fn add_key(hash: &mut Sha1, root: Option<&MutableKey>) {
    if let Some(key) = root {
        hash.update(key.public_key());
        hash.update(key.salt());
    }
}

// Hash the serialized page without expanding binary attachments into a second
// in-memory copy of the JSON.
struct Sink<'a>(&'a mut Sha1);
impl Write for Sink<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.0.update(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) fn inline(
    page: &Page,
    root: Option<&MutableKey>,
    files: &[StreamPayload],
) -> Result<String> {
    let mut hash = Sha1::new();
    {
        let mut writer = io::BufWriter::new(Sink(&mut hash));
        serde_json::to_writer(&mut writer, page).map_err(err)?;
        writer.flush().map_err(err)?;
    }
    add_key(&mut hash, root);
    for f in files {
        let data = f.bytes().ok_or_else(|| err(NEEDS_HOST))?;
        hash.update((data.len() as u64).to_be_bytes());
        hash.update(data);
    }
    Ok(hex(&hash.finalize()))
}

pub(super) fn published<R: Read>(
    title: &str,
    root: Option<&MutableKey>,
    files: &[StreamPayload],
    buffer: &mut Vec<u8>,
    mut open: impl FnMut(&SourceFile) -> io::Result<R>,
) -> Result<String> {
    let mut hash = Catalog::new(title, root);
    for f in files {
        hash.entry(&f.path, f.length())?;
        match &f.data {
            StreamData::Bytes(bytes) => hash.bytes(bytes),
            StreamData::File { file, .. } => hash.reader(
                open(file).map_err(err)?,
                f.length(),
                buffer,
                "Source file changed length",
            )?,
        }
    }
    Ok(hash.finish())
}

struct Catalog(Sha1);
impl Catalog {
    fn new(title: &str, root: Option<&MutableKey>) -> Self {
        let mut hash = Sha1::new();
        hash.update(title.as_bytes());
        add_key(&mut hash, root);
        Self(hash)
    }

    fn entry(&mut self, path: &[String], length: u64) -> Result<()> {
        self.0.update(serde_json::to_vec(path).map_err(err)?);
        self.0.update(length.to_be_bytes());
        Ok(())
    }

    fn bytes(&mut self, bytes: &[u8]) {
        self.0.update(bytes)
    }

    fn reader(
        &mut self,
        mut reader: impl Read,
        expected: u64,
        buffer: &mut Vec<u8>,
        mismatch: &str,
    ) -> Result<()> {
        // Keep one shared buffer off the WASM stack, even on deeply nested pages.
        buffer.resize(65536, 0);
        let mut length = 0;
        loop {
            let count = reader.read(buffer).map_err(err)?;
            if count == 0 {
                break;
            }
            length += count as u64;
            self.bytes(&buffer[..count]);
        }
        if length != expected {
            return Err(err(mismatch));
        }
        Ok(())
    }

    fn finish(self) -> String {
        hex(&self.0.finalize())
    }
}

/// Recover the builder's fingerprint from an authenticated catalog and its payload.
pub fn fingerprint_readers<R: Read>(
    metainfo: &[u8],
    root: Option<&MutableKey>,
    mut open: impl FnMut(&FeedEntry) -> io::Result<R>,
) -> Result<String> {
    let feed = Feed::from_metainfo(metainfo).map_err(err)?;
    let mut hash = Catalog::new(feed.name(), root);
    let mut buffer = Vec::new();
    for entry in feed.entries() {
        if entry.kind() == EntryKind::Padding || entry.path() == ["metadata", "dates.json"] {
            continue;
        }
        hash.entry(entry.path(), entry.length())?;
        hash.reader(
            open(entry).map_err(err)?,
            entry.length(),
            &mut buffer,
            "Catalog file length mismatch",
        )?;
    }
    Ok(hash.finish())
}

// The historical inline fingerprint includes the host path and mtime of
// each original .torrent. A moved or restored copy can change both while
// leaving every public byte intact. Verify those bytes against the old feed.
pub(super) fn matches_relocated(
    page: &Page,
    root: Option<&MutableKey>,
    old: &Previous,
    files: &[StreamPayload],
) -> bool {
    let has_original = page.entries.iter().any(|entry| {
        matches!(
            entry,
            Entry::Torrent {
                original: Some(_),
                ..
            }
        )
    });
    if old.fingerprint.is_empty() || !has_original {
        return false;
    }
    let Ok(feed) = Feed::from_metainfo(&old.metainfo) else {
        return false;
    };
    let fields = feed.fields();
    if feed.name() != page.title
        || fields.source.as_ref() != root
        || fields.archive
        || fields.archive_next.is_some()
    {
        return false;
    }
    let Ok(dates) = old.dates.map(StreamPayload::dates).transpose() else {
        return false;
    };
    let mut expected = files.iter().chain(&dates);
    let matches = verify_feed(&feed, |entry| {
        let data = expected
            .next()
            .filter(|file| file.path == entry.path())
            .and_then(StreamPayload::bytes)
            .ok_or(io::ErrorKind::InvalidData)?;
        Ok(Cursor::new(data))
    });
    matches.is_ok() && expected.next().is_none()
}
