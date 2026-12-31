use super::*;
use feedtorrent_bep::bep44::Bep44Signer;
use feedtorrent_posts::publishing::{Entry, SourceFile};
use std::sync::OnceLock;

fn apply(lib: &Library, cmd: Command) -> Library {
    command(lib, cmd, BTreeSet::new(), 1_800_000_000_000_000, [7; 64])
        .unwrap()
        .library
}

fn fixture() -> (Library, String) {
    static INITIAL: OnceLock<Library> = OnceLock::new();
    let lib = INITIAL.get_or_init(|| {
        let lib = apply(
            &Library::default(),
            Command::CreateKey {
                password: Password("fixture".into()),
                confirmation: Password("fixture".into()),
            },
        );
        apply(&lib, Command::CreatePost { title: "A".into() })
    });
    (lib.clone(), lib.posts.keys().next().unwrap().clone())
}

fn record(post: &Owned, sequence: u8) -> SignedRecord {
    let key = bep46::parse_magnet(&post.magnet).unwrap();
    let signer = Bep44Signer::from_seed(&[7; 32]);
    let pointer = TorrentPointer::sign(
        &signer,
        [sequence; 20],
        sequence.into(),
        key.salt().to_vec(),
    )
    .unwrap();
    SignedRecord::from_record(pointer.record())
}

fn save(lib: &Library, id: &str, draft: Draft) -> Library {
    apply(
        lib,
        Command::SaveDraft {
            id: id.into(),
            revision: lib.posts[id].revision,
            draft,
        },
    )
}

fn sign(lib: &Library, id: &str, sequence: u8) -> Library {
    let pending = apply(
        lib,
        Command::Publish {
            id: id.into(),
            revision: lib.posts[id].revision,
            password: Password("fixture".into()),
        },
    );
    let op = pending.posts[id].pending.as_ref().unwrap().id;
    let hash = hex(&[sequence; 20]);
    let pages = BTreeMap::from([(
        1,
        PageRef {
            hash: hash.clone(),
            fingerprint: String::new(),
        },
    )]);
    signed(
        &pending,
        id,
        op,
        record(&pending.posts[id], sequence),
        pages,
        vec![hash],
    )
    .unwrap()
}

fn finish(lib: &Library, id: &str, result: std::result::Result<u32, Failure>) -> Library {
    let op = lib.posts[id].pending.as_ref().unwrap().id;
    let next = finished(lib, id.into(), op, result, false, 1_000, 30_000)
        .unwrap()
        .library;
    validate(&next).unwrap();
    next
}

fn restart(lib: &Library) -> Library {
    let mut loaded = serde_json::from_slice(&serde_json::to_vec(lib).unwrap()).unwrap();
    validate(&loaded).unwrap();
    recover(&mut loaded, 2_000).unwrap();
    validate(&loaded).unwrap();
    loaded
}

fn observe_newer(lib: &mut Library, id: &str) {
    let newer = record(&lib.posts[id], 3);
    assert!(synchronization::observe(lib, id, newer).unwrap());
}

fn assert_conflict(lib: &Library, id: &str) {
    assert!(!lib.recoveries.contains_key(id));
    assert!(
        summary(lib, String::new()).posts[0]
            .synchronization
            .as_ref()
            .unwrap()
            .conflict
    );
}

#[test]
fn web_job_views_share_preflight_without_repeating_the_draft() -> Result<()> {
    use crate::application::{public_record, JobView, State};
    use serde_json::{json, Value};

    let (library, id) = fixture();
    let published = finish(&sign(&library, &id, 1), &id, Ok(1));
    let edited = save(&published, &id, Draft::new("Updated".into()));
    let queued = apply(
        &edited,
        Command::Publish {
            id: id.clone(),
            revision: edited.posts[&id].revision,
            password: Password("fixture".into()),
        },
    );
    for library in [queued, sign(&edited, &id, 2)] {
        let mut web = State::web();
        web.library = library;
        let post = &web.library.posts[&id];
        let pending = post.pending.as_ref().unwrap();
        let op = pending.id;
        let full = web.job(&id, op, None)?;
        assert_eq!(full["draft"], json!(pending.draft));
        assert_eq!(
            web.job_view(&id, op, None, JobView::Identity)?,
            json!({"magnet": post.magnet, "signed":pending.signed.as_ref().map(public_record)})
        );
        assert_eq!(web.job_view(&id, op, None, JobView::Check)?, Value::Null);
        let other = record(post, 9);
        for view in [JobView::Full, JobView::Identity, JobView::Check] {
            let error = web
                .job_view(&id, op, Some(public_record(&other)), view)
                .unwrap_err();
            let observed = &error.downcast_ref::<ExternalRevision>().unwrap().0;
            assert_eq!(public_record(observed), public_record(&other));
        }
    }
    Ok(())
}

#[test]
fn a_fork_above_the_confirmed_edition_cannot_renew_the_older_signature() -> Result<()> {
    use crate::ownership;
    use feedtorrent_posts::PostManager;
    let (library, id) = fixture();
    let published = finish(&sign(&library, &id, 1), &id, Ok(1));
    let mut reader = PostManager::new();
    ownership::synchronize(&summary(&published, String::new()), &mut reader, 0, 0)?;
    let changed = save(&published, &id, Draft::new("Updated".into()));
    assert_eq!(changed.posts[&id].renewal_floor(), Some(1));
    let signed = sign(&changed, &id, 2);
    let post = &signed.posts[&id];
    let key = bep46::parse_magnet(&post.magnet)?;
    let signer = Bep44Signer::from_seed(&[7; 32]);
    let other = TorrentPointer::sign(&signer, [9; 20], 2, key.salt().to_vec())?;
    let incoming = SignedRecord::from_record(other.record());
    let conflict = preflight(post, post.pending.as_ref().unwrap(), Some(&incoming)).unwrap_err();
    assert!(matches!(
        conflict.downcast_ref::<feedtorrent_bep::bep44::ValidationError>(),
        Some(feedtorrent_bep::bep44::ValidationError::Conflict)
    ));
    let failed = finish(
        &signed,
        &id,
        Err(Failure {
            message: conflict.to_string(),
            transient: false,
        }),
    );
    for state in [&failed, &restart(&failed)] {
        let view = summary(state, String::new());
        assert_eq!(view.renewal_floor.get(&id), Some(&2));
        assert_eq!(state.posts[&id].published_sequence, Some(1));
        assert!(state.posts[&id].synchronization.target.is_none());
        assert!(!state.posts[&id].active);
        // Neither candidate is a confirmed replacement for the reader.
        ownership::synchronize(&view, &mut reader, 1, 1)?;
        assert_eq!(reader.latest_record(&id)?.unwrap().sequence, 1);
    }
    Ok(())
}

