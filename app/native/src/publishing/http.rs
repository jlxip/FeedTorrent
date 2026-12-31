use super::*;
use axum::{body::Bytes, extract::Query};
#[derive(Deserialize)]
pub struct ExportQuery {
    #[serde(default)]
    full: bool,
    #[serde(default)]
    prepare: bool,
    token: Option<String>,
}
#[derive(Deserialize)]
pub struct Request {
    instance: Option<String>,
    #[serde(flatten)]
    command: Command,
}
pub async fn command(
    State(app): State<Arc<App>>,
    payload: std::result::Result<Json<Request>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Json(Request { command, instance }) = match payload {
        Ok(c) => c,
        Err(_) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "Invalid publishing request; reload FeedTorrent to update this client",
            )
        }
    };
    if matches!(command, Command::RemovePost { .. }) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "Reload FeedTorrent and use Delete post with a deletion preview",
        );
    }
    if matches!(command, Command::CreateFromDraft { .. }) {
        return api_error(StatusCode::BAD_REQUEST, "Use Bind post with a saved draft");
    }
    let starts = matches!(
        command,
        Command::CreateKey { .. }
            | Command::CreatePost { .. }
            | Command::Publish { .. }
            | Command::RetryPublication { .. }
            | Command::ChangePassword { .. }
            | Command::SetActive { active: true, .. }
    );
    if starts && !app.updates.sensitive() {
        return api_error(
            StatusCode::CONFLICT,
            "An application update is waiting; cancel it before starting another publication",
        );
    }
    let _serial = if starts {
        Some(app.creation.gate.lock().await)
    } else {
        None
    };
    if matches!(
        command,
        Command::Publish { .. } | Command::RetryPublication { .. }
    ) {
        if let Err(error) = crate::engine_call(&app, crate::Command::LockStorage).await {
            return api_error(StatusCode::CONFLICT, error);
        }
    }
    match app.publishing.call_for(command, instance).await {
        Ok(value) => Json(value).into_response(),
        Err(e) => api_error(StatusCode::BAD_REQUEST, e),
    }
}
pub async fn export(State(app): State<Arc<App>>, Query(query): Query<ExportQuery>) -> Response {
    if query.token.is_none() && !app.updates.sensitive() {
        return api_error(
            StatusCode::CONFLICT,
            "An application update is waiting; cancel it before starting another backup",
        );
    }
    let _serial = app.creation.gate.lock().await;
    let path = match if let Some(token) = query.token {
        app.creation
            .take_export(&token)
            .map_err(|e| format!("{e:#}"))
    } else {
        app.publishing.export(query.full).await
    } {
        Ok(p) => p,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    if query.prepare {
        return match app.creation.prepare_export(path) {
            Ok(token) => Json(serde_json::json!({"token":token})).into_response(),
            Err(e) => api_error(StatusCode::BAD_REQUEST, e),
        };
    }
    let file = tokio::fs::File::open(&path).await;
    let _ = tokio::fs::remove_file(&path).await;
    let mut file = match file {
        Ok(f) => f,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let stream = async_stream::stream! {use tokio::io::AsyncReadExt;loop{let mut buf=vec![0;65536];match file.read(&mut buf).await{Ok(0)=>break,Ok(size)=>{buf.truncate(size);yield Ok::<_,std::io::Error>(Bytes::from(buf));},Err(error)=>{yield Err(error);break}}}};
    let name = if query.full {
        "feedtorrent-author.zip"
    } else {
        "feedtorrent-keys.zip"
    };
    Response::builder()
        .header(header::CONTENT_TYPE, "application/zip")
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{name}\" "),
        )
        .body(Body::from_stream(stream))
        .unwrap()
}
pub async fn import(State(app): State<Arc<App>>, headers: HeaderMap, mut body: Body) -> Response {
    if !app.updates.sensitive() {
        return api_error(
            StatusCode::CONFLICT,
            "An application update is waiting; cancel it before importing a backup",
        );
    }
    let guard = app.creation.gate.clone().lock_owned().await;
    let password = (|| -> Result<Password> {
        let encoded = headers
            .get("x-feedtorrent-password")
            .map(|value| value.to_str())
            .transpose()?
            .unwrap_or_default();
        if encoded.len() > 8192 {
            bail!("Password too long")
        };
        Ok(Password(String::from_utf8(unhex(encoded)?)?))
    })();
    let password = match password {
        Ok(p) => p,
        Err(_) => return api_error(StatusCode::BAD_REQUEST, "Backup password required"),
    };
    if !app.creation.idle() || !app.imports.idle() {
        return api_error(
            StatusCode::BAD_REQUEST,
            "Wait for torrent creation and file imports before importing a backup",
        );
    }
    let mut random = [0; 16];
    if getrandom::fill(&mut random).is_err() {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Cannot obtain import entropy",
        );
    }
    let path = app
        .creation
        .directory()
        .join(format!(".incoming-{}.backup", hex(&random)));
    struct Incoming(PathBuf);
    impl Drop for Incoming {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }
    let incoming = Incoming(path.clone());
    let result = async {
        use axum::body::HttpBody;
        use tokio::io::AsyncWriteExt;
        let target = path.clone();
        let file = tokio::task::spawn_blocking(move || platform_fs::private_file(&target))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        let mut output = tokio::fs::File::from_std(file);
        while let Some(frame) =
            std::future::poll_fn(|cx| std::pin::Pin::new(&mut body).poll_frame(cx)).await
        {
            let frame = frame.map_err(|e| e.to_string())?;
            if let Ok(bytes) = frame.into_data() {
                output.write_all(&bytes).await.map_err(|e| e.to_string())?;
            }
        }
        output.sync_all().await.map_err(|e| e.to_string())?;
        drop(output);
        crate::engine_call(&app, crate::Command::LockStorage).await?;
        let worker = app.clone();
        crate::finish_locked(&app.updates.gate, guard, async move {
            let _incoming = incoming;
            let app = worker;
            let value = app.publishing.import_file(path, password).await?;
            app.creation.reload().map_err(|e| format!("{e:#}"))?;
            crate::engine_call(&app, crate::Command::RestoreAuthor).await?;
            Ok::<_, String>(value)
        })
        .await
        .map_err(|e| format!("{e:#}"))?
    }
    .await;
    match result {
        Ok(value) => Json(value).into_response(),
        Err(e) => api_error(StatusCode::BAD_REQUEST, e),
    }
}
