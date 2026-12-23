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
            .collect(),
    }
}
pub(super) fn preview(data: &[u8]) -> Result<Value> {
    rules::preview(
        data,
        description(LibtorrentBackend::describe_torrent(data)?),
    )
}
use feedtorrent_bep::BackendFile;
use std::{cell::RefCell, collections::BTreeMap};

struct NativeReader<'a> {
    engine: &'a Engine,
    files: RefCell<BTreeMap<String, Vec<Option<BackendFile>>>>,
}
impl NativeReader<'_> {
    fn file(
        &self,
        id: &str,
        select: impl FnOnce(&[Option<BackendFile>]) -> Option<&BackendFile>,
    ) -> Result<TorrentFile> {
        let mut files = self.files.borrow_mut();
        if !files.contains_key(id) {
            files.insert(id.to_owned(), self.engine.native.file_snapshot(id)?);
        }
        let f = select(&files[id]).context("Unknown torrent file")?;
        Ok(TorrentFile {
            name: f.name.clone(),
            length: f.length,
            verified: f.verified,
            ready: f.length == f.verified,
        })
    }
}
impl Backend for NativeReader<'_> {
    fn ensure(&self, id: &str) -> Result<()> {
        self.engine.record(id).map(|_| ())
    }
    fn info_bytes(&self, id: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.engine.native.info_bytes(id)?)
    }
    fn file_at(&self, id: &str, index: usize) -> Result<TorrentFile> {
        self.file(id, |files| files.get(index)?.as_ref())
    }
    fn file_by_name(&self, id: &str, name: &str) -> Result<TorrentFile> {
        self.file(id, |files| files.iter().flatten().find(|f| f.name == name))
    }
    fn description(&self, id: &str) -> Result<rules::Description> {
        Ok(description(self.engine.native.description(id)?))
    }
    fn inspect(&self, data: &[u8]) -> Result<rules::Description> {
        Ok(description(LibtorrentBackend::describe_torrent(data)?))
    }
    fn read_file(&self, id: &str, index: usize, limit: usize) -> Result<Vec<u8>> {
        let file = self.file_at(id, index)?;
        let path = self.engine.verified_path(id, &file.name)?;
        use std::io::Read;
        let mut data = Vec::new();
        File::open(path)?
            .take(limit as u64 + 1)
            .read_to_end(&mut data)?;
        Ok(data)
    }
    fn resource(&self, id: &str, name: &str) -> Result<String> {
        Ok(self
            .engine
            .verified_path(id, name)?
            .to_string_lossy()
            .into_owned())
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
        offset: usize,
    ) -> Result<Value> {
        self.with_reader(|r| r.read_indexed_content(id, parent, index, offset))
    }
}
