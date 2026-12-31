use super::*;
use std::collections::BTreeSet;
fn load(
    m: &mut PostManager,
    id: &str,
    work: WorkId,
    b: &BuiltFeed,
    data: &[Vec<u8>],
) -> Vec<Action> {
    metadata(m, work, b, true);
    m.transfer(&hex(&b.feed.infohash()), "Completed".into(), true);
    m.tick(5);
    let mut result = vec![];
    for a in acts(m) {
        match a {
            Action::Read {
                work,
                catalog,
                index,
                ..
            } if catalog == hex(&b.feed.infohash()) => {
                m.item(work, data[index].clone(), None).unwrap();
            }
            Action::Approve { work, .. } => m.approved(work),
            a => result.push(a),
        }
    }
    m.tick(6);
    result.extend(acts(m));
    assert!(m.views().iter().any(|p| p.id == id));
    result
}
fn work_for(actions: &[Action], hash: &str) -> WorkId {
    actions
        .iter()
        .find_map(|a| match a {
            Action::Stage { work, id, .. } if id == hash => Some(*work),
            _ => None,
        })
        .unwrap_or_else(|| panic!("Missing stage for {hash}: {actions:?}"))
}
fn snapshot(m: &mut PostManager) -> LatestRetention {
    m.acknowledge_checkpoint();
    m.latest_retention().remove(0)
}
#[test]
fn latest_recurses_items_not_history_and_waits_for_verified_payload() {
    let payload = torrent();
    let child = catalog(std::slice::from_ref(&payload), Default::default());
    let root = catalog(
        std::slice::from_ref(&child.metainfo),
        FeedFields {
            previous: Some(TorrentLink::new([4; 20])),
            archive_next: Some(TorrentLink::new([5; 20])),
            ..Default::default()
        },
    );
    let (mut m, id) = setup(Mode::LatestRecursiveMirror, None);
    let w = stage(&mut m, &id, &root, 1);
    let a = load(&mut m, &id, w, &root, std::slice::from_ref(&child.metainfo));
    let hchild = hex(&child.feed.infohash());
    assert!(!a
        .iter()
        .any(|a| matches!(a,Action::Stage{id,..} if id == &hex(&[4;20]) || id == &hex(&[5;20]))));
    let w = work_for(&a, &hchild);
    let a = load(&mut m, &id, w, &child, std::slice::from_ref(&payload));
    let feedtorrent_bep::bep49::ItemContent::Torrent(t) =
        feedtorrent_bep::bep49::inspect_item(&payload)
    else {
        panic!()
    };
    let content = hex(&t.infohash());
    work_for(&a, &content);
    assert!(!snapshot(&mut m).collect);
    m.transfer(&content, "Paused".into(), true);
    m.tick(7);
    assert!(!snapshot(&mut m).collect);
    m.transfer(&content, "Completed".into(), true);
    m.tick(8);
    assert!(!m.latest_retention()[0].collect, "checkpoint barrier");
    let r = snapshot(&mut m);
    assert!(r.collect);
    assert_eq!(
        r.assets,
        [hex(&root.feed.infohash()), hchild, content]
            .into_iter()
            .collect()
    );
}
fn indexed_history(mode: Mode, data: &[Vec<u8>]) -> (PostManager, String, String, Vec<Action>) {
    let old = catalog(data, Default::default());
    let history = hex(&old.feed.infohash());
    let note = [b"new".to_vec()];
    let head = catalog(
        &note,
        FeedFields {
            previous: Some(TorrentLink::new(old.feed.infohash())),
            ..Default::default()
        },
    );

    let (mut m, id) = setup(mode, None);
    let work = stage(&mut m, &id, &head, 2);
    let mut actions = load(&mut m, &id, work, &head, &note);
    if mode == Mode::LatestRecursiveMirror {
        assert!(snapshot(&mut m).collect);
        assert!(!actions.iter().any(|a| matches!(a, Action::Stage { .. })));
        m.open_catalog(&id, &history).unwrap();
        actions = acts(&mut m);
    }
    let work = work_for(&actions, &history);
    assert_eq!(m.views()[0].mirror_status, "Syncing observed catalogs");
    let actions = load(&mut m, &id, work, &old, data);

    (m, id, history, actions)
}
#[test]
fn leaving_full_mirror_keeps_the_transfer_error_without_blocking_the_latest_tree() {
    let (mut m, id, history, actions) = indexed_history(Mode::MirrorAll, &[torrent()]);
    let hash = m.page(&id, &history, 0).unwrap().entries[0]
        .infohash
        .clone()
        .unwrap();
    m.open_catalog(&id, &history).unwrap();
    m.fail(work_for(&actions, &hash), "Transfer unavailable".into());
    assert_eq!(m.views()[0].mirror_status, "Incomplete");
    m.configure(
        &id,
        Config {
            mode: Mode::LatestRecursiveMirror,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(!m.should_stage(&id, &hash, Role::Content));
    assert!(snapshot(&mut m).collect);
    assert_eq!(
        m.page(&id, &history, 0).unwrap().entries[0].error,
        "Transfer unavailable"
    );
    assert_eq!(m.views()[0].mirror_status, "Observed catalogs up to date");

    // A recheck still needs the index, even if its payload is suppressed.
    m.suppress(&hash).unwrap();
    let recheck = |m: &mut PostManager, now| {
        m.refresh(&id, now).unwrap();
        assert_eq!(m.views()[0].mirror_status, "Syncing observed catalogs");
        read_request(m, &history, 0)
    };
    let work = recheck(&mut m, 10);
    m.fail(work, "Index unavailable".into());
    assert_eq!(m.views()[0].mirror_status, "Incomplete");
    assert!(!m.replica_scopes().iter().any(|(root, _)| root == &history));
    let work = recheck(&mut m, 11);
    m.item(work, torrent(), None).unwrap();
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a,Action::Stage{id,..} if id==&hash)));
    assert_eq!(m.views()[0].mirror_status, "Observed catalogs up to date");
}
#[test]
fn download_from_local_history_does_not_request_its_parent_again() {
    let payload = torrent();
    let (mut m, id, history, _) =
        indexed_history(Mode::MirrorCatalogs, std::slice::from_ref(&payload));
    m.configure(
        &id,
        Config {
            mode: Mode::LatestRecursiveMirror,
            ..Default::default()
        },
    )
    .unwrap();
    let hash = m
        .page(&id, &history, 0)
        .unwrap()
        .entries
        .remove(0)
        .infohash
        .unwrap();
    assert!(!m.should_stage(&id, &hash, Role::Content));
    assert_eq!(m.download_item(&id, &history, 0).unwrap(), hash);
    let work = read_request(&mut m, &history, 0);
    assert_eq!(m.views()[0].mirror_status, "Syncing observed catalogs");
    m.item(work, payload, None).unwrap();
    let stage = work_for(&acts(&mut m), &hash);
    assert!(m.should_stage(&id, &hash, Role::Content));
    m.metadata(
        stage,
        Description {
            id: hash.clone(),
            total: 3,
            ..Default::default()
        },
        vec![],
        true,
    )
    .unwrap();
    m.transfer(&hash, "Completed".into(), true);
    assert_eq!(m.views()[0].mirror_status, "Observed catalogs up to date");
    m.transfer(&history, "Paused".into(), true);
    assert_eq!(m.views()[0].mirror_status, "Observed catalogs up to date");
    m.removed(&history);
    m.tick(10);
    assert!(!m.should_stage(&id, &history, Role::Catalog));
    assert!(acts(&mut m).is_empty());
    let retained = snapshot(&mut m);
    assert!(retained.collect);
    assert_eq!(retained.manual, BTreeSet::from([hash]));
    assert!(!retained.assets.contains(&history));
}

