use crate::{
    publishing,
    transfer::{TorrentFile, Transfer},
};
use anyhow::{bail, Context, Result};
use feedtorrent_bep::{
    bep49::{self, Feed, FeedEntry, ItemContent},
    valid_id,
};
use feedtorrent_posts::{markdown::LibraryTarget, EntryView, FileDescription, PostView};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
#[derive(Clone, Debug, Default)]
pub struct Description {
    pub id: String,
    pub name: String,
    pub total: u64,
    pub error: String,
    pub is_private: bool,
    pub creation_date: Option<u64>,
    pub files: Vec<FileDescription>,
}
#[derive(Clone)]
pub struct Snapshot<'a> {
    pub transfers: &'a [Transfer],
    pub posts: &'a [PostView],
    pub publishing: &'a publishing::View,
}
pub trait Backend {
    fn ensure(&self, id: &str) -> Result<()>;
    fn reference_start(&self, _parent: &str) -> usize {
        0
    }
    fn pending(&self) -> bool {
        false
    }
    fn info_bytes(&self, id: &str) -> Result<Option<Vec<u8>>>;
    fn file_at(&self, id: &str, index: usize) -> Result<TorrentFile>;
    fn file_by_name(&self, id: &str, name: &str) -> Result<TorrentFile>;
    fn description(&self, id: &str) -> Result<Description>;
    fn inspect(&self, data: &[u8]) -> Result<Description>;
    fn read_file(&self, id: &str, index: usize, limit: usize) -> Result<Vec<u8>>;
    fn resource(&self, id: &str, name: &str) -> Result<String>;
}
pub enum CatalogReference {
    Link(String),
    Torrent { index: usize, metainfo: Vec<u8> },
}

pub struct Reader<'a> {
    pub view: &'a Snapshot<'a>,
    pub native: &'a dyn Backend,
}
impl Reader<'_> {
    fn record(&self, id: &str) -> Result<()> {
        self.native.ensure(id)
    }
}
fn dates_file(name: &str, title: &str) -> bool {
    name == "metadata/dates.json"
        || name
            .strip_prefix(title)
            .is_some_and(|s| s == "/metadata/dates.json")
}
fn body_file(name: &str, title: &str) -> bool {
    name == "metadata/body.md"
        || name
            .strip_prefix(title)
            .is_some_and(|s| s == "/metadata/body.md")
}

pub fn preview(data: &[u8], d: Description) -> Result<Value> {
    let ItemContent::Torrent(item) = bep49::inspect_item(data) else {
        bail!("Torrent reference unavailable")
    };
    let catalog_magnet = Feed::from_metainfo(data).ok().and_then(|feed| {
        feed.fields()
            .source
            .as_ref()
            .map(feedtorrent_bep::bep46::format_magnet)
    });
    let error = d.error;
    let has_body = d.files.iter().any(|f| body_file(&f.name, &d.name));
    let files: Vec<_> = d.files.iter().enumerate().filter(|(_, f)| !(body_file(&f.name, &d.name) || item.is_feed() && dates_file(&f.name,&d.name)))
        .map(|(index,f)| json!({"index":index,"name":f.name,"length":f.length,"verified":0,"ready":false})).collect();
    Ok(
        json!({"is_private":d.is_private,"id":d.id,"name":d.name,"total":d.total,"kind":if item.is_feed(){"catalog"}else{"torrent"},
        "created_at":if item.is_feed(){None}else{d.creation_date},"updated_at":null,"files":files,"entries":[],"count":0,"offset":0,"body":null,
        "body_state":if has_body{"pending"}else{"absent"},"body_error":"","error":error,"catalog_magnet":catalog_magnet}),
    )
}

