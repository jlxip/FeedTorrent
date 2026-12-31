use super::*;
use feedtorrent_bep::{
    bep44::{BencodedValue, Bep44Signer},
    bep46::{format_magnet, TorrentPointer},
    bep49::{BuildEntry, BuiltFeed, FeedBuilder, FeedFields, TorrentLink},
};
use sha1::Digest;
use std::{
    collections::BTreeMap,
    io::{Cursor, Read},
};
fn signer() -> Bep44Signer {
    Bep44Signer::from_seed(&[31; 32])
}
fn key() -> feedtorrent_bep::bep44::MutableKey {
    feedtorrent_bep::bep44::MutableKey::new(signer().public_key(), vec![2]).unwrap()
}
fn record(h: [u8; 20], seq: i64) -> feedtorrent_bep::bep44::MutableRecord {
    TorrentPointer::sign(&signer(), h, seq, vec![2])
        .unwrap()
        .record()
        .clone()
}
fn acts(m: &mut PostManager) -> Vec<Action> {
    m.acknowledge_checkpoint();
    m.drain_actions()
}
fn read_request(m: &mut PostManager, catalog: &str, index: usize) -> WorkId {
    let mut reads = acts(m).into_iter().filter_map(|action| match action {
        Action::Read {
            work,
            catalog: source,
            index: row,
            ..
        } if source == catalog && row == index => Some(work),
        _ => None,
    });
    let work = reads
        .next()
        .unwrap_or_else(|| panic!("Missing read of {catalog} item {index}"));
    assert_eq!(
        reads.next(),
        None,
        "Duplicate read of {catalog} item {index}"
    );
    work
}

fn catalog(data: &[Vec<u8>], fields: FeedFields) -> BuiltFeed {
    let mut b = FeedBuilder::new("catalog");
    b.fields = fields;
    for d in data {
        b.entries
            .push(BuildEntry::file(vec!["item".into()], d.len() as u64));
    }
    b.build(|i| Ok(Cursor::new(&data[i]))).unwrap()
}
fn torrent() -> Vec<u8> {
    let mut v = b"d4:infod6:lengthi3e4:name1:x12:piece lengthi16384e6:pieces20:".to_vec();
    v.extend_from_slice(&sha1::Sha1::digest(b"abc"));
    v.extend_from_slice(b"ee");
    v
}
fn setup(mode: Mode, limit: Option<u64>) -> (PostManager, String) {
    let mut m = PostManager::new();
    let id = m
        .follow(
            &format_magnet(&key()),
            Config {
                mode,
                automatic_limit: limit,
                ..Default::default()
            },
            0,
        )
        .unwrap();
    acts(&mut m);
    (m, id)
}
fn stage(m: &mut PostManager, id: &str, b: &BuiltFeed, seq: i64) -> WorkId {
    m.receive_record(id, record(b.feed.infohash(), seq), 1)
        .unwrap();
    assert!(m.drain_actions().is_empty());
    acts(m)
        .into_iter()
        .find_map(|a| {
            if let Action::Stage { work, .. } = a {
                Some(work)
            } else {
                None
            }
        })
        .unwrap()
}
fn metadata(m: &mut PostManager, w: WorkId, b: &BuiltFeed, authorized: bool) {
    m.metadata(
        w,
        Description {
            id: hex(&b.feed.infohash()),
            total: b.feed.total_length(),
            ..Default::default()
        },
        b.feed.raw_info().to_vec(),
        authorized,
    )
    .unwrap();
}
fn ready(m: &mut PostManager, id: &str, b: &BuiltFeed) {
    let h = hex(&b.feed.infohash());
    m.transfer(&h, "Seeding".into(), true);
    m.tick(2);
    let reads = acts(m);
    for a in reads {
        if let Action::Approve { work, .. } = a {
            m.approved(work)
        }
    }
    m.tick(3);
    assert!(m.views().iter().any(|v| v.id == id));
}
#[test]
fn replica_scopes_require_a_complete_authenticated_flat_manifest() {
    let data = torrent();
    let b = catalog(std::slice::from_ref(&data), Default::default());
    let (mut manager, id) = setup(Mode::MirrorAll, Some(1));
    assert!(manager.replica_scopes().is_empty());
    let work = stage(&mut manager, &id, &b, 1);
    metadata(&mut manager, work, &b, true);
    let root = hex(&b.feed.infohash());
    manager.transfer(&root, "Seeding".into(), true);
    manager.tick(3);
    assert!(manager.replica_scopes().is_empty());
    let work = acts(&mut manager)
        .into_iter()
        .find_map(|action| {
            if let Action::Read { work, .. } = action {
                Some(work)
            } else {
                None
            }
        })
        .unwrap();
    let child = if let feedtorrent_bep::bep49::ItemContent::Torrent(t) =
        feedtorrent_bep::bep49::inspect_item(&data)
    {
        hex(&t.infohash())
    } else {
        panic!()
    };
    manager
        .item(
            work,
            data,
            Some(Description {
                id: child.clone(),
                total: 3,
                ..Default::default()
            }),
        )
        .unwrap();
    let scopes = manager.replica_scopes();
    assert_eq!(scopes.len(), 1);
    assert_eq!(scopes[0].0, root);
    assert_eq!(
        scopes[0]
            .1
            .iter()
            .cloned()
            .collect::<std::collections::BTreeSet<_>>(),
        [root.clone(), child].into_iter().collect()
    );
    manager.transfer(&root, "Error".into(), false);
    assert!(manager.replica_scopes().is_empty());
}
#[test]
fn a_failed_catalog_read_cannot_advertise_a_partial_replica() {
    let data = torrent();
    let b = catalog(std::slice::from_ref(&data), Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let work = stage(&mut m, &id, &b, 1);
    metadata(&mut m, work, &b, true);
    m.transfer(&hex(&b.feed.infohash()), "Seeding".into(), true);
    m.tick(3);
    let read = |m: &mut PostManager| {
        acts(m)
            .into_iter()
            .find_map(|action| match action {
                Action::Read { work, .. } => Some(work),
                _ => None,
            })
            .unwrap()
    };
    let work = read(&mut m);
    m.fail(work, "File unavailable".into());
    assert!(m.replica_scopes().is_empty());
    m.refresh(&id, 4).unwrap();
    let work = read(&mut m);
    m.item(work, data, None).unwrap();
    assert_eq!(m.replica_scopes()[0].1.len(), 2);
}
#[test]
fn checkpoint_barrier_and_limit_include_padding() {
    let b = catalog(&[b"a".to_vec()], Default::default());
    assert!(b.feed.total_length() > 1);
    let (mut m, id) = setup(Mode::CurrentCatalog, Some(b.feed.total_length() - 1));
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, false);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Approve { .. })));
    assert_eq!(m.views()[0].catalogs[0].state, "Awaiting approval");
    m.configure(
        &id,
        Config {
            automatic_limit: Some(b.feed.total_length()),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(m.drain_actions().is_empty());
    assert!(acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Approve { .. })));
}
#[test]
fn download_once_does_not_change_limit_and_suppression_is_durable() {
    let b = catalog(&[b"a".to_vec()], Default::default());
    let (mut m, id) = setup(Mode::MirrorAll, Some(1));
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, false);
    acts(&mut m);
    let h = hex(&b.feed.infohash());
    m.approve_once(&h).unwrap();
    assert_eq!(m.views()[0].automatic_limit, Some(1));
    assert!(acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Approve { .. })));
    m.suppress(&h).unwrap();
    m.removed(&h);
    m.tick(5000);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Stage { .. } | Action::Approve { .. })));
    let mut r = PostManager::restore(&m.checkpoint().unwrap()).unwrap();
    r.start(0);
    assert!(!acts(&mut r)
        .iter()
        .any(|a| matches!(a, Action::Stage { .. } | Action::Approve { .. })));
}
#[test]
fn resuming_metadata_clears_only_the_selected_pause_and_keeps_the_limit() {
    let b = catalog(&[b"a".to_vec()], Default::default());
    let (mut m, post) = setup(Mode::CurrentCatalog, Some(1));
    let hash = hex(&b.feed.infohash());
    let other = hex(&[8; 20]);
    let attempt = stage(&mut m, &post, &b, 1);
    m.fail(attempt, "Metadata interrupted".into());
    m.suppress(&hash).unwrap();
    m.suppress(&other).unwrap();
    acts(&mut m);
    let proposed = m.resume_checkpoint(&hash, false).unwrap();
    assert!(m.suppressed(&hash));
    assert!(!m.dirty());
    m.resume_metadata(&hash).unwrap();
    assert_eq!(m.checkpoint().unwrap(), proposed);
    assert!(m.dirty());
    assert!(m.drain_actions().is_empty());
    let work = acts(&mut m)
        .into_iter()
        .find_map(|action| match action {
            Action::Stage { work, id, .. } if id == hash => Some(work),
            _ => None,
        })
        .expect("Resuming should request metadata");
    metadata(&mut m, work, &b, false);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Approve { .. })));
    assert_eq!(m.views()[0].catalogs[0].state, "Awaiting approval");
    let restored = PostManager::restore(&m.checkpoint().unwrap()).unwrap();
    assert!(!restored.suppressed(&hash));
    assert!(restored.suppressed(&other));
    let approved = m.resume_checkpoint(&hash, true).unwrap();
    assert_ne!(proposed, approved);
    assert_eq!(m.checkpoint().unwrap(), proposed);
    m.approve_once(&hash).unwrap();
    assert_eq!(m.checkpoint().unwrap(), approved);
}

