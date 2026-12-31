use anyhow::{anyhow, bail, Context, Result};
use feedtorrent_bep::{
    bep44::{Bep44Signer, MutableKey, MutableRecord},
    bep46,
    bep49::{self, BuildEntry, Feed, FeedBuilder},
};
use feedtorrent_core::post_settings;
use feedtorrent_keys::{Password, Vault};
use feedtorrent_posts::publishing::{Draft, Previous, SourceFile, StreamData, StreamPublication};
use feedtorrent_posts::{
    hex, unhex, Action, Config, Description, PostManager, PostView, RenewalConfirmation,
    RenewalError, Role, SignedRecord, Source, WorkId,
};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::BTreeMap,
    io::{self, Read},
};
use zeroize::Zeroize;
mod application;
mod metainfo;
thread_local! {
    static POSTS: RefCell<PostManager> = RefCell::new(PostManager::new());
    static POST_CHANGE: RefCell<Option<PostManager>> = const { RefCell::new(None) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}
fn s<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str().ok_or_else(|| anyhow!("Missing {k}"))
}
fn n(v: &Value, k: &str) -> Result<u64> {
    v[k].as_u64().ok_or_else(|| anyhow!("Missing {k}"))
}
fn data(v: &Value, k: &str) -> Result<Vec<u8>> {
    Ok(serde_json::from_value(v[k].clone())?)
}
fn record(v: &Value) -> Result<MutableRecord> {
    let mut value = v.clone();
    if let Some(seq) = value["sequence"].as_str() {
        value["sequence"] = json!(seq.parse::<i64>()?);
    }
    let r: SignedRecord = serde_json::from_value(value)?;
    let key = MutableKey::new(
        r.key
            .clone()
            .try_into()
            .map_err(|_| anyhow!("Invalid key"))?,
        r.salt.clone(),
    )?;
    Ok(r.verify(&key)?)
}
#[cfg(test)]
use bendy::value::Value as BValue;
#[cfg(test)]
use feedtorrent_core::metadata::{decode, encode};
fn inspect(bytes: &[u8]) -> Result<Value> {
    let value = feedtorrent_core::metadata::inspect(bytes)?;
    feedtorrent_core::capabilities::Capabilities::web()
        .check_private(value["is_private"].as_bool().unwrap_or(false))?;
    Ok(value)
}
fn describe(bytes: &[u8]) -> Option<Description> {
    let d = feedtorrent_core::metadata::describe(&inspect(bytes).ok()?).ok()?;
    Some(Description {
        id: d.id,
        name: d.name,
        total: d.total,
        files: d.files.into_iter().map(|(_, file)| file).collect(),
        error: d.error,
    })
}
struct HostFile {
    name: String,
    offset: u64,
    length: u64,
}
impl Read for HostFile {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        let count = (self.length - self.offset).min(out.len() as u64) as usize;
        if count == 0 {
            return Ok(0);
        }
        #[cfg(target_arch = "wasm32")]
        {
            #[link(wasm_import_module = "host")]
            extern "C" {
                fn read_source(
                    name: *const u8,
                    len: usize,
                    offset: f64,
                    out: *mut u8,
                    count: usize,
                    length: f64,
                ) -> i32;
            }
            let read = unsafe {
                read_source(
                    self.name.as_ptr(),
                    self.name.len(),
                    self.offset as f64,
                    out.as_mut_ptr(),
                    count,
                    self.length as f64,
                )
            };
            if read < 0 {
                return Err(io::Error::other("Source file is unavailable"));
            }
            if read == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Source file changed",
                ));
            }
            self.offset += read as u64;
            Ok(read as usize)
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = (&self.name, self.offset, count);
            Err(io::Error::other("Browser source unavailable"))
        }
    }
}
fn open(file: &SourceFile) -> io::Result<HostFile> {
    Ok(HostFile {
        name: file.source.clone(),
        offset: 0,
        length: file.length,
    })
}
fn publication_reply(
    mut built: StreamPublication,
    linked: Vec<Value>,
    compact: bool,
) -> Result<Value> {
    let mut reply = json!({"root":hex(&built.root)});
    reply["linked"] = Value::Array(linked);
    let pages = if compact {
        // Only new packages establish identities. Keep the saved hash for
        // a reused page so a misplaced local copy cannot replace it.
        let mut created = BTreeMap::new();
        for catalog in &built.catalogs {
            let page = built
                .pages
                .remove(&catalog.page)
                .context("Built catalog reference missing")?;
            created.insert(catalog.page, page);
        }
        reply["reused"] = json!(built.pages.keys().map(u64::to_string).collect::<Vec<_>>());
        Some(feedtorrent_core::publishing::page_refs(created)?)
    } else {
        // Standalone builds pass these packages to the next build.
        reply["previous"] = serde_json::to_value(built.pages)?;
        None
    };
    let mut catalogs = Vec::with_capacity(built.catalogs.len());
    for catalog in built.catalogs {
        let id = match &pages {
            Some(refs) => refs
                .get(&catalog.page)
                .context("Built catalog reference missing")?
                .hash
                .clone(),
            None => hex(&Feed::from_metainfo(&catalog.metainfo)?.infohash()),
        };
        let files = catalog
            .files
            .into_iter()
            .map(|file| match file.data {
                StreamData::Bytes(data) => json!({"path":file.path,"data":data}),
                StreamData::File { file: source, .. } => {
                    json!({"path":file.path,"source":source.source})
                }
            })
            .collect::<Vec<_>>();
        let mut package = json!({"id":id,"page":catalog.page,"metainfo":catalog.metainfo});
        package["files"] = Value::Array(files);
        catalogs.push(package);
    }
    reply["catalogs"] = Value::Array(catalogs);
    if let Some(pages) = pages {
        reply["pages"] = serde_json::to_value(pages)?;
    }
    Ok(reply)
}

