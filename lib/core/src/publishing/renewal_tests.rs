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
    observe_newer(&mut published, &id);
    assert_conflict(&published, &id);
    let reverted = save(&published, &id, a);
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
    post.pending = Some(pending(post, op, true, 1_000));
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
    post.pending = Some(pending(post, op, true, 1_000));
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