#[test]
fn refollow_restores_head_without_restoring_removed_content_or_bypassing_limit() {
    let b = catalog(&[b"a".to_vec()], Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, Some(1));
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, false);
    acts(&mut m);
    let h = hex(&b.feed.infohash());
    let other = hex(&[8; 20]);
    m.suppress(&h).unwrap();
    m.removed(&h);
    m.suppress(&other).unwrap();
    // Opening an already followed post must preserve an explicit stop.
    m.follow(&format_magnet(&key()), Config::default(), 2)
        .unwrap();
    assert!(m.suppressed(&h));
    m.unfollow(&id).unwrap();
    acts(&mut m);
    // Exercise the persisted case too: unfollowed posts have no runtime head.
    let mut m = PostManager::restore(&m.checkpoint().unwrap()).unwrap();
    m.start(3);
    acts(&mut m);
    m.follow(
        &format_magnet(&key()),
        Config {
            automatic_limit: Some(1),
            ..Default::default()
        },
        4,
    )
    .unwrap();
    let w = acts(&mut m)
        .into_iter()
        .find_map(|a| match a {
            Action::Stage {
                work, id: target, ..
            } if target == h => Some(work),
            _ => None,
        })
        .expect("following again must request the removed head metadata");
    assert!(!m.suppressed(&h));
    assert!(m.suppressed(&other));
    metadata(&mut m, w, &b, false);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Approve { .. })));
    assert_eq!(m.views()[0].catalogs[0].state, "Awaiting approval");
}

#[test]
fn refollow_reclaims_an_indexed_head_before_previous_cleanup_finishes() {
    let b = catalog(&[b"a".to_vec()], Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, Some(1));
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, false);
    acts(&mut m);
    let h = hex(&b.feed.infohash());
    let unrelated = hex(&[8; 20]);
    m.suppress(&unrelated).unwrap();
    m.unfollow(&id).unwrap();
    acts(&mut m);
    // Cleanup failed before removed(), so the old visit still has metadata.
    m.follow(
        &format_magnet(&key()),
        Config {
            automatic_limit: Some(1),
            ..Default::default()
        },
        2,
    )
    .unwrap();
    let w = acts(&mut m)
        .into_iter()
        .find_map(|action| match action {
            Action::Stage {
                work, id: target, ..
            } if target == h => Some(work),
            _ => None,
        })
        .expect("a new subscription must reclaim its existing head");
    assert!(m.suppressed(&unrelated));
    metadata(&mut m, w, &b, false);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Approve { .. })));
    assert_eq!(m.views()[0].catalogs[0].state, "Awaiting approval");
}

#[test]
fn open_removed_catalog_retries_metadata_without_granting_payload_approval() {
    let b = catalog(&[b"a".to_vec()], Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, Some(1));
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, false);
    acts(&mut m);
    let h = hex(&b.feed.infohash());
    m.suppress(&h).unwrap();
    m.removed(&h);
    m.open_catalog(&id, &h).unwrap();
    let w = acts(&mut m)
        .into_iter()
        .find_map(|a| match a {
            Action::Stage {
                work, id: target, ..
            } if target == h => Some(work),
            _ => None,
        })
        .expect("Download must restart metadata after removal");
    metadata(&mut m, w, &b, false);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Approve { .. })));
    assert_eq!(m.views()[0].catalogs[0].state, "Awaiting approval");
}

#[test]
fn highwater_survives_incompatible_update_and_restore() {
    let b = catalog(&[b"ok".to_vec()], Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, true);
    ready(&mut m, &id, &b);
    let bad = signer()
        .sign(
            BencodedValue::bytestring(b"not pointer").unwrap(),
            9,
            vec![2],
        )
        .unwrap();
    m.receive_record(&id, bad, 10).unwrap();
    assert_eq!(m.views()[0].sequence.as_deref(), Some("9"));
    assert_eq!(m.views()[0].available, Some(hex(&b.feed.infohash())));
    assert_eq!(m.views()[0].head_sequence.as_deref(), Some("1"));
    assert!(m.receive_record(&id, record([3; 20], 8), 11).is_err());
    let mut r = PostManager::restore(&m.checkpoint().unwrap()).unwrap();
    r.start(0);
    assert!(r.receive_record(&id, record([3; 20], 8), 1).is_err());
    assert!(r.views()[0].error.contains("Unsupported"));
    assert_eq!(r.views()[0].sequence.as_deref(), Some("9"));
    assert_eq!(r.views()[0].head_sequence.as_deref(), Some("1"));
    r.receive_record(&id, record(b.feed.infohash(), 10), 12)
        .unwrap();
    assert_eq!(r.views()[0].sequence.as_deref(), Some("10"));
    assert!(r.views()[0].head_sequence.is_none());
}
#[test]
fn same_hash_update_has_no_new_stage_and_conflicts_are_rejected() {
    let b = catalog(&[vec![1]], Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, true);
    acts(&mut m);
    m.receive_record(&id, record(b.feed.infohash(), 2), 4)
        .unwrap();
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Stage { .. })));
    assert!(m.receive_record(&id, record([9; 20], 2), 5).is_err());
}
#[test]
fn generation_tracks_the_committed_follow_and_stays_out_of_checkpoints() {
    let (mut original, id) = setup(Mode::CurrentCatalog, Some(DEFAULT_LIMIT));
    let before = original.checkpoint().unwrap();
    let uri = format_magnet(&key());
    let first = original.subscription_generation(&id).unwrap();
    original.follow(&uri, Config::default(), 1).unwrap();
    original.configure(&id, Config::default()).unwrap();
    assert_eq!(original.subscription_generation(&id), Some(first));

    let mut candidate = original.clone();
    candidate.unfollow(&id).unwrap();
    assert_eq!(candidate.subscription_generation(&id), None);
    assert!(candidate.configure(&id, Config::default()).is_err());
    candidate
        .follow_with_record(&uri, Config::default(), 2, None)
        .unwrap();
    assert_ne!(candidate.subscription_generation(&id).unwrap(), first);
    assert_eq!(original.subscription_generation(&id), Some(first));
    let after = candidate.checkpoint().unwrap();
    assert_eq!(after, before);
    assert!(!String::from_utf8(after.clone())
        .unwrap()
        .contains("generation"));
    assert_eq!(
        PostManager::restore(&after)
            .unwrap()
            .subscription_generation(&id),
        Some(first)
    );
}

