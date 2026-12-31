//! Worker-local application state. A candidate becomes visible only after its host commits storage.
use super::*;
use feedtorrent_core::{
    application::{JobView, State},
    capabilities::Capabilities,
    content::Snapshot,
    library, ownership, resources,
    transfer::Transfer,
};
use serde::Deserialize;
use std::collections::BTreeSet;
mod transactions;
use transactions::Application;

thread_local! {
    static APP: RefCell<Application> = RefCell::new(Application::new());
}

fn transfers(v: &Value) -> Result<Vec<Transfer>> {
    Ok(Vec::deserialize(&v["transfers"])?)
}
fn restoration_status(job: &feedtorrent_core::restoration::Job, transfers: &[Transfer]) -> Value {
    let wanted = transfers.iter().filter(|t| job.wanted.contains_key(&t.id));
    let mut pending = wanted.clone().filter(|t| t.progress < 1.0).peekable();
    let phase = if job.phase == "Downloading post…"
        && pending.peek().is_some()
        && pending.all(|t| t.peers == 0)
    {
        "Waiting for peers…"
    } else {
        job.phase.as_str()
    };
    let (verified, total) = wanted.fold((0u64, 0u64), |(verified, total), t| {
        (
            verified.saturating_add(t.verified),
            total.saturating_add(t.total),
        )
    });
    json!({
        "operation": job.operation,
        "phase": phase,
        "error": job.error,
        "retry_at": job.retry_at,
        "verified": verified,
        "total": total,
    })
}

// The runtime needs application state as soon as storage commits. A UI
// snapshot additionally projects the current subscriptions and transfers.
fn app_domain(
    state: &State,
    caps: &Capabilities,
    transfers: &[Transfer],
) -> (Value, feedtorrent_core::publishing::View) {
    let (mut view, publishing) = state.view_and_publications();
    view["application_version"] = json!(env!("CARGO_PKG_VERSION"));
    view["capabilities"] = json!(caps);
    view["sources"] = json!(state.sources());
    // The Web worker resumes both restoration and synchronization jobs by operation.
    for (index, post) in publishing.posts.iter().enumerate() {
        if let Some(job) = state.library.recoveries.get(&post.id) {
            let mut status = restoration_status(job, transfers);
            // The profile can be committed before its Library root. A tick
            // that reconciled an older state must not start this job yet.
            if !state
                .retention
                .roots
                .contains_key(&format!("own:{}", post.id))
            {
                status["waiting_for_library"] = Value::Bool(true);
            }
            view["publishing"]["posts"][index]["restoration"] = status;
        }
    }
    (view, publishing)
}

fn app_view(
    state: &State,
    posts: &[PostView],
    mut transfers: Vec<Transfer>,
    caps: &Capabilities,
) -> Value {
    for transfer in &mut transfers {
        state.retention.decorate(transfer);
    }
    let (mut view, publishing) = app_domain(state, caps, &transfers);
    let snapshot = Snapshot {
        transfers: &transfers,
        posts,
        publishing: &publishing,
    };
    view["transfers"] = json!(transfers);
    view["editable_posts"] = json!(ownership::editable(&publishing, posts));
    view["library_posts"] = json!(library::project(&snapshot));
    view
}

fn restore_job(state: &State, id: &str) -> Result<Value> {
    let Some(job) = state.library.recoveries.get(id) else {
        return Ok(Value::Null);
    };
    let Some(post) = state.library.posts.get(id) else {
        return Ok(Value::Null);
    };
    if post.revision != job.revision {
        bail!("Post changed during recovery");
    }
    let next = job
        .next_catalog()
        .map(|(hash, data)| json!({"hash": hash, "metainfo": data}));
    Ok(json!({
        "id": id,
        "revision": job.revision,
        "operation": job.operation,
        "magnet": post.magnet,
        "synchronization": job.is_synchronization(),
        "automatic": job.automatic(),
        "error": job.error,
        "next": next,
    }))
}

fn edit_source(state: &State, manager: &PostManager, id: &str) -> Result<Value> {
    let owned = state
        .library
        .posts
        .get(id)
        .map(|p| (p.magnet.as_str(), p.title.as_str()));
    feedtorrent_core::library::edit_source(id, owned, Some(manager))
}

