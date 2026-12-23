//! Worker-local application state. A candidate becomes visible only after its host commits storage.
use super::*;
use feedtorrent_core::{
    application::{ContextData, Effect, Request, State, Transition},
    capabilities::Capabilities,
    resources,
};
use std::collections::BTreeSet;
struct Prepared {
    token: u64,
    transition: Transition,
}
thread_local! {
    static APP:RefCell<State>=RefCell::new(State::web());
    static CANDIDATE:RefCell<Option<Prepared>>=const {RefCell::new(None)};
    static SERIAL:RefCell<u64>=const {RefCell::new(0)};
    static CREDENTIALS:RefCell<BTreeMap<u64,(Vault,Password)>>=const {RefCell::new(BTreeMap::new())};
}
fn entropy() -> Result<zeroize::Zeroizing<[u8; 64]>> {
    let mut bytes = zeroize::Zeroizing::new([0u8; 64]);
    #[cfg(target_arch = "wasm32")]
    {
        #[link(wasm_import_module = "host")]
        extern "C" {
            fn random(ptr: *mut u8, len: usize);
        }
        unsafe {
            random(bytes.as_mut_ptr(), bytes.len());
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        getrandom::fill(&mut bytes[..])
            .map_err(|_| anyhow!("Cannot obtain application entropy"))?;
    }
    Ok(bytes)
}
fn transfers(v: &Value) -> Result<Vec<feedtorrent_core::transfer::Transfer>> {
    Ok(serde_json::from_value(v["transfers"].clone())?)
}
fn prepare(mut transition: Transition) -> Result<Value> {
    metainfo::store_state(&mut transition.state, false)?;
    CANDIDATE.with(|pending|{let mut pending=pending.borrow_mut();if pending.is_some(){bail!("Application transaction already pending");}
        let token=SERIAL.with(|s|{let mut s=s.borrow_mut();*s+=1;*s});
        let reply=json!({"token":token,"checkpoint":serde_json::to_string(&transition.state)?,"reply":transition.reply});
        *pending=Some(Prepared {token,transition});Ok(reply)
    })
}
fn load(v: &Value, caps: &Capabilities) -> Result<Value> {
    let now = n(v, "now")?;
    let saved = v["checkpoint"].as_str();
    let mut state = if let Some(checkpoint) = saved {
        serde_json::from_str::<State>(checkpoint)?
    } else if !v["legacy"].is_null() {
        feedtorrent_core::migration::web_legacy(&v["legacy"], now)?
    } else {
        State::web()
    };
    state.restore(now, caps)?;
    metainfo::store_state(&mut state, false)?;
    let records = v["transfers"]
        .as_array()
        .context("Missing transfers")?
        .iter()
        .map(|r| {
            Ok(feedtorrent_core::transfer::Transfer {
                id: s(r, "id")?.into(),
                kind: s(r, "kind")?.into(),
                ..Default::default()
            })
        })
        .collect::<Result<Vec<_>>>()?;
    POSTS.with(|posts| -> Result<()> {
        let mut manager = posts.borrow_mut();
        state.reconcile(&manager, &[], now)?;
        feedtorrent_core::ownership::synchronize(
            &feedtorrent_core::publishing::summary(&state.library, String::new()),
            &mut manager,
            v["elapsed"].as_u64().unwrap_or(0),
            now,
        )?;
        state.reconcile(&manager, &records, now)?;
        Ok(())
    })?;
    let checkpoint = serde_json::to_string(&state)?;
    let changed = Some(checkpoint.as_str()) != saved;
    APP.with(|app| *app.borrow_mut() = state);
    CANDIDATE.with(|p| p.borrow_mut().take());
    CREDENTIALS.with(|c| c.borrow_mut().clear());
    Ok(json!({"checkpoint":changed.then_some(checkpoint),"capabilities":caps}))
}

pub fn dispatch(op: &str, v: &Value) -> Result<Option<Value>> {
    let caps = Capabilities::web();
    Ok(Some(match op {
        "app_load"=>load(v, &caps)?,
        "app_prepare"=>{
            let request=if let Some(manifest)=v["manifest"].as_str(){Request::ImportKeys{manifest:feedtorrent_core::backup::keys_manifest(manifest)?,password:Password(s(v,"password")?.into())}}else{serde_json::from_value::<Request>(v["request"].clone())?};
            let running:BTreeSet<String>=serde_json::from_value(v["running"].clone())?;
            let now=n(v,"now")?;
            match &request {
                Request::Event {event:feedtorrent_core::application::Event::StartPublication}
                    if APP.with(|app|app.borrow().next_publication(&running,now).is_none()) =>
                        return Ok(Some(json!({"read_only":true,"reply":null}))),
                Request::Creation {command:feedtorrent_core::creation::Action::List} =>
                    return Ok(Some(APP.with(|app|json!({"read_only":true,"reply":feedtorrent_core::creation::list(&app.borrow().creation)})))),
                Request::Creation {command:feedtorrent_core::creation::Action::GetDraft{id}} => {
                    let draft=APP.with(|app|{
                        let app=app.borrow();
                        Ok::<_,anyhow::Error>(json!(feedtorrent_core::creation::get(&app.creation,app.draft_id(id))?))
                    })?;
                    return Ok(Some(json!({"read_only":true,"reply":draft})));
                }
                _=>{}
            }
            let entropy=entropy()?;
            let transition=APP.with(|app|app.borrow().transition(request,ContextData{capabilities:&caps,running:&running,creating:n(v,"creating")? as usize,now,entropy:*entropy}))?;
            prepare(transition)?
        }
        "app_restore_job"=>APP.with(|app|{let app=app.borrow();let id=s(v,"id")?;
            let Some(job)=app.library.recoveries.get(id) else{return Ok(Value::Null)};
            let Some(post)=app.library.posts.get(id) else{return Ok(Value::Null)};
            if post.revision!=job.revision {bail!("Post changed during recovery");}
            let next=job.wanted.iter().find(|(hash,_)|!job.catalogs.contains_key(*hash)).map(|(hash,data)|json!({"hash":hash,"metainfo":data}));
            Ok::<_,anyhow::Error>(json!({"id":id,"revision":job.revision,"operation":job.operation,"magnet":post.magnet,"synchronization":job.is_synchronization(),"automatic":job.automatic(),"error":job.error,"next":next}))
        })?,
        "app_restore_prepare"=>{
            let mut state=APP.with(|app|app.borrow().clone());let id=s(v,"id")?;
            let post=state.library.posts.get(id).context("Own post not found")?;
            let job=state.library.recoveries.get_mut(id).context("Post recovery canceled")?;
            if post.revision!=n(v,"revision")? || job.revision!=post.revision || job.operation!=n(v,"operation")? {bail!("Post changed during recovery");}
            match s(v,"action")? {
                "begin"=>{let remote=if v["record"].is_null(){None}else{Some(SignedRecord::from_record(&record(&v["record"])?))};job.begin(&post.magnet,remote)?;}
                "catalog"=>{job.catalog(&post.magnet,serde_json::from_value(v["package"].clone())?,open)?;}
                "error"=>{job.error=s(v,"error")?.into();job.phase="Post recovery failed".into();job.retry_at=n(v,"now")?.saturating_add(if job.waiting(){1000}else{30000});}
                _=>bail!("Unsupported recovery action"),
            }
            let job=job.clone();
            let complete=s(v,"action")?!="error" && job.finish(&mut state.library,id)?;
            if complete{state.library.recoveries.remove(id);}else{state.library.recoveries.insert(id.into(),job);}
            state.validate(&caps)?;
            metainfo::store_state(&mut state, true)?;
            prepare(Transition{state,reply:json!({"complete":complete}),effects:Vec::new()})?
        }
        "app_source_prepare"=>{
            let mut state=APP.with(|app|app.borrow().clone());
            if let Some(post)=v["owner"].as_str().and_then(|owner|owner.strip_prefix("restoring:")) {
                let job=state.library.recoveries.get(post).context("Post recovery canceled")?;let id=s(v,"id")?;
                if !job.wanted.contains_key(id) || state.library.posts.get(post).is_none_or(|p|p.revision!=job.revision) {bail!("Catalog is not referenced by the restored post");}
                state.retention.claim(&format!("own:{post}"),id,None)?;state.validate(&caps)?;
                return Ok(Some(prepare(Transition{state,reply:Value::Null,effects:Vec::new()})?));
            }
            let origin=if let Some(owner)=v["owner"].as_str(){let (kind,id)=owner.split_once(':').context("Invalid source owner")?;Some(match kind{"followed"=>feedtorrent_core::retention::SourceOrigin::Followed{id:id.into()},"own"=>feedtorrent_core::retention::SourceOrigin::Publication{id:id.into(),operation:n(v,"operation")?},_=>bail!("Invalid source owner")})}else if v["origin"].is_null(){None}else{Some(serde_json::from_value::<feedtorrent_core::retention::SourceOrigin>(v["origin"].clone())?)};
            let view=feedtorrent_core::publishing::view(&state.library,String::new());let id=s(v,"id")?;
            let claim=POSTS.with(|p|feedtorrent_core::retention::source_claim(&state.retention,id,origin.as_ref(),Some(&view),p.borrow().suppressed(id),v["catalog_available"].as_bool().unwrap_or(false),v["catalog_reference"].as_bool().unwrap_or(false)))?;
            claim.apply(&mut state.retention,id)?;state.validate(&caps)?;
            prepare(Transition{state,reply:Value::Null,effects:Vec::new()})?
        }
        "app_sync_posts"=>APP.with(|app|POSTS.with(|p|{
            let mut manager=p.borrow_mut();
            feedtorrent_core::ownership::synchronize(&feedtorrent_core::publishing::summary(&app.borrow().library,String::new()),&mut manager,n(v,"now")?,n(v,"wall")?)?;
            Ok::<_,anyhow::Error>(Value::Null)
        }))?,
        "profile_record" => {
            let key = feedtorrent_core::publishing::profile_key(s(v, "key")?)?;
            let record = feedtorrent_core::application::parse_record(v["record"].clone())?;
            record.verify(&key)?;
            json!(serde_json::to_string(&record)?)
        }
        "app_edit_source"=>APP.with(|app|POSTS.with(|p|{
            let id=s(v,"id")?;let app=app.borrow();let manager=p.borrow();
            if let Some(post)=app.library.posts.get(id){return Ok(json!({"magnet":post.magnet,"title":post.title,"record":null}));}
            let post=manager.views().into_iter().find(|p|p.id==id).context("Post unavailable")?;
            Ok::<_,anyhow::Error>(json!({"magnet":post.magnet,"title":post.name,"record":manager.latest_record(id)?.map(|record|serde_json::to_string(&record)).transpose()?}))
        }))?,
        "app_reconcile"=>{
            let mut state=APP.with(|app|app.borrow().clone());let synchronized=POSTS.with(|p|state.reconcile(&p.borrow(),&transfers(v)?,n(v,"now")?))?;
            if !synchronized && v["skip_unchanged"] == true && APP.with(|app| {
                let current=app.borrow();
                state.organization==current.organization && state.retention==current.retention
                    && state.library.recoveries.len()==current.library.recoveries.len()
            }) {
                return Ok(Some(Value::Null));
            }
            prepare(Transition{state,reply:Value::Null,effects:Vec::new()})?
        }
        "app_commit"=>{
            let transition=CANDIDATE.with(|p|{let mut p=p.borrow_mut();if p.as_ref().is_none_or(|p|Some(p.token)!=v["token"].as_u64()){bail!("Application transaction superseded");}Ok(p.take().unwrap().transition)})?;
            let mut effects=Vec::new();
            for effect in transition.effects {match effect {
                Effect::Publication(feedtorrent_core::publishing::CommandEffect::Credentials{operation,vault,password})=>{CREDENTIALS.with(|c|c.borrow_mut().insert(operation,(vault,password)));}
                Effect::Publication(feedtorrent_core::publishing::CommandEffect::Cancel{id,operation})=>{if let Some(operation)=operation{CREDENTIALS.with(|c|c.borrow_mut().remove(&operation));}effects.push(json!({"type":"cancel_publication","id":id,"operation":operation}));}
                Effect::CreateTorrent(draft)=>effects.push(json!({"type":"create_torrent","draft":draft})),
                Effect::CancelCreation{id,operation}=>effects.push(json!({"type":"cancel_creation","id":id,"operation":operation})),
                Effect::Unfollow(id)=>effects.push(json!({"type":"unfollow","id":id})),
                Effect::Configure=>effects.push(json!({"type":"configure"})),
            }}
            let pending:BTreeSet<_>=transition.state.library.posts.values().filter_map(|f|f.pending.as_ref().map(|p|p.id)).collect();CREDENTIALS.with(|c|c.borrow_mut().retain(|id,_|pending.contains(id)));
            APP.with(|app|*app.borrow_mut()=transition.state);json!({"effects":effects})
        }
        "app_rollback"=>{CANDIDATE.with(|p|{if p.borrow().as_ref().is_some_and(|p|Some(p.token)==v["token"].as_u64()){p.borrow_mut().take();}});Value::Null}
        "app_view"=>APP.with(|app|{let app=app.borrow();let mut view=app.view();view["application_version"]=json!(env!("CARGO_PKG_VERSION"));view["capabilities"]=json!(caps);view["editable_posts"]=POSTS.with(|p|json!(feedtorrent_core::ownership::editable(&feedtorrent_core::publishing::summary(&app.library,String::new()),&p.borrow().views())));for post in view["publishing"]["posts"].as_array_mut().unwrap(){if let Some(job)=app.library.recoveries.get(post["id"].as_str().unwrap_or("")){let views=transfers(v)?;let totals=views.iter().filter(|t|job.wanted.contains_key(&t.id)).fold((0u64,0u64),|(verified,total),t|(verified.saturating_add(t.verified),total.saturating_add(t.total)));post["restoration"]=json!({"operation":job.operation,"phase":if job.phase=="Downloading post…" && views.iter().filter(|t|job.wanted.contains_key(&t.id)&&t.progress<1.0).all(|t|t.peers==0){"Waiting for peers…"}else{job.phase.as_str()},"error":job.error,"retry_at":job.retry_at,"verified":totals.0,"total":totals.1});}}view["sources"]=json!(app.sources());let transfer_views=transfers(v)?.into_iter().map(|mut t|{app.retention.decorate(&mut t);t}).collect::<Vec<_>>();view["transfers"]=json!(transfer_views);view["library_posts"]=POSTS.with(|p|resources::query(&app,&p.borrow(),transfers(v)?,BTreeMap::new(),resources::Query::Library))?["value"].clone();Ok::<_,anyhow::Error>(view)})?,
        "app_query"=>APP.with(|app|POSTS.with(|p|resources::query(&app.borrow(),&p.borrow(),transfers(v)?,serde_json::from_value(v["data"].clone())?,serde_json::from_value(v["query"].clone())?)))?,
        "app_job"=>APP.with(|app|app.borrow().job(s(v,"id")?,n(v,"operation")?,if v["remote"].is_null(){None}else{Some(v["remote"].clone())}))?,
        "app_unlock"=>{CREDENTIALS.with(|c|{let c=c.borrow();let (vault,password)=c.get(&n(v,"operation")?).context("Publication credentials unavailable")?;drop(vault.unlock(password)?);Ok::<_,anyhow::Error>(())})?;Value::Null}
        "app_sign"=>APP.with(|app|{let app=app.borrow();let operation=n(v,"operation")?;let id=s(v,"id")?;let f=app.library.posts.get(id).context("Own post not found")?;if f.pending.as_ref().is_none_or(|p|p.id!=operation){bail!("Publication canceled or replaced");}
            CREDENTIALS.with(|c|{let credentials=c.borrow();let (vault,password)=credentials.get(&operation).context("Publication credentials unavailable")?;let seed=vault.unlock(password)?;let key=bep46::parse_magnet(&f.magnet)?;
                let hash=unhex(s(v,"hash")?)?.try_into().map_err(|_|anyhow!("Invalid infohash"))?;
                Ok::<_,anyhow::Error>(signed(bep46::TorrentPointer::sign(&Bep44Signer::from_seed(&seed),hash,s(v,"sequence")?.parse::<i64>()?,key.salt().to_vec())?.record()))
            })})?,
        "app_has_credentials"=>json!(CREDENTIALS.with(|c|c.borrow().contains_key(&n(v,"operation").unwrap_or(0)))),
        "app_cleanup"=>APP.with(|app|{let app=app.borrow();json!(app.retention.jobs.values().map(|j|json!({"job":j,"candidates":j.remaining.iter().map(|id|json!({"id":id,"delete":app.retention.may_delete(j.id,id),"busy":app.retention.writer_busy(j.id,id,&serde_json::from_value::<BTreeSet<String>>(v["running"].clone()).unwrap_or_default())})).collect::<Vec<_>>()})).collect::<Vec<_>>())}),
        "app_preview_removal"=>APP.with(|app|feedtorrent_core::retention::preview_value(&app.borrow().retention,&app.borrow().retention.preview(serde_json::from_value(v["target"].clone())?)?,&transfers(v)?))?,
        "app_draft"=>APP.with(|app|{let app=app.borrow();if s(v,"owner_kind")?=="creation" {let d=feedtorrent_core::creation::get(&app.creation,app.draft_id(s(v,"id")?))?;Ok(json!({"draft":d.draft,"revision":d.revision}))}else{let p=app.library.posts.get(s(v,"id")?).context("Own post not found")?;Ok::<_,anyhow::Error>(json!({"draft":p.draft,"revision":p.revision}))}})?,
        "image_torrent_source"=>{let source=feedtorrent_core::images::torrent_source(&transfers(v)?,s(v,"id")?,s(v,"path")?)?;match source{Some((index,name,length))=>json!({"state":"ready","index":index,"name":name,"length":length}),None=>json!({"state":"pending"})}}
        "image_hash"=>{
            let metainfo=data(v,"metainfo")?;
            let catalog=Feed::from_metainfo(&metainfo)?;
            if hex(&catalog.infohash())!=s(v,"id")?{bail!("Torrent identity mismatch")}
            let path=s(v,"path")?;
            let entry=catalog.entries().iter().find(|e|e.path().join("/")==path).context("Image attachment unavailable")?;
            if entry.length()!=n(v,"length")?{bail!("Image attachment changed")}
            json!(entry.sha1())
        }
        "app_image_source"=>APP.with(|app|{let app=app.borrow();let p=app.library.posts.get(s(v,"id")?).context("Own post not found")?;if p.revision!=n(v,"revision")?{bail!("Draft changed; reload it before continuing");}Ok::<_,anyhow::Error>(json!(feedtorrent_core::images::draft_source(&p.draft,n(v,"page")?,s(v,"path")?)?))})?,
        "app_backup"=>{
            if v["full"].as_bool()==Some(true){bail!("Author backups are only supported by the native app");}
            APP.with(|app|Ok::<_,anyhow::Error>(json!(hex(&feedtorrent_core::backup::archive::export_keys(&app.borrow().library)?))))?
        }
        "app_read_backup"=>json!(feedtorrent_core::backup::archive::keys_header(&unhex(s(v,"archive")?)?)?),
        "image_mime"=>{feedtorrent_core::images::relative(s(v,"path")?)?;json!(feedtorrent_core::images::mime(&data(v,"data")?))},
        "preview_content"=>{let bytes=data(v,"data")?;let meta=inspect(&bytes)?;let description=feedtorrent_core::content::Description{id:s(&meta,"id")?.into(),name:s(&meta,"name")?.into(),total:n(&meta,"total")?,error:String::new(),is_private:false,creation_date:meta["creation_date"].as_u64(),files:super::describe_metadata(&meta).context("Invalid torrent")?.files};feedtorrent_core::content::preview(&bytes,description)?},
        _=>return Ok(None)
    }))
}
