//! Local reading preferences and authenticated, read-only image resources.
use super::*;
use axum::extract::Query;
use feedtorrent_bep::TorrentMetadataBackend;
use feedtorrent_posts::publishing::Draft;
use serde_json::{json, Value};

#[cfg(test)]
use feedtorrent_core::images::relative;
#[cfg(test)]
use feedtorrent_core::images::Policy;
pub(crate) use feedtorrent_core::images::{mime, Preferences, Update};
fn source(path: &Path, length: u64, modified: Option<&str>) -> Result<Value> {
    let path = creation::source_path(path)?;
    let meta = fs::metadata(&path)?;
    let stamp = creation::stamp(&path)?;
    if !meta.is_file() || meta.len() != length || modified.is_some_and(|m| m != stamp) {
        bail!("Image attachment changed")
    }
    Ok(json!({"state":"ready","path":path,"length":length,"modified":stamp}))
}
pub(crate) fn draft_source(folder: &Path, draft: &Draft, page: u64, path: &str) -> Result<Value> {
    let mut file = feedtorrent_core::images::draft_source(draft, page, path)?.clone();
    author::resolve(folder, &mut file)?;
    source(Path::new(&file.source), file.length, Some(&file.modified))
}
impl Engine {
    pub(super) fn image_source(&self, id: &str, path: &str) -> Result<Value> {
        let Some((index, _, length)) =
            feedtorrent_core::images::torrent_source(&self.view.transfers, id, path, &[])?
        else {
            return Ok(json!({"state":"pending"}));
        };
        let resolved = self.verified_visible_path(id, index)?;
        let value = source(&resolved, length, None)?;
        let info = self.native.info_bytes(id)?;
        feedtorrent_core::images::verify_attachment(info.as_deref(), path, File::open(&resolved)?)?;
        Ok(value)
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ImageQuery {
    context: String,
    instance: Option<String>,
    id: String,
    path: String,
    #[serde(default)]
    inspect: bool,
    page: Option<u64>,
    revision: Option<u64>,
}
pub(crate) async fn resource(
    State(app): State<Arc<App>>,
    Query(query): Query<ImageQuery>,
) -> Response {
    let inspect = query.inspect;
    let resolved = match query.context.as_str() {
        "torrent"
            if query.instance.is_none() && query.page.is_none() && query.revision.is_none() =>
        {
            engine_call(
                &app,
                Command::ReadImage {
                    id: query.id,
                    path: query.path,
                },
            )
            .await
        }
        "own" => {
            let (Some(page), Some(revision)) = (query.page, query.revision) else {
                return api_error(StatusCode::BAD_REQUEST, "Image context required");
            };
            app.publishing
                .call_for(
                    publishing::Command::ReadImage {
                        id: query.id,
                        page,
                        revision,
                        path: query.path,
                    },
                    query.instance,
                )
                .await
        }
        _ => return api_error(StatusCode::BAD_REQUEST, "Invalid image context"),
    };
    let result=async {
        let value=resolved.map_err(anyhow::Error::msg)?;
        if value["state"]=="pending" {return Ok(if inspect{Json(value).into_response()}else{api_error(StatusCode::CONFLICT,"Image is not downloaded and verified")});}
        let path=value["path"].as_str().context("Image unavailable")?;
        let length=value["length"].as_u64().context("Image unavailable")?;
        let modified=value["modified"].as_str().context("Image unavailable")?;
        let safe=creation::source_path(Path::new(path))?;
        let mut file=tokio::fs::File::open(&safe).await?;
        let meta=file.metadata().await?;
        let stamp=meta.modified()?.duration_since(std::time::UNIX_EPOCH)?.as_nanos().to_string();
        if !meta.is_file()||meta.len()!=length||stamp!=modified {bail!("Image attachment changed")}
        use tokio::io::{AsyncReadExt,AsyncSeekExt};
        let mut signature=[0;64];let n=file.read(&mut signature).await?;
        let Some(kind)=mime(&signature[..n]) else{return Ok(api_error(StatusCode::UNSUPPORTED_MEDIA_TYPE,"Unsupported image format"));};
        if inspect{return Ok(Json(json!({"state":"ready"})).into_response())}
        file.rewind().await?;
        let stream=async_stream::stream!{let mut left=length;while left>0{let mut buffer=vec![0;left.min(65536) as usize];match file.read(&mut buffer).await{Ok(0)=>{yield Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof));break;},Ok(n)=>{left-=n as u64;buffer.truncate(n);yield Ok::<_,std::io::Error>(axum::body::Bytes::from(buffer));},Err(e)=>{yield Err(e);break;}}}};
        Ok::<_,anyhow::Error>(Response::builder().header(header::CONTENT_TYPE,kind).header(header::CONTENT_LENGTH,length).body(Body::from_stream(stream))?)
    }.await;
    result.unwrap_or_else(|_| {
        api_error(
            StatusCode::BAD_REQUEST,
            "Image attachment unavailable or changed",
        )
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn image_preferences_are_partial_and_normalize_id() {
        let mut p = Preferences::default();
        assert!(!p.automatic);
        p.update(Update::Post {
            id: "A".repeat(40),
            policy: Some(Policy::Ask),
        })
        .unwrap();
        p.update(Update::Global { automatic: true }).unwrap();
        assert!(matches!(p.posts[&"a".repeat(40)], Policy::Ask));
        p.update(Update::Post {
            id: "a".repeat(40),
            policy: None,
        })
        .unwrap();
        assert!(p.posts.is_empty());
        assert!(p.automatic);
        assert!(p
            .update(Update::Post {
                id: "invalid".into(),
                policy: None
            })
            .is_err());
    }
    #[test]
    fn image_bytes_and_paths_are_restricted() {
        for path in ["../x", "/x", "a/../x", "a\\x", "http://x", "a//x"] {
            assert!(relative(path).is_err())
        }
        assert!(relative("photos/a b.png").is_ok());
        for data in [b"<svg></svg>".as_slice(), b"<html></html>", b"not an image"] {
            assert!(mime(data).is_none())
        }
        assert_eq!(mime(b"\x89PNG\r\n\x1a\n"), Some("image/png"));
    }
}