#[test]
fn nested_history_waits_for_the_requested_read_and_retries_only_after_refresh() {
    let child = catalog(&[b"child".to_vec()], Default::default());
    let hash = hex(&child.feed.infohash());
    let (mut m, id, history, actions) =
        indexed_history(Mode::MirrorCatalogs, std::slice::from_ref(&child.metainfo));
    m.cancel(work_for(&actions, &hash));
    m.configure(
        &id,
        Config {
            mode: Mode::LatestRecursiveMirror,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(m.download_item(&id, &history, 0).unwrap(), hash);
    let work = read_request(&mut m, &history, 0);
    let no_read = |m: &mut PostManager, now| {
        m.tick(now);
        assert!(!acts(m).iter().any(|a| matches!(a, Action::Read { .. })));
    };
    no_read(&mut m, 8);
    m.fail(work, String::new());
    no_read(&mut m, 9);
    assert_eq!(m.views()[0].mirror_status, "Incomplete");
    m.refresh(&id, 10).unwrap();
    let work = read_request(&mut m, &history, 0);
    m.item(work, child.metainfo.clone(), None).unwrap();
    work_for(&acts(&mut m), &hash);
}

#[test]
fn indexing_latest_history_does_not_require_its_payloads() {
    let payload = torrent();
    for mode in [Mode::MirrorAll, Mode::LatestRecursiveMirror] {
        let (mut m, id, history, actions) = indexed_history(mode, std::slice::from_ref(&payload));
        let item = m.page(&id, &history, 0).unwrap().entries.remove(0);
        let hash = item.infohash.unwrap();
        let actions = if mode == Mode::LatestRecursiveMirror {
            assert!(!actions.iter().any(|a| matches!(a, Action::Stage { .. })));
            assert!(!m.should_stage(&id, &hash, Role::Content));
            assert_eq!(m.views()[0].mirror_status, "Observed catalogs up to date");
            m.download_item(&id, &history, item.index).unwrap();
            // The explicit request rereads the torrent before staging it.
            let read = read_request(&mut m, &history, item.index);
            m.item(read, payload.clone(), None).unwrap();
            acts(&mut m)
        } else {
            actions
        };
        let work = actions
            .iter()
            .find_map(|action| match action {
                Action::Stage {
                    work,
                    post,
                    id: target,
                    source: Source::Torrent(data),
                    role: Role::Content,
                } if post == &id && target == &hash && data == &payload => Some(*work),
                _ => None,
            })
            .expect("requested content");

        assert!(m.should_stage(&id, &hash, Role::Content));
        m.metadata(
            work,
            Description {
                id: hash.clone(),
                total: 3,
                ..Default::default()
            },
            vec![],
            false,
        )
        .unwrap();
        let work = acts(&mut m)
            .into_iter()
            .find_map(|a| match a {
                Action::Approve {
                    work,
                    post,
                    id: target,
                } if post == id && target == hash => Some(work),
                _ => None,
            })
            .unwrap();
        assert!(m.can_approve(&id, &hash));
        m.approved(work);
        assert_eq!(m.views()[0].mirror_status, "Syncing observed catalogs");
        m.transfer(&hash, "Paused".into(), false);
        assert_eq!(m.views()[0].mirror_status, "Incomplete");
        m.transfer(&hash, "Completed".into(), true);
        assert_eq!(m.views()[0].mirror_status, "Observed catalogs up to date");
    }
}
#[test]
fn incomplete_and_superseded_versions_keep_the_last_complete_generation() {
    let old_data = vec![b"old disk".to_vec()];
    let old = catalog(&old_data, Default::default());
    let (mut m, id) = setup(Mode::LatestRecursiveMirror, None);
    let w = stage(&mut m, &id, &old, 1);
    load(&mut m, &id, w, &old, &old_data);
    assert!(snapshot(&mut m).collect);
    let b_data = vec![b"intermediate".to_vec()];
    let b = catalog(&b_data, Default::default());
    let wb = stage(&mut m, &id, &b, 2);
    assert!(!snapshot(&mut m).collect);
    assert!(snapshot(&mut m).assets.contains(&hex(&old.feed.infohash())));
    let c_data = vec![b"new disk".to_vec()];
    let c = catalog(&c_data, Default::default());
    let wc = stage(&mut m, &id, &c, 3);
    load(&mut m, &id, wb, &b, &b_data);
    assert!(
        !snapshot(&mut m).collect,
        "late completion cannot commit an obsolete head"
    );
    load(&mut m, &id, wc, &c, &c_data);
    let r = snapshot(&mut m);
    assert!(r.collect);
    assert_eq!(r.assets, [hex(&c.feed.infohash())].into_iter().collect());
    m.receive_record(&id, record(c.feed.infohash(), 4), 9)
        .unwrap();
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Stage { .. })));
    m.configure(&id, Config::default()).unwrap();
    assert!(m.latest_retention().is_empty());
}
#[test]
fn checkpoint_restore_revalidates_and_legacy_modes_keep_their_identifiers() {
    let data = vec![b"complete".to_vec()];
    let b = catalog(&data, Default::default());
    let (mut m, id) = setup(Mode::LatestRecursiveMirror, None);
    let w = stage(&mut m, &id, &b, 1);
    load(&mut m, &id, w, &b, &data);
    assert!(snapshot(&mut m).collect);
    let bytes = m.checkpoint().unwrap();
    let mut restored = PostManager::restore(&bytes).unwrap();
    restored.start(0);
    assert!(!snapshot(&mut restored).collect);
    let a = acts(&mut restored);
    let w = work_for(&a, &hex(&b.feed.infohash()));
    load(&mut restored, &id, w, &b, &data);
    assert!(snapshot(&mut restored).collect);
    for version in [1, 2] {
        let mut value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        value["version"] = version.into();
        value["posts"][&id]["config"]["mode"] = "mirror_all".into();
        value.as_object_mut().unwrap().remove("latest");
        let legacy = PostManager::restore(&serde_json::to_vec(&value).unwrap()).unwrap();
        let checkpoint: serde_json::Value =
            serde_json::from_slice(&legacy.checkpoint().unwrap()).unwrap();
        assert_eq!(checkpoint["posts"][&id]["config"]["mode"], "mirror_all");
        assert!(legacy.dirty());
        assert_eq!(checkpoint["version"], 3);
    }
    assert_eq!(
        serde_json::to_string(&Mode::LatestRecursiveMirror).unwrap(),
        "\"latest_recursive_mirror\""
    );
}
#[test]
fn explicit_download_survives_parent_retirement_and_does_not_make_download_once_a_pin() {
    let payload = torrent();
    let b = catalog(std::slice::from_ref(&payload), Default::default());
    let (mut m, id) = setup(Mode::LatestRecursiveMirror, None);
    let w = stage(&mut m, &id, &b, 1);
    load(&mut m, &id, w, &b, std::slice::from_ref(&payload));
    let content = m.download_item(&id, &hex(&b.feed.infohash()), 0).unwrap();
    assert!(snapshot(&mut m).manual.contains(&content));
    m.removed(&hex(&b.feed.infohash()));
    let data = vec![b"replacement".to_vec()];
    let next = catalog(&data, Default::default());
    let w = stage(&mut m, &id, &next, 2);
    load(&mut m, &id, w, &next, &data);
    let r = snapshot(&mut m);
    assert!(r.collect);
    assert!(r.manual.contains(&content));
    let mut restored = PostManager::restore(&m.checkpoint().unwrap()).unwrap();
    restored.start(0);
    let actions = acts(&mut restored);
    let w = work_for(&actions, &hex(&next.feed.infohash()));
    load(&mut restored, &id, w, &next, &data);
    assert!(snapshot(&mut restored).collect);
    assert!(snapshot(&mut restored).manual.contains(&content));
    let random = hex(&[9; 20]);
    restored.approve_once(&random).unwrap();
    assert!(!snapshot(&mut restored).manual.contains(&random));
}
#[test]
fn foreign_identity_is_excluded_from_latest_completion_and_recursion() {
    let foreign = catalog(
        &[torrent()],
        FeedFields {
            source: Some(
                feedtorrent_bep::bep44::MutableKey::new(signer().public_key(), vec![9]).unwrap(),
            ),
            ..Default::default()
        },
    );
    let b = catalog(std::slice::from_ref(&foreign.metainfo), Default::default());
    let (mut m, id) = setup(Mode::LatestRecursiveMirror, None);
    let w = stage(&mut m, &id, &b, 1);
    let a = load(&mut m, &id, w, &b, std::slice::from_ref(&foreign.metainfo));
    assert!(!a.iter().any(|a| matches!(a, Action::Stage { .. })));
    assert!(snapshot(&mut m).collect);
    assert_eq!(
        snapshot(&mut m).assets,
        BTreeSet::from([hex(&b.feed.infohash())])
    );
}

