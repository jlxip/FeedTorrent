use anyhow::{bail, Context, Result};
use feedtorrent_bep::{bep44::MutableRecord, bep46, bep49};
use feedtorrent_posts::hex;
use serde::Serialize;

pub const MAX_METADATA: usize = 8 * 1024 * 1024;
#[derive(Serialize)]
pub struct Target {
    pub uri: String,
    pub id: String,
    pub sequence: Option<String>,
}
pub fn target(uri: &str, record: Option<MutableRecord>) -> Result<Target> {
    if uri.len() > 16384 {
        bail!("Magnet exceeds limit");
    }
    let (uri, id, sequence) = if let Ok(key) = bep46::parse_magnet(uri) {
        let pointer =
            bep46::TorrentPointer::from_record(&key, record.context("Post unavailable")?)?;
        let id = hex(&pointer.infohash());
        (
            format!("magnet:?xt=urn:btih:{id}"),
            id,
            Some(pointer.record().sequence().to_string()),
        )
    } else {
        let uri = feedtorrent_bep::normalize_magnet_input(uri)?;
        let link = bep49::TorrentLink::parse(&uri)?;
        let id = hex(&link.infohash());
        (uri, id, None)
    };
    Ok(Target { uri, id, sequence })
}
pub fn metadata(uri: &str, id: &str, bytes: &[u8]) -> Result<serde_json::Value> {
    if bytes.len() > MAX_METADATA {
        bail!("Torrent metadata exceeds 8 MiB");
    }
    let meta = crate::metadata::inspect(bytes)?;
    if meta["id"].as_str() != Some(id) {
        bail!("Torrent identity mismatch");
    }
    if meta["is_private"] == true {
        bail!("Private magnets are not supported. Open the .torrent file.");
    }
    if let Ok(key) = bep46::parse_magnet(uri) {
        if meta["catalog"] != true {
            bail!("Invalid post catalog");
        }
        if let Some(source) = meta["source_uri"].as_str() {
            if bep46::parse_magnet(source)? != key {
                bail!("Post catalog identity mismatch");
            }
        }
    }
    Ok(meta)
}

pub fn title(uri: &str, id: &str, bytes: &[u8]) -> Result<Option<String>> {
    let meta = metadata(uri, id, bytes)?;
    Ok(meta["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned))
}

#[cfg(test)]
mod tests {
    use super::*;
    use feedtorrent_bep::{bep44::Bep44Signer, bep46::TorrentPointer};
    fn metainfo(name: &str, private: bool) -> Vec<u8> {
        format!(
            "d4:infod6:lengthi0e4:name{}:{}12:piece lengthi16384e6:pieces0:{}ee",
            name.len(),
            name,
            if private { "7:privatei1e" } else { "" }
        )
        .into_bytes()
    }
    #[test]
    fn title_is_bound_to_hash_and_never_uses_display_name() {
        let bytes = metainfo("真实 <b> & +", false);
        let meta = crate::metadata::inspect(&bytes).unwrap();
        let id = meta["id"].as_str().unwrap();
        let uri = format!("magnet:?xt=urn:btih:{id}&dn=Misleading");
        assert_eq!(
            title(&uri, id, &bytes).unwrap().as_deref(),
            Some("真实 <b> & +")
        );
        assert!(title(&uri, &"0".repeat(40), &bytes).is_err());
        assert_eq!(target(&uri, None).unwrap().id, id);
        assert!(title(&uri, id, &vec![0; MAX_METADATA + 1]).is_err());
    }
    #[test]
    fn private_and_empty_titles_do_not_escape_validation() {
        let bytes = metainfo("private", true);
        let meta = crate::metadata::inspect(&bytes).unwrap();
        assert!(title("magnet:", meta["id"].as_str().unwrap(), &bytes).is_err());
        let bytes = metainfo("   ", false);
        let meta = crate::metadata::inspect(&bytes).unwrap();
        assert_eq!(
            title("magnet:", meta["id"].as_str().unwrap(), &bytes).unwrap(),
            None
        );
    }
    #[test]
    fn post_target_authenticates_the_salted_pointer() {
        let signer = Bep44Signer::from_seed(&[7; 32]);
        let pointer = TorrentPointer::sign(&signer, [42; 20], 3, vec![1, 255]).unwrap();
        let uri = bep46::format_magnet(pointer.key());
        assert_eq!(
            target(&uri, Some(pointer.record().clone())).unwrap().id,
            "2a".repeat(20)
        );
        assert!(target(&uri, None).is_err());
        let other = TorrentPointer::sign(&signer, [42; 20], 3, vec![2]).unwrap();
        assert!(target(&uri, Some(other.record().clone())).is_err());
        assert!(target("magnet:?xt=invalid", None).is_err());
    }
}