#[test]
fn a_mixed_fork_cannot_leave_one_branch_eligible_for_renewal() -> Result<()> {
    use crate::{
        application::{public_record, ContextData, Event, Request, State},
        capabilities::Capabilities,
    };
    use feedtorrent_bep::bep44::BencodedValue;
    let (library, id) = fixture();
    let mut state = State::web();
    state.library = finish(&sign(&library, &id, 1), &id, Ok(1));
    let post = &state.library.posts[&id];
    let pointer = record(post, 9);
    let earlier = record(post, 5);
    let unsupported = SignedRecord::from_record(&Bep44Signer::from_seed(&[7; 32]).sign(
        BencodedValue::parse(b"3:bad")?,
        9,
        pointer.salt.clone(),
    )?);
    let observe = |state: &State, a: &SignedRecord, b: &SignedRecord| {
        state.transition(
            Request::Event {
                event: Event::PublicationObserved {
                    id: id.clone(),
                    record: public_record(a),
                    other: Some(public_record(b)),
                },
            },
            ContextData {
                capabilities: &Capabilities::web(),
                running: &BTreeSet::new(),
                creating: 0,
                now: 1_800_000_000_000,
                entropy: [7; 64],
            },
        )
    };
    for downloading in [false, true] {
        if downloading {
            assert!(synchronization::observe(
                &mut state.library,
                &id,
                earlier.clone()
            )?);
            assert!(state.library.recoveries.contains_key(&id));
        }
        for (one, two) in [(&pointer, &unsupported), (&unsupported, &pointer)] {
            let next = observe(&state, one, two)?.state;
            for library in [&next.library, &restart(&next.library)] {
                let post = &library.posts[&id];
                assert_eq!(post.published_sequence, Some(1));
                assert_eq!(post.renewal_floor(), Some(10));
                assert!(post.error.contains("Conflict"));
                assert!(!library.recoveries.contains_key(&id));
            }
        }
        let mut invalid = pointer.clone();
        invalid.signature[0] ^= 1;
        assert!(observe(&state, &unsupported, &invalid).is_err());
    }
    Ok(())
}

#[test]
fn a_newer_unsupported_record_cannot_hide_a_fork_in_the_download() -> Result<()> {
    use feedtorrent_bep::bep44::BencodedValue;
    let (library, id) = fixture();
    let initial = finish(&sign(&library, &id, 1), &id, Ok(1));
    let post = &initial.posts[&id];
    let signer = Bep44Signer::from_seed(&[7; 32]);
    let first = record(post, 9);
    let other = SignedRecord::from_record(
        TorrentPointer::sign(&signer, [19; 20], 9, first.salt.clone())?.record(),
    );
    let unsupported = SignedRecord::from_record(&signer.sign(
        BencodedValue::parse(b"3:bad")?,
        12,
        first.salt.clone(),
    )?);
    let later = record(post, 13);
    for pending in [false, true] {
        let mut library = initial.clone();
        if !pending {
            library = save(&library, &id, Draft::new("edited".into()));
        }
        assert!(synchronization::observe(&mut library, &id, first.clone())?);
        assert_eq!(library.recoveries.contains_key(&id), pending);
        assert!(synchronization::observe(
            &mut library,
            &id,
            unsupported.clone()
        )?);
        let mut library = restart(&library);
        let view = summary(&library, String::new());
        assert!(library.posts[&id].synchronization.target.is_some());
        let mut invalid = other.clone();
        invalid.signature[0] ^= 1;
        assert!(synchronization::observe(&mut library, &id, invalid).is_err());
        assert!(library.posts[&id].synchronization.target.is_some());
        assert!(!view.needs_observation(&view.posts[0], &first));
        assert!(synchronization::observe(&mut library, &id, other.clone())?);
        assert!(view.needs_observation(&view.posts[0], &other));
        for lib in [&library, &restart(&library)] {
            let post = &lib.posts[&id];
            assert_eq!(post.published_sequence, Some(1));
            assert_eq!(post.renewal_floor(), Some(12));
            assert!(post.synchronization.target.is_none());
            assert!(!lib.recoveries.contains_key(&id));
        }
        assert!(!synchronization::observe(&mut library, &id, first.clone())?);
        assert!(synchronization::observe(&mut library, &id, later.clone())?);
        assert_eq!(
            library.posts[&id]
                .synchronization
                .target
                .as_ref()
                .unwrap()
                .sequence,
            13
        );
        validate(&library)?;
    }
    Ok(())
}

#[test]
fn a_paused_publication_remembers_a_fork_of_its_confirmed_record() -> Result<()> {
    let (library, id) = fixture();
    let mut library = finish(&sign(&library, &id, 1), &id, Ok(1));
    let key = bep46::parse_magnet(&library.posts[&id].magnet)?;
    let other = TorrentPointer::sign(
        &Bep44Signer::from_seed(&[7; 32]),
        [9; 20],
        1,
        key.salt().to_vec(),
    )?;
    let incoming = SignedRecord::from_record(other.record());
    let post = &library.posts[&id];
    assert_eq!(library.pending_catalog(&id).map(|r| r.sequence), Some(1));
    let job = Pending::for_reannouncement(post, 42);
    let error = preflight(post, &job, Some(&incoming)).unwrap_err();
    let view = summary(&library, String::new());
    assert!(view.needs_observation(&view.posts[0], &incoming));
    library = apply(
        &library,
        Command::SetActive {
            id: id.clone(),
            active: false,
        },
    );
    let view = summary(&library, String::new());
    assert!(error.downcast_ref::<ExternalRevision>().is_some());
    assert!(view.needs_observation(&view.posts[0], &incoming));
    assert!(synchronization::observe(
        &mut library,
        &id,
        incoming.clone()
    )?);
    let library = restart(&library);
    let view = summary(&library, String::new());
    assert!(!view.needs_observation(&view.posts[0], &incoming));
    assert!(library.pending_catalog(&id).is_none());
    assert_eq!(view.renewal_floor.get(&id), Some(&2));
    Ok(())
}

