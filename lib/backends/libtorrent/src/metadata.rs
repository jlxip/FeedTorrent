use super::{error, ffi, LibtorrentBackend};
use feedtorrent_bep::{AddTransfer, Result, TorrentSource};
use std::path::Path;

#[derive(Clone, Debug)]
pub struct StorageFile {
    pub name: String,
    renamed: String,
    pub length: u64,
    pub verified: u64,
}

impl StorageFile {
    /// Relative disk path. The original name identifies external mappings and torrent entries.
    pub fn disk_name(&self) -> &str {
        if self.renamed.is_empty() || self.external_source().is_some() {
            &self.name
        } else {
            &self.renamed
        }
    }

    pub fn external_source(&self) -> Option<&Path> {
        let path = Path::new(&self.renamed);
        path.is_absolute().then_some(path)
    }
}

fn payload(f: ffi::NativeFile) -> Option<StorageFile> {
    (!f.padding).then_some(StorageFile {
        name: f.name,
        renamed: f.renamed,
        length: f.length,
        verified: f.verified,
    })
}

#[derive(Clone, Debug)]
pub struct TorrentDescription {
    pub is_private: bool,
    pub creation_date: Option<u64>,
    pub id: String,
    pub name: String,
    pub total: u64,
    pub files: Vec<StorageFile>,
    pub info: Vec<u8>,
    pub error: String,
}
impl TorrentDescription {
    /// Only a reason to refuse a conflicting partial layout. Never restore
    /// paths or assume a complete payload from resume data.
    pub fn saved_original_names(&self, resume: &[u8]) -> bool {
        ffi::saved_original_names(resume, &self.id).unwrap_or(false)
    }
}
fn convert(d: ffi::NativeDescription) -> TorrentDescription {
    TorrentDescription {
        is_private: d.is_private,
        creation_date: (d.has_creation_date
            && d.creation_date >= 0
            && d.creation_date <= 253_402_300_799)
            .then_some(d.creation_date as u64),
        id: d.id,
        name: d.name,
        total: d.total,
        info: d.info,
        error: d.error,
        files: d.files.into_iter().filter_map(payload).collect(),
    }
}
impl LibtorrentBackend {
    pub fn describe_torrent(bytes: &[u8]) -> Result<TorrentDescription> {
        ffi::describe_torrent(bytes).map(convert).map_err(error)
    }
    pub fn description(&self, id: &str) -> Result<TorrentDescription> {
        self.session.description(id).map(convert).map_err(error)
    }
    /// Storage paths at original file indices. Padding has no payload on disk.
    pub fn file_snapshot(&self, id: &str) -> Result<Vec<Option<StorageFile>>> {
        Ok(self
            .session
            .file_snapshot(id)
            .map_err(error)?
            .into_iter()
            .map(payload)
            .collect())
    }

    pub fn file_at(&self, id: &str, index: usize) -> Result<StorageFile> {
        let index = u32::try_from(index).map_err(error)?;
        payload(self.session.file_at(id, index).map_err(error)?)
            .ok_or_else(|| error("Unknown torrent file"))
    }
    /// Resolve a native relative path without treating a filtered snapshot position
    /// as an index: the original layout still contains its padding entries.
    pub fn file_by_name(&self, id: &str, name: &str) -> Result<StorageFile> {
        let description = self.session.description(id).map_err(error)?;
        let mut matches = description
            .files
            .iter()
            .enumerate()
            .filter(|(_, file)| !file.padding && file.name == name);
        let (index, _) = matches
            .next()
            .ok_or_else(|| error("Unknown torrent file"))?;
        if matches.next().is_some() {
            return Err(error("Ambiguous torrent file"));
        }
        self.file_at(id, index)
    }
    /// Metadata may be fetched, but no payload pieces are requested until the host
    /// explicitly allows them. This hold survives native metadata/error callbacks.
    pub fn stage(&mut self, t: AddTransfer<'_>) -> Result<()> {
        self.add_with_metadata(t, true, &[])
    }
    pub fn add_with_metadata(
        &mut self,
        t: AddTransfer<'_>,
        held: bool,
        metainfo: &[u8],
    ) -> Result<()> {
        self.add_stored(t, held, metainfo, false)
    }

    pub fn add_stored(
        &mut self,
        t: AddTransfer<'_>,
        held: bool,
        metainfo: &[u8],
        original_names: bool,
    ) -> Result<()> {
        let (bytes, magnet) = match t.source {
            TorrentSource::Magnet(uri) => (uri.as_bytes(), true),
            TorrentSource::Torrent(b) => (b, false),
        };
        self.session
            .pin_mut()
            .add(
                t.id,
                bytes,
                magnet,
                t.save_path,
                t.active,
                t.restore,
                held,
                metainfo,
                original_names,
            )
            .map_err(error)
    }
    pub fn allow_download(&mut self, id: &str) -> Result<()> {
        self.session.pin_mut().allow_download(id).map_err(error)
    }
}
