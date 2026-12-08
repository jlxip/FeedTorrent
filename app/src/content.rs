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
struct NativeReader<'a>(&'a Engine);
impl Backend for NativeReader<'_> {
    fn ensure(&self, id: &str) -> Result<()> {
        self.0.record(id).map(|_| ())
    }
    fn info_bytes(&self, id: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.0.native.info_bytes(id)?)
    }
    fn file_at(&self, id: &str, index: usize) -> Result<TorrentFile> {
        let f = self.0.native.file_at(id, index)?;
        Ok(TorrentFile {
            name: f.name,
            length: f.length,
            verified: f.verified,
            ready: f.length == f.verified,
        })
    }
    fn file_by_name(&self, id: &str, name: &str) -> Result<TorrentFile> {
        let f = self.0.native.file_by_name(id, name)?;
        Ok(TorrentFile {
            name: f.name,
            length: f.length,
            verified: f.verified,
            ready: f.length == f.verified,
        })
    }
    fn description(&self, id: &str) -> Result<rules::Description> {
        Ok(description(self.0.native.description(id)?))
    }
    fn inspect(&self, data: &[u8]) -> Result<rules::Description> {
        Ok(description(LibtorrentBackend::describe_torrent(data)?))
    }
    fn read_file(&self, id: &str, index: usize, limit: usize) -> Result<Vec<u8>> {
        let file = self.0.native.file_at(id, index)?;
        let path = self.0.verified_path(id, &file.name)?;
        use std::io::Read;
        let mut data = Vec::new();
        File::open(path)?
            .take(limit as u64 + 1)
            .read_to_end(&mut data)?;
        Ok(data)
    }
    fn resource(&self, id: &str, name: &str) -> Result<String> {
        Ok(self
            .0
            .verified_path(id, name)?
            .to_string_lossy()
            .into_owned())
    }
}
impl Engine {
    pub(super) fn with_reader<T>(&self, query: impl FnOnce(&Reader<'_>) -> T) -> T {
        let view = rules::Snapshot {
            transfers: self.view.transfers.clone(),
            posts: self.view.posts.clone(),
            publishing: self.view.publishing.clone(),
        };
        query(&Reader {
            view: &view,
            native: &NativeReader(self),
        })
    }
    pub(super) fn catalog_dates(&self, id: &str) -> Option<feedtorrent_posts::dates::Dates> {
        self.with_reader(|r| r.catalog_dates(id))
    }
    pub(super) fn content_reference(&self, parent: &str, id: &str) -> Result<Value> {
        self.with_reader(|r| r.content_reference(parent, id))
    }
    pub(super) fn read_content(
        &self,
        id: &str,
        parent: Option<&str>,
        offset: usize,
    ) -> Result<Value> {
        self.with_reader(|r| r.read_content(id, parent, offset))
    }
}