#[test]
fn signed_but_unusable_updates_pause_only_the_affected_publication() -> Result<()> {
    use crate::{application::State, ownership};
    use feedtorrent_bep::bep44::BencodedValue;
    use feedtorrent_posts::{Config, PostManager};

    let (library, id) = fixture();
    let library = finish(&sign(&library, &id, 1), &id, Ok(1));
    let magnet = &library.posts[&id].magnet;
    let key = bep46::parse_magnet(magnet)?;
    let signer = Bep44Signer::from_seed(&[7; 32]);
    let conflict = TorrentPointer::sign(&signer, [9; 20], 1, key.salt().to_vec())?;
    let unsupported = signer.sign(BencodedValue::parse(b"3:bad")?, 9, key.salt().to_vec())?;
    for incoming in [conflict.record().clone(), unsupported] {
        let mut state = State::web();
        state.library = library.clone();
        let mut reader = PostManager::new();
        reader.follow(magnet, Config::default(), 0)?;
        reader.receive_record(&id, incoming.clone(), 1)?;
        let mut reader = PostManager::restore(&reader.checkpoint()?)?;
        reader.start(2);
        let mut invalid = SignedRecord::from_record(&incoming);
        invalid.signature[0] ^= 1;
        assert!(synchronization::observe(&mut state.library, &id, invalid).is_err());
        assert!(state.library.posts[&id].active);
        state.reconcile(&reader, &[], 3)?;
        ownership::synchronize(&summary(&state.library, String::new()), &mut reader, 3, 3)?;
        let post = &state.library.posts[&id];
        assert_eq!(post.published_sequence, Some(1));
        assert!(post.synchronization.target.is_none());
        assert!(!post.active);
        assert!(!post.error.is_empty());
        state.library = restart(&state.library);
        let floor = state.library.renewal_floor(&id);
        let reactivation = command(
            &state.library,
            Command::SetActive {
                id: id.clone(),
                active: true,
            },
            BTreeSet::new(),
            1_800_000_000_000_000,
            [7; 64],
        );
        assert_eq!(floor, Some(if incoming.sequence() == 1 { 2 } else { 9 }));
        assert!(reactivation.is_err());
        let latest = reader.latest_record(&id)?.unwrap();
        assert_eq!(latest.verify(&key)?, incoming);
        assert!(!synchronization::observe(&mut state.library, &id, latest)?);
        let same_catalog = TorrentPointer::sign(&signer, [1; 20], 10, key.salt().to_vec())?;
        for newer in [
            record(&state.library.posts[&id], 10),
            SignedRecord::from_record(same_catalog.record()),
        ] {
            let mut next = state.library.clone();
            assert!(synchronization::observe(&mut next, &id, newer)?);
            assert!(next.posts[&id].error.is_empty());
        }
    }
    Ok(())
}

#[test]
fn an_update_checks_the_external_record_before_installing_its_signature() {
    let (library, id) = fixture();
    let key = bep46::parse_magnet(&library.posts[&id].magnet).unwrap();
    assert!(!needs_publication_recheck(&library.posts[&id], &key));
    let library = finish(&sign(&library, &id, 1), &id, Ok(1));
    let library = save(&library, &id, Draft::new("Updated".into()));
    let library = apply(
        &library,
        Command::Publish {
            id: id.clone(),
            revision: library.posts[&id].revision,
            password: Password("fixture".into()),
        },
    );
    let f = &library.posts[&id];
    let pending = f.pending.as_ref().unwrap();
    let prepared = record(f, 2);
    assert!(needs_publication_recheck(f, &key));
    assert!(check_prepared(f, pending, None, &prepared).is_ok());
    assert!(check_prepared(f, pending, f.record.as_ref(), &prepared).is_ok());
    let latest = |hash| {
        let pointer = TorrentPointer::sign(
            &Bep44Signer::from_seed(&[7; 32]),
            [hash; 20],
            2,
            key.salt().to_vec(),
        )
        .unwrap();
        SignedRecord::from_record(pointer.record())
    };
    let other = latest(3);
    let error = check_prepared(f, pending, Some(&other), &prepared).unwrap_err();
    assert_eq!(
        error.downcast_ref::<ExternalRevision>().unwrap().0.sequence,
        2
    );
    // The old catalog was announced at the sequence we had intended to use.
    let same = latest(1);
    let error = check_prepared(f, pending, Some(&same), &prepared).unwrap_err();
    assert_eq!(
        error.downcast_ref::<ExternalRevision>().unwrap().0.sequence,
        2
    );
    assert_eq!(f.record.as_ref().unwrap().sequence, 1);
}

#[test]
fn an_unconfirmed_post_checks_the_prepared_record_before_sending() {
    for unsalted in [true, false] {
        let lib = apply(
            &Library::default(),
            Command::CreateFromDraft {
                token: hex(&[1; 20]),
                profile: unsalted,
                draft: Draft::new("Profile".into()),
                password: Password("fixture".into()),
                confirmation: Password("fixture".into()),
            },
        );
        let id = lib.posts.keys().next().unwrap().clone();
        let lib = sign(&lib, &id, 1);
        let lib = apply(
            &lib,
            Command::CancelPublication {
                id: id.clone(),
                operation: lib.posts[&id].pending.as_ref().unwrap().id,
            },
        );
        let lib = save(&lib, &id, Draft::new("Edited".into()));
        let lib = apply(
            &lib,
            Command::Publish {
                id: id.clone(),
                revision: lib.posts[&id].revision,
                password: Password("fixture".into()),
            },
        );
        let post = &lib.posts[&id];
        let pending = post.pending.as_ref().unwrap();
        let prepared = record(post, 2);
        assert_eq!(post.published_revision, 0);
        assert!(pending.signed.is_none());
        let key = bep46::parse_magnet(&post.magnet).unwrap();
        assert!(needs_publication_recheck(post, &key));
        assert!(check_prepared(post, pending, post.record.as_ref(), &prepared).is_ok());
        let sign = |seq, hash| {
            let pointer = TorrentPointer::sign(
                &Bep44Signer::from_seed(&[7; 32]),
                [hash; 20],
                seq,
                key.salt().to_vec(),
            )
            .unwrap();
            SignedRecord::from_record(pointer.record())
        };
        let other = sign(1, 3);
        let error = check_prepared(post, pending, Some(&other), &prepared).unwrap_err();
        if unsalted {
            assert_eq!(error.to_string(), PROFILE_OCCUPIED);
        } else {
            assert!(matches!(
                error.downcast_ref::<feedtorrent_bep::bep44::ValidationError>(),
                Some(feedtorrent_bep::bep44::ValidationError::Conflict)
            ));
        }
        for sequence in [2, 3] {
            let latest = sign(sequence, 1);
            let error = check_prepared(post, pending, Some(&latest), &prepared).unwrap_err();
            assert_eq!(
                error.downcast_ref::<ExternalRevision>().unwrap().0.sequence,
                sequence
            );
        }
    }
}