#[test]
fn switching_to_latest_does_not_recreate_previously_approved_history() {
    let data = vec![b"previous".to_vec()];
    let old = catalog(&data, Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let w = stage(&mut m, &id, &old, 1);
    load(&mut m, &id, w, &old, &data);
    let previous = hex(&old.feed.infohash());
    m.approve_once(&previous).unwrap();
    acts(&mut m);
    let data = vec![b"latest".to_vec()];
    let new = catalog(
        &data,
        FeedFields {
            previous: Some(TorrentLink::new(old.feed.infohash())),
            ..Default::default()
        },
    );
    let w = stage(&mut m, &id, &new, 2);
    load(&mut m, &id, w, &new, &data);
    m.configure(
        &id,
        Config {
            mode: Mode::LatestRecursiveMirror,
            automatic_limit: None,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(snapshot(&mut m).collect);
    acts(&mut m);
    m.removed(&previous);
    m.tick(10);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a,Action::Stage{id,..} if id==&previous)));
    assert!(!snapshot(&mut m).assets.contains(&previous));
}

#[test]
fn legacy_manual_download_in_a_historical_nested_catalog_is_resolved_before_collection() {
    let payload = torrent();
    let nested = catalog(std::slice::from_ref(&payload), Default::default());
    let old = catalog(std::slice::from_ref(&nested.metainfo), Default::default());
    let (mut m, id) = setup(Mode::MirrorAll, None);
    let w = stage(&mut m, &id, &old, 1);
    let a = load(&mut m, &id, w, &old, std::slice::from_ref(&nested.metainfo));
    let w = work_for(&a, &hex(&nested.feed.infohash()));
    load(&mut m, &id, w, &nested, std::slice::from_ref(&payload));
    let content = m
        .download_item(&id, &hex(&nested.feed.infohash()), 0)
        .unwrap();
    m.transfer(&content, "Completed".into(), true);
    acts(&mut m);
    let data = vec![b"latest without old disk".to_vec()];
    let new = catalog(
        &data,
        FeedFields {
            previous: Some(TorrentLink::new(old.feed.infohash())),
            ..Default::default()
        },
    );
    let w = stage(&mut m, &id, &new, 2);
    load(&mut m, &id, w, &new, &data);
    m.configure(
        &id,
        Config {
            mode: Mode::LatestRecursiveMirror,
            automatic_limit: None,
            ..Default::default()
        },
    )
    .unwrap();
    let mut value: serde_json::Value = serde_json::from_slice(&m.checkpoint().unwrap()).unwrap();
    value["version"] = 2.into();
    for field in ["latest", "manual_downloads", "resolved_manual"] {
        value.as_object_mut().unwrap().remove(field);
    }
    let mut m = PostManager::restore(&serde_json::to_vec(&value).unwrap()).unwrap();
    m.start(0);
    let a = acts(&mut m);
    let old_work = work_for(&a, &hex(&old.feed.infohash()));
    let new_work = work_for(&a, &hex(&new.feed.infohash()));
    load(&mut m, &id, new_work, &new, &data);
    assert!(
        !snapshot(&mut m).collect,
        "old manual index must be resolved before collection"
    );
    let a = load(
        &mut m,
        &id,
        old_work,
        &old,
        std::slice::from_ref(&nested.metainfo),
    );
    let w = work_for(&a, &hex(&nested.feed.infohash()));
    let actions = load(&mut m, &id, w, &nested, std::slice::from_ref(&payload));
    let staging = snapshot(&mut m);
    assert!(staging.collect);
    assert!(staging.manual.contains(&content));
    assert_eq!(
        staging.assets,
        BTreeSet::from([
            hex(&new.feed.infohash()),
            hex(&old.feed.infohash()),
            hex(&nested.feed.infohash())
        ])
    );
    m.metadata(
        work_for(&actions, &content),
        Description {
            id: content.clone(),
            total: 3,
            ..Default::default()
        },
        vec![],
        true,
    )
    .unwrap();
    let r = snapshot(&mut m);
    assert!(r.collect);
    assert!(r.manual.contains(&content));
    assert_eq!(r.assets, BTreeSet::from([hex(&new.feed.infohash())]));
}