impl Reader<'_> {
    fn content_entry_data(&self, catalog: &str, entry: &FeedEntry) -> Result<Vec<u8>> {
        self.content_entry_data_limited(catalog, entry, 8 * 1024 * 1024)
    }
    fn content_entry_data_limited(
        &self,
        catalog: &str,
        entry: &FeedEntry,
        limit: usize,
    ) -> Result<Vec<u8>> {
        if entry.length() > limit as u64 {
            bail!("Content metadata exceeds limit")
        }
        let t = self
            .view
            .transfers
            .iter()
            .find(|t| t.id == catalog)
            .context("Catalog unavailable")?;
        if t.state == "Checking" || !t.error.is_empty() {
            bail!("Catalog has not been verified")
        }
        let file = self.native.file_at(catalog, entry.index())?;
        if file.length != entry.length() || file.verified != file.length {
            bail!("Content metadata is not downloaded and verified")
        }
        let data = self.native.read_file(catalog, entry.index(), limit)?;
        if data.len() as u64 != entry.length()
            || entry.check_sha1(std::io::Cursor::new(&data))? == Some(false)
        {
            bail!("Catalog item SHA-1 mismatch")
        }
        Ok(data)
    }

    pub fn catalog_dates(&self, id: &str) -> Option<feedtorrent_posts::dates::Dates> {
        let info = self.native.info_bytes(id).ok()??;
        let catalog = Feed::from_info(&info).ok()?;
        self.dates(id, &catalog)
    }
    fn dates(&self, id: &str, catalog: &Feed) -> Option<feedtorrent_posts::dates::Dates> {
        let mut entries = catalog
            .entries()
            .iter()
            .filter(|e| e.path() == ["metadata", "dates.json"]);
        let entry = entries.next()?;
        if entries.next().is_some() {
            return None;
        }
        let data = self
            .content_entry_data_limited(id, entry, feedtorrent_posts::dates::MAX_BYTES)
            .ok()?;
        feedtorrent_posts::dates::Dates::parse(&data)
    }
    fn content_reference(&self, parent: &str, id: &str, index: Option<usize>) -> Result<Value> {
        match self.reference_source(parent, id, index)? {
            CatalogReference::Link(uri) => Ok(
                json!({"id":id,"name":"Catalog","total":null,"kind":"catalog","files":[],"entries":[],"count":0,"offset":0,"body":null,"body_state":"metadata","body_error":"","error":"","source_uri":uri}),
            ),
            CatalogReference::Torrent { index, metainfo } => {
                let mut value = preview(&metainfo, self.native.inspect(&metainfo)?)?;
                value["source_index"] = json!(index);
                value["source"] = json!(metainfo);
                Ok(value)
            }
        }
    }

    pub fn reference_source(
        &self,
        parent: &str,
        id: &str,
        index: Option<usize>,
    ) -> Result<CatalogReference> {
        self.record(parent)?;
        let info = self
            .native
            .info_bytes(parent)?
            .context("Waiting for catalog metadata")?;
        let catalog = Feed::from_info(&info)?;
        for link in [
            catalog.fields().previous.as_ref(),
            catalog.fields().archive_next.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            if index.is_none() && feedtorrent_posts::hex(&link.infohash()) == id {
                return Ok(CatalogReference::Link(link.uri().to_owned()));
            }
        }
        let start = index.unwrap_or_else(|| self.native.reference_start(parent));
        for entry in catalog
            .entries()
            .iter()
            .skip(start)
            .take(if index.is_some() { 1 } else { usize::MAX })
        {
            if entry.kind() != bep49::EntryKind::Item {
                continue;
            }
            let data = match self.content_entry_data(parent, entry) {
                Ok(data) => data,
                Err(error) if self.native.pending() => return Err(error),
                Err(_) => continue,
            };
            if let ItemContent::Torrent(t) = bep49::inspect_item(&data) {
                if feedtorrent_posts::hex(&t.infohash()) == id {
                    return Ok(CatalogReference::Torrent {
                        index: entry.index(),
                        metainfo: data,
                    });
                }
            }
        }
        bail!("Torrent is not available from this catalog")
    }

    fn content_entry(&self, id: &str, catalog: &Feed, entry: &FeedEntry) -> EntryView {
        let source = entry.path().join("/");
        let mut row = EntryView {
            index: entry.index(),
            name: source.clone(),
            source_name: source,
            length: entry.length(),
            kind: "pending".into(),
            state: "Waiting for verified metadata".into(),
            ..Default::default()
        };
        let Ok(file) = self.native.file_at(id, entry.index()) else {
            return row;
        };
        if file.verified != file.length {
            return row;
        }
        if entry.length() > 8 * 1024 * 1024 {
            row.kind = "file".into();
            row.state = "Available".into();
            return row;
        }
        let data = match self.content_entry_data(id, entry) {
            Ok(data) => data,
            Err(e) => {
                row.error = format!("{e:#}");
                row.state = "Error".into();
                return row;
            }
        };
        row.kind = "file".into();
        row.state = "Available".into();
        if let ItemContent::Torrent(item) = bep49::inspect_item(&data) {
            row.infohash = Some(feedtorrent_posts::hex(&item.infohash()));
            row.kind = if item.is_feed() { "catalog" } else { "torrent" }.into();
            match self.native.inspect(&data) {
                Ok(d) => {
                    row.name = d.name;
                    row.total = Some(d.total);
                    row.files = d
                        .files
                        .into_iter()
                        .map(|f| feedtorrent_posts::FileDescription {
                            name: f.name,
                            length: f.length,
                        })
                        .collect();
                    row.error = d.error;
                }
                Err(e) => row.error = e.to_string(),
            }
            if !row.error.is_empty() {
                row.kind = "unsupported".into();
            }
            if let Ok(nested) = Feed::from_metainfo(&data) {
                if let Some(source) = nested.fields().source.as_ref() {
                    if catalog.fields().source.as_ref() != Some(source) {
                        row.kind = "external_post".into();
                        row.post_magnet = Some(feedtorrent_bep::bep46::format_magnet(source));
                    }
                }
            }
        }
        row
    }

    pub(crate) fn catalog_edges(&self, id: &str) -> Result<BTreeSet<String>> {
        self.record(id)?;
        let info = self
            .native
            .info_bytes(id)?
            .context("Waiting for catalog metadata")?;
        let catalog = Feed::from_info(&info)?;
        let fields = catalog.fields();
        let mut children: BTreeSet<_> = [fields.previous.as_ref(), fields.archive_next.as_ref()]
            .into_iter()
            .flatten()
            .map(|link| feedtorrent_posts::hex(&link.infohash()))
            .collect();
        for entry in catalog.items() {
            if let Ok(bytes) = self.content_entry_data(id, entry) {
                if let ItemContent::Torrent(item) = bep49::inspect_item(&bytes) {
                    children.insert(feedtorrent_posts::hex(&item.infohash()));
                }
            }
        }
        Ok(children)
    }

    pub fn entry_by_path(&self, id: &str, path: &str) -> Result<Option<EntryView>> {
        if !valid_id(id) {
            bail!("Invalid torrent identifier")
        }
        self.record(id)?;
        let info = self
            .native
            .info_bytes(id)?
            .context("Waiting for catalog metadata")?;
        let catalog = Feed::from_info(&info)?;
        let mut matches = catalog
            .items()
            .filter(|entry| entry.path().join("/") == path);
        let Some(entry) = matches.next() else {
            return Ok(None);
        };
        if matches.next().is_some() {
            bail!("Ambiguous catalog link")
        }
        Ok(Some(self.content_entry(id, &catalog, entry)))
    }

    pub fn link_targets(
        &self,
        id: &str,
        paths: &[String],
    ) -> Result<BTreeMap<String, LibraryTarget>> {
        if !valid_id(id) {
            bail!("Invalid torrent identifier");
        }
        self.native.ensure(id)?;
        let Some(info) = self.native.info_bytes(id)? else {
            return Ok(Default::default());
        };
        let Ok(catalog) = Feed::from_info(&info) else {
            return Ok(Default::default());
        };
        let paths: BTreeSet<_> = paths.iter().map(String::as_str).collect();
        let mut matches = BTreeMap::new();
        for entry in catalog.items() {
            let path = entry.path()[0].as_str();
            if paths.contains(path) {
                matches
                    .entry(path)
                    .and_modify(|candidate| *candidate = None)
                    .or_insert(Some(entry));
            }
        }
        Ok(matches
            .into_iter()
            .filter_map(|(path, entry)| {
                let target = self.content_entry(id, &catalog, entry?).library_target()?;
                Some((path.to_owned(), target))
            })
            .collect())
    }

    pub fn read_content(&self, id: &str, parent: Option<&str>, offset: usize) -> Result<Value> {
        self.read_indexed_content(id, parent, None, offset)
    }

    pub fn read_indexed_content(
        &self,
        id: &str,
        parent: Option<&str>,
        index: Option<usize>,
        offset: usize,
    ) -> Result<Value> {
        if !valid_id(id) || parent.is_some_and(|p| !valid_id(p)) {
            bail!("Invalid torrent identifier")
        }
        let reference = parent
            .map(|parent| self.content_reference(parent, id, index))
            .transpose()?;
        let mut value = if let Some(value) = reference {
            value
        } else {
            json!({"id":id,"files":[],"entries":[],"count":0,"offset":offset,"body":null,"body_state":"metadata","body_error":"","error":""})
        };
        let Some(t) = self.view.transfers.iter().find(|t| t.id == id) else {
            if parent.is_none() {
                bail!("Torrent unavailable")
            };
            return Ok(value);
        };
        self.record(id)?;
        value["name"] = json!(t.name);
        value["is_private"] = json!(t.is_private);
        value["total"] = if t.files.is_empty() {
            Value::Null
        } else {
            json!(t.total)
        };
        let info = self.native.info_bytes(id)?;
        let catalog = info.as_deref().and_then(|info| Feed::from_info(info).ok());
        let dates = catalog.as_ref().and_then(|feed| self.dates(id, feed));
        value["created_at"] = if catalog.is_some() {
            json!(dates.and_then(|d| d.created_at))
        } else {
            json!(self
                .native
                .description(id)
                .ok()
                .and_then(|d| d.creation_date))
        };
        value["updated_at"] = json!(dates.map(|d| d.updated_at));
        value["kind"] = json!(if catalog.is_some() {
            "catalog"
        } else {
            "torrent"
        });
        value["files"]=json!(t.files.iter().enumerate().filter(|(_,f)|!(body_file(&f.name,&t.name) || catalog.is_some() && dates_file(&f.name,&t.name))).map(|(index,f)|json!({"index":index,"name":f.name,"length":f.length,"verified":f.verified,"ready":f.ready})).collect::<Vec<_>>());
        if let Some(catalog) = catalog.as_ref() {
            value["catalog_magnet"] = json!(catalog
                .fields()
                .source
                .as_ref()
                .map(feedtorrent_bep::bep46::format_magnet));
            let items: Vec<_> = catalog.items().collect();
            value["count"] = json!(items.len());
            value["offset"] = json!(offset);
            value["entries"] = json!(items
                .iter()
                .skip(offset)
                .take(100)
                .map(|entry| self.content_entry(id, catalog, entry))
                .collect::<Vec<_>>());
            value["previous"] = json!(catalog
                .fields()
                .previous
                .as_ref()
                .map(|p| feedtorrent_posts::hex(&p.infohash())));
            value["archive"] = json!(catalog
                .fields()
                .archive_next
                .as_ref()
                .map(|p| feedtorrent_posts::hex(&p.infohash())));
        }
        self.add_body_source(id, t, info.is_some(), &mut value)?;
        Ok(value)
    }

    pub(crate) fn read_body_source(&self, id: &str) -> Result<Value> {
        if !valid_id(id) {
            bail!("Invalid torrent identifier")
        }
        let transfer = self
            .view
            .transfers
            .iter()
            .find(|t| t.id == id)
            .context("Torrent unavailable")?;
        self.record(id)?;
        let mut value = json!({"body":null,"body_error":""});
        self.add_body_source(
            id,
            transfer,
            self.native.info_bytes(id)?.is_some(),
            &mut value,
        )?;
        Ok(value)
    }

    fn add_body_source(
        &self,
        id: &str,
        transfer: &Transfer,
        has_info: bool,
        value: &mut Value,
    ) -> Result<()> {
        let bodies: Vec<_> = transfer
            .files
            .iter()
            .filter(|f| body_file(&f.name, &transfer.name))
            .collect();
        value["body_state"] = json!(if !has_info {
            "metadata"
        } else if bodies.is_empty() {
            "absent"
        } else {
            "pending"
        });
        if bodies.len() > 1 {
            value["body_state"] = json!("error");
            value["body_error"] = json!("Torrent contains multiple Markdown bodies");
        } else if let Some(file) = bodies.first() {
            if file.length > feedtorrent_posts::publishing::MAX_BODY as u64 {
                value["body_state"] = json!("error");
                value["body_error"] = json!("Markdown exceeds 1 MiB");
            } else if file.ready && transfer.state != "Checking" && transfer.error.is_empty() {
                let native = self.native.file_by_name(id, &file.name)?;
                if native.verified == native.length {
                    value["body_path"] = json!(self.native.resource(id, &native.name)?);
                    value["body_state"] = json!("ready");
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::body_file;

    #[test]
    fn body_is_only_the_exact_metadata_convention() {
        assert!(body_file("metadata/body.md", "Archive"));
        assert!(body_file("Archive/metadata/body.md", "Archive"));
        for path in [
            "body.md",
            "Archive/body.md",
            "Other/metadata/body.md",
            "Archive/metadata/BODY.md",
            "Archive/metadata/body.md.txt",
            "ArchiveX/metadata/body.md",
        ] {
            assert!(!body_file(path, "Archive"), "{path}");
        }
    }
}
