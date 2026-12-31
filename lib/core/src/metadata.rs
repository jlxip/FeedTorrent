use crate::content::Description;
use anyhow::{bail, Context, Result};
use bendy::{
    decoding::{Decoder, FromBencode, Object},
    encoding::Encoder,
    value::Value as BValue,
};
use feedtorrent_bep::{
    bep46,
    bep49::{self, Feed},
};
use feedtorrent_posts::hex;
use serde_json::{json, Value};
pub fn decode(bytes: &[u8]) -> Result<BValue<'static>> {
    let mut decoder = Decoder::new(bytes).with_max_depth(64);
    let value = BValue::decode_bencode_object(decoder.next_object()?.context("Missing bencode")?)?
        .into_owned();
    if decoder.next_object()?.is_some() {
        bail!("Trailing bencode");
    }
    Ok(value)
}
pub fn encode(value: &BValue<'_>) -> Result<Vec<u8>> {
    let mut encoder = Encoder::new().with_max_depth(64);
    encoder.emit(value)?;
    Ok(encoder.get_output()?)
}
fn piece_range(bytes: &[u8], info: &[u8]) -> Result<(usize, usize)> {
    let mut decoder = Decoder::new(info).with_max_depth(64);
    let Some(Object::Dict(mut dict)) = decoder.next_object()? else {
        bail!("Invalid info dictionary")
    };
    while let Some((key, value)) = dict.next_pair()? {
        if let (b"pieces", Object::Bytes(pieces)) = (key, value) {
            let offset = pieces.as_ptr() as usize - bytes.as_ptr() as usize;
            return Ok((offset, pieces.len() / 20));
        }
    }
    bail!("Missing piece hashes")
}

pub fn inspect(bytes: &[u8]) -> Result<Value> {
    let bep49::ItemContent::Torrent(item) = bep49::inspect_item(bytes) else {
        bail!("Invalid torrent metainfo")
    };
    let BValue::Dict(outer) = decode(bytes)? else {
        bail!("Invalid torrent metainfo")
    };
    let Some(BValue::Dict(info)) = outer.get(b"info".as_slice()) else {
        bail!("Invalid info dictionary")
    };
    let text = |value: &BValue| -> Result<String> {
        if let BValue::Bytes(bytes) = value {
            Ok(std::str::from_utf8(bytes)?.to_owned())
        } else {
            bail!("Invalid torrent text")
        }
    };
    let number = |value: &BValue| -> Result<u64> {
        if let BValue::Integer(n) = value {
            Ok(u64::try_from(*n)?)
        } else {
            bail!("Invalid torrent number")
        }
    };
    let name = text(info.get(b"name".as_slice()).context("Missing name")?)?;
    let mut entries = Vec::new();
    if let Some(BValue::List(files)) = info.get(b"files".as_slice()) {
        for (index, file) in files.iter().enumerate() {
            let BValue::Dict(file) = file else {
                bail!("Invalid file")
            };
            let length = number(file.get(b"length".as_slice()).context("Missing length")?)?;
            let padding =
                matches!(file.get(b"attr".as_slice()),Some(BValue::Bytes(a))if a.contains(&b'p'));
            let path = if let Some(BValue::List(parts)) = file.get(b"path".as_slice()) {
                parts.iter().map(&text).collect::<Result<Vec<_>>>()?
            } else if padding {
                vec![".pad".into(), length.to_string()]
            } else {
                bail!("Missing file path")
            };
            entries.push(json!({"index":index,"metadata":path.first().is_some_and(|p|p=="metadata"),"path":path,"length":length,"padding":padding}));
        }
    } else {
        entries.push(json!({"index":0,"metadata":false,"path":[name],"length":number(info.get(b"length".as_slice()).context("Missing length")?)?,"padding":false}));
    }
    let creation_date = outer
        .get(b"creation date".as_slice())
        .and_then(|v| number(v).ok());
    let (pieces_offset, piece_count) = piece_range(bytes, item.info())?;
    let multi_file = info.contains_key(b"files".as_slice());
    let total = entries.iter().try_fold(0u64, |sum, e| {
        sum.checked_add(e["length"].as_u64().unwrap())
            .context("Torrent too large")
    })?;
    let feed = if item.is_feed() {
        Some(Feed::from_info(item.info())?)
    } else {
        None
    };
    Ok(
        json!({"creation_date":creation_date,"pieces_offset":pieces_offset,"piece_count":piece_count,"multi_file":multi_file,"id":hex(&item.infohash()),"name":name,"total":total,"piece_length":number(info.get(b"piece length".as_slice()).context("Missing piece length")?)?,"catalog":item.is_feed(),"is_private":item.is_private(),"previous":feed.as_ref().and_then(|f|f.fields().previous.as_ref().map(|l|hex(&l.infohash()))),"archive":feed.as_ref().and_then(|f|f.fields().archive_next.as_ref().map(|l|hex(&l.infohash()))),"source_uri":feed.as_ref().and_then(|f|f.fields().source.as_ref().map(bep46::format_magnet)),"entries":entries}),
    )
}

