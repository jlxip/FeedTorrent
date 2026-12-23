use anyhow::{anyhow, bail, Context, Result};
use feedtorrent_bep::{
    bep44::{Bep44Signer, MutableKey, MutableRecord},
    bep46,
    bep49::{self, BuildEntry, Feed, FeedBuilder},
};
use feedtorrent_keys::{Password, Vault};
use feedtorrent_posts::publishing::{Draft, Previous, SourceFile, StreamData};
use feedtorrent_posts::{
    hex, unhex, Action, Config, Description, FileDescription, PostManager, RenewalConfirmation,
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
    describe_metadata(&inspect(bytes).ok()?)
}
fn describe_metadata(meta: &Value) -> Option<Description> {
    Some(Description {
        id: meta["id"].as_str()?.into(),
        name: meta["name"].as_str()?.into(),
        total: meta["total"].as_u64()?,
        files: meta["entries"]
            .as_array()?
            .iter()
            .map(|e| FileDescription {
                name: e["path"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|p| p.as_str().unwrap())
                    .collect::<Vec<_>>()
                    .join("/"),
                length: e["length"].as_u64().unwrap(),
            })
            .collect(),
        error: String::new(),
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
                fn read_file(
                    name: *const u8,
                    len: usize,
                    offset: f64,
                    out: *mut u8,
                    count: usize,
                ) -> i32;
            }
            let read = unsafe {
                read_file(
                    self.name.as_ptr(),
                    self.name.len(),
                    self.offset as f64,
                    out.as_mut_ptr(),
                    count,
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
fn signed(r: &MutableRecord) -> Value {
    let mut v = serde_json::to_value(SignedRecord::from_record(r)).expect("record");
    v["sequence"] = json!(r.sequence().to_string());
    v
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
pub fn dispatch(v: Value) -> Result<Value> {
    let v = Secrets(v);
    let op = s(&v, "op")?;
    if let Some(value) = application::dispatch(op, &v)? {
        return Ok(value);
    }
    match op {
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
        "validate_import" => {
            let files = serde_json::from_value::<Vec<feedtorrent_core::imports::Input>>(
                v["files"].clone(),
            )?;
            return Ok(json!(feedtorrent_core::imports::validate(&files)?));
        }
        "import_draft" => {
            let mut draft: Draft = serde_json::from_value(v["draft"].clone())?;
            let files: Vec<SourceFile> = serde_json::from_value(v["files"].clone())?;
            feedtorrent_core::imports::append(&mut draft, n(&v, "page")?, files)?;
            if v["post"].as_bool() == Some(true) {
                feedtorrent_core::imports::post_entries(&mut draft, |file| {
                    let mut bytes = Vec::new();
                    open(file)?
                        .take(8 * 1024 * 1024 + 1)
                        .read_to_end(&mut bytes)?;
                    Ok(bytes)
                })?;
            }
            feedtorrent_core::capabilities::Capabilities::web().check_draft(&draft)?;
            metainfo::store_draft(&mut draft, true)?;
            return Ok(json!(draft));
        }
        "read_metainfo" => {
            let reference = serde_json::from_value(v["reference"].clone())?;
            return Ok(json!(metainfo::read(&reference)?));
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
            let meta = inspect(&data(&v, "data")?)?;
            if v["summary"] == true {
                return Ok(
                    json!({"id":meta["id"],"name":meta["name"],"total":meta["total"],"catalog":meta["catalog"],"piece_length":meta["piece_length"]}),
                );
            }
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
        "verify" => {
            let r = record(&v["record"])?;
            let key = bep46::parse_magnet(s(&v, "magnet")?)?;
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
            let catalogs=built.catalogs.into_iter().map(|c|json!({"id":hex(&Feed::from_metainfo(&c.metainfo).expect("constructed catalog").infohash()),"page":c.page,"metainfo":c.metainfo,"files":c.files.into_iter().map(|f|match f.data{StreamData::Bytes(data)=>json!({"path":f.path,"data":data}),StreamData::File{file,..}=>json!({"path":f.path,"source":file.source})}).collect::<Vec<_>>()})).collect::<Vec<_>>();
            return Ok(
                json!({"root":hex(&built.root),"catalogs":catalogs,"linked":linked,"previous":built.pages}),
            );
        }
        _ => {}
    }
    POSTS.with(|p|{let mut p=p.borrow_mut();let now=v["now"].as_u64().unwrap_or(0);
        let work=WorkId(v["work"].as_u64().unwrap_or(0));
        match op {
            "restore"=>{*p=if v["checkpoint"].is_null(){PostManager::new()}else{PostManager::restore(s(&v,"checkpoint")?.as_bytes())?};for post in p.views(){feedtorrent_core::capabilities::Capabilities::web().check_follow(&Config{name:post.local_name,mode:post.mode,automatic_limit:post.automatic_limit})?;}p.start(now);},
            "state"=>return Ok(json!({"posts":p.views(),"news_unread":p.news_unread(),"news_revision":p.news_revision()})),
            "download_authorizations"=>{
                let ids=v["ids"].as_array().context("Missing transfer IDs")?;
                let mut decisions=serde_json::Map::new();
                for id in ids {let id=id.as_str().context("Invalid transfer ID")?;decisions.insert(id.into(),serde_json::to_value(p.download_authorization(id))?);}
                return Ok(Value::Object(decisions));
            },
            "dirty"=>return Ok(json!(p.dirty())),
            "checkpoint"=>return Ok(json!(String::from_utf8(p.checkpoint()?)?)),
            "actions"=>{let checkpoint=s(&v,"checkpoint")?;if p.checkpoint()?!=checkpoint.as_bytes(){return Ok(json!([]));}p.acknowledge_checkpoint();return Ok(Value::Array(p.drain_actions().into_iter().map(action).filter(|a|!a.is_null()).collect()));},
            "follow"=>{
                let uri=s(&v,"uri")?;
                let id=hex(&bep46::parse_magnet(uri)?.target());
                if !p.followed(&id) {
                    let config:Config=serde_json::from_value(v["config"].clone())?;
                    feedtorrent_core::capabilities::Capabilities::web().check_follow(&config)?;
                    let cached=(!v["record"].is_null()).then(|| record(&v["record"])).transpose()?;
                    p.follow_with_record(uri,config,now,cached)?;
                }
                return Ok(json!(id));
            },
            "configure"=>{let config:Config=serde_json::from_value(v["config"].clone())?;feedtorrent_core::capabilities::Capabilities::web().check_follow(&config)?;p.configure(s(&v,"id")?,config)?;},
            "unfollow"=>p.unfollow(s(&v,"id")?)?,
            "refresh"=>p.refresh(s(&v,"id")?,now)?,
            "tick"=>{p.tick(now);p.observe_news(v["wall"].as_u64().unwrap_or(0))?;},
            "lookup_observation"=>p.lookup_observation(work, record(&v["record"])?, now),
            "lookup"=>{let result=if v["error"].is_string(){Err(feedtorrent_posts::Error(s(&v,"error")?.into()))}else if v["record"].is_null(){Ok(None)}else{Ok(Some(record(&v["record"])?))};if v["renewal"].as_bool()==Some(true){p.renewal_lookup_result(work,result.map_err(|e|RenewalError::Failed(e.to_string())),now);}else{p.lookup_result(work,result,now);}},
            "renewed"=>{let result=if v["error"].is_string(){Err(RenewalError::Failed(s(&v,"error")?.into()))}else{Ok(RenewalConfirmation{target:unhex(s(&v,"target")?)?.try_into().map_err(|_|anyhow!("Invalid target"))?,acknowledged_nodes:n(&v,"acks")? as u32})};p.renewal_result(work,result,now);},
            "metadata"=>{let bytes=data(&v,"data")?;let description=describe(&bytes).context("Invalid public torrent metadata")?;let bep49::ItemContent::Torrent(item)=bep49::inspect_item(&bytes)else{bail!("Invalid torrent")};p.metadata(work,description,item.info().to_vec(),v["payload_enabled"].as_bool().unwrap_or(false))?;},
            "item"=>{let bytes=data(&v,"data")?;let description=describe(&bytes);p.item(work,bytes,description)?;},
            "item_file"=>{let file:SourceFile=serde_json::from_value(v["file"].clone())?;p.item_from_reader(work,open(&file)?,describe)?;},
            "can_release"=>return Ok(json!(p.can_approve(s(&v,"post")?,s(&v,"id")?))),
            "cancel"=>p.cancel(work),
            "approved"=>p.approved(work),
            "fail"=>p.fail(work,s(&v,"error")?.into()),
            "transfer"=>p.transfer(s(&v,"id")?,s(&v,"state")?.into(),v["ready"].as_bool().unwrap_or(false)),
            "suppress"=>p.suppress(s(&v,"id")?)?,
            "approve"=>p.approve_once(s(&v,"id")?)?,
            "removed"=>p.removed(s(&v,"id")?),
            "open_catalog"=>p.open_catalog(s(&v,"post")?,s(&v,"id")?)?,
            "download"=>return Ok(json!(p.download_item(s(&v,"post")?,s(&v,"catalog")?,n(&v,"index")? as usize)?)),
            "link_targets" => {
                let paths: Vec<String> = serde_json::from_value(v["paths"].clone())?;
                return Ok(json!(p.link_targets(s(&v, "post")?, s(&v, "catalog")?, &paths)?));
            }
            "page"=>{let page=p.page(s(&v,"post")?,s(&v,"catalog")?,v["offset"].as_u64().unwrap_or(0) as usize)?;return Ok(json!({"catalog":page.catalog,"entries":page.entries,"offset":page.offset,"total":page.total}));},
            "version"=>return Ok(json!({"sequence":p.read_post_version(s(&v,"post")?,s(&v,"catalog")?,v["sequence"].as_str())?})),
            "news"=>return Ok(serde_json::to_value(p.news_page(v["offset"].as_u64().unwrap_or(0) as usize,v["anchor"].as_str(),v["hide_read"].as_bool().unwrap_or(false))?)?),
            "mark_read"=>{
                let post=s(&v,"post")?;
                if let Some(sequence)=p.news_for_catalog(post,s(&v,"catalog")?,v["sequence"].as_str()) {
                    p.mark_news_read(post,&sequence)?;
                }
            },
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
    let result = serde_json::from_slice(&bytes)
        .map_err(anyhow::Error::from)
        .and_then(dispatch);
    bytes.zeroize();
    let output = match result {
        Ok(value) => json!({"ok":true,"value":value}),
        Err(error) => json!({"ok":false,"error":error.to_string()}),
    };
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
        let candidate = prepare();
        let id = &candidate["reply"]["id"];
        assert!(dispatch(json!({"op":"app_draft","owner_kind":"creation","id":id})).is_err());
        dispatch(json!({"op":"app_rollback","token":candidate["token"]})).unwrap();
        assert!(dispatch(json!({"op":"app_draft","owner_kind":"creation","id":id})).is_err());
        let committed = prepare();
        dispatch(json!({"op":"app_commit","token":committed["token"]})).unwrap();
        assert!(dispatch(
            json!({"op":"app_draft","owner_kind":"creation","id":committed["reply"]["id"]})
        )
        .is_ok());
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
