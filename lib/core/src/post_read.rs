use crate::{
    content::{CatalogReference, Reader, Snapshot},
    resources::{materialize_body, Data, Materialized},
    source_preview,
    transfer::{TorrentFile, Transfer},
};
use anyhow::{bail, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

pub const CACHE_BYTES: u64 = 64 * 1024 * 1024;
pub const AUTOMATIC_BYTES: u64 = feedtorrent_posts::DEFAULT_LIMIT;

#[derive(Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Query {
    Page { offset: usize },
    Reference { id: String, index: Option<usize> },
    Entry { path: String },
    LinkTargets { paths: Vec<String> },
    Image { path: String },
}

pub fn inspect(source: &str, id: &str, metainfo: &[u8], approved: Option<&str>) -> Result<Value> {
    let mut meta = source_preview::metadata(source, id, metainfo)?;
    if meta["catalog"] != true {
        bail!("Invalid post catalog");
    }
    let size = meta["total"].as_u64().context("Catalog size unavailable")?;
    meta["allowed"] = json!(size <= AUTOMATIC_BYTES || approved == Some(id));
    Ok(meta)
}

pub fn files(meta: &Value) -> Result<Vec<TorrentFile>> {
    let count = meta["piece_count"]
        .as_u64()
        .context("Missing piece count")? as usize;
    crate::metadata::verified_files(meta, &vec![true; count])
}

pub enum Source<'a> {
    Supplied(BTreeMap<String, Data>),
    Local(&'a crate::resources::ReadFile<'a>),
}

// Only serialize torrent bytes at the client boundary. A native child load
// can pass the verified metainfo straight to the backend.
pub enum Answer {
    Value(Value),
    Reference { index: usize, metainfo: Vec<u8> },
    Needs(BTreeSet<crate::resources::Need>),
}

impl Answer {
    pub fn into_json(self) -> Value {
        match self {
            Self::Value(value) => json!({"value":value,"needs":[]}),
            Self::Reference { index, metainfo } => {
                json!({"value":metainfo,"source_index":index,"needs":[]})
            }
            Self::Needs(needs) => json!({"needs":needs}),
        }
    }
}