#[test]
fn pending_pages_keep_their_ids_without_appearing_as_published() {
    let (lib, id) = fixture();
    let queued = apply(
        &lib,
        Command::Publish {
            id: id.clone(),
            revision: lib.posts[&id].revision,
            password: Password("fixture".into()),
        },
    );
    let signed = sign(&lib, &id, 1);
    let canceled = apply(
        &signed,
        Command::CancelPublication {
            id: id.clone(),
            operation: signed.posts[&id].pending.as_ref().unwrap().id,
        },
    );
    let mut replacement = Draft::new("Replacement".into());
    replacement.root = 2;
    replacement.pages[0].id = 2;
    for state in [queued, signed, canceled] {
        let saved = save(&state, &id, replacement.clone());
        let value = reader_draft(&saved.posts[&id], &BTreeMap::new(), BTreeMap::new()).unwrap();
        assert_eq!(value["reserved_page_ids"], serde_json::json!([1]));
        assert_eq!(value["published_dates"], serde_json::json!({}));
        assert_eq!(value["draft"]["root"], 2);
    }
}

#[test]
fn signed_retry_confirms_a_while_the_editor_contains_b() {
    let (lib, id) = fixture();
    let a = lib.posts[&id].draft.clone();
    let lib = sign(&lib, &id, 1);
    let b = Draft::new("B".into());
    let lib = save(&lib, &id, b.clone());
    let retry = finish(
        &lib,
        &id,
        Err(Failure {
            transient: true,
            message: "Offline".into(),
        }),
    );
    let mut published = finish(&restart(&retry), &id, Ok(1));
    let post = &published.posts[&id];
    assert_eq!(post.published_revision, 1);
    assert_eq!(post.revision, 2);
    assert_eq!(post.draft, b);
    assert_eq!(post.synchronization.baseline, Some(a.fingerprint()));
    // A confirmed draft is identifiable even if the builder's page cache is unavailable.
    let differs = |post: &Owned| {
        reader_draft(post, &BTreeMap::new(), BTreeMap::new()).unwrap()["draft_differs"]
            .as_bool()
            .unwrap()
    };
    assert!(differs(post));
    observe_newer(&mut published, &id);
    assert_conflict(&published, &id);
    let reverted = save(&published, &id, a);
    assert!(!differs(&reverted.posts[&id]));
    assert!(reverted.recoveries[&id].automatic());
}

#[test]
fn renewal_never_uses_b_even_when_an_old_checkpoint_copied_it() {
    let (lib, id) = fixture();
    let mut a = lib.posts[&id].draft.clone();
    a.pages[0].entries.push(Entry::Files {
        name: "photo.jpg".into(),
        linked: false,
        copy: true,
        files: vec![SourceFile {
            path: vec!["photo.jpg".into()],
            source: "files/asset".into(),
            length: 10,
            modified: "1".into(),
        }],
    });
    let lib = finish(&sign(&save(&lib, &id, a.clone()), &id, 1), &id, Ok(1));
    let mut b = a.clone();
    b.pages[0].body = "Unpublished B".into();
    let mut lib = save(&lib, &id, b.clone());
    let op = allocate(&mut lib).unwrap();
    let post = lib.posts.get_mut(&id).unwrap();
    post.pending = Some(Pending::for_reannouncement(post, op));
    let queued = serde_json::to_string(&post.pending).unwrap();
    assert!(!queued.contains("Unpublished B"));
    assert!(!queued.contains("files/asset"));
    let mut legacy = serde_json::to_value(&lib).unwrap();
    let old = &mut legacy["posts"][&id]["pending"];
    old.as_object_mut().unwrap().remove("snapshot");
    old["draft"] = serde_json::json!(b);
    old["prepared_at"] = serde_json::json!(1);
    for input in [lib, serde_json::from_value(legacy).unwrap()] {
        let restored = restart(&input);
        let post = &restored.posts[&id];
        let pending = post.pending.as_ref().unwrap();
        assert_eq!(pending.id, op);
        assert!(pending.draft.pages[0].entries.is_empty());
        assert!(pending.draft.pages[0].body.is_empty());
        let mut next = finish(&restored, &id, Ok(1));
        assert_eq!(
            next.posts[&id].synchronization.baseline,
            Some(a.fingerprint())
        );
        assert_eq!(next.posts[&id].draft, b);
        observe_newer(&mut next, &id);
        assert_conflict(&next, &id);
        let reverted = save(&next, &id, a.clone());
        let reader = reader_draft(&reverted.posts[&id], &BTreeMap::new(), BTreeMap::new()).unwrap();
        assert_eq!(reader["draft_differs"], false);
        assert!(reverted.recoveries[&id].automatic());
    }
}

#[test]
fn replay_cannot_replace_a_signature_or_turn_an_external_revision_into_a_local_one() {
    let (lib, id) = fixture();
    let mut lib = finish(&sign(&lib, &id, 1), &id, Ok(1));
    lib.local_records.clear();
    let op = allocate(&mut lib).unwrap();
    let post = lib.posts.get_mut(&id).unwrap();
    post.synchronization.externally_adopted = true;
    post.synchronization.adopted_from = Some(1);
    post.pending = Some(Pending::for_reannouncement(post, op));
    let pages = post.pages.clone();
    let original = post.record.clone().unwrap();
    let changed = record(post, 2);
    assert!(signed(&lib, &id, op, changed, pages.clone(), vec![]).is_err());
    assert!(signed(&lib, &id, op, original.clone(), BTreeMap::new(), vec![]).is_err());
    let replayed = signed(&lib, &id, op, original, pages, vec![]).unwrap();
    let confirmed = finish(&replayed, &id, Ok(1));
    assert!(confirmed.local_records.is_empty());
    assert!(confirmed.posts[&id].synchronization.externally_adopted);
    assert_eq!(confirmed.posts[&id].synchronization.adopted_from, Some(1));
}