fn signed(r: &MutableRecord) -> Value {
    let mut v = serde_json::to_value(SignedRecord::from_record(r)).expect("record");
    v["sequence"] = json!(r.sequence().to_string());
    v
}
fn renewal_error(v: &Value, message: &str) -> RenewalError {
    if v["conflict"] == true {
        RenewalError::Conflict
    } else {
        RenewalError::Failed(message.into())
    }
}
fn action(a: Action) -> Value {
    match a {
        Action::Lookup { work, post, key } => {
            json!({"type":"lookup","work":work.0,"post":post,"key":hex(&key.public_key()),"salt":hex(key.salt())})
        }
        Action::RenewalLookup { work, post, key } => {
            json!({"type":"lookup","renewal":true,"work":work.0,"post":post,"key":hex(&key.public_key()),"salt":hex(key.salt())})
        }
        Action::RenewalPut { work, post, record } => {
            json!({"type":"renew","work":work.0,"post":post,"record":signed(&record)})
        }
        Action::Stage {
            work,
            post,
            id,
            source,
            role,
        } => {
            json!({"type":"stage","work":work.0,"post":post,"id":id,"catalog":matches!(role,Role::Catalog),"source":match source{Source::Magnet(uri)=>json!({"uri":uri}),Source::Torrent(data)=>json!({"data":data})}})
        }
        Action::Read {
            work,
            post,
            catalog,
            index,
            length,
        } => {
            json!({"type":"read","work":work.0,"post":post,"catalog":catalog,"index":index,"length":length})
        }
        Action::Approve { work, post, id } => {
            json!({"type":"approve","work":work.0,"post":post,"id":id})
        }
        _ => Value::Null,
    }
}
struct Secrets(Value);
impl std::ops::Deref for Secrets {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.0
    }
}
impl Drop for Secrets {
    fn drop(&mut self) {
        fn erase(value: &mut Value) {
            match value {
                Value::Object(o) => {
                    for (key, value) in o {
                        if matches!(key.as_str(), "password" | "old" | "confirmation") {
                            if let Value::String(s) = value {
                                s.zeroize();
                            }
                        } else {
                            erase(value);
                        }
                    }
                }
                Value::Array(a) => {
                    for value in a {
                        erase(value);
                    }
                }
                _ => {}
            }
        }
        erase(&mut self.0);
    }
}
// This worker owns one session. Decisions are checked against the manager
// that supplies the candidate checkpoint, not a previous UI projection.
fn check_subscription(manager: &PostManager, id: &str, v: &Value) -> Result<()> {
    if !v["subscription"].is_null()
        && manager
            .subscription_generation(id)
            .map(|generation| generation.to_string())
            .as_deref()
            != Some(s(v, "subscription")?)
    {
        return Err(post_settings::Conflict::Subscription.into());
    }
    Ok(())
}
fn post_state(manager: &PostManager, posts: &[PostView]) -> Value {
    let subscriptions: BTreeMap<_, _> = posts
        .iter()
        .filter_map(|post| {
            manager
                .subscription_generation(&post.id)
                .map(|generation| (&post.id, generation.to_string()))
        })
        .collect();
    json!({"posts":posts,"subscriptions":subscriptions,"news_unread":manager.news_unread(),"news_revision":manager.news_revision()})
}
fn post_decision(p: &mut PostManager, v: &Value) -> Result<Value> {
    let caps = feedtorrent_core::capabilities::Capabilities::web();
    match s(v, "op")? {
        "follow" => {
            let uri = s(v, "uri")?;
            let key = bep46::parse_magnet(uri)?;
            let id = hex(&key.target());
            application::check_follow(p, &id, &key)?;
            if !p.followed(&id) {
                let config: Config = serde_json::from_value(v["config"].clone())?;
                caps.check_follow(&config)?;
                let cached = (!v["record"].is_null())
                    .then(|| record(&v["record"]))
                    .transpose()?;
                p.follow_with_record(uri, config, v["now"].as_u64().unwrap_or(0), cached)?;
            }
            return Ok(json!(id));
        }
        "configure" => {
            let config: Config = serde_json::from_value(v["config"].clone())?;
            caps.check_follow(&config)?;
            let id = s(v, "id")?;
            check_subscription(p, id, v)?;
            let config = match serde_json::from_value(v["expected"].clone())? {
                Some(before) => {
                    post_settings::merge(p.config(id).context("Post not found")?, before, config)?
                }
                None => config,
            };
            p.configure(id, config)?;
        }
        "open_catalog" => p.open_catalog(s(v, "post")?, s(v, "id")?)?,
        "download" => {
            return Ok(json!(p.download_item(
                s(v, "post")?,
                s(v, "catalog")?,
                n(v, "index")? as usize
            )?))
        }
        "mark_read" => {
            let post = s(v, "post")?;
            // A lookup can expose a new head before the next tick. Observe
            // and mark on the same candidate, so a failed save rolls back both.
            if let Some(wall) = v["wall"].as_u64() {
                p.observe_news(wall)?;
            }
            let through = (!v["through"].is_null())
                .then(|| s(v, "through"))
                .transpose()?;
            if let Some(sequence) =
                p.news_for_catalog_at(post, s(v, "catalog")?, v["sequence"].as_str(), through)
            {
                p.mark_news_read(post, &sequence)?;
            }
        }
        _ => bail!("Unknown post decision"),
    }
    Ok(Value::Null)
}