#[test]
fn removing_a_catalog_retires_queued_and_in_flight_reads() {
    for delivered in [true, false] {
        let b = catalog(&[torrent()], Default::default());
        let hash = hex(&b.feed.infohash());
        let (mut m, id) = setup(Mode::CurrentCatalog, None);
        let work = stage(&mut m, &id, &b, 1);
        metadata(&mut m, work, &b, true);
        m.transfer(&hash, "Completed".into(), true);
        m.tick(2);
        let read = |m: &mut PostManager| {
            let mut reads = acts(m).into_iter().filter_map(|a| match a {
                Action::Read { work, catalog, .. } if catalog == hash => Some(work),
                _ => None,
            });
            let work = reads.next();
            assert!(reads.next().is_none());
            work
        };
        let old = delivered.then(|| read(&mut m).unwrap());
        m.suppress(&hash).unwrap();
        m.removed(&hash);
        assert!(read(&mut m).is_none());
        if let Some(old) = old {
            assert!(!m.work_is_current(old));
            m.fail(old, "Stale read".into());
        }
        m.open_catalog(&id, &hash).unwrap();
        let work = acts(&mut m)
            .into_iter()
            .find_map(|a| match a {
                Action::Stage { work, id, .. } if id == hash => Some(work),
                _ => None,
            })
            .unwrap();
        metadata(&mut m, work, &b, true);
        m.transfer(&hash, "Completed".into(), true);
        m.tick(3);
        let current = read(&mut m).expect("verify the catalog again after removal");
        m.item(current, torrent(), None).unwrap();
        assert_eq!(m.replica_scopes()[0].1.len(), 2);
    }
}

#[test]
fn refollow_reissues_an_unfinished_read_in_a_retained_catalog() {
    // Keep an older catalog available while a new head supersedes it.
    let previous = catalog(&[torrent()], Default::default());
    let current = catalog(&[vec![1]], Default::default());
    let hash = hex(&previous.feed.infohash());
    let (mut manager, id) = setup(Mode::MirrorAll, None);
    let work = stage(&mut manager, &id, &previous, 1);
    metadata(&mut manager, work, &previous, true);
    manager.transfer(&hash, "Seeding".into(), true);
    manager.tick(3);
    let read = |manager: &mut PostManager| {
        acts(manager).into_iter().find_map(|action| match action {
            Action::Read { work, catalog, .. } if catalog == hash => Some(work),
            _ => None,
        })
    };
    let pending = read(&mut manager).expect("initial read");
    let work = stage(&mut manager, &id, &current, 2);
    metadata(&mut manager, work, &current, true);
    assert!(manager.work_is_current(pending));
    let config = manager.config(&id).unwrap().clone();
    manager.unfollow(&id).unwrap();
    assert!(!manager.work_is_current(pending));
    manager.follow(&format_magnet(&key()), config, 4).unwrap();
    let replacement = read(&mut manager).expect("read from the retained catalog");
    assert_ne!(replacement, pending);
    manager.item(pending, vec![], None).unwrap();
    assert!(manager.work_is_current(replacement));
    manager.item(replacement, torrent(), None).unwrap();
    assert!(!manager.work_is_current(replacement));
}