#[test]
fn opening_a_nested_catalog_rechecks_only_its_source_until_metadata_arrives() {
    let child = catalog(&[b"child".to_vec()], Default::default());
    let hash = hex(&child.feed.infohash());
    let (mut m, id, history, actions) = indexed_history(
        Mode::MirrorCatalogs,
        &[child.metainfo.clone(), b"sibling".to_vec()],
    );
    m.cancel(work_for(&actions, &hash));
    m.configure(
        &id,
        Config {
            mode: Mode::LatestRecursiveMirror,
            automatic_limit: Some(1),
            ..Default::default()
        },
    )
    .unwrap();
    m.open_catalog(&id, &hash).unwrap();
    let read = read_request(&mut m, &history, 0);
    m.fail(read, "Missing file".into());
    assert_eq!(m.page(&id, &hash, 0).unwrap().catalog.error, "Missing file");
    assert!(snapshot(&mut m).assets.contains(&history));
    m.open_catalog(&id, &hash).unwrap();
    let read = read_request(&mut m, &history, 0);
    m.item(read, child.metainfo.clone(), None).unwrap();
    let stage = work_for(&acts(&mut m), &hash);
    assert!(snapshot(&mut m).assets.contains(&history));
    metadata(&mut m, stage, &child, false);
    assert!(!m.can_approve(&id, &hash));
    let retained = snapshot(&mut m);
    assert!(retained.collect && !retained.assets.contains(&history));
    assert!(!retained.manual.contains(&history));
}