#[test]
fn reactivation_of_a_backup_advances_an_existing_reader_without_local_provenance() -> Result<()> {
    use crate::{backup, ownership};
    let (library, id) = fixture();
    let a = finish(&sign(&library, &id, 1), &id, Ok(1));
    let b = save(&a, &id, Draft::new("B".into()));
    let failure = || {
        Err(Failure {
            transient: false,
            message: "No acknowledgement".into(),
        })
    };
    let failed = finish(&sign(&b, &id, 2), &id, failure());
    let copy = backup::export_library(&failed, true)?;
    let imported = backup::merge(&Library::default(), copy, &Password("fixture".into()))?;
    let trying = apply(
        &imported,
        Command::Publish {
            id: id.clone(),
            revision: imported.posts[&id].revision,
            password: Password("wrong".into()),
        },
    );
    let retry = finish(&trying, &id, failure());
    for (state, unread) in [(retry, 1), (failed, 0)] {
        let mut reader = feedtorrent_posts::PostManager::new();
        ownership::synchronize(&summary(&a, String::new()), &mut reader, 0, 0)?;
        let active = apply(
            &state,
            Command::SetActive {
                id: id.clone(),
                active: true,
            },
        );
        ownership::synchronize(&summary(&active, String::new()), &mut reader, 1, 1)?;
        assert_eq!(reader.latest_record(&id)?.unwrap().sequence, 1);
        let saved = restart(&finish(&active, &id, Ok(1)));
        ownership::synchronize(&summary(&saved, String::new()), &mut reader, 2, 2)?;
        assert_eq!(reader.latest_record(&id)?.unwrap().sequence, 2);
        assert_eq!(reader.news_unread(), unread);
    }
    Ok(())
}

#[test]
fn reactivation_confirms_a_stored_signature_without_adopting_the_current_draft() {
    let (lib, id) = fixture();
    let a = lib.posts[&id].draft.clone();
    let lib = finish(&sign(&lib, &id, 1), &id, Ok(1));
    let lib = save(&lib, &id, Draft::new("B".into()));
    let failed = finish(
        &sign(&lib, &id, 2),
        &id,
        Err(Failure {
            transient: false,
            message: "Unavailable".into(),
        }),
    );
    let current = save(&failed, &id, a.clone());
    let active = apply(
        &current,
        Command::SetActive {
            id: id.clone(),
            active: true,
        },
    );
    let mut restored = finish(&restart(&active), &id, Ok(1));
    assert_eq!(restored.posts[&id].published_revision, 2);
    assert_eq!(restored.posts[&id].published_sequence, Some(2));
    assert_eq!(restored.posts[&id].draft, a);
    observe_newer(&mut restored, &id);
    assert_conflict(&restored, &id);
}

#[test]
fn migrating_unknown_v1_revisions_or_unproven_baselines_preserves_local_edits() {
    let (lib, id) = fixture();
    let lib = finish(&sign(&lib, &id, 1), &id, Ok(1));
    let mut dirty = save(&lib, &id, Draft::new("B".into()));
    let mut v1 = dirty.clone();
    v1.version = 1;
    let post = v1.posts.get_mut(&id).unwrap();
    post.signed_revision = 0;
    post.published_sequence = None;
    post.state = "Publication pending".into();
    let mut v1 = finish(&restart(&v1), &id, Ok(1));
    let reader = reader_draft(&v1.posts[&id], &BTreeMap::new(), BTreeMap::new()).unwrap();
    assert_eq!(reader["draft_differs"], true);
    observe_newer(&mut v1, &id);
    assert_conflict(&v1, &id);

    let post = dirty.posts.get_mut(&id).unwrap();
    post.synchronization.baseline = Some(post.draft.fingerprint());
    observe_newer(&mut dirty, &id);
    assert!(dirty.recoveries[&id].automatic());
    let mut discard = dirty.clone();
    synchronization::request(&mut discard, &id, 2, "3", true).unwrap();
    synchronization::discard_uncertain_baselines(&mut discard);
    assert!(discard.recoveries[&id].explicit);
    synchronization::discard_uncertain_baselines(&mut dirty);
    assert_conflict(&restart(&dirty), &id);
}

#[test]
fn rebasing_only_changes_a_matching_baseline() {
    let mut state = synchronization::State::default();
    state.rebase("A", "B".into());
    assert!(state.baseline.is_none());
    state.baseline = Some("A".into());
    state.rebase("B", "C".into());
    assert_eq!(state.baseline.as_deref(), Some("A"));
    state.rebase("A", "C".into());
    assert_eq!(state.baseline.as_deref(), Some("C"));
}

#[test]
fn an_authors_external_observation_advances_an_existing_subscription() -> Result<()> {
    use crate::{ownership, synchronization};
    use feedtorrent_bep::bep44::BencodedValue;
    use feedtorrent_posts::{Action, PostManager};

    let (library, id) = fixture();
    let library = finish(&sign(&library, &id, 1), &id, Ok(1));
    let post = &library.posts[&id];
    let key = bep46::parse_magnet(&post.magnet)?;
    let bad = Bep44Signer::from_seed(&[7; 32]).sign(
        BencodedValue::parse(b"3:bad")?,
        9,
        key.salt().to_vec(),
    )?;
    for incoming in [record(post, 9), SignedRecord::from_record(&bad)] {
        let mut reader = PostManager::new();
        ownership::synchronize(&summary(&library, String::new()), &mut reader, 0, 0)?;
        assert_eq!(reader.latest_record(&id)?.unwrap().sequence, 1);
        let mut next = library.clone();
        assert!(synchronization::observe(&mut next, &id, incoming.clone())?);
        let mut next: Library = serde_json::from_slice(&serde_json::to_vec(&next)?)?;
        validate(&next)?;
        let mut reader = PostManager::restore(&reader.checkpoint()?)?;
        reader.start(1);
        ownership::synchronize(&summary(&next, String::new()), &mut reader, 2, 2)?;
        assert_eq!(
            reader.latest_record(&id)?.unwrap().verify(&key)?,
            incoming.verify(&key)?
        );
        assert_eq!(next.posts[&id].published_sequence, Some(1));
        assert!(!next.posts[&id].active);
        reader.acknowledge_checkpoint();
        let mut checked = false;
        for action in reader.drain_actions() {
            if let Action::RenewalLookup { work, .. } = action {
                reader.renewal_lookup_result(work, Ok(None), 3);
                checked = true;
            }
        }
        assert!(checked);
        reader.acknowledge_checkpoint();
        let sent: Vec<_> = reader
            .drain_actions()
            .into_iter()
            .filter_map(|a| match a {
                Action::RenewalPut { record, .. } => Some(record.sequence()),
                _ => None,
            })
            .collect();
        if incoming.verify(&key)? == bad {
            assert!(sent.is_empty());
        } else {
            assert_eq!(sent, [9]);
        }
        assert!(synchronization::observe(&mut next, &id, record(post, 10))?);
        ownership::synchronize(&summary(&next, String::new()), &mut reader, 4, 4)?;
        assert_eq!(reader.latest_record(&id)?.unwrap().sequence, 10);
    }
    Ok(())
}