#[test]
fn foreign_nested_catalog_is_visible_but_not_downloaded() {
    let nested = catalog(
        &[vec![1]],
        FeedFields {
            source: Some(
                feedtorrent_bep::bep44::MutableKey::new(signer().public_key(), vec![3]).unwrap(),
            ),
            ..Default::default()
        },
    );
    let b = catalog(std::slice::from_ref(&nested.metainfo), Default::default());
    let (mut m, id) = setup(Mode::MirrorAll, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, true);
    m.transfer(&hex(&b.feed.infohash()), "Seeding".into(), true);
    m.tick(3);
    let w = acts(&mut m)
        .into_iter()
        .find_map(|a| {
            if let Action::Read { work, .. } = a {
                Some(work)
            } else {
                None
            }
        })
        .unwrap();
    m.item(w, nested.metainfo.clone(), None).unwrap();
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Stage { .. } | Action::Approve { .. })));
    let page = m.page(&id, &hex(&b.feed.infohash()), 0).unwrap();
    assert_eq!(page.entries[0].kind, "external_post");
    let source = nested.feed.fields().source.as_ref().unwrap();
    let path = page.entries[0].source_name.clone();
    let targets = m
        .link_targets(
            &id,
            &hex(&b.feed.infohash()),
            &[path.clone(), "missing".into()],
        )
        .unwrap();
    assert_eq!(
        targets,
        BTreeMap::from([(
            path,
            crate::markdown::LibraryTarget::Post(hex(&source.target()))
        )])
    );
}
#[test]
fn current_catalog_does_not_fetch_history_mirror_does() {
    let prev = [4; 20];
    let b = catalog(
        &[vec![1]],
        FeedFields {
            previous: Some(TorrentLink::new(prev)),
            ..Default::default()
        },
    );
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, true);
    m.tick(2);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Stage { .. })));
    m.configure(
        &id,
        Config {
            mode: Mode::MirrorCatalogs,
            automatic_limit: None,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(acts(&mut m)
        .iter()
        .any(|a| matches!(a,Action::Stage{id,..}if id==&hex(&prev))));
}
#[test]
fn duplicate_names_preserve_original_indices_and_page_bound() {
    let data = vec![vec![1]; 105];
    let b = catalog(&data, Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, true);
    ready(&mut m, &id, &b);
    let page = m.page(&id, &hex(&b.feed.infohash()), 0).unwrap();
    assert_eq!(page.entries.len(), 100);
    assert_eq!(page.total, 105);
    assert_ne!(page.entries[0].index, page.entries[1].index);
    assert_eq!(page.entries[0].name, page.entries[1].name);
    assert!(!page.entries[0].source_name.is_empty());
    assert_eq!(page.entries[0].source_name, page.entries[0].name);
    assert_eq!(
        m.page(&id, &hex(&b.feed.infohash()), 100)
            .unwrap()
            .entries
            .len(),
        5
    );
    assert!(m.drain_actions().len() <= 32);
}
#[test]
fn mirror_all_stages_exact_embedded_metainfo_without_authorizing_payload() {
    for private in [false, true] {
        let mut data = torrent();
        if private {
            data.truncate(data.len() - 2);
            data.extend_from_slice(b"7:privatei1eee");
        }
        let b = catalog(std::slice::from_ref(&data), Default::default());
        let (mut m, id) = setup(Mode::MirrorAll, Some(1));
        let w = stage(&mut m, &id, &b, 1);
        metadata(&mut m, w, &b, true);
        m.transfer(&hex(&b.feed.infohash()), "Seeding".into(), true);
        m.tick(3);
        let w = acts(&mut m)
            .into_iter()
            .find_map(|a| {
                if let Action::Read { work, .. } = a {
                    Some(work)
                } else {
                    None
                }
            })
            .unwrap();
        let tid = if let feedtorrent_bep::bep49::ItemContent::Torrent(t) =
            feedtorrent_bep::bep49::inspect_item(&data)
        {
            hex(&t.infohash())
        } else {
            panic!()
        };
        m.item(
            w,
            data.clone(),
            Some(Description {
                id: tid.clone(),
                total: 3,
                ..Default::default()
            }),
        )
        .unwrap();
        let actions = acts(&mut m);
        let w = actions
            .into_iter()
            .find_map(|a| {
                if let Action::Stage {
                    work,
                    source: Source::Torrent(bytes),
                    role: Role::Content,
                    ..
                } = a
                {
                    assert_eq!(bytes, data);
                    Some(work)
                } else {
                    None
                }
            })
            .unwrap();
        m.metadata(
            w,
            Description {
                id: tid.clone(),
                total: 3,
                ..Default::default()
            },
            vec![],
            false,
        )
        .unwrap();
        assert!(!acts(&mut m)
            .iter()
            .any(|a| matches!(a, Action::Approve { .. })));
        m.transfer(&tid, "Awaiting approval".into(), false);
        assert_eq!(m.views()[0].mirror_status, "Incomplete");
        m.configure(
            &id,
            Config {
                mode: Mode::CurrentCatalog,
                automatic_limit: None,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!acts(&mut m)
            .iter()
            .any(|a| matches!(a, Action::Approve { .. })));
    }
}

#[test]
fn large_opaque_reader_is_bounded_and_checks_auxiliary_hash() {
    let n = MAX_METAINFO as u64 + 123;
    let mut b = FeedBuilder::new("large");
    b.entries.push(BuildEntry::file(vec!["blob".into()], n));
    let b = b.build(|_| Ok(std::io::repeat(42).take(n))).unwrap();
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, true);
    m.transfer(&hex(&b.feed.infohash()), "Seeding".into(), true);
    m.tick(3);
    let w = acts(&mut m)
        .into_iter()
        .find_map(|a| {
            if let Action::Read { work, .. } = a {
                Some(work)
            } else {
                None
            }
        })
        .unwrap();
    m.item_from_reader(w, std::io::repeat(42).take(n), |_| {
        panic!("large files must not be buffered")
    })
    .unwrap();
    assert_eq!(
        m.page(&id, &hex(&b.feed.infohash()), 0).unwrap().entries[0].kind,
        "file"
    );
}
#[test]
fn corrupt_checkpoint_and_signature_rejected_unfollow_cancels_actions() {
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    m.receive_record(&id, record([1; 20], 1), 1).unwrap();
    let mut state: serde_json::Value = serde_json::from_slice(&m.checkpoint().unwrap()).unwrap();
    state["posts"][&id]["records"][0]["signature"][0] = serde_json::json!(0);
    assert!(PostManager::restore(&serde_json::to_vec(&state).unwrap()).is_err());
    m.unfollow(&id).unwrap();
    assert!(!acts(&mut m).iter().any(|a| matches!(
        a,
        Action::Stage { .. } | Action::Approve { .. } | Action::Lookup { .. }
    )));
    assert!(m.receive_record(&id, record([2; 20], 2), 2).is_err());
}
#[test]
fn explicit_foreign_history_stops_before_pieces_and_recursion() {
    let foreign = catalog(
        &[vec![1]],
        FeedFields {
            source: Some(
                feedtorrent_bep::bep44::MutableKey::new(signer().public_key(), vec![3]).unwrap(),
            ),
            previous: Some(TorrentLink::new([8; 20])),
            ..Default::default()
        },
    );
    let head = catalog(
        &[vec![2]],
        FeedFields {
            previous: Some(TorrentLink::new(foreign.feed.infohash())),
            ..Default::default()
        },
    );
    let (mut m, id) = setup(Mode::MirrorAll, None);
    let w = stage(&mut m, &id, &head, 1);
    metadata(&mut m, w, &head, true);
    m.tick(3);
    let w = acts(&mut m)
        .into_iter()
        .find_map(|a| {
            if let Action::Stage { work, id, .. } = a {
                (id == hex(&foreign.feed.infohash())).then_some(work)
            } else {
                None
            }
        })
        .unwrap();
    metadata(&mut m, w, &foreign, false);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Approve { .. } | Action::Stage { .. })));
    assert!(!m.can_approve(&id, &hex(&foreign.feed.infohash())));
    assert_eq!(m.views()[0].catalogs.len(), 2);
}
#[test]
fn root_signed_identity_overrides_embedded_source() {
    let b = catalog(
        &[vec![1]],
        FeedFields {
            source: Some(
                feedtorrent_bep::bep44::MutableKey::new(
                    Bep44Signer::from_seed(&[5; 32]).public_key(),
                    vec![3],
                )
                .unwrap(),
            ),
            ..Default::default()
        },
    );
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, false);
    assert!(m.can_approve(&id, &hex(&b.feed.infohash())));
    assert!(acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Approve { .. })));
}
#[test]
fn subscription_labels_use_the_head_even_when_an_older_catalog_is_available() {
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let initial = catalog(&[b"first".to_vec()], Default::default());
    let work = stage(&mut m, &id, &initial, 1);
    metadata(&mut m, work, &initial, true);
    ready(&mut m, &id, &initial);
    let check = |m: &PostManager, name: &str| {
        let view = &m.views()[0];
        let reference = m.subscriptions().next().unwrap();
        assert_eq!(reference.id, view.id);
        assert_eq!(reference.head, view.head.as_deref());
        assert_eq!(reference.config.name, view.local_name);
        assert_eq!(
            m.subscription_label(&id),
            Some((reference.magnet, view.name.clone()))
        );
        assert_eq!(view.name, name);
    };
    check(&m, "catalog");
    m.receive_record(&id, record([82u8; 20], 2), 4).unwrap();
    assert_eq!(m.views()[0].available, Some(hex(&initial.feed.infohash())));
    check(&m, &format!("{}…", &id[..12]));
    m.configure(
        &id,
        Config {
            name: "alias".into(),
            ..Default::default()
        },
    )
    .unwrap();
    check(&m, "alias");
    m.unfollow(&id).unwrap();
    assert!(m.subscriptions().next().is_none());
    assert!(m.subscription_label(&id).is_none());
}

#[test]
fn nested_manual_open_in_current_mode_retains_source_and_identity() {
    let nested = catalog(&[vec![7]], Default::default());
    let head = catalog(std::slice::from_ref(&nested.metainfo), Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let w = stage(&mut m, &id, &head, 1);
    metadata(&mut m, w, &head, true);
    let parent = hex(&head.feed.infohash());
    m.transfer(&parent, "Seeding".into(), true);
    m.tick(2);
    let w = read_request(&mut m, &parent, 0);
    m.item(w, nested.metainfo.clone(), None).unwrap();
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Stage { .. })));
    assert_eq!(
        m.download_item(&id, &parent, 0).unwrap(),
        hex(&nested.feed.infohash())
    );
    let w = read_request(&mut m, &parent, 0);
    m.tick(3);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Read { .. })));
    m.fail(w, "Read failed".into());
    m.tick(4);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Read { .. })));
    m.open_catalog(&id, &hex(&nested.feed.infohash())).unwrap();
    let retry = read_request(&mut m, &parent, 0);
    m.refresh(&id, 5).unwrap();
    m.download_item(&id, &parent, 0).unwrap();
    assert!(m.work_is_current(retry));
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Read { .. })));
    m.cancel(retry);
    m.tick(6);
    let w = read_request(&mut m, &parent, 0);
    assert_ne!(retry, w);
    m.item(retry, vec![], None).unwrap();
    assert!(m.work_is_current(w));
    m.item(w, nested.metainfo.clone(), None).unwrap();
    let w = acts(&mut m)
        .into_iter()
        .find_map(|a| {
            if let Action::Stage {
                work,
                role: Role::Catalog,
                ..
            } = a
            {
                Some(work)
            } else {
                None
            }
        })
        .unwrap();
    metadata(&mut m, w, &nested, false);
    assert!(m.can_approve(&id, &hex(&nested.feed.infohash())));
}
#[test]
fn following_a_preview_stages_the_catalog_and_checks_freshness_once() {
    let mut m = PostManager::new();
    m.follow_with_record(
        &format_magnet(&key()),
        Config::default(),
        0,
        Some(record([4; 20], 1)),
    )
    .unwrap();
    let actions = acts(&mut m);
    assert_eq!(
        actions
            .iter()
            .filter(|a| matches!(a, Action::RenewalLookup { .. }))
            .count(),
        1
    );
    assert!(!actions.iter().any(|a| matches!(a, Action::Lookup { .. })));
    assert!(actions
        .iter()
        .any(|a| matches!(a,Action::Stage{id,..} if id == &"04".repeat(20))));
}