#[test]
fn historical_links_survive_restart_as_claims_until_the_last_user_finishes() {
    let foreign = catalog(
        &[torrent()],
        FeedFields {
            source: Some(
                feedtorrent_bep::bep44::MutableKey::new(signer().public_key(), vec![9]).unwrap(),
            ),
            ..Default::default()
        },
    );
    let own = catalog(&[b"ours".to_vec()], Default::default());
    let note = [b"old".to_vec()];
    let parent = catalog(
        &note,
        FeedFields {
            previous: Some(TorrentLink::new(foreign.feed.infohash())),
            archive_next: Some(TorrentLink::new(own.feed.infohash())),
            ..Default::default()
        },
    );
    let head = catalog(
        &[b"new".to_vec()],
        FeedFields {
            previous: Some(TorrentLink::new(parent.feed.infohash())),
            ..Default::default()
        },
    );
    let old = hex(&parent.feed.infohash());
    let outside = hex(&foreign.feed.infohash());
    let local = hex(&own.feed.infohash());
    let (mut m, id) = setup(Mode::MirrorCatalogs, None);
    let work = stage(&mut m, &id, &head, 1);
    let actions = load(&mut m, &id, work, &head, &[b"new".to_vec()]);
    let children = load(&mut m, &id, work_for(&actions, &old), &parent, &note);
    for hash in [&outside, &local] {
        m.cancel(work_for(&children, hash));
    }
    m.configure(
        &id,
        Config {
            mode: Mode::LatestRecursiveMirror,
            ..Default::default()
        },
    )
    .unwrap();
    for hash in [&outside, &local] {
        m.open_catalog(&id, hash).unwrap();
    }
    let mut edges = BTreeMap::<String, BTreeSet<String>>::new();
    for (from, to) in m.retention_edges() {
        edges.entry(from).or_default().insert(to);
    }
    let mut m = PostManager::restore(&m.checkpoint().unwrap()).unwrap();
    m.restore_retention_edges(&edges);
    m.transfer(&old, "Completed".into(), true);
    m.start(1);
    let work = work_for(&acts(&mut m), &hex(&head.feed.infohash()));
    let actions = load(&mut m, &id, work, &head, &[b"new".to_vec()]);
    assert!(!m.should_stage(&id, &outside, Role::Catalog));
    assert!(snapshot(&mut m).assets.contains(&old));
    let children = load(&mut m, &id, work_for(&actions, &old), &parent, &note);
    metadata(&mut m, work_for(&children, &local), &own, true);
    assert!(snapshot(&mut m).assets.contains(&old));
    metadata(&mut m, work_for(&children, &outside), &foreign, false);
    assert!(!m.can_approve(&id, &outside));
    assert!(!snapshot(&mut m).assets.contains(&old));
}