fn draft<'a>(state: &'a State, v: &Value) -> Result<(&'a Draft, u64, bool)> {
    let creation = s(v, "owner_kind")? == "creation";
    let id = s(v, "id")?;
    if creation {
        let item = feedtorrent_core::creation::get(&state.creation, state.draft_id(id))?;
        Ok((&item.draft, item.revision, item.post))
    } else {
        let post = state.library.posts.get(id).context("Own post not found")?;
        Ok((&post.draft, post.revision, true))
    }
}

fn check_import(state: &State, v: &Value) -> Result<Value> {
    let (draft, revision, _) = draft(state, v)?;
    if v["revision"] != revision {
        bail!("Draft changed");
    }
    if let Some(files) = v.get("files") {
        let files = Vec::<feedtorrent_core::imports::Input>::deserialize(files)?;
        feedtorrent_core::imports::validate(&files)?;
        if !draft.pages.iter().any(|page| v["page"] == page.id) {
            bail!("Page unavailable");
        }
    }
    Ok(Value::Null)
}

fn cleanup(state: &State, v: &Value) -> Result<Value> {
    let graph = &state.retention;
    let running = BTreeSet::<String>::deserialize(&v["running"]).unwrap_or_default();
    let unavailable =
        Option::<BTreeMap<String, String>>::deserialize(&v["unavailable"])?.unwrap_or_default();
    let checks = feedtorrent_core::retention::CatalogChecks::new(unavailable);
    let jobs = graph.jobs.values().map(|job| {
        if let Err(error) = job.check_catalogs(graph, &checks) {
            return json!({"job": job, "blocked": error.to_string(), "candidates": []});
        }
        let candidates = job
            .remaining
            .iter()
            .map(|id| {
                json!({
                    "id": id,
                    "delete": graph.may_delete(job.id, id),
                    "busy": graph.writer_busy(job.id, id, &running),
                })
            })
            .collect::<Vec<_>>();
        json!({"job": job, "candidates": candidates})
    });
    Ok(Value::Array(jobs.collect()))
}

fn sign(app: &Application, v: &Value) -> Result<Value> {
    let operation = n(v, "operation")?;
    let post = app
        .state
        .library
        .posts
        .get(s(v, "id")?)
        .context("Own post not found")?;
    if post.pending.as_ref().is_none_or(|p| p.id != operation) {
        bail!("Publication canceled or replaced");
    }
    let seed = app.unlock(operation)?;
    let key = bep46::parse_magnet(&post.magnet)?;
    let hash = unhex(s(v, "hash")?)?
        .try_into()
        .map_err(|_| anyhow!("Invalid infohash"))?;
    let pointer = bep46::TorrentPointer::sign(
        &Bep44Signer::from_seed(&seed),
        hash,
        s(v, "sequence")?.parse::<i64>()?,
        key.salt().to_vec(),
    )?;
    Ok(signed(pointer.record()))
}

fn draft_image(state: &State, v: &Value) -> Result<Value> {
    let post = state
        .library
        .posts
        .get(s(v, "id")?)
        .context("Own post not found")?;
    if post.revision != n(v, "revision")? {
        bail!("Draft changed; reload it before continuing");
    }
    Ok(json!(feedtorrent_core::images::draft_source(
        &post.draft,
        n(v, "page")?,
        s(v, "path")?
    )?))
}

fn image_hash(v: &Value) -> Result<Value> {
    let metainfo = data(v, "metainfo")?;
    let catalog = Feed::from_metainfo(&metainfo)?;
    if hex(&catalog.infohash()) != s(v, "id")? {
        bail!("Torrent identity mismatch")
    }
    let path = s(v, "path")?;
    let entry = feedtorrent_core::images::attachment(&catalog, path)?;
    if entry.length() != n(v, "length")? {
        bail!("Image attachment changed")
    }
    Ok(json!(entry.sha1()))
}

fn entry_source(state: &State, v: &Value) -> Result<Value> {
    let post = state
        .library
        .posts
        .get(s(v, "id")?)
        .context("Own post not found")?;
    let unavailable = "Torrent reference unavailable";
    let reference = feedtorrent_core::publishing::reader_torrent(
        &post.draft,
        n(v, "page").context(unavailable)?,
        s(v, "infohash").context(unavailable)?,
        Option::<&str>::deserialize(&v["sha256"]).context(unavailable)?,
    )
    .context(unavailable)?;
    Ok(json!(reference))
}