#[test]
fn missing_first_post_record_retries_as_dht_bootstraps() {
    let mut m = PostManager::new();
    let id = m
        .follow(&format_magnet(&key()), Config::default(), 0)
        .unwrap();
    let first = acts(&mut m)
        .into_iter()
        .find_map(|a| match a {
            Action::Lookup { work, .. } => Some(work),
            _ => None,
        })
        .unwrap();
    m.lookup_result(first, Ok(None), 16_000);
    assert_eq!(m.views()[0].state, "Resolving post");
    m.tick(20_999);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Lookup { .. })));
    m.tick(21_000);
    let second = acts(&mut m)
        .into_iter()
        .find_map(|a| match a {
            Action::Lookup { work, post, .. } if post == id => Some(work),
            _ => None,
        })
        .unwrap();
    m.lookup_result(second, Ok(None), 37_000);
    m.tick(46_999);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Lookup { .. })));
    m.tick(47_000);
    assert!(acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Lookup { .. })));
}

#[test]
fn absence_or_invalid_record_never_removes_known_catalog() {
    let b = catalog(&[vec![1]], Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, true);
    m.refresh(&id, POLL_MS + 1).unwrap();
    let w = acts(&mut m).into_iter().find_map(|a| {
        if let Action::Lookup { work, .. } = a {
            Some(work)
        } else {
            None
        }
    });
    if let Some(w) = w {
        m.lookup_result(w, Ok(None), POLL_MS + 2);
    }
    assert_eq!(m.views()[0].head, Some(hex(&b.feed.infohash())));
    let wrong =
        TorrentPointer::sign(&Bep44Signer::from_seed(&[9; 32]), [3; 20], 2, vec![2]).unwrap();
    assert!(m
        .receive_record(&id, wrong.record().clone(), POLL_MS + 3)
        .is_err());
    assert_eq!(m.views()[0].sequence.as_deref(), Some("1"));
}
#[test]
fn failed_read_is_not_retried_until_refresh_and_auxiliary_corruption_is_visible() {
    let b = catalog(&[vec![4]], Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, true);
    m.transfer(&hex(&b.feed.infohash()), "Seeding".into(), true);
    m.tick(3);
    let w = acts(&mut m)
        .into_iter()
        .find_map(|a| {
            if let Action::Read { work, .. } = a {
                Some(work)
            } else {
                None
            }
        })
        .unwrap();
    assert!(m
        .item_from_reader(w, Cursor::new(vec![5]), |_| None)
        .is_err());
    m.fail(w, "SHA-1 mismatch".into());
    m.tick(4);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Read { .. })));
    assert!(m.page(&id, &hex(&b.feed.infohash()), 0).unwrap().entries[0]
        .error
        .contains("SHA-1"));
    m.refresh(&id, 5).unwrap();
    assert!(acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Read { .. })));
}
#[test]
fn mode_downgrade_revokes_queued_automatic_permission() {
    let b = catalog(
        &[vec![1]],
        FeedFields {
            previous: Some(TorrentLink::new([4; 20])),
            ..Default::default()
        },
    );
    let (mut m, id) = setup(Mode::MirrorAll, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, true);
    m.tick(4);
    let actions = acts(&mut m);
    m.configure(&id, Config::default()).unwrap();
    for a in actions {
        if let Action::Stage {
            id: target, role, ..
        } = a
        {
            assert!(!m.should_stage(&id, &target, role));
        }
    }
}
#[test]
fn restored_references_are_pending_and_require_fresh_parent_validation() {
    let prev = [4; 20];
    let b = catalog(
        &[vec![1]],
        FeedFields {
            previous: Some(TorrentLink::new(prev)),
            ..Default::default()
        },
    );
    let (mut m, id) = setup(Mode::MirrorCatalogs, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, true);
    let bytes = m.checkpoint().unwrap();
    let raw: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert!(raw["references"][&id][hex(&prev)].is_object());
    let mut r = PostManager::restore(&bytes).unwrap();
    r.start(0);
    let actions = acts(&mut r);
    assert!(!actions
        .iter()
        .any(|a| matches!(a,Action::Stage{id,..}if id==&hex(&prev))));
    assert!(!r.can_approve(&id, &hex(&prev)));
}
#[test]
fn a_signed_head_can_authorize_a_previously_external_catalog() {
    let external = catalog(
        &[vec![3]],
        FeedFields {
            source: Some(
                feedtorrent_bep::bep44::MutableKey::new(signer().public_key(), vec![3]).unwrap(),
            ),
            ..Default::default()
        },
    );
    let b = catalog(
        &[vec![1]],
        FeedFields {
            previous: Some(TorrentLink::new(external.feed.infohash())),
            ..Default::default()
        },
    );
    let (mut m, id) = setup(Mode::MirrorCatalogs, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, true);
    m.tick(2);
    let w = acts(&mut m)
        .into_iter()
        .find_map(|a| {
            if let Action::Stage { work, .. } = a {
                Some(work)
            } else {
                None
            }
        })
        .unwrap();
    metadata(&mut m, w, &external, false);
    assert!(!m.can_approve(&id, &hex(&external.feed.infohash())));
    let w = stage(&mut m, &id, &external, 2);
    metadata(&mut m, w, &external, false);
    assert!(m.can_approve(&id, &hex(&external.feed.infohash())));
}
#[test]
fn accepted_record_events_obey_the_checkpoint_barrier_and_are_bounded() {
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    m.receive_record(&id, record([1; 20], 1), 1).unwrap();
    assert!(m.drain_events().is_empty());
    m.acknowledge_checkpoint();
    assert!(m
        .drain_events()
        .iter()
        .any(|e| matches!(e, Event::RecordAccepted { sequence: 1, .. })));
    for _ in 0..1000 {
        m.notice(&id, "a remote warning".into());
    }
    assert_eq!(m.drain_events().len(), 128);
}
#[test]
fn unavailable_metadata_swarms_cannot_exhaust_the_short_work_budget() {
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    for seq in 1..80 {
        m.receive_record(&id, record([seq as u8; 20], seq), seq as u64)
            .unwrap();
        assert!(
            acts(&mut m)
                .iter()
                .any(|a| matches!(a, Action::Stage { .. })),
            "metadata wait starved revision {seq}"
        );
    }
}

#[test]
fn invalid_manual_decisions_do_not_poison_the_checkpoint() {
    let (mut m, _) = setup(Mode::CurrentCatalog, None);
    let old = m.checkpoint().unwrap();
    assert!(m.suppress("../not-a-hash").is_err());
    assert!(m.approve_once("no").is_err());
    assert_eq!(m.checkpoint().unwrap(), old);
    assert!(PostManager::restore(&old).is_ok());
}

