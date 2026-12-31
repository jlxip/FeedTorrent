use feedtorrent_bep::{
    bep44::Bep44Signer,
    bep46::{self, TorrentPointer},
};
use feedtorrent_core::{
    application::{ContextData, Effect, Request, State},
    capabilities::Capabilities,
    creation, publishing, retention,
    settings::WebDhtMode,
};
use feedtorrent_posts::{hex, publishing::Draft, PostManager};
use serde_json::{json, Value};
use std::collections::BTreeSet;
fn request(state: &mut State, request: Value, caps: &Capabilities, entropy: u8) -> Value {
    let before = serde_json::to_string(state).unwrap();
    let parsed = serde_json::from_value::<Request>(request).unwrap();
    match state.transition(
        parsed,
        ContextData {
            capabilities: caps,
            running: &BTreeSet::new(),
            creating: 0,
            now: 1_800_000_000_000,
            entropy: [entropy; 64],
        },
    ) {
        Ok(next) => {
            let effects = next
                .effects
                .into_iter()
                .map(|e| match e {
                    Effect::Publication(publishing::CommandEffect::Credentials {
                        operation,
                        ..
                    }) => json!({"type":"credentials","operation":operation}),
                    Effect::Publication(publishing::CommandEffect::Cancel { id, operation }) => {
                        json!({"type":"cancel","id":id,"operation":operation})
                    }
                    Effect::CreateTorrent(d) => {
                        json!({"type":"create","id":d.id,"operation":d.operation})
                    }
                    Effect::CancelCreation { id, operation } => {
                        json!({"type":"cancel_creation","id":id,"operation":operation})
                    }
                    Effect::Unfollow(id) => json!({"type":"unfollow","id":id}),
                    Effect::Configure => json!({"type":"configure"}),
                })
                .collect::<Vec<_>>();
            *state = next.state;
            json!({"reply":next.reply,"effects":effects,"checkpoint":serde_json::to_string(state).unwrap()})
        }
        Err(error) => {
            assert_eq!(before, serde_json::to_string(state).unwrap());
            json!({"error":error.to_string(),"checkpoint":before})
        }
    }
}
fn pubcmd(state: &mut State, command: Value, caps: &Capabilities, entropy: u8) -> Value {
    request(
        state,
        json!({"kind":"publishing","command":command}),
        caps,
        entropy,
    )
}
fn restore(state: &mut State, now: u64, caps: &Capabilities) {
    state.restore(now, caps).unwrap();
    assert_eq!(
        state.settings.browser_dht_mode.take(),
        caps.gateway_client.then_some(WebDhtMode::Automatic)
    );
}
fn run(caps: Capabilities) -> Value {
    let mut state = State::web();
    state.settings.browser_gateways.clear();
    state.settings.browser_dht_mode = None;
    state.validate(&caps).unwrap();
    let mut trace = Vec::new();
    trace.push(pubcmd(
        &mut state,
        json!({"action":"create_key","password":"portable test","confirmation":"portable test"}),
        &caps,
        7,
    ));
    assert!(
        trace[0].get("error").is_none(),
        "create_key: {}",
        trace[0]["error"]
    );
    let mut ids = Vec::new();
    for i in 1..=3 {
        let result = pubcmd(
            &mut state,
            json!({"action":"create_post","title":format!("Post {i}")}),
            &caps,
            i,
        );
        assert!(
            result.get("error").is_none(),
            "create_post: {}",
            result["error"]
        );
        ids.push(result["reply"]["id"].as_str().unwrap().to_owned());
        trace.push(result);
    }
    let manager = PostManager::new();
    state.reconcile(&manager, &[], 1_800_000_000_000).unwrap();
    let [a, b, c]: [String; 3] = ids.clone().try_into().unwrap();
    for (id, parent) in [(&b, &a), (&c, &b)] {
        let revision = state.organization.revision.to_string();
        trace.push(request(&mut state,json!({"kind":"organize","revision":revision,"key":format!("own:{id}"),"action":"move","parent":format!("own:{parent}"),"before":null}),&caps,0));
    }
    for action in ["archive", "restore"] {
        let revision = state.organization.revision.to_string();
        trace.push(request(&mut state,json!({"kind":"organize","revision":revision,"key":format!("own:{b}"),"action":action,"parent":null,"before":null}),&caps,0));
        let archived = action == "archive";
        assert!(state
            .organization
            .nodes
            .iter()
            .filter(|n| n.key == format!("own:{b}") || n.key == format!("own:{c}"))
            .all(|n| n.archived == archived));
    }
    trace.push(pubcmd(
        &mut state,
        json!({"action":"remove_post","id":b}),
        &caps,
        0,
    ));
    state.reconcile(&manager, &[], 1_800_000_000_001).unwrap();
    assert_eq!(
        state
            .organization
            .nodes
            .iter()
            .find(|n| n.key == format!("own:{c}"))
            .unwrap()
            .parent,
        Some(format!("own:{a}"))
    );
    trace.push(pubcmd(
        &mut state,
        json!({"action":"save_draft","id":a,"revision":0,"draft":Draft::new("stale".into())}),
        &caps,
        0,
    ));
    assert!(trace.last().unwrap()["error"].is_string());
    let created = request(
        &mut state,
        json!({"kind":"creation","command":{"action":"create_draft"}}),
        &caps,
        8,
    );
    let draft = created["reply"]["id"].as_str().unwrap().to_owned();
    trace.push(created);
    let saved = request(
        &mut state,
        json!({"kind":"creation","command":{"action":"save_draft","id":draft,"revision":1,"post":false,"copy_files":true,"draft":Draft::new("Common".into())}}),
        &caps,
        0,
    );
    trace.push(saved);
    let initial = serde_json::to_string(&state.creation).unwrap();
    creation::recover(&mut state.creation).unwrap();
    assert_eq!(initial, serde_json::to_string(&state.creation).unwrap());
    let started = pubcmd(
        &mut state,
        json!({"action":"publish","id":a,"revision":1,"password":"portable test"}),
        &caps,
        0,
    );
    let operation = started["reply"]["operation"].as_u64().unwrap();
    trace.push(started);
    let key = bep46::parse_magnet(&state.library.posts[&a].magnet).unwrap();
    let signed = TorrentPointer::sign(
        &Bep44Signer::from_seed(&[7; 32]),
        [42; 20],
        9_007_199_254_740_993,
        key.salt().to_vec(),
    )
    .unwrap();
    let record = feedtorrent_core::application::public_record(
        &feedtorrent_posts::SignedRecord::from_record(signed.record()),
    );
    trace.push(request(&mut state,json!({"kind":"event","event":{"type":"signed","id":a,"operation":operation,"record":record,"pages":{"1":{"hash":hex(&[42;20]),"fingerprint":"portable"}},"hashes":[hex(&[42;20])]}}),&caps,0));
    assert!(trace.last().unwrap().get("error").is_none());
    trace.push(request(&mut state,json!({"kind":"event","event":{"type":"finished","id":a,"operation":operation,"error":"Gateway unavailable","transient":true}}),&caps,0));
    let immutable =
        serde_json::to_string(&state.library.posts[&a].pending.as_ref().unwrap().signed).unwrap();
    restore(&mut state, 1_800_000_001_000, &caps);
    assert_eq!(
        immutable,
        serde_json::to_string(&state.library.posts[&a].pending.as_ref().unwrap().signed).unwrap()
    );
    trace.push(request(&mut state,json!({"kind":"event","event":{"type":"finished","id":a,"operation":operation+1,"acknowledgements":1}}),&caps,0));
    assert!(trace.last().unwrap()["error"].is_string());
    trace.push(request(&mut state,json!({"kind":"event","event":{"type":"finished","id":a,"operation":operation,"acknowledgements":0}}),&caps,0));
    assert!(trace.last().unwrap()["error"].is_string());
    trace.push(request(&mut state,json!({"kind":"event","event":{"type":"finished","id":a,"operation":operation,"acknowledgements":1}}),&caps,0));
    assert_eq!(
        publishing::view(&state.library, String::new())
            .posts
            .iter()
            .find(|p| p.id == a)
            .unwrap()
            .published_sequence
            .as_deref(),
        Some("9007199254740993")
    );
    assert!(publishing::next_sequence(Some(i64::MAX), None).is_err());
    let mut graph = retention::Graph::default();
    let hash = hex(&[1; 20]);
    graph.claim(&format!("own:{a}"), &hash, None).unwrap();
    let preview = graph
        .preview(retention::Target::Post {
            post_kind: "own".into(),
            id: a.clone(),
        })
        .unwrap();
    let job = graph.begin(preview.target, &preview.revision).unwrap();
    graph.detach(job).unwrap();
    assert!(graph.may_delete(job, &hash));
    graph.claim(&format!("own:{c}"), &hash, None).unwrap();
    assert!(!graph.may_delete(job, &hash));
    let restored: retention::Graph =
        serde_json::from_str(&serde_json::to_string(&graph).unwrap()).unwrap();
    assert!(!restored.may_delete(job, &hash));
    trace.push(json!({"rescued_cleanup":serde_json::to_string(&restored).unwrap()}));
    // A real legacy v1 browser checkpoint (including its view-only error field and UUID drafts).
    let old_id = draft[..32].to_owned();
    let mut old_draft = serde_json::to_value(&state.creation.drafts[&draft]).unwrap();
    old_draft["id"] = json!(old_id);
    let legacy = json!({"version":1,"library":state.library,"settings":state.settings,"image_preferences":state.image_preferences,"organization":state.organization.view(String::new()),"drafts":{old_id.clone():old_draft},"transfers":{},"checkpoint":null});
    let migrated = feedtorrent_core::migration::web_legacy(&legacy, 1_800_000_000_000).unwrap();
    assert_eq!(migrated.draft_id(&old_id), format!("{old_id}00000000"));
    assert_eq!(
        migrated.library.posts[&a].published_sequence,
        Some(9_007_199_254_740_993)
    );
    trace.push(json!({"migration":serde_json::to_string(&migrated).unwrap()}));
    // Legacy builders emitted only changed catalogs, but previous contains every live page.
    let mut legacy_library = state.library.clone();
    legacy_library.posts.retain(|id, _| id == &a);
    let owned = legacy_library.posts.get_mut(&a).unwrap();
    let mut draft = Draft::new("Legacy root".into());
    draft.pages[0]
        .entries
        .push(feedtorrent_posts::publishing::Entry::Page { page: 2 });
    draft.pages.push(feedtorrent_posts::publishing::Page {
        id: 2,
        title: "Unchanged child".into(),
        body: "Preserved child bytes".into(),
        entries: vec![],
    });
    let initial = draft
        .build(&key, &Default::default(), 1_800_000_000)
        .unwrap();
    draft.pages[0].body = "Changed root only".into();
    let update = draft
        .build_with_previous_root(&key, &initial.pages, Some(initial.root), 1_800_000_001)
        .unwrap();
    assert_eq!(update.catalogs.len(), 1);
    assert_eq!(update.pages.len(), 2);
    // Compare the hosts' publication references with the independent v1 migration.
    let old_refs = publishing::page_refs(initial.pages).unwrap();
    let new_refs = publishing::page_refs(update.pages.clone()).unwrap();
    let pending_record = feedtorrent_posts::SignedRecord::from_record(
        TorrentPointer::sign(
            &Bep44Signer::from_seed(&[7; 32]),
            update.root,
            1,
            key.salt().to_vec(),
        )
        .unwrap()
        .record(),
    );
    owned.draft = draft;
    owned.revision = 2;
    owned.published_revision = 1;
    owned.signed_revision = 2;
    owned.published_sequence = Some(0);
    owned.published = Some(publishing::Published {
        root: hex(&initial.root),
        pages: old_refs.clone(),
    });
    owned.pages = old_refs;
    owned.record = Some(pending_record.clone());
    owned.history.clear();
    owned.pending = None;
    let mut legacy = json!({"version":1,"library":legacy_library});
    legacy["library"]["next_operation"] = json!(2);
    legacy["library"]["posts"][&a]["pending"] = json!({
        "operation":1,"revision":2,"time":1_800_000_001,"record":pending_record,
        "built":{"root":hex(&update.root),"catalogs":update.catalogs.iter().map(|p|
            json!({"page":p.page,"id":feedtorrent_core::metadata::inspect(&p.metainfo).unwrap()["id"],"metainfo":p.metainfo})
        ).collect::<Vec<_>>(),"linked":[],"previous":update.pages}
    });
    let migrated = feedtorrent_core::migration::web_legacy(&legacy, 1_800_000_002_000).unwrap();
    let post = &migrated.library.posts[&a];
    assert_eq!(
        serde_json::to_value(&post.pending.as_ref().unwrap().pages).unwrap(),
        serde_json::to_value(new_refs).unwrap()
    );
    assert_eq!(
        serde_json::to_value(&post.pending.as_ref().unwrap().signed).unwrap(),
        serde_json::to_value(pending_record).unwrap()
    );
    assert!(post.history.contains(&hex(&initial.root)));
    assert!(post.history.contains(&hex(&update.root)));
    assert!(migrated.recovery_assets.contains_key(&1));
    trace.push(json!({"multi_page_migration":serde_json::to_string(&migrated).unwrap()}));
    // A legacy pack belongs to its signed operation, including retries, but not to a canceled job.
    let web = Capabilities::web();
    let mut retry = migrated.clone();
    let transient = request(
        &mut retry,
        json!({"kind":"event","event":{"type":"finished","id":a,"operation":1,"error":"offline","transient":true}}),
        &web,
        0,
    );
    assert_eq!(transient["reply"]["complete"], false);
    assert_eq!(retry.recovery_assets, migrated.recovery_assets);
    // Reconciliation can also retire a migrated operation, without a
    // publication event or a restart to release its legacy packs.
    let mut superseded = retry.clone();
    let mut reader = PostManager::new();
    reader
        .follow(&post.magnet, feedtorrent_posts::Config::default(), 0)
        .unwrap();
    superseded.reconcile(&reader, &[], 1).unwrap();
    assert_eq!(superseded.recovery_assets, retry.recovery_assets);
    let incoming = TorrentPointer::sign(
        &Bep44Signer::from_seed(&[7; 32]),
        [9; 20],
        2,
        key.salt().to_vec(),
    )
    .unwrap();
    reader
        .receive_record(&a, incoming.record().clone(), 2)
        .unwrap();
    assert!(superseded.reconcile(&reader, &[], 3).unwrap());
    assert!(superseded.library.posts[&a].pending.is_none());
    assert!(superseded.recovery_assets.is_empty());
    for command in [
        json!({"action":"cancel_publication","id":a,"operation":1}),
        json!({"action":"remove_post","id":a}),
    ] {
        let mut canceled = retry.clone();
        let reply = pubcmd(&mut canceled, command, &web, 0);
        assert_eq!(reply["effects"][0]["operation"], 1);
        assert!(canceled.recovery_assets.is_empty());
        // Checkpoints written by older versions can already have an orphaned pack.
        canceled.recovery_assets = migrated.recovery_assets.clone();
        let mut restored: State =
            serde_json::from_str(&serde_json::to_string(&canceled).unwrap()).unwrap();
        restored.restore(1_800_000_003_000, &web).unwrap();
        assert!(restored.recovery_assets.is_empty());
        trace.push(reply);
    }
    legacy["library"]["posts"][&a]["pending"]["built"]["catalogs"][0]["id"] = json!(hex(&[0; 20]));
    assert!(feedtorrent_core::migration::web_legacy(&legacy, 1_800_000_002_000).is_err());
    // Unsigned interruption preserves the draft but cannot silently reuse a password.
    trace.push(pubcmd(
        &mut state,
        json!({"action":"publish","id":c,"revision":1,"password":"portable test"}),
        &caps,
        0,
    ));
    let renewal = 1_800_000_000_000 + publishing::RENEW_AFTER_MS;
    assert_eq!(state.renewals.get(&a), Some(&renewal));
    restore(&mut state, 1_800_000_000_000, &caps);
    assert_eq!(
        state.renewals.remove(&a),
        caps.gateway_client.then_some(renewal)
    );
    assert!(state.renewals.is_empty());
    assert!(state.library.posts[&c].pending.is_none());
    assert_eq!(state.library.posts[&c].draft, Draft::new("Post 3".into()));
    assert!(feedtorrent_core::images::relative("../image.png").is_err());
    assert_eq!(
        feedtorrent_core::images::mime(b"\x89PNG\r\n\x1a\n"),
        Some("image/png")
    );
    let conflict = feedtorrent_core::imports::validate(&[
        feedtorrent_core::imports::Input {
            path: vec!["dir".into()],
            size: 1,
        },
        feedtorrent_core::imports::Input {
            path: vec!["dir".into(), "file".into()],
            size: 1,
        },
    ]);
    assert!(conflict.is_err());
    let mut config = feedtorrent_posts::Config::default();
    config.mode = feedtorrent_posts::Mode::MirrorAll;
    assert!(Capabilities::web().check_follow(&config).is_err());
    let signer = Bep44Signer::from_seed(&[7; 32]);
    let missing_key =
        feedtorrent_bep::bep44::MutableKey::new(signer.public_key(), vec![99, 0, 255]).unwrap();
    let missing_record = feedtorrent_posts::SignedRecord::from_record(
        TorrentPointer::sign(
            &signer,
            [23; 20],
            9007199254740993,
            missing_key.salt().to_vec(),
        )
        .unwrap()
        .record(),
    );
    let prepared = pubcmd(
        &mut state,
        json!({"action":"prepare_edit","magnet":bep46::format_magnet(&missing_key),"title":"Omitted from backup","record":serde_json::to_string(&missing_record).unwrap()}),
        &caps,
        0,
    );
    assert!(prepared.get("error").is_none(), "{prepared}");
    let missing_id = hex(&missing_key.target());
    assert_eq!(
        state.library.recoveries[&missing_id].record.sequence,
        9007199254740993
    );
    assert!(!state.library.posts[&missing_id].active);
    trace.push(prepared);
    json!({"trace":trace,"final":serde_json::to_string(&state).unwrap()})
}
fn output() -> Vec<u8> {
    let native = run(Capabilities::native());
    let wasm = run(Capabilities::web());
    assert_eq!(
        native, wasm,
        "canonical common behavior must not depend on host capabilities"
    );
    serde_json::to_vec(&native).unwrap()
}
#[cfg(not(target_arch = "wasm32"))]
fn main() {
    println!("{}", String::from_utf8(output()).unwrap());
}
#[cfg(target_arch = "wasm32")]
thread_local! {static OUTPUT:std::cell::RefCell<Vec<u8>>=const{std::cell::RefCell::new(Vec::new())};}
#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn trace() -> *const u8 {
    OUTPUT.with(|o| {
        let mut o = o.borrow_mut();
        *o = output();
        o.as_ptr()
    })
}
#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn trace_len() -> usize {
    OUTPUT.with(|o| o.borrow().len())
}