#[test]
fn an_interrupted_first_lookup_cannot_retry_over_a_different_profile() -> Result<()> {
    let lib = apply(
        &Library::default(),
        Command::CreateFromDraft {
            token: hex(&[1; 20]),
            profile: true,
            draft: Draft::new("First".into()),
            password: Password("fixture".into()),
            confirmation: Password("fixture".into()),
        },
    );
    let id = lib.posts.keys().next().unwrap().clone();
    let remote = record(&lib.posts[&id], 9);
    let queued = apply(
        &lib,
        Command::Publish {
            id: id.clone(),
            revision: lib.posts[&id].revision,
            password: Password("fixture".into()),
        },
    );
    for pending in [sign(&lib, &id, 1), queued] {
        let post = &pending.posts[&id];
        let job = post.pending.as_ref().unwrap();
        assert_eq!(
            preflight(post, job, Some(&remote)).unwrap_err().to_string(),
            PROFILE_OCCUPIED
        );
        let timeout = || {
            finished(
                &pending,
                id.clone(),
                job.id,
                Err(Failure {
                    transient: true,
                    message: "Lookup timed out".into(),
                }),
                true,
                1_000,
                30_000,
            )
        };
        let mut outcome = timeout()?;
        assert!(!outcome.complete);
        outcome.observe(&id, remote.clone())?;
        assert!(outcome.complete && outcome.renew_at.is_none());
        let next = restart(&outcome.library);
        let saved = &next.posts[&id];
        assert!(!saved.active && saved.pending.is_none());
        assert_eq!(saved.error, PROFILE_OCCUPIED);
        assert!(saved.published_sequence.is_none());
        assert_eq!(
            serde_json::to_value(&saved.record)?,
            serde_json::to_value(&post.record)?
        );
        assert!(saved.synchronization.target.is_none());
        let mut unauthenticated = timeout()?;
        let mut invalid = remote.clone();
        invalid.signature[0] ^= 1;
        assert!(unauthenticated.observe(&id, invalid).is_err());
        assert!(unauthenticated.library.posts[&id].pending.is_some());
    }
    Ok(())
}

#[test]
fn a_failed_signature_write_keeps_the_rechecked_sequence_and_the_local_error() -> Result<()> {
    let (library, id) = fixture();
    let first = sign(&library, &id, 1);
    let cancel = Command::CancelPublication {
        id: id.clone(),
        operation: first.posts[&id].pending.as_ref().unwrap().id,
    };
    for base in [apply(&first, cancel), finish(&first, &id, Ok(1))] {
        let queued = apply(
            &base,
            Command::Publish {
                id: id.clone(),
                revision: base.posts[&id].revision,
                password: Password("fixture".into()),
            },
        );
        let post = &queued.posts[&id];
        let pending = post.pending.as_ref().unwrap();
        let key = bep46::parse_magnet(&post.magnet)?;
        let newer = TorrentPointer::sign(
            &Bep44Signer::from_seed(&[7; 32]),
            [1; 20],
            2,
            key.salt().to_vec(),
        )?;
        let observed = SignedRecord::from_record(newer.record());
        check_prepared(post, pending, Some(&observed), &observed)?;
        let mut outcome = finished(
            &queued,
            id.clone(),
            pending.id,
            Err(Failure {
                transient: false,
                message: "Could not save signature".into(),
            }),
            false,
            1_000,
            30_000,
        )?;
        outcome.observe(&id, observed)?;
        let reloaded = restart(&outcome.library);
        let saved = &reloaded.posts[&id];
        assert_eq!(saved.renewal_floor(), Some(2));
        assert_eq!(saved.error, "Could not save signature");
        assert_eq!(saved.published_sequence, base.posts[&id].published_sequence);
        assert!(saved.pending.is_none() && !saved.active);
        assert_eq!(
            reloaded.recoveries.contains_key(&id),
            saved.published_revision != 0
        );
    }
    Ok(())
}

#[test]
fn an_unconfirmed_author_keeps_the_signed_maximum_without_adopting_it() -> Result<()> {
    for profile in [false, true] {
        let lib = apply(
            &Library::default(),
            Command::CreateFromDraft {
                token: hex(&[1; 20]),
                profile,
                draft: Draft::new("First".into()),
                password: Password("fixture".into()),
                confirmation: Password("fixture".into()),
            },
        );
        let id = lib.posts.keys().next().unwrap().clone();
        let initial = sign(&lib, &id, 1);
        let canceled = apply(
            &initial,
            Command::CancelPublication {
                id: id.clone(),
                operation: initial.posts[&id].pending.as_ref().unwrap().id,
            },
        );
        let edited = save(&canceled, &id, Draft::new("Edited".into()));
        let publish = |lib: &Library| {
            apply(
                lib,
                Command::Publish {
                    id: id.clone(),
                    revision: lib.posts[&id].revision,
                    password: Password("fixture".into()),
                },
            )
        };
        let active = publish(&edited);
        let post = &active.posts[&id];
        let pending = post.pending.as_ref().unwrap();
        let key = bep46::parse_magnet(&post.magnet)?;
        let observed = SignedRecord::from_record(
            TorrentPointer::sign(
                &Bep44Signer::from_seed(&[7; 32]),
                [1; 20],
                9,
                key.salt().to_vec(),
            )?
            .record(),
        );
        let first = preflight(post, pending, Some(&observed))?;
        let checked = phase(
            &active,
            &id,
            pending.id,
            "Preparing".into(),
            first.observation.cloned(),
        )?;
        let failed = finish(
            &checked,
            &id,
            Err(Failure {
                transient: false,
                message: "Bad password".into(),
            }),
        );
        let canceled = apply(
            &checked,
            Command::CancelPublication {
                id: id.clone(),
                operation: pending.id,
            },
        );
        // A failed phase write may deliver the same observation on completion.
        let mut interrupted = active.clone();
        assert!(synchronization::observe(
            &mut interrupted,
            &id,
            observed.clone()
        )?);
        assert!(interrupted.posts[&id].pending.is_none());
        assert_eq!(restart(&interrupted).posts[&id].renewal_floor(), Some(9));
        let mut invalid = checked.clone();
        invalid
            .posts
            .get_mut(&id)
            .unwrap()
            .synchronization
            .before_ack
            .as_mut()
            .unwrap()
            .signature[0] ^= 1;
        assert!(validate(&invalid).is_err());
        assert!(command(
            &failed,
            Command::SetActive {
                id: id.clone(),
                active: true
            },
            BTreeSet::new(),
            1_800_000_000_000_000,
            [7; 64]
        )
        .is_err());
        let keys = crate::backup::export_library(&failed, false)?;
        assert!(keys.posts[&id].synchronization.before_ack.is_none());
        for state in [&failed, &canceled, &restart(&checked), &restart(&failed)] {
            let retry = publish(state);
            let f = &retry.posts[&id];
            let work = f.pending.as_ref().unwrap();
            let next = preflight(f, work, None)?;
            assert_eq!(next_sequence(next.known.map(|v| v.sequence()), None)?, 10);
            let mut web = crate::application::State::web();
            web.library = retry.clone();
            assert_eq!(web.job(&id, work.id, None)?["sequence"], "10");
            assert!(signed(&retry, &id, work.id, record(f, 2), BTreeMap::new(), vec![]).is_err());
            let view = summary(state, String::new());
            assert!(view.posts[0].synchronization.is_none());
            assert!(view.observed.is_empty());
            assert_eq!(view.records[&id].sequence, 1);
            assert_eq!(view.renewal_floor[&id], 9);
            assert_eq!(state.posts[&id].published_revision, 0);
            let mut reader = feedtorrent_posts::PostManager::new();
            crate::ownership::synchronize(&view, &mut reader, 0, 0)?;
            assert!(!reader.followed(&id));
            let success = sign(state, &id, 10);
            let confirmed = finish(&success, &id, Ok(1));
            assert_eq!(confirmed.posts[&id].published_sequence, Some(10));
        }
    }
    Ok(())
}