#[test]
fn explicit_download_retries_a_failed_content_stage() {
    let data = torrent();
    let b = catalog(std::slice::from_ref(&data), Default::default());
    let (mut m, id) = setup(Mode::MirrorAll, None);
    let w = stage(&mut m, &id, &b, 1);
    metadata(&mut m, w, &b, true);
    let parent = hex(&b.feed.infohash());
    m.transfer(&parent, "Seeding".into(), true);
    m.tick(3);
    let w = acts(&mut m)
        .into_iter()
        .find_map(|a| {
            if let Action::Read { work, .. } = a {
                Some(work)
            } else {
                None
            }
        })
        .unwrap();
    m.item(w, data, None).unwrap();
    let w = acts(&mut m)
        .into_iter()
        .find_map(|a| {
            if let Action::Stage { work, .. } = a {
                Some(work)
            } else {
                None
            }
        })
        .unwrap();
    // A transfer failure leaves the successfully read manifest intact.
    let scope = m.replica_scopes();
    assert_eq!(scope[0].1.len(), 2);
    m.fail(w, "Temporary storage error".into());
    assert_eq!(m.replica_scopes(), scope);
    m.tick(4);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Read { .. })));
    m.download_item(&id, &parent, 0).unwrap();
    let work = acts(&mut m)
        .into_iter()
        .find_map(|action| match action {
            Action::Read { work, .. } => Some(work),
            _ => None,
        })
        .unwrap();
    assert!(m.replica_scopes().is_empty());
    assert!(m.item(work, vec![], None).is_err());
    assert!(m.replica_scopes().is_empty());
}

#[test]
fn incompatible_backend_metadata_is_never_approved() {
    let b = catalog(&[vec![1]], Default::default());
    let (mut m, id) = setup(Mode::MirrorAll, None);
    let w = stage(&mut m, &id, &b, 1);
    assert!(m
        .metadata(
            w,
            Description {
                id: hex(&b.feed.infohash()),
                error: "Unsupported format".into(),
                ..Default::default()
            },
            b.feed.raw_info().to_vec(),
            false
        )
        .is_err());
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Approve { .. })));
}

#[test]
fn news_observation_is_idle_until_a_record_changes_and_restores_unobserved_updates() {
    let (mut m, id) = setup(Mode::CurrentCatalog, Some(DEFAULT_LIMIT));
    m.receive_record(&id, record([1; 20], 1), 1).unwrap();
    m.observe_news(10).unwrap();
    let revision = m.news_revision();
    m.acknowledge_checkpoint();
    m.observe_news(20).unwrap();
    assert!(!m.dirty());
    assert_eq!(m.news_revision(), revision);
    m.receive_record(&id, record([2; 20], 2), 2).unwrap();
    m.receive_record(&id, record([2; 20], 3), 3).unwrap();
    let mut restored = PostManager::restore(&m.checkpoint().unwrap()).unwrap();
    restored.observe_news(30).unwrap();
    let news = restored.news_page(0, None, false).unwrap();
    assert_eq!(news.entries[0].sequence, "2");
    assert_eq!(news.entries[0].detected_ms, Some(30));
    restored.acknowledge_checkpoint();
    restored.observe_news(40).unwrap();
    assert!(!restored.dirty());
}

#[test]
fn reading_a_new_signature_marks_only_its_catalog_occurrence() {
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let first = [1; 20];
    let repeated = [2; 20];
    let hash = hex(&repeated);
    for (seq, root) in [(1, first), (2, repeated), (3, repeated)] {
        m.receive_record(&id, record(root, seq), seq as u64)
            .unwrap();
    }
    m.observe_news(10).unwrap();
    assert_eq!(m.news_unread(), 1);
    let read = m.news_for_catalog(&id, &hash, Some("3")).unwrap();
    assert_eq!(read, "2");
    let undo = m.mark_news_read(&id, &read).unwrap().unwrap();
    assert_eq!(m.news_unread(), 0);
    m.rollback_news_read(undo);
    assert_eq!(m.news_unread(), 1);

    // Skip an unreadable record, but never cross a later change of catalog.
    let bad = signer()
        .sign(
            BencodedValue::bytestring(b"not pointer").unwrap(),
            4,
            vec![2],
        )
        .unwrap();
    m.receive_record(&id, bad, 4).unwrap();
    m.receive_record(&id, record(repeated, 5), 5).unwrap();
    m.receive_record(&id, record(first, 6), 6).unwrap();
    m.receive_record(&id, record(repeated, 9_007_199_254_740_993), 7)
        .unwrap();
    m.receive_record(&id, record(repeated, i64::MAX), 8)
        .unwrap();
    let mut m = PostManager::restore(&m.checkpoint().unwrap()).unwrap();
    m.observe_news(20).unwrap();
    for invalid in ["1", "03", "4", "6", "7", "9223372036854775808"] {
        assert_eq!(m.news_for_catalog(&id, &hash, Some(invalid)), None);
    }
    let old = m.news_for_catalog(&id, &hash, Some("5")).unwrap();
    assert_eq!(old, "2");
    m.mark_news_read(&id, &old).unwrap();
    assert_eq!(m.news_unread(), 1);
    let current = m
        .news_for_catalog(&id, &hash, Some("9223372036854775807"))
        .unwrap();
    assert_eq!(current, "9007199254740993");
    assert_eq!(m.news_for_catalog(&id, &hash, None), Some(current.clone()));
    let at = |through| m.news_for_catalog_at(&id, &hash, None, Some(through));
    assert_eq!(at("1"), None);
    assert_eq!(at("2"), Some(old.clone()));
    assert_eq!(at("6"), Some(old.clone()));
    assert_eq!(at("9007199254740992"), Some(old));
    assert_eq!(at("9007199254740993"), Some(current.clone()));
    assert_eq!(at("9223372036854775808"), None);
    assert_eq!(
        m.news_for_catalog_at(&id, &hash, Some("5"), Some("3")),
        None
    );
    m.mark_news_read(&id, &current).unwrap();
    assert_eq!(m.news_unread(), 0);
}

#[test]
fn news_tracks_observed_roots_not_signatures_and_survives_restart() {
    let (mut m, id) = setup(Mode::CurrentCatalog, Some(DEFAULT_LIMIT));
    m.receive_record(&id, record([1; 20], 1), 1).unwrap();
    m.observe_news(1000).unwrap();
    let first = m.news_page(0, None, false).unwrap();
    assert_eq!(first.entries.len(), 1);
    assert_eq!(first.entries[0].sequence, "1");
    assert!(!first.entries[0].read);
    m.mark_news_read(&id, "1").unwrap();
    m.receive_record(&id, record([1; 20], 9007199254740993), 2)
        .unwrap();
    m.observe_news(900).unwrap();
    assert_eq!(m.news_page(0, None, false).unwrap().total, 1);
    assert_eq!(m.news_unread(), 0);
    m.receive_record(&id, record([2; 20], 9007199254740994), 3)
        .unwrap();
    m.observe_news(800).unwrap();
    let page = m.news_page(0, None, false).unwrap();
    assert_eq!(page.entries[0].sequence, "9007199254740994");
    assert_eq!(page.entries[0].detected_ms, Some(800));
    assert_eq!(page.total, 1);
    let anchored = m.news_page(0, Some(&first.anchor), false).unwrap();
    assert_eq!(anchored.entries[0].detected_ms, Some(1000));
    assert!(anchored.entries[0].read);
    let mut restored = PostManager::restore(&m.checkpoint().unwrap()).unwrap();
    restored.start(0);
    restored.observe_news(2000).unwrap();
    assert_eq!(restored.news_page(0, None, false).unwrap().total, 1);
    assert_eq!(restored.news_unread(), 1);
    restored.unfollow(&id).unwrap();
    assert_eq!(restored.news_page(0, None, false).unwrap().total, 0);
    assert!(restored.mark_news_read(&id, "1").is_err());
    restored
        .follow(&format_magnet(&key()), Config::default(), 1)
        .unwrap();
    restored.observe_news(3000).unwrap();
    assert_eq!(restored.news_page(0, None, false).unwrap().total, 1);
    assert!(!restored.news_page(0, None, false).unwrap().entries[0].read);
    assert!(
        restored
            .news_page(0, Some(&first.anchor), false)
            .unwrap()
            .entries[0]
            .read
    );
}

