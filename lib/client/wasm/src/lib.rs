use anyhow::{anyhow, bail, Result};
use bendy::value::Value as BValue;
use ed25519_dalek::{Signature, VerifyingKey};
use feedtorrent_bep::{
    bep44::MutableKey,
    bep46,
    bep49::{BuildEntry, FeedBuilder},
};
use serde_json::{json, Value};
use std::{borrow::Cow, cell::RefCell, collections::BTreeMap, io::Cursor};

fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key].as_str().ok_or_else(|| anyhow!("Missing {key}"))
}
fn bytes(v: &Value, key: &str) -> Result<Vec<u8>> {
    Ok(serde_json::from_value(v[key].clone())?)
}
fn unhex(s: &str) -> Result<Vec<u8>> {
    if !s.len().is_multiple_of(2)
        || !s
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        bail!("Invalid canonical hex");
    }
    s.as_bytes()
        .chunks_exact(2)
        .map(|p| Ok(u8::from_str_radix(std::str::from_utf8(p)?, 16)?))
        .collect()
}
fn hex(b: &[u8]) -> String {
    b.iter().map(|b| format!("{b:02x}")).collect()
}
fn identity(v: &Value) -> Result<MutableKey> {
    Ok(MutableKey::new(
        unhex(text(v, "key")?)?
            .try_into()
            .map_err(|_| anyhow!("Invalid public key"))?,
        unhex(text(v, "salt")?)?,
    )?)
}
fn blob(b: impl Into<Vec<u8>>) -> BValue<'static> {
    BValue::Bytes(Cow::Owned(b.into()))
}
fn encode(v: BValue<'static>) -> Result<Vec<u8>> {
    let mut e = bendy::encoding::Encoder::new().with_max_depth(64);
    e.emit(v)?;
    Ok(e.get_output()?)
}
fn trackers(v: &Value) -> Result<BValue<'static>> {
    let sources: Vec<String> = serde_json::from_value(v["trackers"].clone())?;
    if sources.len() > 16 {
        bail!("Too many trackers");
    }
    Ok(BValue::List(
        sources
            .into_iter()
            .map(|s| BValue::List(vec![blob(s.into_bytes())]))
            .collect(),
    ))
}