fn preview_entry(v: &Value) -> Result<Value> {
    let reference = serde_json::from_value(v["reference"].clone())?;
    let bytes = metainfo::read(&reference)?;
    let meta = inspect(&bytes)?;
    let description = feedtorrent_core::metadata::describe(&meta)?;
    let mut view = feedtorrent_core::content::preview(&bytes, description)?;
    view["source"] = json!(bytes);
    Ok(view)
}

// Compare at verification time. An author may already be downloading
// a catalog from a different lookup, including one made by the reader.
pub(super) fn competing_catalog(record: &MutableRecord) -> Value {
    let id = hex(&record.key().target());
    APP.with_borrow(|app| {
        app.state
            .library
            .pending_catalog(&id)
            .filter(|known| {
                known.sequence == record.sequence() && known.value != record.value().as_bytes()
            })
            .map(feedtorrent_core::application::public_record)
            .unwrap_or(Value::Null)
    })
}

pub(super) fn permits_renewal(record: &feedtorrent_bep::bep44::MutableRecord) -> bool {
    let id = feedtorrent_posts::hex(&record.key().target());
    APP.with_borrow(|app| {
        app.state
            .library
            .renewal_floor(&id)
            .is_none_or(|floor| (record.sequence() as u64) >= floor)
    })
}

pub(super) fn check_follow(posts: &PostManager, id: &str, key: &MutableKey) -> Result<()> {
    APP.with_borrow(|app| {
        app.state.retention.check_claim(&format!("followed:{id}"))?;
        let view = feedtorrent_core::publishing::summary(&app.state.library, String::new());
        feedtorrent_core::organization::check_follow(posts, &view, id, &bep46::format_magnet(key))
    })
}