#[test]
fn news_migration_imports_only_current_and_validates_local_references() {
    let (mut m, id) = setup(Mode::CurrentCatalog, Some(DEFAULT_LIMIT));
    for seq in 1..=3 {
        m.receive_record(&id, record([seq as u8; 20], seq), seq as u64)
            .unwrap();
    }
    let mut legacy: serde_json::Value = serde_json::from_slice(&m.checkpoint().unwrap()).unwrap();
    legacy["version"] = 1.into();
    legacy.as_object_mut().unwrap().remove("news");
    let mut upgraded = PostManager::restore(&serde_json::to_vec(&legacy).unwrap()).unwrap();
    assert!(upgraded.dirty());
    upgraded.observe_news(456).unwrap();
    let page = upgraded.news_page(0, None, false).unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(page.entries[0].sequence, "3");
    assert_eq!(page.entries[0].detected_ms, Some(456));
    let checkpoint = upgraded.checkpoint().unwrap();
    let mut state: serde_json::Value = serde_json::from_slice(&checkpoint).unwrap();
    state["news"]["entries"][0]["catalog"] = hex(&[99; 20]).into();
    assert!(PostManager::restore(&serde_json::to_vec(&state).unwrap()).is_err());
    assert!(PostManager::restore(&checkpoint).is_ok());
}

#[test]
fn news_paging_is_anchored_and_does_not_depend_on_the_event_queue() {
    let (mut m, id) = setup(Mode::CurrentCatalog, Some(DEFAULT_LIMIT));
    for seq in 1..=145 {
        let mut h = [0; 20];
        h[..8].copy_from_slice(&(seq as u64).to_le_bytes());
        m.receive_record(&id, record(h, seq), seq as u64).unwrap();
    }
    // Same signer, title and catalog can belong to distinct posts with different salts.
    for salt in 3..=107 {
        let signer = signer();
        let key = feedtorrent_bep::bep44::MutableKey::new(signer.public_key(), vec![salt]).unwrap();
        let other = m
            .follow(&format_magnet(&key), Config::default(), 0)
            .unwrap();
        let pointer = TorrentPointer::sign(&signer, [1; 20], 1, vec![salt]).unwrap();
        m.receive_record(&other, pointer.record().clone(), 150)
            .unwrap();
    }
    m.observe_news(1000).unwrap();
    let first = m.news_page(0, None, false).unwrap();
    assert_eq!(first.total, 106);
    assert_eq!(first.entries.len(), 100);
    let other_page = m.news_page(100, Some(&first.anchor), false).unwrap();
    let ids: std::collections::HashSet<_> = first
        .entries
        .iter()
        .chain(&other_page.entries)
        .map(|entry| &entry.post)
        .collect();
    assert_eq!(ids.len(), 106);
    m.receive_record(&id, record([255; 20], 146), 147).unwrap();
    m.observe_news(1).unwrap();
    let next = m.news_page(100, Some(&first.anchor), false).unwrap();
    assert_eq!(next.total, 106);
    assert_eq!(next.entries.len(), 6);
    assert!(next
        .entries
        .iter()
        .zip(other_page.entries)
        .all(|(a, b)| a.post == b.post && a.sequence == b.sequence));
    assert_eq!(
        m.news_page(0, None, false).unwrap().entries[0].sequence,
        "146"
    );
    assert!(m.news_page(0, Some("bad"), false).is_err());
    assert!(m.mark_news_read(&id, "9007199254740993").is_err());
    assert!(m
        .news_page(usize::MAX, None, false)
        .unwrap()
        .entries
        .is_empty());
}

#[test]
fn reading_is_cumulative_idempotent_filtered_before_paging_and_reversible_on_failure() {
    let (mut m, id) = setup(Mode::CurrentCatalog, Some(DEFAULT_LIMIT));
    for seq in 1..=145 {
        let mut h = [0; 20];
        h[..8].copy_from_slice(&(seq as u64).to_le_bytes());
        m.receive_record(&id, record(h, seq), seq as u64).unwrap();
        m.observe_news(1000).unwrap();
    }
    let undo = m.mark_news_read(&id, "120").unwrap().unwrap();
    assert_eq!(m.news_unread(), 1);
    let p = m.news_page(0, None, true).unwrap();
    assert_eq!(p.total, 1);
    assert_eq!(p.entries.len(), 1);
    assert!(p.entries.iter().all(|e| !e.read));
    assert_eq!(p.entries[0].sequence, "145");
    assert!(m.mark_news_read(&id, "100").unwrap().is_none());
    m.rollback_news_read(undo);
    assert_eq!(m.news_unread(), 1);
    m.mark_news_read(&id, "45").unwrap();
    let restored = PostManager::restore(&m.checkpoint().unwrap()).unwrap();
    let p = restored.news_page(0, None, true).unwrap();
    assert_eq!(p.total, 1);
    assert_eq!(p.entries[0].sequence, "145");
    assert!(restored
        .news_page(100, None, true)
        .unwrap()
        .entries
        .is_empty());
    let mut restored = restored;
    let latest = restored.latest_record(&id).unwrap().unwrap();
    restored.mark_publication_read(&id, &latest).unwrap();
    assert_eq!(restored.news_unread(), 0);
    assert_eq!(restored.news_page(0, None, true).unwrap().total, 0);
    assert!(restored.mark_news_read(&id, "120").unwrap().is_some());
}

#[path = "latest_tests.rs"]
mod latest_tests;

#[test]
fn reading_versions_require_a_unique_signed_root_or_matching_selection() {
    let (mut manager, id) = setup(Mode::CurrentCatalog, None);
    let old = [41; 20];
    let current = [42; 20];
    manager.receive_record(&id, record(old, 0), 1).unwrap();
    manager
        .receive_record(&id, record(current, 9_007_199_254_740_993), 2)
        .unwrap();
    assert_eq!(
        manager
            .read_post_version(&id, &hex(&old), None)
            .unwrap()
            .as_deref(),
        Some("0")
    );
    assert_eq!(
        manager
            .read_post_version(&id, &hex(&current), None)
            .unwrap()
            .as_deref(),
        Some("9007199254740993")
    );
    manager
        .receive_record(&id, record(current, i64::MAX), 3)
        .unwrap();
    assert_eq!(
        manager
            .read_post_version(&id, &hex(&current), None)
            .unwrap(),
        None
    );
    for sequence in ["9007199254740993", "9223372036854775807"] {
        assert_eq!(
            manager
                .read_post_version(&id, &hex(&current), Some(sequence))
                .unwrap()
                .as_deref(),
            Some(sequence)
        );
    }
    for sequence in ["0", "1", "invalid", "9223372036854775808"] {
        assert_eq!(
            manager
                .read_post_version(&id, &hex(&current), Some(sequence))
                .unwrap(),
            None
        );
    }
    assert_eq!(
        manager
            .read_post_version(&id, &hex(&[43; 20]), None)
            .unwrap(),
        None
    );
    assert!(manager.read_post_version(&id, "invalid", None).is_err());
    assert!(manager
        .read_post_version(&hex(&[44; 20]), &hex(&old), None)
        .is_err());
    acts(&mut manager);
    let before = manager.checkpoint().unwrap();
    assert_eq!(
        manager
            .read_post_version(&id, &hex(&old), Some("0"))
            .unwrap()
            .as_deref(),
        Some("0")
    );
    assert_eq!(manager.checkpoint().unwrap(), before);
    assert!(!manager.dirty());
    let restored = PostManager::restore(&before).unwrap();
    assert_eq!(
        restored
            .read_post_version(&id, &hex(&old), None)
            .unwrap()
            .as_deref(),
        Some("0")
    );
    assert_eq!(
        restored
            .read_post_version(&id, &hex(&current), None)
            .unwrap(),
        None
    );
}

