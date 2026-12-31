use super::*;
use feedtorrent_bep::TorrentMetadataBackend;
use feedtorrent_core::content::{self as rules, Backend, Reader};
use serde_json::Value;
fn description(value: feedtorrent_libtorrent::TorrentDescription) -> rules::Description {
    rules::Description {
        id: value.id,
        name: value.name,
        total: value.total,
        error: value.error,
        is_private: value.is_private,
        creation_date: value.creation_date,
        files: value
            .files
            .into_iter()
            .map(|f| feedtorrent_posts::FileDescription {
                name: f.name,
                length: f.length,
            })
            .enumerate()
            .collect(),
    }
}
pub(super) fn preview(data: &[u8]) -> Result<Value> {
    rules::preview(
        data,
        description(LibtorrentBackend::describe_torrent(data)?),
    )
}
use feedtorrent_libtorrent::StorageFile;
use std::{cell::RefCell, collections::BTreeMap};

struct NativeReader<'a> {
    engine: &'a Engine,
    files: RefCell<BTreeMap<String, Vec<Option<StorageFile>>>>,
}
impl NativeReader<'_> {
    fn file(
        &self,
        id: &str,
        select: impl FnOnce(&[Option<StorageFile>]) -> Option<&StorageFile>,
    ) -> Result<StorageFile> {
        let mut files = self.files.borrow_mut();
        if !files.contains_key(id) {
            files.insert(id.to_owned(), self.engine.native.file_snapshot(id)?);
        }
        select(&files[id]).cloned().context("Unknown torrent file")
    }

    fn member(&self, id: &str, index: usize) -> Result<StorageFile> {
        self.file(id, |files| files.get(index)?.as_ref())
    }
}
impl Backend for NativeReader<'_> {
    fn may_have_local_file(&self, id: &str, index: usize) -> Result<bool> {
        // A paused or rechecking handle can report zero verified pieces even
        // for a complete file. Empty downloads must still be removable offline.
        let root = &self.engine.record(id)?.path;
        let file = self.member(id, index)?;
        platform_fs::validate_member(Path::new(file.disk_name()))?;
        if !root.is_dir() || file.external_source().is_some() {
            return Ok(true);
        }
        match fs::symlink_metadata(root.join(file.disk_name())) {
            Ok(meta) => Ok(!meta.is_file() || meta.len() >= file.length),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    fn ensure(&self, id: &str) -> Result<()> {
        self.engine.record(id).map(|_| ())
    }
    fn info_bytes(&self, id: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.engine.native.info_bytes(id)?)
    }
    fn file_at(&self, id: &str, index: usize) -> Result<TorrentFile> {
        let f = self.member(id, index)?;
        Ok(TorrentFile {
            name: f.name,
            length: f.length,
            verified: f.verified,
            ready: f.length == f.verified,
        })
    }
    fn file_layout<'a>(
        &self,
        transfer: &'a Transfer,
        catalog: Option<&feedtorrent_bep::bep49::Feed>,
    ) -> Result<rules::FileLayout<'a>> {
        Ok(rules::FileLayout {
            creation_date: if catalog.is_some() {
                None
            } else {
                self.engine
                    .native
                    .description(&transfer.id)
                    .ok()
                    .and_then(|d| d.creation_date)
            },
            files: transfer.files.iter().enumerate().collect(),
        })
    }
    fn inspect(&self, data: &[u8]) -> Result<rules::Description> {
        Ok(description(LibtorrentBackend::describe_torrent(data)?))
    }
    fn read_file(&self, id: &str, index: usize, limit: usize) -> Result<Vec<u8>> {
        let file = self.member(id, index)?;
        let path = self.engine.verified_path(id, &file)?;
        use std::io::Read;
        let mut data = Vec::new();
        File::open(path)?
            .take(limit as u64 + 1)
            .read_to_end(&mut data)?;
        Ok(data)
    }
    fn body_resource(&self, id: &str, index: usize, file: &TorrentFile) -> Result<Option<String>> {
        let native = self.file(id, |files| files.iter().flatten().nth(index))?;
        if native.length != file.length || native.verified != native.length {
            return Ok(None);
        }
        Ok(Some(
            self.engine
                .verified_path(id, &native)?
                .to_string_lossy()
                .into_owned(),
        ))
    }
}
impl Engine {
    pub(super) fn with_reader<T>(&self, query: impl FnOnce(&Reader<'_>) -> T) -> T {
        let view = rules::Snapshot {
            transfers: &self.view.transfers,
            posts: &self.view.posts,
            publishing: &self.view.publishing,
        };
        query(&Reader {
            view: &view,
            native: &NativeReader {
                engine: self,
                files: Default::default(),
            },
        })
    }
    pub(super) fn catalog_dates(&self, id: &str) -> Option<feedtorrent_posts::dates::Dates> {
        self.with_reader(|r| r.catalog_dates(id))
    }
    pub(super) fn read_content(
        &self,
        id: &str,
        parent: Option<&str>,
        index: Option<usize>,
        pointer: Option<rules::HistoryPointer>,
        offset: usize,
    ) -> Result<Value> {
        self.with_reader(|r| r.read_selected_content(id, parent, index, pointer, offset))
    }
}