#[test]
fn a_newer_sequence_is_retained_when_the_catalog_value_has_not_changed() {
    let (library, id) = fixture();
    let library = finish(&sign(&library, &id, 1), &id, Ok(1));
    let library = apply(
        &library,
        Command::Publish {
            id: id.clone(),
            revision: library.posts[&id].revision,
            password: Password("fixture".into()),
        },
    );
    let post = &library.posts[&id];
    let key = bep46::parse_magnet(&post.magnet).unwrap();
    let signer = Bep44Signer::from_seed(&[7; 32]);
    let remote = SignedRecord::from_record(
        TorrentPointer::sign(&signer, [1; 20], 9, key.salt().to_vec())
            .unwrap()
            .record(),
    );
    let prepared = SignedRecord::from_record(
        TorrentPointer::sign(&signer, [1; 20], 2, key.salt().to_vec())
            .unwrap()
            .record(),
    );
    let pending = post.pending.as_ref().unwrap();
    // An initial read still permits a fresh signature above the observation.
    assert!(preflight(post, pending, Some(&remote)).is_ok());
    assert_eq!(next_sequence(Some(1), Some(remote.sequence)).unwrap(), 10);
    let checked = phase(
        &library,
        &id,
        pending.id,
        "Preparing".into(),
        Some(remote.clone()),
    )
    .unwrap();
    assert!(summary(&checked, String::new()).posts[0]
        .synchronization
        .is_none());
    let candidate = record(post, 10);
    let disputed = record(post, 9);
    let updated = &checked.posts[&id];
    let error = check_prepared(
        updated,
        updated.pending.as_ref().unwrap(),
        Some(&disputed),
        &candidate,
    )
    .unwrap_err();
    let external = error.downcast_ref::<ExternalRevision>().unwrap();
    let mut conflict = finish(
        &checked,
        &id,
        Err(Failure {
            transient: false,
            message: error.to_string(),
        }),
    );
    synchronization::observe(&mut conflict, &id, external.0.clone()).unwrap();
    for state in [&conflict, &restart(&conflict)] {
        assert!(!state.recoveries.contains_key(&id));
        assert!(state.posts[&id].synchronization.target.is_none());
        assert!(!summary(state, String::new()).observed.contains_key(&id));
        assert_eq!(state.posts[&id].renewal_floor(), Some(10));
    }
    let mut reader = feedtorrent_posts::PostManager::new();
    for state in [&checked, &conflict] {
        crate::ownership::synchronize(&summary(state, String::new()), &mut reader, 0, 0).unwrap();
        assert_eq!(reader.latest_record(&id).unwrap().unwrap().sequence, 1);
    }
    assert!(!synchronization::observe(&mut conflict, &id, remote.clone()).unwrap());
    assert!(synchronization::observe(&mut conflict, &id, candidate).unwrap());
    assert_eq!(
        conflict.posts[&id]
            .synchronization
            .target
            .as_ref()
            .unwrap()
            .sequence,
        10
    );
    let canceled = apply(
        &checked,
        Command::CancelPublication {
            id: id.clone(),
            operation: pending.id,
        },
    );
    let failed = finish(
        &checked,
        &id,
        Err(Failure {
            transient: false,
            message: "Incorrect password".into(),
        }),
    );
    for state in [&checked, &restart(&checked), &canceled, &failed] {
        assert_eq!(state.posts[&id].renewal_floor(), Some(9));
        assert_eq!(state.posts[&id].published_sequence, Some(1));
        assert_eq!(summary(state, String::new()).observed[&id].sequence, 9);
    }
    let next = signed(
        &checked,
        &id,
        pending.id,
        record(post, 10),
        BTreeMap::new(),
        vec![],
    )
    .unwrap();
    assert!(next.posts[&id].synchronization.target.is_none());
    assert_eq!(next.posts[&id].renewal_floor(), Some(10));
    assert_eq!(next.posts[&id].published_sequence, Some(1));
    // Once prepared or already signed, the exact observation must survive failure.
    let error = check_prepared(post, pending, Some(&remote), &prepared).unwrap_err();
    assert_eq!(
        error
            .downcast_ref::<ExternalRevision>()
            .unwrap()
            .0
            .verify(&key)
            .unwrap(),
        remote.verify(&key).unwrap()
    );
    let mut pending = pending.clone();
    pending.signed = Some(prepared);
    let error = preflight(post, &pending, Some(&remote)).unwrap_err();
    assert_eq!(
        error.downcast_ref::<ExternalRevision>().unwrap().0.sequence,
        9
    );
    assert_eq!(post.record.as_ref().unwrap().sequence, 1);
}