#[test]
fn authorization_waits_for_policy_without_requesting_user_approval() {
    let b = catalog(&[b"pending".to_vec()], Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let w = stage(&mut m, &id, &b, 1);
    let h = hex(&b.feed.infohash());
    assert_eq!(m.download_authorization(&h), DownloadAuthorization::Pending);
    m.transfer(&h, "Awaiting approval".into(), false);
    assert_eq!(m.views()[0].catalogs[0].state, "Waiting for metadata");
    metadata(&mut m, w, &b, false);
    assert_eq!(m.download_authorization(&h), DownloadAuthorization::Granted);
    assert_eq!(m.views()[0].catalogs[0].state, "Checking");
    assert!(acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::Approve { .. })));
}

#[test]
fn authorization_limit_boundaries_include_catalog_padding() {
    let b = catalog(&[b"x".to_vec()], Default::default());
    let total = b.feed.total_length();
    assert!(total > 1);
    for (limit, expected) in [
        (total - 1, DownloadAuthorization::Required),
        (total, DownloadAuthorization::Granted),
        (total + 1, DownloadAuthorization::Granted),
    ] {
        let (mut m, id) = setup(Mode::CurrentCatalog, Some(limit));
        let w = stage(&mut m, &id, &b, 1);
        metadata(&mut m, w, &b, false);
        assert_eq!(m.download_authorization(&hex(&b.feed.infohash())), expected);
        assert_eq!(m.views()[0].catalogs[0].state, expected.waiting_state());
    }
}

#[test]
fn explicit_permission_precedes_metadata_and_does_not_skip_validation() {
    let b = catalog(&[b"explicit".to_vec()], Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, Some(1));
    let w = stage(&mut m, &id, &b, 1);
    let h = hex(&b.feed.infohash());
    m.approve_once(&h).unwrap();
    assert_eq!(m.download_authorization(&h), DownloadAuthorization::Granted);
    assert_eq!(m.views()[0].catalogs[0].state, "Waiting for metadata");
    assert!(m
        .metadata(
            w,
            Description {
                id: h,
                ..Default::default()
            },
            vec![0],
            false
        )
        .is_err());
    assert_eq!(m.views()[0].catalogs[0].state, "Error");
}

#[test]
fn historical_catalog_does_not_request_approval_and_policy_changes_are_immediate() {
    let first = catalog(&[b"old".to_vec()], Default::default());
    let next = catalog(&[b"new".to_vec()], Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, Some(1));
    let w = stage(&mut m, &id, &first, 1);
    metadata(&mut m, w, &first, false);
    let old = hex(&first.feed.infohash());
    assert_eq!(
        m.download_authorization(&old),
        DownloadAuthorization::Required
    );
    m.configure(
        &id,
        Config {
            automatic_limit: None,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        m.download_authorization(&old),
        DownloadAuthorization::Granted
    );
    assert_eq!(m.views()[0].catalogs[0].state, "Checking");
    let w = stage(&mut m, &id, &next, 2);
    metadata(&mut m, w, &next, false);
    assert_eq!(
        m.download_authorization(&old),
        DownloadAuthorization::NotRequested
    );
    assert_eq!(
        m.views()[0]
            .catalogs
            .iter()
            .find(|c| c.id == old)
            .unwrap()
            .state,
        "Not downloaded"
    );
}

#[test]
fn one_applicable_subscription_can_grant_shared_torrent_permission() {
    let b = catalog(&[b"shared".to_vec()], Default::default());
    let (mut m, strict) = setup(Mode::CurrentCatalog, Some(1));
    let w = stage(&mut m, &strict, &b, 1);
    metadata(&mut m, w, &b, false);
    acts(&mut m);
    let other_key =
        feedtorrent_bep::bep44::MutableKey::new(signer().public_key(), vec![3]).unwrap();
    let lenient = m
        .follow(
            &format_magnet(&other_key),
            Config {
                automatic_limit: None,
                ..Default::default()
            },
            0,
        )
        .unwrap();
    acts(&mut m);
    m.receive_record(
        &lenient,
        TorrentPointer::sign(&signer(), b.feed.infohash(), 1, vec![3])
            .unwrap()
            .record()
            .clone(),
        1,
    )
    .unwrap();
    let w = acts(&mut m)
        .into_iter()
        .find_map(|a| match a {
            Action::Stage { work, post, .. } if post == lenient => Some(work),
            _ => None,
        })
        .unwrap();
    metadata(&mut m, w, &b, false);
    let h = hex(&b.feed.infohash());
    assert_eq!(m.download_authorization(&h), DownloadAuthorization::Granted);
    assert!(m.views().iter().all(|p| p.catalogs[0].state == "Checking"));
    m.configure(
        &lenient,
        Config {
            automatic_limit: Some(1),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        m.download_authorization(&h),
        DownloadAuthorization::Required
    );
    m.suppress(&h).unwrap();
    assert_eq!(
        m.download_authorization(&h),
        DownloadAuthorization::NotRequested
    );
}

#[test]
fn unrequested_history_is_not_a_pending_download_even_without_metadata() {
    let old = catalog(&[b"old unknown".to_vec()], Default::default());
    let next = catalog(&[b"next unknown".to_vec()], Default::default());
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    stage(&mut m, &id, &old, 1);
    stage(&mut m, &id, &next, 2);
    let h = hex(&old.feed.infohash());
    assert_eq!(
        m.download_authorization(&h),
        DownloadAuthorization::NotRequested
    );
    assert_eq!(
        m.views()[0]
            .catalogs
            .iter()
            .find(|c| c.id == h)
            .unwrap()
            .state,
        "Not downloaded"
    );
}

#[test]
fn refollow_after_restart_keeps_the_last_readable_catalog_below_an_unsupported_update() {
    let (mut m, id) = setup(Mode::CurrentCatalog, None);
    let hash = [7; 20];
    let earlier = hex(&[8; 20]);
    m.receive_record(&id, record([8; 20], 0), 0).unwrap();
    m.suppress(&earlier).unwrap();
    m.receive_record(&id, record(hash, 1), 1).unwrap();
    let bad = signer()
        .sign(
            BencodedValue::bytestring(b"not pointer").unwrap(),
            9,
            vec![2],
        )
        .unwrap();
    m.receive_record(&id, bad, 2).unwrap();
    m.unfollow(&id).unwrap();
    let mut m = PostManager::restore(&m.checkpoint().unwrap()).unwrap();
    m.start(3);
    assert!(acts(&mut m).is_empty());
    m.follow(&format_magnet(&key()), Config::default(), 4)
        .unwrap();
    assert!(m.suppressed(&earlier));
    let view = &m.views()[0];
    assert_eq!(view.sequence.as_deref(), Some("9"));
    assert_eq!(view.head.as_ref(), Some(&hex(&hash)));
    assert_eq!(view.head_sequence.as_deref(), Some("1"));
    let actions = acts(&mut m);
    assert!(actions
        .iter()
        .any(|a| matches!(a,Action::Stage{id,..} if id==&hex(&hash))));
    assert!(!actions
        .iter()
        .any(|a| matches!(a,Action::Stage{id,..} if id==&earlier)));
    let mut checked = false;
    for action in actions {
        if let Action::RenewalLookup { work, .. } = action {
            checked = true;
            m.renewal_lookup_result(work, Ok(None), 5);
        }
    }
    assert!(checked);
    assert!(!acts(&mut m)
        .iter()
        .any(|a| matches!(a, Action::RenewalPut { .. })));
}