pub fn dispatch(v: Value) -> Result<Value> {
    let v = Secrets(v);
    let op = s(&v, "op")?;
    if let Some(value) = application::dispatch(op, &v)? {
        return Ok(value);
    }
    match op {
        "post_prepare" => {
            let mut next = POSTS.with_borrow(Clone::clone);
            let reply = post_decision(&mut next, &v["decision"])?;
            let checkpoint = String::from_utf8(next.checkpoint()?)?;
            POST_CHANGE.set(Some(next));
            return Ok(json!({ "reply":reply, "checkpoint":checkpoint }));
        }
        "post_commit" => {
            let mut next = POST_CHANGE.take().context("Missing post decision")?;
            next.acknowledge_checkpoint();
            POSTS.set(next);
            return Ok(Value::Null);
        }
        "post_rollback" => {
            POST_CHANGE.set(None);
            return Ok(Value::Null);
        }
        "initial_post" => {
            let (id, checkpoint) = feedtorrent_core::first_run::prepare()?;
            return Ok(json!({"id":id,"checkpoint":checkpoint}));
        }
        "dates" => {
            return Ok(json!(feedtorrent_posts::dates::Dates::parse(&data(
                &v, "data"
            )?)))
        }
        "markdown" => {
            return Ok(serde_json::to_value(feedtorrent_posts::markdown::parse(
                s(&v, "body")?,
            )?)?)
        }
        "validate_draft" => {
            let draft: Draft = serde_json::from_value(v["draft"].clone())?;
            draft.validate()?;
            return Ok(Value::Null);
        }
        "key_create" => {
            let password = Password(s(&v, "password")?.into());
            return Ok(serde_json::to_value(Vault::create(&password)?)?);
        }
        "key_unlock" => {
            let vault: Vault = serde_json::from_value(v["vault"].clone())?;
            vault.unlock(&Password(s(&v, "password")?.into()))?;
            return Ok(json!({"public_key":vault.public_key}));
        }
        "key_change" => {
            let vault: Vault = serde_json::from_value(v["vault"].clone())?;
            return Ok(serde_json::to_value(vault.change(
                &Password(s(&v, "old")?.into()),
                &Password(s(&v, "password")?.into()),
            )?)?);
        }
        "identity" => {
            let key = MutableKey::new(
                unhex(s(&v, "key")?)?
                    .try_into()
                    .map_err(|_| anyhow!("Invalid key"))?,
                unhex(s(&v, "salt")?)?,
            )?;
            return Ok(json!({"id":hex(&key.target()),"magnet":bep46::format_magnet(&key)}));
        }
        "inspect" => {
            let uri = s(&v, "uri")?;
            if let Ok(key) = bep46::parse_magnet(uri) {
                return Ok(
                    json!({"ok":true,"kind":"post","id":hex(&key.target()),"magnet":bep46::format_magnet(&key)}),
                );
            }
            let uri = feedtorrent_bep::normalize_magnet_input(uri)?;
            let link = bep49::TorrentLink::parse(&uri)?;
            return Ok(json!({"ok":true,"kind":"torrent","id":hex(&link.infohash()),"uri":uri}));
        }
        "source_preview_target" => {
            let remote = if v["record"].is_null() {
                None
            } else {
                Some(record(&v["record"])?)
            };
            return Ok(serde_json::to_value(
                feedtorrent_core::source_preview::target(s(&v, "uri")?, remote)?,
            )?);
        }
        "source_preview_title" => {
            return Ok(
                json!({"title":feedtorrent_core::source_preview::title(s(&v,"uri")?,s(&v,"id")?,&data(&v,"data")?)?}),
            )
        }
        "post_read_inspect" => {
            let meta = feedtorrent_core::post_read::inspect(
                s(&v, "uri")?,
                s(&v, "id")?,
                &data(&v, "metainfo")?,
                v["approved"].as_str(),
            )?;
            let files = feedtorrent_core::post_read::files(&meta)?;
            return Ok(
                json!({"name":meta["name"],"total":meta["total"],"allowed":meta["allowed"],
                "limit":feedtorrent_core::post_read::AUTOMATIC_BYTES,
                "files":files,"piece_length":meta["piece_length"],"entries":meta["entries"]}),
            );
        }
        "post_read_query" => {
            return feedtorrent_core::post_read::query(
                data(&v, "metainfo")?,
                s(&v, "id")?,
                s(&v, "name")?,
                v["total"].as_u64().context("Missing catalog size")?,
                serde_json::from_value(v["files"].clone())?,
                feedtorrent_core::post_read::Source::Supplied(serde_json::from_value(
                    v["data"].clone(),
                )?),
                serde_json::from_value(v["query"].clone())?,
            )
            .map(feedtorrent_core::post_read::Answer::into_json)
        }
        "inspect_torrent" => {
            let mut meta = inspect(&data(&v, "data")?)?;
            let padding: Vec<_> = meta["entries"]
                .as_array()
                .context("Missing file entries")?
                .iter()
                .filter(|entry| entry["padding"] == true)
                .map(|entry| &entry["index"])
                .collect();
            let indices = json!(padding);
            if v["summary"] == true {
                meta = json!({"id":meta["id"],"name":meta["name"],"total":meta["total"],"catalog":meta["catalog"],"piece_length":meta["piece_length"]});
            }
            meta["padding_indices"] = indices;
            return Ok(meta);
        }
        "verified_files" => {
            return Ok(json!(feedtorrent_core::metadata::verified_files(
                &v["meta"],
                &serde_json::from_value::<Vec<bool>>(v["pieces"].clone())?
            )?))
        }
        "inspect_item" => {
            let bytes = data(&v, "data")?;
            return Ok(match bep49::inspect_item(&bytes) {
                bep49::ItemContent::Torrent(item) => {
                    json!({"kind":if item.is_feed(){"catalog"}else{"torrent"},"id":hex(&item.infohash()),"private":item.is_private()})
                }
                _ => json!({"kind":"file"}),
            });
        }
        "select_record" => {
            let incoming = record(&v["incoming"])?;
            let selected = if v["current"].is_null() {
                incoming
            } else {
                let current = record(&v["current"])?;
                if incoming.sequence() < current.sequence() {
                    current
                } else {
                    feedtorrent_bep::bep44::select_mutable(Some(&current), incoming)?
                }
            };
            return Ok(signed(&selected));
        }
        "verify" | "verify_mutable" => {
            let r = record(&v["record"])?;
            let key = bep46::parse_magnet(s(&v, "magnet")?)?;
            // PostManager retains the signed sequence even if it cannot open the payload.
            if op == "verify_mutable" {
                r.verify_for(&key)?;
                return Ok(application::competing_catalog(&r));
            }
            let p = bep46::TorrentPointer::from_record(&key, r)?;
            return Ok(
                json!({"id":hex(&p.infohash()),"sequence":p.record().sequence().to_string()}),
            );
        }
        "sign" => {
            let vault: Vault = serde_json::from_value(v["vault"].clone())?;
            let seed = vault.unlock(&Password(s(&v, "password")?.into()))?;
            let sequence = s(&v, "sequence")?.parse::<i64>()?;
            let hash = unhex(s(&v, "hash")?)?
                .try_into()
                .map_err(|_| anyhow!("Invalid infohash"))?;
            let pointer = bep46::TorrentPointer::sign(
                &Bep44Signer::from_seed(&seed),
                hash,
                sequence,
                unhex(s(&v, "salt")?)?,
            )?;
            return Ok(signed(pointer.record()));
        }
        "build_torrent" => {
            let draft = metainfo::for_build(serde_json::from_value(v["draft"].clone())?)?;
            let files = feedtorrent_core::creation::common_files(&draft)?;
            let mut builder = FeedBuilder::new(s(&v, "name")?);
            builder.entries = files
                .iter()
                .map(|f| BuildEntry::file(f.path().to_vec(), f.length()))
                .collect();
            let built = builder.build(|index| -> io::Result<Box<dyn Read>> {
                Ok(match &files[index] {
                    feedtorrent_core::creation::CommonFile::Source { file } => {
                        Box::new(open(file)?)
                    }
                    feedtorrent_core::creation::CommonFile::Inline { data, .. } => {
                        Box::new(io::Cursor::new(data.clone()))
                    }
                })
            })?;
            let metainfo = feedtorrent_core::metadata::ordinary(&built.metainfo)?;
            let meta = inspect(&metainfo)?;
            return Ok(
                json!({"id":meta["id"],"metainfo":metainfo,"files":files.iter().map(|f|match f{feedtorrent_core::creation::CommonFile::Source{file}=>json!({"path":file.path,"source":file.source}),feedtorrent_core::creation::CommonFile::Inline{path,data}=>json!({"path":path,"data":data})}).collect::<Vec<_>>()}),
            );
        }
        "build" => {
            let draft = metainfo::for_build(serde_json::from_value(v["draft"].clone())?)?;
            let key = bep46::parse_magnet(s(&v, "magnet")?)?;
            let previous: BTreeMap<u64, Previous> = serde_json::from_value(v["previous"].clone())?;
            let root = v["previous_root"]
                .as_str()
                .map(|h| {
                    unhex(h).and_then(|b| {
                        b.try_into()
                            .map_err(|_| feedtorrent_posts::Error("Invalid root".into()))
                    })
                })
                .transpose()?;
            let mut links = BTreeMap::new();
            let mut linked = Vec::new();
            for page in &draft.pages {
                for (index, e) in page.entries.iter().enumerate() {
                    if let feedtorrent_posts::publishing::Entry::Files {
                        name,
                        files,
                        linked: true,
                        ..
                    } = e
                    {
                        let mut builder = FeedBuilder::new(name);
                        builder.entries = files
                            .iter()
                            .map(|f| BuildEntry::file(f.path.clone(), f.length))
                            .collect();
                        let built = builder.build(|index| open(&files[index]))?;
                        let metainfo = feedtorrent_core::metadata::ordinary(&built.metainfo)?;
                        let meta = inspect(&metainfo)?;
                        links.insert((page.id, index), metainfo.clone());
                        linked.push(json!({"id":meta["id"],"metainfo":metainfo,"files":files.iter().map(|f|json!({"path":f.path,"source":f.source})).collect::<Vec<_>>()}));
                    }
                }
            }
            let built =
                draft.build_streaming(&key, &previous, root, n(&v, "time")?, &links, open)?;
            return publication_reply(built, linked, v["page_refs"] == true);
        }
        _ => {}
    }
    POSTS.with(|p|{let mut p=p.borrow_mut();let now=v["now"].as_u64().unwrap_or(0);
        let work=WorkId(v["work"].as_u64().unwrap_or(0));
        match op {
            "restore" => {
                *p = if v["checkpoint"].is_null() {
                    PostManager::new()
                } else {
                    PostManager::restore(s(&v, "checkpoint")?.as_bytes())?
                };
                let capabilities = feedtorrent_core::capabilities::Capabilities::web();
                for post in p.subscriptions() {
                    capabilities.check_follow(post.config)?;
                }
                p.start(now);
                if let Some(saved)=v["checkpoint"].as_str(){
                  p.require_exact_checkpoint(saved.as_bytes())?;
                }
            }
            "state"=>return Ok(post_state(&p, &p.views())),
            "download_authorizations"=>{
                let ids=v["ids"].as_array().context("Missing transfer IDs")?;
                let mut decisions=serde_json::Map::new();
                for id in ids {let id=id.as_str().context("Invalid transfer ID")?;decisions.insert(id.into(),serde_json::to_value(p.download_authorization(id))?);}
                return Ok(Value::Object(decisions));
            },
            "dirty"=>return Ok(json!(p.dirty())),
            "checkpoint"=>return Ok(json!(String::from_utf8(p.checkpoint()?)?)),
            "actions"=>{let checkpoint=s(&v,"checkpoint")?;if p.checkpoint()?!=checkpoint.as_bytes(){return Ok(json!([]));}p.acknowledge_checkpoint();return Ok(Value::Array(p.drain_actions().into_iter().map(action).filter(|a|!a.is_null()).collect()));},
            "follow"|"configure"|"open_catalog"|"download"|"mark_read"=>return post_decision(&mut p, &v),
            "unfollow_checkpoint"=>{
                let id=s(&v,"id")?;
                if !p.followed(id){return Ok(Value::Null);}
                let mut next=p.clone();
                next.unfollow(id)?;
                return Ok(json!(String::from_utf8(next.checkpoint()?)?));
            }
            "unfollow"=>p.unfollow(s(&v,"id")?)?,
            "refresh"=>p.refresh(s(&v,"id")?,now)?,
            "tick"=>{p.tick(now);p.observe_news(v["wall"].as_u64().unwrap_or(0))?;},
            "lookup_observation"=>{
                let current=p.work_is_current(work);
                p.lookup_observation(work, record(&v["record"])?, now);
                return Ok(json!(current));
            }
            "lookup" => {
                let result = if let Some(message) = v["error"].as_str() {
                    Err(message)
                } else if v["record"].is_null() {
                    Ok(None)
                } else {
                    Ok(Some(record(&v["record"])?))
                };
                if v["renewal"] == true {
                    p.renewal_lookup_result(work, result.map_err(|e| renewal_error(&v, e)), now);
                } else {
                    p.lookup_result(work, result.map_err(|e| feedtorrent_posts::Error(e.into())), now);
                }
            }
            "work_is_current" => return Ok(json!(p.work_is_current(work))),
            "current_renewal" => return Ok(json!(p.renewal_record(work).as_ref().is_some_and(application::permits_renewal))),
            "renewed" => {
                let result = if let Some(message) = v["error"].as_str() {
                    Err(renewal_error(&v, message))
                } else {
                    Ok(RenewalConfirmation {
                        target: unhex(s(&v, "target")?)?.try_into().map_err(|_| anyhow!("Invalid target"))?,
                        acknowledged_nodes: n(&v, "acks")?.try_into().context("Invalid DHT acknowledgement")?,
                    })
                };
                p.renewal_result(work, result, now);
            }
            "metadata"=>{let bytes=data(&v,"data")?;let description=describe(&bytes).context("Invalid public torrent metadata")?;let bep49::ItemContent::Torrent(item)=bep49::inspect_item(&bytes)else{bail!("Invalid torrent")};p.metadata(work,description,item.info().to_vec(),v["payload_enabled"].as_bool().unwrap_or(false))?;},
            "item"=>{let bytes=data(&v,"data")?;let description=describe(&bytes);p.item(work,bytes,description)?;},
            "item_file"=>{let file:SourceFile=serde_json::from_value(v["file"].clone())?;p.item_from_reader(work,open(&file)?,describe)?;},
            "current_stage"=>{
                let role=if v["catalog"]==true {Role::Catalog}else{Role::Content};
                return Ok(json!(p.work_is_current(work) && p.should_stage(s(&v,"post")?,s(&v,"id")?,role)));
            },
            "can_release"=>return Ok(json!(p.can_approve(s(&v,"post")?,s(&v,"id")?))),
            "cancel"=>p.cancel(work),
            "cancel_renewals"=>p.cancel_renewals(),
            "check_renewal"=>{
                if v["conflict"]==true {p.invalidate_renewal(s(&v,"id")?);}
                else {p.check_renewal(&record(&v["record"])?);}
            },
            "approved"=>p.approved(work),
            "fail"=>p.fail(work,s(&v,"error")?.into()),
            "transfer"=>p.transfer(s(&v,"id")?,s(&v,"state")?.into(),v["ready"].as_bool().unwrap_or(false)),
            "suppress"=>p.suppress(s(&v,"id")?)?,
            "resume_checkpoint"=>{
                let approve=v["approve"].as_bool().context("Missing approval decision")?;
                let bytes=p.resume_checkpoint(s(&v,"id")?,approve)?;
                return Ok(json!(String::from_utf8(bytes)?));
            },
            "resume_metadata"=>p.resume_metadata(s(&v,"id")?)?,
            "approve"=>p.approve_once(s(&v,"id")?)?,
            "removed"=>p.removed(s(&v,"id")?),
            "link_targets" => {
                let paths: Vec<String> = serde_json::from_value(v["paths"].clone())?;
                return Ok(json!(p.link_targets(s(&v, "post")?, s(&v, "catalog")?, &paths)?));
            }
            "page"=>{let page=p.page(s(&v,"post")?,s(&v,"catalog")?,v["offset"].as_u64().unwrap_or(0) as usize)?;return Ok(json!({"catalog":page.catalog,"entries":page.entries,"offset":page.offset,"total":page.total}));},
            "version"=>return Ok(json!({"sequence":p.read_post_version(s(&v,"post")?,s(&v,"catalog")?,v["sequence"].as_str())?})),
            "news"=>return Ok(serde_json::to_value(p.news_page(v["offset"].as_u64().unwrap_or(0) as usize,v["anchor"].as_str(),v["hide_read"].as_bool().unwrap_or(false))?)?),
            _=>bail!("Unknown browser operation: {op}"),
        }Ok(Value::Null)
    })
}
#[no_mangle]
pub extern "C" fn ft_alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}
#[no_mangle]
/// # Safety
/// `ptr` must be a live allocation of exactly `len` bytes returned by ft_alloc.
pub unsafe extern "C" fn ft_call(ptr: *mut u8, len: usize) -> *const u8 {
    let mut bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let input = serde_json::from_slice(&bytes);
    bytes.zeroize();
    drop(bytes);

    let result = input.map_err(anyhow::Error::from).and_then(dispatch);
    let mut output = json!({"ok": result.is_ok()});
    match result {
        // Move the response into the envelope without copying its JSON tree.
        Ok(value) => output["value"] = value,
        Err(error) => {
            output["error"] = Value::String(error.to_string());
            if let Some(conflict) = error.downcast_ref::<post_settings::Conflict>() {
                output["settings_conflict"] = json!(conflict);
            }
            // Only the verified public record crosses the bridge, with its exact decimal sequence.
            if let Some(revision) =
                error.downcast_ref::<feedtorrent_core::publishing::ExternalRevision>()
            {
                output["external"] = feedtorrent_core::application::public_record(&revision.0);
            }
        }
    }
    OUTPUT.with(|o| {
        let mut o = o.borrow_mut();
        o.zeroize();
        *o = serde_json::to_vec(&output).expect("serializable response");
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
    #[test]
    fn only_a_committed_refollow_retires_the_original_editor() {
        let uri =
            "magnet:?xs=urn:btpk:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
        dispatch(json!({"op":"restore","now":0})).unwrap();
        let follow = json!({"op":"post_prepare","decision":{"op":"follow","uri":uri,"config":Config::default()}});
        let id = dispatch(follow.clone()).unwrap()["reply"]
            .as_str()
            .unwrap()
            .to_string();
        dispatch(json!({"op":"post_commit"})).unwrap();
        let token = dispatch(json!({"op":"state"})).unwrap()["subscriptions"][&id].clone();
        assert!(token.is_string());
        dispatch(json!({"op":"unfollow","id":id})).unwrap();
        dispatch(follow.clone()).unwrap();
        dispatch(json!({"op":"post_rollback"})).unwrap();
        assert!(dispatch(json!({"op":"state"})).unwrap()["subscriptions"][&id].is_null());
        dispatch(follow).unwrap();
        dispatch(json!({"op":"post_commit"})).unwrap();
        let current = dispatch(json!({"op":"state"})).unwrap()["subscriptions"][&id].clone();
        assert_ne!(token, current);
        let mut edit = json!({"op":"post_prepare","decision":{"op":"configure","id":id,"config":Config::default(),"subscription":token}});
        assert!(dispatch(edit.clone())
            .unwrap_err()
            .to_string()
            .contains("Subscription changed"));
        let target = json!({"kind":"post","post_kind":"followed","id":id});
        for value in [
            json!({"op":"app_preview_removal","target":target,"transfers":[],"subscription":token}),
            json!({"op":"app_prepare","request":{"kind":"begin_removal","target":target,"revision":"1"},"subscription":token}),
            json!({"op":"app_prepare","request":{"kind":"preferences","update":{"scope":"post","id":id,"policy":"always"}},"subscription":token}),
        ] {
            assert!(dispatch(value)
                .unwrap_err()
                .to_string()
                .contains("Subscription changed"));
        }
        edit["decision"]["subscription"] = current;
        dispatch(edit).unwrap();
        dispatch(json!({"op":"post_rollback"})).unwrap();
    }
    fn catalog() -> Vec<u8> {
        let mut builder = FeedBuilder::new("test");
        builder
            .entries
            .push(BuildEntry::file(vec!["a.txt".into()], 3));
        builder
            .build(|_| Ok(std::io::Cursor::new(b"abc")))
            .unwrap()
            .metainfo
    }
    #[test]
    fn piece_offsets_refer_to_the_original_metainfo() {
        let bytes = catalog();
        let meta = inspect(&bytes).unwrap();
        assert!(meta.get("info").is_none() && meta.get("pieces").is_none());
        let start = meta["pieces_offset"].as_u64().unwrap() as usize;
        let count = meta["piece_count"].as_u64().unwrap() as usize;
        let BValue::Dict(outer) = decode(&bytes).unwrap() else {
            panic!()
        };
        let Some(BValue::Dict(info)) = outer.get(b"info".as_slice()) else {
            panic!()
        };
        let Some(BValue::Bytes(hashes)) = info.get(b"pieces".as_slice()) else {
            panic!()
        };
        assert_eq!(&bytes[start..start + 20 * count], hashes.as_ref());
    }
    #[test]
    fn public_catalog_padding_and_conventional_single_file() {
        let meta = inspect(&catalog()).unwrap();
        assert_eq!(meta["catalog"], true);
        assert!(meta["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["padding"] == true));
        let BValue::Dict(mut outer) = decode(&catalog()).unwrap() else {
            panic!()
        };
        let Some(BValue::Dict(info)) = outer.get_mut(b"info".as_slice()) else {
            panic!()
        };
        info.remove(b"bep49".as_slice());
        let meta = inspect(&encode(&BValue::Dict(outer.clone())).unwrap()).unwrap();
        assert_eq!(meta["catalog"], false);
        let Some(BValue::Dict(info)) = outer.get_mut(b"info".as_slice()) else {
            panic!()
        };
        info.insert(std::borrow::Cow::Borrowed(b"private"), BValue::Integer(1));
        assert!(inspect(&encode(&BValue::Dict(outer)).unwrap())
            .unwrap_err()
            .to_string()
            .contains("Private"));
    }
    #[test]
    fn signing_preserves_sequences_above_javascript_integer_precision() {
        let vault = Vault::create(&Password("test password".into())).unwrap();
        let identity = dispatch(json!({"op":"identity","key":vault.public_key,"salt":""})).unwrap();
        let signed=dispatch(json!({"op":"sign","vault":vault,"password":"test password","hash":"0101010101010101010101010101010101010101","sequence":"9007199254740993","salt":""})).unwrap();
        assert_eq!(signed["sequence"], "9007199254740993");
        let verified =
            dispatch(json!({"op":"verify","magnet":identity["magnet"],"record":signed})).unwrap();
        assert_eq!(verified["sequence"], "9007199254740993");
        let corrupt = dispatch(
            json!({"op":"sign","vault":vault,"password":"wrong","hash":"0101010101010101010101010101010101010101","sequence":"1","salt":""}),
        );
        assert!(corrupt.is_err());
    }
    #[test]
    fn persisted_mirror_and_external_originals_cannot_bypass_web_capabilities() {
        let mut manager = PostManager::new();
        let config = Config {
            mode: feedtorrent_posts::Mode::MirrorAll,
            ..Config::default()
        };
        manager.follow("magnet:?xs=urn:btpk:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",config,0).unwrap();
        let checkpoint = String::from_utf8(manager.checkpoint().unwrap()).unwrap();
        assert!(
            dispatch(json!({"op":"restore","checkpoint":checkpoint,"now":0}))
                .unwrap_err()
                .to_string()
                .contains("Mirror")
        );
        let metainfo = catalog();
        let mut draft = Draft::new("portable".into());
        draft.pages[0]
            .entries
            .push(feedtorrent_posts::publishing::Entry::Torrent {
                name: "reference.torrent".into(),
                data: metainfo.clone(),
                original: Some(SourceFile {
                    path: vec!["reference.torrent".into()],
                    source: "/tmp/external".into(),
                    length: metainfo.len() as u64,
                    modified: "1".into(),
                }),
            });
        assert!(feedtorrent_core::capabilities::Capabilities::web()
            .check_draft(&draft)
            .is_err());
        assert!(feedtorrent_core::capabilities::Capabilities::native()
            .check_draft(&draft)
            .is_ok());
    }
    #[test]
    fn following_actions_require_the_exact_persisted_checkpoint() {
        dispatch(json!({"op":"restore","checkpoint":null,"now":0})).unwrap();
        let saved = dispatch(json!({"op":"checkpoint"})).unwrap();
        dispatch(json!({"op":"follow","uri":"magnet:?xs=urn:btpk:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a","config":Config::default(),"now":1})).unwrap();
        assert_eq!(
            dispatch(json!({"op":"actions","checkpoint":saved})).unwrap(),
            json!([])
        );
        let current = dispatch(json!({"op":"checkpoint"})).unwrap();
        assert!(!dispatch(json!({"op":"actions","checkpoint":current}))
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty());
    }
    #[test]
    fn restored_following_actions_wait_for_the_normalized_checkpoint() {
        let uri =
            "magnet:?xs=urn:btpk:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
        dispatch(json!({"op":"restore","checkpoint":null,"now":0})).unwrap();
        dispatch(json!({"op":"follow","uri":uri,"config":Config::default(),"now":1})).unwrap();
        let expected = dispatch(json!({"op":"checkpoint"})).unwrap();
        let bytes = expected.as_str().unwrap();
        for saved in [
            bytes.replace(uri, &format!("{uri}&s=")),
            format!(" {bytes}"),
        ] {
            dispatch(json!({"op":"restore","checkpoint":saved,"now":2})).unwrap();
            assert_eq!(dispatch(json!({"op":"dirty"})).unwrap(), true);
            assert_eq!(
                dispatch(json!({"op":"actions","checkpoint":saved})).unwrap(),
                json!([])
            );
            assert_eq!(dispatch(json!({"op":"checkpoint"})).unwrap(), expected);
            assert!(!dispatch(json!({"op":"actions","checkpoint":expected}))
                .unwrap()
                .as_array()
                .unwrap()
                .is_empty());
        }
        dispatch(json!({"op":"restore","checkpoint":expected,"now":3})).unwrap();
        assert_eq!(dispatch(json!({"op":"dirty"})).unwrap(), false);
    }
    #[test]
    fn idle_web_startup_has_no_pending_writes() {
        dispatch(json!({"op":"restore","checkpoint":null,"now":0})).unwrap();
        let load = |checkpoint: Value| {
            dispatch(json!({"op":"app_load","checkpoint":checkpoint,"legacy":null,"transfers":[],"now":1000})).unwrap()
        };
        let initial = load(Value::Null);
        assert!(initial["checkpoint"].is_string());
        assert_eq!(
            load(initial["checkpoint"].clone())["checkpoint"],
            Value::Null
        );
        for request in [
            json!({"kind":"creation","command":{"action":"list"}}),
            json!({"kind":"event","event":{"type":"start_publication"}}),
        ] {
            let result = dispatch(
                json!({"op":"app_prepare","request":request,"running":[],"creating":0,"now":1000}),
            )
            .unwrap();
            assert_eq!(result["read_only"], true);
            assert!(result.get("token").is_none());
        }
        let reconcile = |transfers: Value| {
            dispatch(json!({"op":"app_reconcile","transfers":transfers,"now":1000,"skip_unchanged":true})).unwrap()
        };
        assert_eq!(reconcile(json!([])), Value::Null);
        let transfer = feedtorrent_core::transfer::Transfer {
            id: "a".repeat(40),
            kind: "torrent".into(),
            ..Default::default()
        };
        let candidate = reconcile(json!([transfer]));
        assert!(candidate["checkpoint"].is_string());
        dispatch(json!({"op":"app_commit","token":candidate["token"]})).unwrap();
        assert_eq!(reconcile(json!([transfer])), Value::Null);
    }

    #[test]
    fn application_candidate_is_invisible_until_committed_and_rollback_preserves_state() {
        dispatch(json!({"op":"restore","checkpoint":null,"now":0})).unwrap();
        dispatch(json!({"op":"app_load","checkpoint":null,"legacy":null,"transfers":[],"now":1_800_000_000_000u64})).unwrap();
        let prepare = || {
            dispatch(json!({"op":"app_prepare","request":{"kind":"creation","command":{"action":"create_draft"}},"running":[],"creating":0,"now":1_800_000_000_000u64})).unwrap()
        };
        let get_draft = |id: &Value| {
            dispatch(
                json!({"op":"app_prepare","request":{"kind":"creation","command":{"action":"get_draft","id":id}},"running":[],"creating":0,"now":1_800_000_000_000u64}),
            )
        };
        let candidate = prepare();
        let id = &candidate["reply"]["id"];
        assert_eq!(get_draft(id).unwrap_err().to_string(), "Draft unavailable");
        dispatch(json!({"op":"app_rollback","token":candidate["token"]})).unwrap();
        assert_eq!(get_draft(id).unwrap_err().to_string(), "Draft unavailable");
        let committed = prepare();
        let commit = |token: &Value| dispatch(json!({"op": "app_commit", "token": token}));
        for stale in [&candidate["token"], &Value::Null] {
            assert_eq!(
                commit(stale).unwrap_err().to_string(),
                "Application transaction superseded"
            );
            dispatch(json!({"op": "app_rollback", "token": stale})).unwrap();
        }
        let token = &committed["token"];
        assert_eq!(commit(token).unwrap(), json!({"effects": []}));
        assert_eq!(
            commit(token).unwrap_err().to_string(),
            "Application transaction superseded"
        );
        let visible = get_draft(&committed["reply"]["id"]).unwrap();
        assert_eq!(visible["read_only"], true);
        assert!(visible.get("token").is_none());
        assert_eq!(visible["reply"]["id"], committed["reply"]["id"]);
    }
    #[test]
    fn checkpoints_are_opaque_and_html_is_not_executable() {
        dispatch(json!({"op":"restore","checkpoint":null,"now":0})).unwrap();
        let checkpoint = dispatch(json!({"op":"checkpoint"})).unwrap();
        assert!(checkpoint.is_string());
        dispatch(json!({"op":"restore","checkpoint":checkpoint,"now":1})).unwrap();
        let tree=dispatch(json!({"op":"markdown","body":"<script>window.compromised=true</script>\n\n[bad](javascript:alert(1))"})).unwrap();
        assert!(!tree.to_string().contains("\"kind\":\"script\""));
        assert!(!tree.to_string().contains("\"target\":\"javascript:"));
    }
}