#[test]
fn superseding_a_legacy_job_cannot_confirm_its_pending_signature() -> Result<()> {
    use crate::backup::archive;
    let (library, id) = fixture();
    let library = finish(&sign(&library, &id, 1), &id, Ok(1));
    let mut library = sign(&library, &id, 2);
    library = save(&library, &id, Draft::new("More edits".into()));
    library.posts.get_mut(&id).unwrap().published_sequence = None;
    let mut library = restart(&library);
    let post = &library.posts[&id];
    assert_eq!(post.published_sequence, None);
    assert_eq!(post.signed_revision, post.published_revision);
    assert_eq!(
        post.pending
            .as_ref()
            .unwrap()
            .signed
            .as_ref()
            .unwrap()
            .sequence,
        2
    );
    observe_newer(&mut library, &id);
    assert!(library.posts[&id].pending.is_none());
    let keys = archive::keys_header(&archive::export_keys(&library)?)?;
    let (backup, _) = archive::decode_header(keys.as_bytes())?;
    let loaded = restart(&library);
    for view in [&loaded, &backup] {
        let mut reader = feedtorrent_posts::PostManager::new();
        crate::ownership::synchronize(&summary(view, String::new()), &mut reader, 0, 0)?;
        assert_ne!(
            reader.latest_record(&id)?.map(|record| record.sequence),
            Some(2)
        );
    }
    assert_eq!(
        (
            loaded.posts[&id].published_sequence,
            backup.posts[&id].published_sequence
        ),
        (None, None)
    );
    Ok(())
}

#[test]
fn an_observation_supersedes_a_pending_update_only_after_verification() -> Result<()> {
    let (library, id) = fixture();
    let library = finish(&sign(&library, &id, 1), &id, Ok(1));
    let library = save(&library, &id, Draft::new("In progress".into()));
    let unsigned = apply(
        &library,
        Command::Publish {
            id: id.clone(),
            revision: library.posts[&id].revision,
            password: Password("fixture".into()),
        },
    );
    for mut lib in [unsigned, sign(&library, &id, 2)] {
        let local = lib.posts[&id].record.clone().unwrap();
        let other = record(&lib.posts[&id], 9);
        let mut bad = other.clone();
        bad.signature[0] ^= 1;
        let op = lib.posts[&id].pending.as_ref().unwrap().id;
        assert!(!synchronization::observe(&mut lib, &id, local)?);
        assert!(synchronization::observe(&mut lib, &id, bad).is_err());
        assert_eq!(lib.posts[&id].pending.as_ref().unwrap().id, op);
        assert!(synchronization::observe(&mut lib, &id, other)?);
        let lib = restart(&lib);
        let f = &lib.posts[&id];
        assert!(!f.active && f.pending.is_none());
        assert_eq!(f.draft, library.posts[&id].draft);
        assert_eq!(f.published_sequence, Some(1));
        assert_eq!(f.synchronization.target.as_ref().unwrap().sequence, 9);
        assert_conflict(&lib, &id);
        assert!(finished(&lib, id.clone(), op, Ok(1), false, 0, 1).is_err());
    }
    Ok(())
}

#[test]
fn author_backup_keeps_the_v4_fields_for_a_post_with_an_unsupported_update() -> Result<()> {
    use crate::backup::archive::AuthorPost;
    use feedtorrent_bep::bep44::BencodedValue;
    let (library, id) = fixture();
    let mut library = finish(&sign(&library, &id, 1), &id, Ok(1));
    let export = |f: &Owned| serde_json::to_value(AuthorPost::export(f, f.draft.clone()));
    let key = bep46::parse_magnet(&library.posts[&id].magnet)?;
    let bad = Bep44Signer::from_seed(&[7; 32]).sign(
        BencodedValue::parse(b"3:bad")?,
        9,
        key.salt().to_vec(),
    )?;
    let target = record(&library.posts[&id], 5);
    assert!(synchronization::observe(&mut library, &id, target)?);
    let v4 = export(&library.posts[&id])?;
    assert!(synchronization::observe(
        &mut library,
        &id,
        SignedRecord::from_record(&bad)
    )?);
    let exported = export(&library.posts[&id])?;
    assert_eq!(
        exported.as_object().unwrap().keys().collect::<Vec<_>>(),
        v4.as_object().unwrap().keys().collect::<Vec<_>>()
    );
    assert_eq!(exported, v4);
    Ok(())
}

#[test]
fn an_interrupted_edit_preserves_the_new_version_just_like_a_reader_update() -> Result<()> {
    let (library, id) = fixture();
    let published = finish(&sign(&library, &id, 1), &id, Ok(1));
    let edited = save(&published, &id, Draft::new("Unpublished edits".into()));
    let post = &edited.posts[&id];
    let key = bep46::parse_magnet(&post.magnet)?;
    let remote = SignedRecord::from_record(
        TorrentPointer::sign(
            &Bep44Signer::from_seed(&[7; 32]),
            [1; 20],
            9,
            key.salt().to_vec(),
        )?
        .record(),
    );
    assert_eq!(remote.value, post.record.as_ref().unwrap().value);
    let mut reader = edited.clone();
    assert!(synchronization::observe(&mut reader, &id, remote.clone())?);
    assert_conflict(&reader, &id);
    let publish = || Command::Publish {
        id: id.clone(),
        revision: post.revision,
        password: Password("fixture".into()),
    };
    let pending = apply(&edited, publish());
    let owner = &pending.posts[&id];
    let job = owner.pending.as_ref().unwrap();
    preflight(owner, job, Some(&remote))?;
    let checked = phase(
        &pending,
        &id,
        job.id,
        "Preparing".into(),
        Some(remote.clone()),
    )?;
    // While this explicit edit is still in flight the first GET sets
    // the floor, so preparation may sign the changed draft at 10.
    let owner = &checked.posts[&id];
    let preparing = owner.pending.as_ref().unwrap();
    let prepared = record(owner, 10);
    for last in [None, Some(&remote)] {
        check_prepared(owner, preparing, last, &prepared)?;
    }
    let failed = finish(
        &checked,
        &id,
        Err(Failure {
            transient: false,
            message: "Incorrect password".into(),
        }),
    );
    let canceled = apply(
        &checked,
        Command::CancelPublication {
            id: id.clone(),
            operation: job.id,
        },
    );
    for state in [&reader, &failed, &canceled, &restart(&checked)] {
        assert_eq!(state.posts[&id].draft, post.draft);
        assert_eq!(state.posts[&id].published_sequence, Some(1));
        assert_conflict(state, &id);
        assert_eq!(
            state.posts[&id]
                .synchronization
                .target
                .as_ref()
                .unwrap()
                .sequence,
            9
        );
        let retry = command(
            state,
            publish(),
            BTreeSet::new(),
            1_800_000_000_000_000,
            [7; 64],
        );
        assert_eq!(
            retry.err().unwrap().to_string(),
            "Synchronize this post before publishing"
        );
    }
    Ok(())
}
