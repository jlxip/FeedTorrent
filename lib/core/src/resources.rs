use crate::{
    application::State,
    content::{Backend, Description, FileLayout, Reader, Snapshot},
    publishing::{self, PageRef},
    transfer::{TorrentFile, Transfer},
};
use anyhow::{bail, Context, Result};
use feedtorrent_bep::bep49::{EntryKind, Feed};
use feedtorrent_posts::{publishing::Previous, PostManager};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
};
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Need {
    Metainfo {
        id: String,
    },
    File {
        id: String,
        index: usize,
        limit: usize,
    },
}
impl Need {
    pub fn key(&self) -> String {
        match self {
            Self::Metainfo { id } => format!("meta/{id}"),
            Self::File { id, index, .. } => format!("file/{id}/{index}"),
        }
    }
}
pub(crate) fn materialize_body(
    native: &Materialized<'_>,
    id: &str,
    mut value: Value,
) -> Result<Value> {
    if let Some(key) = value.as_object_mut().unwrap().remove("body_path") {
        let index = key
            .as_str()
            .and_then(|path| path.rsplit('/').next())
            .context("Invalid body resource")?
            .parse::<usize>()?;
        match native.read_file(id, index, feedtorrent_posts::publishing::MAX_BODY) {
            Ok(bytes) => match std::str::from_utf8(&bytes)
                .context("Markdown must be UTF-8")
                .and_then(crate::publishing::preview)
            {
                Ok(mut parsed) => value["body"] = parsed["body"].take(),
                Err(error) => {
                    value["body_state"] = json!("error");
                    value["body_error"] = json!(format!("{error:#}"));
                }
            },
            Err(error) => {
                value["body_state"] = json!("pending");
                value["body_error"] = json!(error.to_string());
            }
        }
    }
    Ok(value)
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Data {
    pub bytes: Option<Vec<u8>>,
    pub error: Option<String>,
}
pub type ReadFile<'a> = dyn Fn(usize, usize) -> Result<Vec<u8>> + 'a;
pub struct Materialized<'a> {
    pub read: Option<&'a ReadFile<'a>>,
    pub view: &'a Snapshot<'a>,
    pub data: BTreeMap<String, Data>,
    pub needs: RefCell<BTreeSet<Need>>,
}
impl Materialized<'_> {
    fn get(&self, need: Need) -> Result<&[u8]> {
        if let Some(data) = self.data.get(&need.key()) {
            if let Some(bytes) = &data.bytes {
                return Ok(bytes);
            }
            bail!(
                "{}",
                data.error.as_deref().unwrap_or("Resource unavailable")
            );
        }
        self.needs.borrow_mut().insert(need);
        bail!("Resource pending")
    }
    fn meta(&self, id: &str) -> Result<Value> {
        let bytes = self.get(Need::Metainfo { id: id.into() })?;
        let value = crate::metadata::inspect(bytes)?;
        if value["id"] != id {
            bail!("Torrent identity mismatch");
        }
        Ok(value)
    }
    fn transfer(&self, id: &str) -> Result<&Transfer> {
        self.view
            .transfers
            .iter()
            .find(|t| t.id == id)
            .context("Transfer not found")
    }
}
impl Backend for Materialized<'_> {
    fn reference_start(&self, parent: &str) -> usize {
        // A hash-only lookup keeps just the current candidate between rounds.
        let prefix = format!("file/{parent}/");
        self.data
            .keys()
            .filter_map(|k| k.strip_prefix(&prefix)?.parse::<usize>().ok())
            .min()
            .unwrap_or(0)
    }
    fn pending(&self) -> bool {
        !self.needs.borrow().is_empty()
    }
    fn ensure(&self, id: &str) -> Result<()> {
        self.transfer(id).map(|_| ())
    }
    fn info_bytes(&self, id: &str) -> Result<Option<Vec<u8>>> {
        let Ok(bytes) = self.get(Need::Metainfo { id: id.into() }) else {
            return Ok(None);
        };
        use feedtorrent_bep::bep49::{inspect_item, ItemContent};
        let ItemContent::Torrent(item) = inspect_item(bytes) else {
            bail!("Invalid torrent metainfo");
        };
        if feedtorrent_posts::hex(&item.infohash()) != id {
            bail!("Torrent identity mismatch");
        }
        Ok(Some(item.info().to_vec()))
    }
    fn file_at(&self, id: &str, index: usize) -> Result<TorrentFile> {
        self.transfer(id)?
            .files
            .get(index)
            .cloned()
            .context("File unavailable")
    }
    fn file_layout<'a>(
        &self,
        transfer: &'a Transfer,
        catalog: Option<&Feed>,
    ) -> Result<FileLayout<'a>> {
        let slot = |index: usize| transfer.files.get(index).map(|file| (index, file));
        if let Some(feed) = catalog {
            return Ok(FileLayout {
                creation_date: None,
                files: feed
                    .entries()
                    .iter()
                    .filter(|entry| entry.kind() != EntryKind::Padding)
                    .filter_map(|entry| slot(entry.index()))
                    .collect(),
            });
        }
        let meta = self.meta(&transfer.id)?;
        let files = crate::metadata::payload_entries(&meta)?
            .filter_map(|(index, _)| slot(index))
            .collect();
        Ok(FileLayout {
            creation_date: meta["creation_date"].as_u64(),
            files,
        })
    }
    fn inspect(&self, data: &[u8]) -> Result<Description> {
        crate::metadata::describe(&crate::metadata::inspect(data)?)
    }
    fn read_file(&self, id: &str, index: usize, limit: usize) -> Result<Vec<u8>> {
        if let Some(read) = self.read {
            self.transfer(id)?;
            return read(index, limit);
        }
        let data = self.get(Need::File {
            id: id.into(),
            index,
            limit,
        })?;
        if data.len() > limit {
            bail!("Content metadata exceeds limit");
        }
        Ok(data.to_vec())
    }
    fn body_resource(&self, id: &str, index: usize, file: &TorrentFile) -> Result<Option<String>> {
        Ok((file.verified == file.length).then(|| {
            Need::File {
                id: id.into(),
                index,
                limit: feedtorrent_posts::publishing::MAX_BODY,
            }
            .key()
        }))
    }
}
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Query {
    Retention,
    Reference {
        parent: String,
        id: String,
        index: Option<usize>,
    },
    Content {
        id: String,
        parent: Option<String>,
        index: Option<usize>,
        pointer: Option<crate::content::HistoryPointer>,
        #[serde(default)]
        offset: usize,
    },
    Entry {
        id: String,
        path: String,
    },
    LinkTargets {
        id: String,
        paths: Vec<String>,
    },
    Body {
        post: String,
        id: String,
    },
    Dates {
        id: String,
    },
    History {
        post_kind: String,
        id: String,
    },
    Library,
    OwnPost {
        id: String,
    },
    OwnPrevious {
        id: String,
    },
}
pub fn query(
    state: &State,
    manager: &PostManager,
    transfers: Vec<Transfer>,
    data: BTreeMap<String, Data>,
    query: Query,
) -> Result<Value> {
    query_with_projection(state, manager, transfers, data, query, false)
}