pub fn dispatch(v: Value) -> Result<Value> {
    match text(&v, "op")? {
        "verify" => {
            let key: [u8; 32] = bytes(&v, "key")?
                .try_into()
                .map_err(|_| anyhow!("Invalid public key"))?;
            let signature: [u8; 64] = bytes(&v, "signature")?
                .try_into()
                .map_err(|_| anyhow!("Invalid signature"))?;
            Ok(json!(VerifyingKey::from_bytes(&key)?
                .verify_strict(&bytes(&v, "payload")?, &Signature::from_bytes(&signature))
                .is_ok()))
        }
        "identity" => {
            let key = identity(&v)?;
            Ok(json!({"target":hex(&key.target()),"magnet":bep46::format_magnet(&key)}))
        }
        "file" => {
            let name = text(&v, "name")?;
            if name.is_empty()
                || name == "."
                || name == ".."
                || name.chars().any(|c| c.is_control() || "/\\:".contains(c))
            {
                bail!("Invalid file name");
            }
            let size = v["size"]
                .as_u64()
                .ok_or_else(|| anyhow!("Invalid file size"))?;
            let piece = v["pieceLength"]
                .as_u64()
                .ok_or_else(|| anyhow!("Invalid piece length"))?;
            let hashes = bytes(&v, "hashes")?;
            if size == 0
                || size > 9_007_199_254_740_991
                || !(16384..=134217728).contains(&piece)
                || !piece.is_power_of_two()
                || size.div_ceil(piece) * 20 != hashes.len() as u64
                || hashes.len() > 8 * 1024 * 1024 - 4096
            {
                bail!("Invalid file pieces");
            }
            let mut info = BTreeMap::new();
            info.insert(Cow::Borrowed(b"name".as_slice()), blob(name.as_bytes()));
            info.insert(
                Cow::Borrowed(b"length".as_slice()),
                BValue::Integer(size as i64),
            );
            info.insert(
                Cow::Borrowed(b"piece length".as_slice()),
                BValue::Integer(piece as i64),
            );
            info.insert(Cow::Borrowed(b"pieces".as_slice()), blob(hashes));
            let mut outer = BTreeMap::new();
            outer.insert(Cow::Borrowed(b"info".as_slice()), BValue::Dict(info));
            outer.insert(Cow::Borrowed(b"announce-list".as_slice()), trackers(&v)?);
            Ok(json!({"metadata":encode(BValue::Dict(outer))?}))
        }
        "catalog" => {
            let rows = v["entries"]
                .as_array()
                .ok_or_else(|| anyhow!("Invalid catalog entries"))?;
            if rows.is_empty() || rows.len() > 15 {
                bail!("Expected 1..15 catalog entries");
            }
            let mut builder = FeedBuilder::new(text(&v, "name")?);
            builder.fields.source = Some(identity(&v["identity"])?);
            builder
                .outer
                .insert(Cow::Borrowed(b"announce-list".as_slice()), trackers(&v)?);
            let mut contents = Vec::new();
            let mut total = 0usize;
            for row in rows {
                let content = bytes(row, "metadata")?;
                total = total
                    .checked_add(content.len())
                    .ok_or_else(|| anyhow!("Catalog exceeds limit"))?;
                if content.is_empty() || content.len() > 8 * 1024 * 1024 || total > 32 * 1024 * 1024
                {
                    bail!("Catalog exceeds limit");
                }
                builder.entries.push(BuildEntry::file(
                    serde_json::from_value(row["path"].clone())?,
                    content.len() as u64,
                ));
                contents.push(content);
            }
            let built = builder.build(|i| Ok(Cursor::new(&contents[i])))?;
            let mut payload = Vec::with_capacity(total + 16384);
            for b in contents {
                payload.extend(b);
            }
            payload.resize(payload.len().div_ceil(16384) * 16384, 0);
            Ok(
                json!({"metadata":built.metainfo,"infoHash":hex(&built.feed.infohash()),"payload":payload}),
            )
        }
        _ => bail!("Unknown client protocol operation"),
    }
}
thread_local! { static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) }; }
#[no_mangle]
pub extern "C" fn ft_alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}
/// # Safety
/// The pointer must be an allocation of exactly len bytes returned by ft_alloc.
#[no_mangle]
pub unsafe extern "C" fn ft_call(ptr: *mut u8, len: usize) -> *const u8 {
    let input = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let result = serde_json::from_slice(&input)
        .map_err(anyhow::Error::from)
        .and_then(dispatch);
    let value = match result {
        Ok(value) => json!({"ok":true,"value":value}),
        Err(e) => json!({"ok":false,"error":e.to_string()}),
    };
    OUTPUT.with(|o| {
        let mut o = o.borrow_mut();
        *o = serde_json::to_vec(&value).expect("JSON response");
        o.as_ptr()
    })
}
#[no_mangle]
pub extern "C" fn ft_len() -> usize {
    OUTPUT.with(|o| o.borrow().len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use feedtorrent_bep::{
        bep44::{BencodedValue, Bep44Signer},
        bep49::Feed,
    };
    #[test]
    fn verifies_signatures_and_scopes_without_an_application_runtime() {
        let signer = Bep44Signer::from_seed(&[81; 32]);
        let salt = vec![0, 255, 1];
        let record = signer
            .sign(
                BencodedValue::bytestring(b"arbitrary").unwrap(),
                9_007_199_254_740_993,
                salt.clone(),
            )
            .unwrap();
        let payload =
            feedtorrent_bep::bep44::signing_bytes(record.value(), record.sequence(), &salt)
                .unwrap();
        assert_eq!(dispatch(json!({"op":"verify","key":signer.public_key(),"payload":payload,"signature":record.signature().to_vec()})).unwrap(),json!(true));
        let mut bad = payload;
        bad[0] ^= 1;
        assert_eq!(dispatch(json!({"op":"verify","key":signer.public_key(),"payload":bad,"signature":record.signature().to_vec()})).unwrap(),json!(false));
        let id =
            dispatch(json!({"op":"identity","key":hex(&signer.public_key()),"salt":hex(&salt)}))
                .unwrap();
        assert_eq!(id["target"], hex(&record.key().target()));
    }
    #[test]
    fn builds_generic_catalogs_and_exact_padding() {
        let identity =
            json!({"key":hex(&Bep44Signer::from_seed(&[21;32]).public_key()),"salt":"00ff"});
        let v=dispatch(json!({"op":"catalog","name":"independent","identity":identity,"trackers":[],"entries":[{"path":["arbitrary.torrent"],"metadata":[1,2,3]}]})).unwrap();
        let metainfo: Vec<u8> = serde_json::from_value(v["metadata"].clone()).unwrap();
        let feed = Feed::from_metainfo(&metainfo).unwrap();
        let item = feed.items().next().unwrap();
        assert_eq!(item.path(), &["arbitrary.torrent".to_owned()]);
        let payload: Vec<u8> = serde_json::from_value(v["payload"].clone()).unwrap();
        assert_eq!(payload.len(), 16384);
        assert_eq!(&payload[..3], &[1, 2, 3]);
        assert!(payload[3..].iter().all(|b| *b == 0));
    }
    #[test]
    fn rejects_inconsistent_file_hashes_and_unsafe_names() {
        for name in ["../escape", "bad/name", ""] {
            assert!(dispatch(json!({"op":"file","name":name,"size":3,"pieceLength":262144,"hashes":vec![0;20],"trackers":[]})).is_err());
        }
        assert!(dispatch(json!({"op":"file","name":"okay","size":3,"pieceLength":262144,"hashes":[],"trackers":[]})).is_err());
    }
}
