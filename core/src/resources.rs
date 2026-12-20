use crate::{
    application::State,
    content::{Backend, Description, Reader, Snapshot},
    transfer::{TorrentFile, Transfer},
};
use anyhow::{bail, Context, Result};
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
fn materialize_body(native: &Materialized<'_>, id: &str, mut value: Value) -> Result<Value> {
    if let Some(key) = value.as_object_mut().unwrap().remove("body_path") {
        let index = key
            .as_str()
            .and_then(|path| path.rsplit('/').next())
            .context("Invalid body resource")?
            .parse::<usize>()?;
        match native.read_file(id, index, feedtorrent_posts::publishing::MAX_BODY) {
            Ok(bytes) => {
                let text = std::str::from_utf8(&bytes).context("Markdown must be UTF-8")?;
                value["body"] = json!(feedtorrent_posts::markdown::parse(text)?);
            }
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
pub struct Materialized<'a> {
    pub view: &'a Snapshot,
    pub data: BTreeMap<String, Data>,
    pub needs: RefCell<BTreeSet<Need>>,
}
impl Materialized<'_> {
    fn get(&self, need: Need) -> Result<Vec<u8>> {
        if let Some(data) = self.data.get(&need.key()) {
            if let Some(bytes) = &data.bytes {
                return Ok(bytes.clone());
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
        let value = crate::metadata::inspect(&bytes)?;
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
fn describe(meta: Value) -> Result<Description> {
    Ok(Description {
        id: meta["id"]
            .as_str()
            .context("Missing torrent identity")?
            .into(),
        name: meta["name"].as_str().context("Missing name")?.into(),
        total: meta["total"].as_u64().context("Missing total")?,
        error: String::new(),
        is_private: meta["is_private"].as_bool().unwrap_or(false),
        creation_date: meta["creation_date"].as_u64(),
        files: meta["entries"]
            .as_array()
            .context("Missing file entries")?
            .iter()
            .map(|e| {
                Ok(feedtorrent_posts::FileDescription {
                    name: e["path"]
                        .as_array()
                        .context("Missing path")?
                        .iter()
                        .map(|p| p.as_str().unwrap_or_default())
                        .collect::<Vec<_>>()
                        .join("/"),
                    length: e["length"].as_u64().context("Missing file length")?,
                })
            })
            .collect::<Result<_>>()?,
    })
}
impl Backend for Materialized<'_> {
    fn ensure(&self, id: &str) -> Result<()> {
        self.transfer(id).map(|_| ())
    }
    fn info_bytes(&self, id: &str) -> Result<Option<Vec<u8>>> {
        match self.meta(id) {
            Ok(meta) => Ok(Some(serde_json::from_value(meta["info"].clone())?)),
            Err(_) => Ok(None),
        }
    }
    fn file_at(&self, id: &str, index: usize) -> Result<TorrentFile> {
        self.transfer(id)?
            .files
            .get(index)
            .cloned()
            .context("File unavailable")
    }
    fn file_by_name(&self, id: &str, name: &str) -> Result<TorrentFile> {
        self.transfer(id)?
            .files
            .iter()
            .find(|f| f.name == name)
            .cloned()
            .context("File unavailable")
    }
    fn description(&self, id: &str) -> Result<Description> {
        describe(self.meta(id)?)
    }
    fn inspect(&self, data: &[u8]) -> Result<Description> {
        describe(crate::metadata::inspect(data)?)
    }
    fn read_file(&self, id: &str, index: usize, limit: usize) -> Result<Vec<u8>> {
        let data = self.get(Need::File {
            id: id.into(),
            index,
            limit,
        })?;
        if data.len() > limit {
            bail!("Content metadata exceeds limit");
        }
        Ok(data)
    }
    fn resource(&self, id: &str, name: &str) -> Result<String> {
        let t = self.transfer(id)?;
        let index = t
            .files
            .iter()
            .position(|f| f.name == name)
            .context("File unavailable")?;
        Ok(Need::File {
            id: id.into(),
            index,
            limit: feedtorrent_posts::publishing::MAX_BODY,
        }
        .key())
    }
}
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Query {
    Retention,
    Reference {
        parent: String,
        id: String,
    },
    Content {
        id: String,
        parent: Option<String>,
        #[serde(default)]
        offset: usize,
    },
    LinkTargets {
        id: String,
        paths: Vec<String>,
    },
    Body {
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
    mut transfers: Vec<Transfer>,
    data: BTreeMap<String, Data>,
    query: Query,
) -> Result<Value> {
    for transfer in &mut transfers {
        state.retention.decorate(transfer);
    }
    let view = Snapshot {
        transfers,
        posts: manager.views(),
        publishing: crate::publishing::summary(&state.library, String::new()),
    };
    let native = Materialized {
        view: &view,
        data,
        needs: RefCell::new(BTreeSet::new()),
    };
    let reader = Reader {
        view: &view,
        native: &native,
    };
    let value = (|| -> Result<Value> {
        Ok(match query {
            Query::Retention => json!({"edges":crate::retention::scan_catalogs(&reader)}),
            Query::Reference { parent, id } => {
                reader.content_reference(&parent, &id)?;
                json!({"ok":true})
            }
            Query::Content { id, parent, offset } => materialize_body(
                &native,
                &id,
                reader.read_content(&id, parent.as_deref(), offset)?,
            )?,
            Query::LinkTargets { id, paths } => json!(reader.link_targets(&id, &paths)?),
            Query::Body { id } => materialize_body(&native, &id, reader.read_body_source(&id)?)?,
            Query::Dates { id } => {
                let dates = reader.catalog_dates(&id);
                json!({"created_at":dates.and_then(|d|d.created_at),"updated_at":dates.map(|d|d.updated_at)})
            }
            Query::History { post_kind, id } => reader.read_post_history(&post_kind, &id)?,
            Query::Library => json!(crate::library::project(&view)),
            Query::OwnPrevious { id } => {
                let f = state.library.posts.get(&id).context("Own post not found")?;
                let mut previous = BTreeMap::new();
                for (page, p) in &f.pages {
                    let dates = reader.catalog_dates(&p.hash);
                    let bytes = native.get(Need::Metainfo { id: p.hash.clone() })?;
                    previous.insert(
                        *page,
                        Previous {
                            fingerprint: p.fingerprint.clone(),
                            metainfo: bytes,
                            dates,
                        },
                    );
                }
                json!({"previous":previous})
            }
            Query::OwnPost { id } => {
                let f = state.library.posts.get(&id).context("Own post not found")?;
                let mut previous = BTreeMap::new();
                let mut dates = BTreeMap::new();
                if let Some(published) = crate::publishing::confirmed(f) {
                    for (page, p) in published.pages {
                        let date = reader.catalog_dates(&p.hash);
                        dates.insert(page, date);
                        if let Ok(bytes) = native.get(Need::Metainfo { id: p.hash }) {
                            previous.insert(
                                page,
                                Previous {
                                    fingerprint: p.fingerprint,
                                    metainfo: bytes,
                                    dates: date,
                                },
                            );
                        }
                    }
                }
                // Return both the reader view and physical context used by the shared builder.
                json!({"post":crate::publishing::reader_draft(f,&previous,dates)?,"previous":previous})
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