pub fn query(
    metainfo: Vec<u8>,
    id: &str,
    name: &str,
    total: u64,
    files: Vec<TorrentFile>,
    source: Source<'_>,
    query: Query,
) -> Result<Answer> {
    let (mut data, read) = match source {
        Source::Supplied(data) => (data, None),
        Source::Local(reader) => (BTreeMap::new(), Some(reader)),
    };
    data.insert(
        format!("meta/{id}"),
        Data {
            bytes: Some(metainfo),
            error: None,
        },
    );
    let view = Snapshot {
        transfers: &[Transfer {
            id: id.into(),
            name: name.into(),
            total,
            files,
            ..Default::default()
        }],
        posts: &[],
        publishing: &crate::publishing::View::default(),
    };
    let backend = Materialized {
        read,
        view: &view,
        data,
        needs: Default::default(),
    };
    let reader = Reader {
        view: &view,
        native: &backend,
    };
    let answer = (|| -> Result<Answer> {
        let value = match query {
            Query::Page { offset } => {
                materialize_body(&backend, id, reader.read_content(id, None, offset)?)?
            }
            Query::Entry { path } => json!(reader
                .entry_by_path(id, &path)?
                .context("Link unavailable")?),
            Query::Reference { id: child, index } => {
                let CatalogReference::Torrent { index, metainfo } =
                    reader.reference_source(id, &child, index)?
                else {
                    bail!("Catalog entry has no verified metainfo");
                };
                return Ok(Answer::Reference { index, metainfo });
            }
            Query::LinkTargets { paths } => json!(reader.link_targets(id, &paths)?),
            Query::Image { path } => {
                let feed = reader.read_catalog(id)?.context("Invalid post catalog")?;
                let padding: Vec<_> = feed
                    .entries()
                    .iter()
                    .filter(|entry| entry.kind() == feedtorrent_bep::bep49::EntryKind::Padding)
                    .map(|entry| entry.index())
                    .collect();
                json!(
                    crate::images::torrent_source(view.transfers, id, &path, &padding)?
                        .map(|(index, _, length)| (index, length))
                )
            }
        };
        Ok(Answer::Value(value))
    })();
    let needs = backend.needs.into_inner();
    if needs.is_empty() {
        answer
    } else {
        Ok(Answer::Needs(needs))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use feedtorrent_bep::bep49::{BuildEntry, FeedBuilder};

    #[test]
    fn reading_limit_counts_padding_and_approval_applies_only_to_the_requested_catalog() {
        for length in [AUTOMATIC_BYTES - 1, AUTOMATIC_BYTES, AUTOMATIC_BYTES + 1] {
            let mut builder = FeedBuilder::new("Models");
            builder
                .entries
                .push(BuildEntry::file(vec!["catalog.bin".into()], length));
            let catalog = builder
                .build(|_| Ok(std::io::repeat(7).take(length)))
                .unwrap();
            let id = feedtorrent_posts::hex(&catalog.feed.infohash());
            let uri = format!("magnet:?xt=urn:btih:{id}");
            let metadata = inspect(&uri, &id, &catalog.metainfo, None).unwrap();
            assert!(metadata["total"].as_u64().unwrap() >= length);
            assert_eq!(metadata["allowed"], length <= AUTOMATIC_BYTES);
            assert_eq!(
                inspect(&uri, &id, &catalog.metainfo, Some(&"0".repeat(40))).unwrap()["allowed"],
                metadata["allowed"]
            );
            assert_eq!(
                inspect(&uri, &id, &catalog.metainfo, Some(&id)).unwrap()["allowed"],
                true
            );
        }
    }

    #[test]
    fn padding_cannot_shadow_the_body_or_its_dates() {
        let dates = br#"{"created_at":12,"updated_at":34}"#;
        let path = |name: &str| vec!["metadata".into(), name.into()];
        let mut builder = FeedBuilder::new("Notes");
        builder.entries = vec![
            BuildEntry {
                path: path("body.md"),
                ..BuildEntry::padding(3)
            },
            BuildEntry {
                path: path("dates.json"),
                ..BuildEntry::padding(4)
            },
            BuildEntry::file(path("body.md"), 6),
            BuildEntry::file(path("dates.json"), dates.len() as u64),
        ];
        let bytes = |index| match index {
            2 => b"# Real".as_slice(),
            3 => dates.as_slice(),
            _ => panic!("read padding at {index}"),
        };
        let pack = builder
            .build(|i| Ok(std::io::Cursor::new(bytes(i))))
            .unwrap();
        let id = feedtorrent_posts::hex(&pack.feed.infohash());
        let meta = crate::metadata::inspect(&pack.metainfo).unwrap();
        let answer = query(
            pack.metainfo,
            &id,
            "Notes",
            pack.feed.total_length(),
            files(&meta).unwrap(),
            Source::Local(&|index, _| Ok(bytes(index).to_vec())),
            Query::Page { offset: 0 },
        )
        .unwrap()
        .into_json();
        let page = &answer["value"];
        assert_eq!(page["body"]["children"][0]["children"][0]["text"], "Real");
        assert_eq!(page["created_at"], 12);
        assert_eq!(page["updated_at"], 34);
        assert_eq!(page["files"], json!([]));
        assert_eq!(
            crate::content::catalog_body_entry(&pack.feed)
                .unwrap()
                .unwrap()
                .index(),
            2
        );
    }

    #[test]
    fn catalog_references_only_read_the_requested_candidate_and_verify_its_identity() {
        let mut builder = FeedBuilder::new("Child");
        builder
            .entries
            .push(BuildEntry::file(vec!["child.txt".into()], 3));
        let child = builder.build(|_| Ok(std::io::Cursor::new(b"abc"))).unwrap();
        let child_id = feedtorrent_posts::hex(&child.feed.infohash());
        let mut builder = FeedBuilder::new("Parent");
        let items: [&[u8]; 3] = [b"not a torrent", &child.metainfo, b"other"];
        for (i, data) in items.iter().enumerate() {
            builder.entries.push(BuildEntry::file(
                vec![format!("file{i}")],
                data.len() as u64,
            ));
        }
        let parent = builder
            .build(|i| Ok(std::io::Cursor::new(items[i])))
            .unwrap();
        let id = feedtorrent_posts::hex(&parent.feed.infohash());
        let meta = inspect(
            &format!("magnet:?xt=urn:btih:{id}"),
            &id,
            &parent.metainfo,
            None,
        )
        .unwrap();
        let read = |source, query_type| {
            query(
                parent.metainfo.clone(),
                &id,
                "Parent",
                meta["total"].as_u64().unwrap(),
                files(&meta).unwrap(),
                source,
                query_type,
            )
            .map(Answer::into_json)
        };
        let reference = |index| Query::Reference {
            id: child_id.clone(),
            index,
        };
        let candidate = |index: usize| {
            Source::Supplied(BTreeMap::from([(
                format!("file/{id}/{index}"),
                Data {
                    bytes: Some(items[index].to_vec()),
                    error: None,
                },
            )]))
        };
        let first = read(Source::Supplied(BTreeMap::new()), reference(None)).unwrap();
        assert_eq!(first["needs"].as_array().unwrap().len(), 1);
        assert_eq!(first["needs"][0]["index"], 0);
        let second = read(candidate(0), reference(None)).unwrap();
        assert_eq!(second["needs"].as_array().unwrap().len(), 1);
        assert_eq!(second["needs"][0]["index"], 1);
        let direct = read(Source::Supplied(BTreeMap::new()), reference(Some(1))).unwrap();
        assert_eq!(direct["needs"], second["needs"]);
        assert!(read(candidate(0), reference(Some(0))).is_err());
        assert!(read(
            candidate(1),
            Query::Reference {
                id: "f".repeat(40),
                index: Some(1)
            }
        )
        .is_err());
        let found = read(candidate(1), reference(None)).unwrap();
        assert_eq!(found["source_index"], 1);
        assert_eq!(found["value"], json!(child.metainfo));
        let exact = read(
            candidate(1),
            Query::Entry {
                path: "file1".into(),
            },
        )
        .unwrap();
        assert_eq!(exact["value"]["infohash"], child_id);
    }

    use std::io::Read;
}