pub fn dispatch(op: &str, v: &Value) -> Result<Option<Value>> {
    let caps = Capabilities::web();
    let value = match op {
        "app_load" | "app_commit" => APP.with_borrow_mut(|app| -> Result<Value> {
            let mut reply = if op == "app_load" {
                app.load(v, &caps)?
            } else {
                app.commit(v)?
            };
            if v["domain"] == true && reply.get("read_sources").is_none() {
                reply["domain"] = app_domain(&app.state, &caps, &[]).0;
            }
            Ok(reply)
        })?,
        "app_prepare" => APP.with_borrow_mut(|app| app.prepare(v, &caps))?,
        "app_restore_prepare" => APP.with_borrow_mut(|app| app.prepare_restore(v, &caps))?,
        "app_source_prepare" => APP.with_borrow_mut(|app| app.prepare_source(v, &caps))?,
        "app_reconcile" => APP.with_borrow_mut(|app| app.reconcile(v))?,
        "app_rollback" => {
            APP.with_borrow_mut(|app| app.rollback(v));
            Value::Null
        }
        "app_sync_posts" => {
            let publishing = APP.with_borrow(|app| {
                feedtorrent_core::publishing::summary(&app.state.library, String::new())
            });
            POSTS.with_borrow_mut(|manager| {
                ownership::synchronize(&publishing, manager, n(v, "now")?, n(v, "wall")?)
            })?;
            Value::Null
        }
        "app_restore_job" => APP.with_borrow(|app| restore_job(&app.state, s(v, "id")?))?,
        "app_edit_source" => APP.with_borrow(|app| {
            POSTS.with_borrow(|posts| edit_source(&app.state, posts, s(v, "id")?))
        })?,
        "app_view" | "app_snapshot" => {
            let transfers = transfers(v)?;
            APP.with_borrow(|app| {
                POSTS.with_borrow(|manager| {
                    let posts = manager.views();
                    let domain = app_view(&app.state, &posts, transfers, &caps);
                    if op == "app_view" {
                        return domain;
                    }
                    let mut snapshot = post_state(manager, &posts);
                    snapshot["domain"] = domain;
                    snapshot
                })
            })
        }
        "app_query" => APP.with_borrow(|app| {
            POSTS.with_borrow(|posts| {
                resources::query_with_projection(
                    &app.state,
                    posts,
                    transfers(v)?,
                    serde_json::from_value(v["data"].clone())?,
                    serde_json::from_value(v["query"].clone())?,
                    v["post_only"] == true,
                )
            })
        })?,
        "app_job" => APP.with_borrow(|app| {
            let view = v
                .get("projection")
                .map(JobView::deserialize)
                .transpose()?
                .unwrap_or_default();
            app.state.job_view(
                s(v, "id")?,
                n(v, "operation")?,
                (!v["remote"].is_null()).then(|| v["remote"].clone()),
                view,
            )
        })?,
        "app_check_send" => APP.with_borrow(|app| -> Result<Value> {
            let id = s(v, "id")?;
            let external = POSTS.with_borrow(|posts| {
                app.state
                    .check_send(id, v["operation"].as_u64(), &v["record"], posts)
            })?;
            if v["catalogs"] != true {
                return Ok(external);
            }
            // check_send already bound this record to the pending or confirmed
            // operation. A legacy page map can omit the signed root.
            let post = app
                .state
                .library
                .posts
                .get(id)
                .context("Own post not found")?;
            let signed = post
                .pending
                .as_ref()
                .and_then(|p| p.signed.as_ref())
                .or(post.record.as_ref())
                .context("Publication has no signed record")?;
            let payload = feedtorrent_bep::bep44::BencodedValue::parse(&signed.value)?;
            let root = hex(&bep46::decode_payload(&payload)?);
            let mut ids = BTreeSet::new();
            if let Some(published) = post.published.as_ref().filter(|p| p.root == root) {
                ids.extend(published.pages.values().map(|p| p.hash.clone()));
            }
            ids.insert(root);
            ids.extend(post.pages.values().map(|p| p.hash.clone()));
            if let Some(pending) = &post.pending {
                ids.extend(pending.pages.values().map(|p| p.hash.clone()));
            }
            // v1 could persist a signed PUT with all its transfers paused.
            // Respect reader suppression in older checkpoints without a pause marker.
            let legacy_replay = post.pending.as_ref().is_some_and(|job| {
                app.state.recovery_assets.contains_key(&job.id)
                    && POSTS.with_borrow(|posts| !ids.iter().any(|id| posts.suppressed(id)))
            });
            Ok(json!({"external":external,"catalogs":ids,"legacy_replay":legacy_replay}))
        })?,
        "app_check_prepared" => {
            APP.with_borrow(|app| {
                app.state.check_prepared(
                    s(v, "id")?,
                    n(v, "operation")?,
                    (!v["remote"].is_null()).then(|| v["remote"].clone()),
                    v["record"].clone(),
                )
            })?;
            Value::Null
        }
        "app_unlock" => {
            let operation = n(v, "operation")?;
            drop(APP.with_borrow(|app| app.unlock(operation))?);
            Value::Null
        }
        "app_sign" => APP.with_borrow(|app| sign(app, v))?,
        "app_has_credentials" => {
            let operation = n(v, "operation").unwrap_or(0);
            json!(APP.with_borrow(|app| app.has_credentials(operation)))
        }
        "app_cleanup" => APP.with_borrow(|app| cleanup(&app.state, v))?,
        "app_preview_removal" => APP.with_borrow(|app| {
            let graph = &app.state.retention;
            let target = serde_json::from_value(v["target"].clone())?;
            if let feedtorrent_core::retention::Target::Post { id, .. } = &target {
                POSTS.with_borrow(|manager| check_subscription(manager, id, v))?;
            }
            let preview = graph.preview(target)?;
            feedtorrent_core::retention::preview_value(graph, &preview, &transfers(v)?)
        })?,
        "app_check_import" => APP.with_borrow(|app| check_import(&app.state, v))?,
        "app_image_source" => APP.with_borrow(|app| draft_image(&app.state, v))?,
        "image_torrent_source" => {
            let padding =
                Option::<Vec<usize>>::deserialize(&v["padding_indices"])?.unwrap_or_default();
            let source = feedtorrent_core::images::torrent_source(
                &transfers(v)?,
                s(v, "id")?,
                s(v, "path")?,
                &padding,
            )?;
            match source {
                Some((index, name, length)) => {
                    json!({"state": "ready", "index": index, "name": name, "length": length})
                }
                None => json!({"state": "pending"}),
            }
        }
        "image_hash" => image_hash(v)?,
        "image_mime" => {
            feedtorrent_core::images::relative(s(v, "path")?)?;
            json!(feedtorrent_core::images::mime(&data(v, "data")?))
        }
        "app_entry" => APP.with_borrow(|app| entry_source(&app.state, v))?,
        "preview_entry" => preview_entry(v)?,
        "profile_record" => {
            let key = feedtorrent_core::publishing::profile_key(s(v, "key")?)?;
            let record = feedtorrent_core::application::parse_record(v["record"].clone())?;
            record.verify(&key)?;
            json!(serde_json::to_string(&record)?)
        }
        "app_backup" => {
            if v["full"].as_bool() == Some(true) {
                bail!("Author backups are only supported by the native app");
            }
            let bytes = APP.with_borrow(|app| {
                feedtorrent_core::backup::archive::export_keys(&app.state.library)
            })?;
            json!(hex(&bytes))
        }
        "app_read_backup" => {
            json!(feedtorrent_core::backup::archive::keys_header(&unhex(s(
                v, "archive"
            )?)?)?)
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use feedtorrent_core::{publishing::PageRef, synchronization};

    const ROOT: [u8; 20] = [23; 20];

    fn recovering_post() -> Result<(State, String)> {
        let signer = Bep44Signer::from_seed(&[47; 32]);
        let key = MutableKey::new(signer.public_key(), vec![1])?;
        let magnet = bep46::format_magnet(&key);
        let pointer = bep46::TorrentPointer::sign(&signer, ROOT, 1, key.salt().to_vec())?;
        let mut state = State::web();
        state.library.vault = Some(Vault::create_with_entropy(
            &Password("recovery test password".into()),
            [47; 32],
            [19; 28],
        )?);
        state.library = ownership::prepare(
            &state.library,
            magnet.clone(),
            "Post".into(),
            Some(SignedRecord::from_record(pointer.record())),
        )?;
        let id = hex(&key.target());
        state
            .library
            .recoveries
            .get_mut(&id)
            .unwrap()
            .begin(&magnet, None)?;
        Ok((state, id))
    }

    #[test]
    fn web_restoration_rejects_a_stale_transaction_after_reconciliation() -> Result<()> {
        let (state, id) = recovering_post()?;
        let mut app = Application::new();
        app.state = state;
        let old = restore_job(&app.state, &id)?;
        let post = &app.state.library.posts[&id];
        let key = bep46::parse_magnet(&post.magnet)?;
        let mut manager = PostManager::new();
        manager.follow(&post.magnet, Config::default(), 0)?;
        let next = bep46::TorrentPointer::sign(
            &Bep44Signer::from_seed(&[47; 32]),
            [24; 20],
            2,
            key.salt().to_vec(),
        )?;
        manager.receive_record(&id, next.record().clone(), 1)?;
        app.state.reconcile(&manager, &[], 2)?;
        let current = restore_job(&app.state, &id)?;
        assert_ne!(old["operation"], current["operation"]);
        assert_eq!(current["synchronization"], false);
        assert_eq!(app.state.library.recoveries[&id].record.sequence, 2);
        let late = json!({"id":id, "revision":old["revision"], "operation":old["operation"],
            "action":"error", "error":"Late failure", "now":3});
        let err = app
            .prepare_restore(&late, &Capabilities::web())
            .unwrap_err();
        assert_eq!(err.to_string(), "Post changed during recovery");
        assert_eq!(current, restore_job(&app.state, &id)?);
        assert_eq!(app.state.library.posts[&id].published_revision, 0);
        Ok(())
    }

    #[test]
    fn web_restoration_remembers_a_conflicting_lookup_after_a_reader_update() -> Result<()> {
        let (state, id) = recovering_post()?;
        let mut app = Application::new();
        app.state = state;
        let signer = Bep44Signer::from_seed(&[47; 32]);
        let left = bep46::TorrentPointer::sign(&signer, [24; 20], 2, vec![1])?;
        let right = bep46::TorrentPointer::sign(&signer, [25; 20], 2, vec![1])?;
        assert!(synchronization::observe(
            &mut app.state.library,
            &id,
            SignedRecord::from_record(left.record())
        )?);
        let old = restore_job(&app.state, &id)?;
        let begin = json!({"id":id, "revision":old["revision"], "operation":old["operation"],
            "action":"begin", "record":feedtorrent_core::application::public_record(&SignedRecord::from_record(right.record()))});
        let candidate = app.prepare_restore(&begin, &Capabilities::web())?;
        app.commit(&candidate)?;
        let view = feedtorrent_core::publishing::summary(&app.state.library, String::new());
        assert_eq!(view.renewal_floor[&id], 3);
        assert_eq!(app.state.library.recoveries[&id].record.sequence, 1);
        assert_ne!(old["operation"], restore_job(&app.state, &id)?["operation"]);
        assert_eq!(app.state.library.posts[&id].published_revision, 0);
        Ok(())
    }

    #[test]
    fn web_view_keeps_sync_operations_and_local_catalogs() -> Result<()> {
        let (mut state, id) = recovering_post()?;
        let root = hex(&ROOT);
        state.retention.pin(&root)?;
        let post = state.library.posts.get_mut(&id).unwrap();
        let magnet = post.magnet.clone();
        let mut manager = PostManager::new();
        manager.follow(&magnet, Config::default(), 0)?;
        post.state = "Published".into();
        post.signed_revision = post.revision;
        post.published_revision = post.revision;
        post.published_sequence = Some(1);
        post.pages.insert(
            1,
            PageRef {
                hash: root.clone(),
                fingerprint: String::new(),
            },
        );
        let next =
            bep46::TorrentPointer::sign(&Bep44Signer::from_seed(&[47; 32]), [24; 20], 2, vec![1])?;
        assert!(synchronization::observe(
            &mut state.library,
            &id,
            SignedRecord::from_record(next.record())
        )?);
        let job = &state.library.recoveries[&id];
        assert!(job.is_synchronization());
        assert!(state.view()["publishing"]["posts"][0]
            .get("restoration")
            .is_none());
        let transfer = Transfer {
            id: root.clone(),
            ..Default::default()
        };
        let view = app_view(
            &state,
            &manager.views(),
            vec![transfer.clone()],
            &Capabilities::web(),
        );
        let post = &view["publishing"]["posts"][0];
        assert_eq!(post["restoration"]["operation"], job.operation);
        assert!(post["synchronization"].is_object());
        assert_eq!(view["transfers"][0]["pinned"], true);
        assert_eq!(view["editable_posts"], json!([id]));
        assert_eq!(view["library_posts"][0]["representative"], root);

        APP.with_borrow_mut(|app| app.state = state);
        POSTS.set(manager);
        let mut expected = crate::dispatch(json!({"op":"state"}))?;
        expected["domain"] = crate::dispatch(json!({"op":"app_view", "transfers":[transfer]}))?;
        assert_eq!(expected["domain"], view);
        assert_eq!(
            crate::dispatch(json!({"op":"app_snapshot", "transfers":[transfer]}))?,
            expected
        );
        Ok(())
    }

    #[test]
    fn only_incomplete_recovery_downloads_can_wait_for_peers() -> Result<()> {
        let (state, id) = recovering_post()?;
        let operation = state.library.recoveries[&id].operation;
        APP.with_borrow_mut(|app| app.state = state);
        let transfer = |verified, peers| Transfer {
            id: hex(&ROOT),
            verified,
            total: 100,
            progress: verified as f64 / 100.0,
            peers,
            ..Default::default()
        };
        for (verified, peers, phase) in [
            (50, 0, "Waiting for peers…"),
            (50, 2, "Downloading post…"),
            (100, 2, "Downloading post…"),
            (100, 0, "Downloading post…"),
        ] {
            let view = super::dispatch(
                "app_view",
                &json!({"transfers":[transfer(verified, peers)]}),
            )?
            .unwrap();
            let status = &view["publishing"]["posts"][0]["restoration"];
            assert_eq!(status["operation"], operation);
            assert_eq!(status["verified"], verified);
            assert_eq!(status["total"], 100);
            assert_eq!(status["phase"], phase);
        }
        Ok(())
    }
}