#[test]
fn promotion_reuses_a_pending_stage_but_retires_reads_of_previous_metadata() {
    let child = catalog(&[torrent()], Default::default());
    let hash = hex(&child.feed.infohash());
    let head = catalog(
        &[b"old".to_vec()],
        FeedFields {
            previous: Some(TorrentLink::new(child.feed.infohash())),
            ..Default::default()
        },
    );
    for queued in [false, true] {
        let (mut m, id) = setup(Mode::MirrorCatalogs, None);
        let work = stage(&mut m, &id, &head, 1);
        let actions = load(&mut m, &id, work, &head, &[b"old".to_vec()]);
        let prior = work_for(&actions, &hash);
        if queued {
            metadata(&mut m, prior, &child, true);
            m.transfer(&hash, "Completed".into(), true);
            m.tick(7);
        }
        m.receive_record(&id, record(child.feed.infohash(), 2), 8)
            .unwrap();
        let actions = acts(&mut m);
        assert!(!actions
            .iter()
            .any(|a| matches!(a,Action::Read{catalog,..}if *catalog==hash)));
        let work = if queued {
            work_for(&actions, &hash)
        } else {
            assert!(m.work_is_current(prior));
            assert!(!actions
                .iter()
                .any(|a| matches!(a,Action::Stage{id,..}if *id==hash)));
            prior
        };
        m.approve_once(&hash).unwrap();
        assert!(!acts(&mut m)
            .iter()
            .any(|a| matches!(a,Action::Stage{id,..}if *id==hash)));
        metadata(&mut m, work, &child, true);
        m.transfer(&hash, "Completed".into(), true);
        m.tick(9);
        let read = read_request(&mut m, &hash, 0);
        m.removed(&hash);
        assert!(!m.work_is_current(read));
        m.fail(read, "Late failure".into());
        assert!(m.views()[0].error.is_empty());
    }
}
