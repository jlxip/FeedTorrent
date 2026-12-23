use crate::{application::State, creation, organization, publishing, settings::Settings};
use anyhow::{bail, Context, Result};
use feedtorrent_posts::PostManager;
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn remember(history: &mut Vec<String>, hash: &str) -> Result<()> {
    if !feedtorrent_bep::valid_id(hash) {
        bail!("Invalid legacy asset hash");
    }
    if !history.iter().any(|h| h == hash) {
        history.push(hash.into());
    }
    Ok(())
}
fn pack_identity(pack: &Value) -> Result<String> {
    let data: Vec<u8> = serde_json::from_value(pack["metainfo"].clone())?;
    let meta = crate::metadata::inspect(&data)?;
    if meta["id"] != pack["id"] {
        bail!("Pending pack identity mismatch");
    }
    Ok(meta["id"].as_str().context("Missing pack identity")?.into())
}
fn integer(value: &mut Value, key: &str) -> Result<()> {
    if let Some(s) = value[key].as_str() {
        value[key] = json!(s.parse::<i64>()?);
    }
    Ok(())
}
fn record(value: &mut Value) -> Result<()> {
    if !value.is_null() {
        integer(value, "sequence")?;
    }
    Ok(())
}
pub fn web_legacy(value: &Value, now: u64) -> Result<State> {
    if value["version"].as_u64() != Some(1) {
        bail!("Unsupported legacy browser state");
    }
    let mut result = State::web();
    let mut library = value["library"].clone();
    if library.is_null() {
        library = serde_json::to_value(publishing::Library::default())?;
    }
    let posts = library["posts"]
        .as_object_mut()
        .context("Invalid legacy publications")?;
    for (id, post) in posts {
        let mut history: Vec<String> = if post["history"].is_null() {
            vec![]
        } else {
            serde_json::from_value(post["history"].clone())?
        };
        for pages in [&post["pages"], &post["published"]["pages"]] {
            if let Some(pages) = pages.as_object() {
                for page in pages.values() {
                    remember(
                        &mut history,
                        page["hash"].as_str().context("Missing page hash")?,
                    )?;
                }
            }
        }
        if let Some(root) = post["published"]["root"].as_str() {
            remember(&mut history, root)?;
        }
        let mut pending = post["pending"].take();
        if !pending.is_null() {
            let operation = pending["operation"]
                .as_u64()
                .context("Invalid publication operation")?;
            if !pending["record"].is_null() {
                let mut signed = pending["record"].take();
                record(&mut signed)?;
                let mut pages = post["pages"].clone();
                if !pending["built"].is_null() {
                    let built = pending["built"].take();
                    let pointer = publishing_record_root(
                        post["magnet"].as_str().context("Missing post magnet")?,
                        &signed,
                    )?;
                    if built["root"].as_str() != Some(&pointer) {
                        bail!("Pending publication payload identity mismatch");
                    }
                    let previous: BTreeMap<u64, feedtorrent_posts::publishing::Previous> =
                        serde_json::from_value(built["previous"].clone())?;
                    let mut refs = BTreeMap::new();
                    for (page, previous) in previous {
                        let meta = crate::metadata::inspect(&previous.metainfo)?;
                        let hash = meta["id"].as_str().context("Missing catalog identity")?;
                        remember(&mut history, hash)?;
                        refs.insert(
                            page,
                            publishing::PageRef {
                                hash: hash.into(),
                                fingerprint: previous.fingerprint,
                            },
                        );
                    }
                    for pack in built["catalogs"]
                        .as_array()
                        .context("Missing publication catalogs")?
                    {
                        let hash = pack_identity(pack)?;
                        let page = pack["page"].as_u64().context("Missing publication page")?;
                        if refs.get(&page).map(|p| p.hash.as_str()) != Some(hash.as_str()) {
                            bail!("Pending catalog page mismatch");
                        }
                    }
                    for pack in built["linked"]
                        .as_array()
                        .context("Missing linked torrents")?
                    {
                        remember(&mut history, &pack_identity(pack)?)?;
                    }
                    let root_page = pending["draft"]["root"]
                        .as_u64()
                        .or_else(|| post["draft"]["root"].as_u64())
                        .context("Missing draft root")?;
                    if refs.get(&root_page).map(|p| p.hash.as_str()) != Some(pointer.as_str()) {
                        bail!("Pending publication root page mismatch");
                    }
                    pages = serde_json::to_value(refs)?;
                    result.recovery_assets.insert(operation, built);
                }
                post["pages"] = pages.clone();
                post["record"] = signed.clone();
                post["signed_revision"] = pending["revision"].clone();
                let draft = if pending["draft"].is_null() {
                    post["draft"].clone()
                } else {
                    pending["draft"].clone()
                };
                post["pending"] = json!({"id":operation,"revision":pending["revision"],"draft":draft,"phase":"Queued","retry_at":null,"signed":signed,"pages":pages,"prepared_at":pending["time"].as_u64().unwrap_or(now/1000)});
            } else {
                post["pending"] = Value::Null;
                post["active"] = json!(false);
                post["state"] = json!("Canceled");
                post["error"] = json!(
                    "Publication interrupted before signing; draft preserved. Publish again."
                );
            }
        } else {
            post["pending"] = Value::Null;
        }
        post["history"] = serde_json::to_value(history)?;
        record(&mut post["record"])?;
        integer(post, "published_sequence")?;
        let object = post.as_object_mut().context("Invalid legacy post")?;
        for extra in ["browser", "previous", "pendingRecord"] {
            object.remove(extra);
        }
        for (key, fallback) in [
            ("changed_at_us", json!(0)),
            ("signed_revision", json!(0)),
            ("pages", json!({})),
            ("history", json!([])),
            ("published", Value::Null),
            ("published_sequence", Value::Null),
        ] {
            object.entry(key).or_insert(fallback);
        }
        if post["id"].as_str() != Some(id) {
            bail!("Legacy publication identity mismatch");
        }
    }
    result.library = serde_json::from_value(library)?;
    let mut drafts = creation::Library::default();
    if let Some(old) = value["drafts"].as_object() {
        for (old_id, d) in old {
            let id = if old_id.len() == 32 && old_id.bytes().all(|b| b.is_ascii_hexdigit()) {
                format!("{old_id}00000000")
            } else {
                old_id.clone()
            };
            if drafts.drafts.contains_key(&id) {
                bail!("Legacy draft identity collision");
            }
            let mut d = d.clone();
            d["id"] = json!(id);
            if !d["bound"].is_null() {
                d["phase"] = json!("Bound");
                d["result"] = d["bound"].take();
            }
            d.as_object_mut().context("Invalid draft")?.remove("bound");
            if old_id != &id {
                result.draft_aliases.insert(old_id.clone(), id.clone());
            }
            drafts.drafts.insert(id, serde_json::from_value(d)?);
        }
    }
    result.creation = drafts;
    if !value["image_preferences"].is_null() {
        result.image_preferences = serde_json::from_value(value["image_preferences"].clone())?;
    }
    if !value["settings"].is_null() {
        let mut settings = value["settings"].clone();
        settings["download_dir"] = json!("Browser storage");
        settings["peer_port"] = json!(0);
        settings["seed_by_default"] = json!(true);
        if let Some(fields) = settings.as_object_mut() {
            fields.remove("dht_bridge");
        }
        settings["dht_gateway"] = serde_json::to_value(crate::settings::Gateway::default())?;
        if settings["browser_gateways"].is_null() {
            settings["browser_gateways"] = json!(Settings::web().browser_gateways);
        }
        result.settings = serde_json::from_value(settings)?;
        result.webtorrent_defaults_updated = false;
    }
    let mut org = value["organization"].clone();
    if !org.is_null() {
        integer(&mut org, "revision")?;
        org.as_object_mut()
            .context("Invalid organization")?
            .remove("error");
        org["version"] = json!(1);
        org["stamps"] = json!({});
        let nodes = org["nodes"]
            .as_array_mut()
            .context("Invalid post organization")?;
        for node in nodes.iter_mut() {
            node["restore_parent"] = Value::Null;
        }
        // Archiving a branch now follows the canonical native rule.
        for _ in 0..nodes.len() {
            let archived = nodes
                .iter()
                .filter(|n| n["archived"] == true)
                .filter_map(|n| n["key"].as_str().map(str::to_owned))
                .collect::<Vec<_>>();
            let mut changed = false;
            for node in nodes.iter_mut() {
                if node["parent"]
                    .as_str()
                    .is_some_and(|p| archived.iter().any(|a| a == p))
                    && node["archived"] != true
                {
                    node["archived"] = json!(true);
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        let active = nodes
            .iter()
            .filter(|n| n["archived"] == false)
            .filter_map(|n| n["key"].as_str().map(str::to_owned))
            .collect::<Vec<_>>();
        for node in nodes.iter_mut() {
            if node["archived"] == true
                && node["parent"]
                    .as_str()
                    .is_some_and(|p| active.iter().any(|a| a == p))
            {
                node["restore_parent"] = node["parent"].take();
            }
        }
        result.organization = serde_json::from_value(org)?;
    }
    let manager = if let Some(checkpoint) = value["checkpoint"].as_str() {
        PostManager::restore(checkpoint.as_bytes())?
    } else {
        PostManager::new()
    };
    let inputs = organization_inputs(
        &manager.views(),
        &publishing::view(&result.library, String::new()),
        now.saturating_mul(1000),
    );
    for input in inputs {
        if !input.stamp.is_empty() {
            result.organization.stamps.insert(input.key, input.stamp);
        }
    }
    if let Some(records) = value["transfers"].as_object() {
        for (id, r) in records {
            result.retention.register_asset(id)?;
            if r["pinned"].as_bool() == Some(true) {
                result.retention.pin(id)?;
            }
            if let Some(owners) = r["owners"].as_array() {
                for owner in owners {
                    result.retention.claim(
                        owner.as_str().context("Invalid legacy owner")?,
                        id,
                        None,
                    )?;
                }
            }
        }
    }
    result.retention.initialized = true;
    result.restore(now, &crate::capabilities::Capabilities::web())?;
    Ok(result)
}
pub fn publishing_record_root(magnet: &str, record: &Value) -> Result<String> {
    let key = feedtorrent_bep::bep46::parse_magnet(magnet)?;
    let record = crate::application::parse_record(record.clone())?;
    let pointer = feedtorrent_bep::bep46::TorrentPointer::from_record(&key, record.verify(&key)?)?;
    Ok(feedtorrent_posts::hex(&pointer.infohash()))
}
pub fn organization_inputs(
    posts: &[feedtorrent_posts::PostView],
    publication: &publishing::View,
    now_us: u64,
) -> Vec<organization::Input> {
    let mut input = posts
        .iter()
        .filter(|f| {
            publication.profile_magnet.as_deref() != Some(&f.magnet)
                && !publication.posts.iter().any(|p| p.id == f.id)
        })
        .map(|f| organization::Input {
            key: format!("followed:{}", f.id),
            stamp: f.head.clone().unwrap_or_default(),
            changed_at: now_us,
        })
        .collect::<Vec<_>>();
    input.extend(
        publication
            .posts
            .iter()
            .filter(|f| publication.profile_magnet.as_deref() != Some(&f.magnet))
            .map(|f| organization::Input {
                key: format!("own:{}", f.id),
                stamp: format!("{}:{}", f.revision, f.changed_at_us),
                changed_at: f.changed_at_us,
            }),
    );
    input
}