/// Entries for real files, with the original positions used for piece and file reads.
pub fn payload_entries(meta: &Value) -> Result<impl Iterator<Item = (usize, &Value)>> {
    Ok(meta["entries"]
        .as_array()
        .context("Missing file entries")?
        .iter()
        .enumerate()
        .filter(|(_, entry)| entry["padding"] != true))
}

pub fn describe(meta: &Value) -> Result<Description> {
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
        files: payload_entries(meta)?
            .map(|(index, e)| {
                Ok((
                    index,
                    feedtorrent_posts::FileDescription {
                        name: e["path"]
                            .as_array()
                            .context("Missing path")?
                            .iter()
                            .map(|p| p.as_str().unwrap_or_default())
                            .collect::<Vec<_>>()
                            .join("/"),
                        length: e["length"].as_u64().context("Missing file length")?,
                    },
                ))
            })
            .collect::<Result<_>>()?,
    })
}

pub fn verified_files(meta: &Value, pieces: &[bool]) -> Result<Vec<crate::transfer::TorrentFile>> {
    let piece_length = meta["piece_length"]
        .as_u64()
        .filter(|n| *n > 0)
        .context("Invalid piece length")?;
    let mut offset = 0u64;
    let mut files = Vec::new();
    for entry in meta["entries"].as_array().context("Missing files")? {
        let length = entry["length"].as_u64().context("Invalid length")?;
        let end = offset.checked_add(length).context("File range overflow")?;
        let mut verified = 0;
        if length > 0 {
            for piece in offset / piece_length..=(end - 1) / piece_length {
                if pieces.get(piece as usize) == Some(&true) {
                    verified += (end.min((piece + 1) * piece_length))
                        .saturating_sub(offset.max(piece * piece_length));
                }
            }
        }
        let path = entry["path"]
            .as_array()
            .context("Invalid path")?
            .iter()
            .map(|p| p.as_str().unwrap_or_default())
            .collect::<Vec<_>>()
            .join("/");
        let name = if meta["multi_file"] == true {
            format!(
                "{}/{}",
                meta["name"].as_str().context("Missing name")?,
                path
            )
        } else {
            path
        };
        files.push(crate::transfer::TorrentFile {
            name,
            length,
            verified,
            ready: verified == length,
        });
        offset = end;
    }
    Ok(files)
}

/// Generated standalone torrents retain ordinary BEP3 semantics even when the host reuses a catalog builder.
pub fn ordinary(bytes: &[u8]) -> Result<Vec<u8>> {
    let BValue::Dict(mut outer) = decode(bytes)? else {
        bail!("Invalid constructed torrent");
    };
    let Some(BValue::Dict(info)) = outer.get_mut(b"info".as_slice()) else {
        bail!("Missing info");
    };
    if info.remove(b"bep49".as_slice()).is_none() {
        return Ok(bytes.to_vec());
    }
    encode(&BValue::Dict(outer))
}