/// The editor consumes only the final post view. Keep the confirmed
/// catalogs local while resolving its metadata and dates.
pub fn query_with_projection(
    state: &State,
    manager: &PostManager,
    mut transfers: Vec<Transfer>,
    data: BTreeMap<String, Data>,
    query: Query,
    post_only: bool,
) -> Result<Value> {
    for transfer in &mut transfers {
        state.retention.decorate(transfer);
    }
    let library = matches!(query, Query::Library | Query::History { .. });
    let posts = if library { manager.views() } else { Vec::new() };
    let publishing = if library {
        crate::publishing::summary(&state.library, String::new())
    } else {
        Default::default()
    };
    let view = Snapshot {
        transfers: &transfers,
        posts: &posts,
        publishing: &publishing,
    };
    let native = Materialized {
        read: None,
        view: &view,
        data,
        needs: RefCell::new(BTreeSet::new()),
    };
    let reader = Reader {
        view: &view,
        native: &native,
    };
    let load_previous = |page: &PageRef| -> Result<Previous> {
        let dates = reader.catalog_dates(&page.hash);
        let bytes = native.get(Need::Metainfo {
            id: page.hash.clone(),
        })?;
        Ok(Previous {
            fingerprint: page.fingerprint.clone(),
            metainfo: bytes.to_vec(),
            dates,
        })
    };
    let value = (|| -> Result<Value> {
        Ok(match query {
            Query::Retention => json!(crate::retention::scan_catalogs(&reader)),
            Query::Reference { parent, id, index } => {
                reader.reference_source(&parent, &id, index)?;
                json!({"ok":true})
            }
            Query::Content {
                id,
                parent,
                index,
                pointer,
                offset,
            } => materialize_body(
                &native,
                &id,
                reader.read_selected_content(&id, parent.as_deref(), index, pointer, offset)?,
            )?,
            Query::Entry { id, path } => json!(reader.entry_by_path(&id, &path)?),
            Query::LinkTargets { id, paths } => json!(reader.link_targets(&id, &paths)?),
            Query::Body { post, id } => {
                manager.page(&post, &id, 0)?;
                reader.read_catalog_body(&id)?
            }
            Query::Dates { id } => {
                let dates = reader.catalog_dates(&id);
                json!({"created_at":dates.and_then(|d|d.created_at),"updated_at":dates.map(|d|d.updated_at)})
            }
            Query::History { post_kind, id } => reader.read_post_history(&post_kind, &id)?,
            Query::Library => json!(crate::library::project(&view)),
            Query::OwnPrevious { id } => {
                let f = state.library.posts.get(&id).context("Own post not found")?;
                json!({"previous":publishing::previous_pages(f, load_previous)?})
            }
            Query::OwnPost { id } => {
                let f = state.library.posts.get(&id).context("Own post not found")?;
                let result = publishing::reader_post(f, load_previous);
                if !post_only {
                    serde_json::to_value(result)?
                } else if native.pending() {
                    Value::Null
                } else {
                    let mut view = json!({});
                    view["post"] = result.post;
                    view
                }
            }
        })
    })();
    let needs = native.needs.into_inner();
    let value = match value {
        Ok(value) => value,
        Err(_) if !needs.is_empty() => Value::Null,
        Err(error) => return Err(error),
    };
    Ok(json!({"value":value,"needs":needs}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use feedtorrent_bep::bep49::{BuildEntry, FeedBuilder};

    #[test]
    fn unreadable_markdown_does_not_hide_other_files() {
        for (body, expected) in [
            (vec![255, 254, 253], "Markdown must be UTF-8"),
            (
                "> ".repeat(70).into_bytes(),
                "Markdown structure exceeds presentation limits",
            ),
        ] {
            let mut builder = FeedBuilder::new("Notes");
            builder.entries = vec![
                BuildEntry::file(vec!["metadata".into(), "body.md".into()], body.len() as u64),
                BuildEntry::file(vec!["notes.txt".into()], 3),
            ];
            let items = [body.as_slice(), b"abc"];
            let pack = builder
                .build(|i| Ok(std::io::Cursor::new(items[i])))
                .unwrap();
            let id = feedtorrent_posts::hex(&pack.feed.infohash());
            let meta = crate::metadata::inspect(&pack.metainfo).unwrap();
            let transfer = Transfer {
                id: id.clone(),
                name: "Notes".into(),
                files: crate::post_read::files(&meta).unwrap(),
                ..Default::default()
            };
            let mut data = BTreeMap::from([(
                format!("meta/{id}"),
                Data {
                    bytes: Some(pack.metainfo.clone()),
                    error: None,
                },
            )]);
            let request = |data| {
                query(
                    &State::web(),
                    &PostManager::new(),
                    vec![transfer.clone()],
                    data,
                    Query::Content {
                        id: id.clone(),
                        parent: None,
                        index: None,
                        pointer: None,
                        offset: 0,
                    },
                )
                .unwrap()
            };
            let mut pending = request(data.clone());
            assert_eq!(pending["value"]["body_state"], "pending");
            let needs: Vec<Need> = serde_json::from_value(pending["needs"].take()).unwrap();
            assert!(needs.contains(&Need::File {
                id: id.clone(),
                index: 0,
                limit: feedtorrent_posts::publishing::MAX_BODY,
            }));
            for need in needs {
                let Need::File { index, .. } = need else {
                    panic!("Unexpected resource")
                };
                let bytes = items[index];
                data.insert(
                    need.key(),
                    Data {
                        bytes: Some(bytes.to_vec()),
                        error: None,
                    },
                );
            }
            let result = request(data);
            let value = &result["value"];
            assert_eq!(result["needs"], json!([]));
            assert_eq!(value["body_state"], "error");
            assert!(value["body_error"].as_str().unwrap().contains(expected));
            assert_eq!(value.get("body"), Some(&Value::Null));
            assert!(value.get("body_path").is_none());
            assert_eq!(value["files"][0]["name"], "Notes/notes.txt");
            assert_eq!(value["entries"][0]["name"], "notes.txt");
            assert_eq!(value["entries"][0]["kind"], "file");
            assert_eq!(value["entries"][0]["error"], "");

            let local = crate::post_read::query(
                pack.metainfo,
                &id,
                &transfer.name,
                transfer.total,
                transfer.files,
                crate::post_read::Source::Local(&|index, _| Ok(items[index].to_vec())),
                crate::post_read::Query::Page { offset: 0 },
            )
            .unwrap()
            .into_json();
            assert_eq!(local, result);
        }
    }

    #[test]
    fn retention_requests_verified_files_together_and_reports_unreadable_entries() {
        let mut builder = FeedBuilder::new("Models");
        for name in ["one", "two", "three"] {
            builder.entries.push(BuildEntry::file(vec![name.into()], 3));
        }
        let pack = builder.build(|_| Ok(std::io::Cursor::new(b"abc"))).unwrap();
        let id = feedtorrent_posts::hex(&pack.feed.infohash());
        let meta = crate::metadata::inspect(&pack.metainfo).unwrap();
        let transfer = Transfer {
            id: id.clone(),
            files: crate::post_read::files(&meta).unwrap(),
            error: "Earlier connection failed".into(),
            ..Default::default()
        };
        let request = |data| {
            query(
                &State::web(),
                &PostManager::new(),
                vec![transfer.clone()],
                data,
                Query::Retention,
            )
            .unwrap()
        };
        let mut data = BTreeMap::from([(
            format!("meta/{id}"),
            Data {
                bytes: Some(pack.metainfo),
                error: None,
            },
        )]);
        let result = request(data.clone());
        assert_eq!(result["needs"].as_array().unwrap().len(), 3);
        for index in 0..3 {
            data.insert(
                format!("file/{id}/{index}"),
                Data {
                    bytes: Some(b"abc".to_vec()),
                    error: None,
                },
            );
        }
        let available = request(data.clone());
        assert_eq!(available["needs"], json!([]));
        assert!(available["value"].get("unavailable").is_none());
        data.insert(
            format!("file/{id}/1"),
            Data {
                bytes: None,
                error: Some("File busy".into()),
            },
        );
        let busy = request(data);
        assert_eq!(busy["needs"], json!([]));
        assert_eq!(busy["value"]["unavailable"][&id], "File busy");
    }
}
