use super::*;
use feedtorrent_bep::bep44::DhtError;
use std::sync::OnceLock;
const PASSWORD: &str = "publication queue test password";
fn key() -> (Vault, [u8; 32]) {
    static KEY: OnceLock<(Vault, [u8; 32])> = OnceLock::new();
    KEY.get_or_init(|| {
        let vault = Vault::create(&Password(PASSWORD.into())).unwrap();
        let seed = *vault.unlock(&Password(PASSWORD.into())).unwrap();
        (vault, seed)
    })
    .clone()
}
fn root() -> PathBuf {
    super::super::tests::root()
}
fn fixture(count: usize) -> (PathBuf, Library, Vec<String>) {
    let dir = root();
    let publishing = dir.clone();
    fs::create_dir_all(publishing.join("published")).unwrap();
    let (vault, _) = key();
    let mut lib = Library {
        vault: Some(vault.clone()),
        ..Library::default()
    };
    let mut ids = vec![];
    for i in 0..count {
        let key = MutableKey::new(
            unhex(&vault.public_key).unwrap().try_into().unwrap(),
            vec![i as u8; 32],
        )
        .unwrap();
        let id = hex(&key.target());
        let mut draft = Draft::new(format!("Post {i}"));
        draft.pages[0].body = format!("snapshot {i}");
        lib.posts.insert(
            id.clone(),
            Owned {
                synchronization: Default::default(),
                id: id.clone(),
                magnet: bep46::format_magnet(&key),
                title: format!("Post {i}"),
                draft,
                revision: 1,
                published_revision: 0,
                published_sequence: None,
                published: None,
                changed_at_us: 0,
                signed_revision: 0,
                pages: BTreeMap::new(),
                record: None,
                history: vec![],
                active: false,
                state: "Draft".into(),
                error: String::new(),
                pending: None,
            },
        );
        ids.push(id);
    }
    persist(&publishing, &lib).unwrap();
    (dir, lib, ids)
}
fn manager(dir: &Path, lib: Library) -> Manager {
    let (tx, _rx) = mpsc::sync_channel(32);
    let (native, _native_rx) = mpsc::sync_channel(32);
    let (views, _) = watch::channel(view(&lib, String::new()));
    Manager {
        instances: open_instances(&lib),
        dir: dir.to_path_buf(),
        lib,
        disabled: None,
        error: String::new(),
        preparation_failure: None,
        tx,
        native,
        views,
        running: BTreeMap::new(),
        unwritten: VecDeque::new(),
        secrets: BTreeMap::new(),
        recovering: BTreeMap::new(),
        recovery_after: String::new(),
        handles: vec![],
        renewals: BTreeMap::new(),
        cleanup: BTreeMap::new(),
        retry_delay: Duration::from_secs(30),
        stopping: false,
        update_waiting: false,
    }
}
#[test]
fn restored_post_rejects_old_commands_at_the_same_revision() {
    let (dir, original, ids) = fixture(2);
    let id = &ids[0];
    let mut m = manager(&dir, original.clone());
    let saved = m.instances.clone();
    let old = &saved[id];
    let get = || Command::GetPost { id: id.clone() };
    let first = m.dispatch(get(), Some(old)).unwrap();
    assert_eq!(first["instance"], *old);
    m.adopt(original.clone());
    assert_eq!(saved, m.instances);

    let mut missing = original.clone();
    missing.posts.remove(id);
    m.adopt(missing);
    m.adopt(original.clone());
    let fresh = m.instances[id].clone();
    assert_ne!(*old, fresh);
    assert_eq!(saved[&ids[1]], m.instances[&ids[1]]);
    assert_eq!(m.dispatch(get(), None).unwrap()["instance"], fresh);
    assert_eq!(
        m.dispatch(get(), Some(&fresh)).unwrap()["revision"],
        first["revision"]
    );
    assert_eq!(
        m.current_view()
            .posts
            .iter()
            .find(|p| &p.id == id)
            .unwrap()
            .instance
            .as_ref(),
        Some(&fresh)
    );

    let revision = original.posts[id].revision;
    for command in [
        get(),
        Command::RemovePost { id: id.clone() },
        Command::SaveDraft {
            id: id.clone(),
            revision,
            draft: Draft::new("Late".into()),
        },
        Command::SetActive {
            id: id.clone(),
            active: false,
        },
        Command::RetryPublication {
            id: id.clone(),
            operation: 1,
        },
        Command::CancelPublication {
            id: id.clone(),
            operation: 1,
        },
        Command::SynchronizePost {
            id: id.clone(),
            revision,
            sequence: "1".into(),
            discard: true,
        },
        Command::Publish {
            id: id.clone(),
            revision,
            password: Password(PASSWORD.into()),
        },
    ] {
        assert!(m
            .dispatch(command, Some(old))
            .unwrap_err()
            .to_string()
            .contains("Post changed"));
    }
    assert_eq!(
        serde_json::to_value(&original).unwrap(),
        serde_json::to_value(&m.lib).unwrap()
    );
    m.dispatch(
        Command::SaveDraft {
            id: id.clone(),
            revision,
            draft: Draft::new("Current".into()),
        },
        Some(&fresh),
    )
    .unwrap();
    assert_eq!(m.instances[id], fresh);
    let mut restarted = manager(&dir, load(&dir).unwrap());
    assert!(restarted.dispatch(get(), Some(&fresh)).is_err());
    assert_eq!(
        restarted.dispatch(get(), None).unwrap()["draft"]["pages"][0]["title"],
        "Current"
    );
    fs::remove_dir_all(dir).unwrap();
}

fn enqueue(m: &mut Manager, id: &str) -> u64 {
    m.command(Command::Publish {
        id: id.into(),
        revision: m.lib.posts[id].revision,
        password: Password(PASSWORD.into()),
    })
    .unwrap()["operation"]
        .as_u64()
        .unwrap()
}
fn running(m: &mut Manager, id: &str, operation: u64) {
    m.running.insert(
        id.into(),
        Running {
            operation,
            cancel: Arc::new(AtomicBool::new(false)),
        },
    );
}
fn record(f: &Owned, sequence: i64, hash: u8) -> SignedRecord {
    let key = bep46::parse_magnet(&f.magnet).unwrap();
    let signer = Bep44Signer::from_seed(&key_seed());
    SignedRecord::from_record(
        TorrentPointer::sign(&signer, [hash; 20], sequence, key.salt().to_vec())
            .unwrap()
            .record(),
    )
}
fn key_seed() -> [u8; 32] {
    key().1
}
fn install_record(f: &mut Owned, sequence: i64) {
    f.record = Some(record(f, sequence, 9));
    f.signed_revision = 1;
    f.published_revision = 1;
    f.state = "Published".into();
}
fn send_command(m: &mut Manager, command: Command) -> serde_json::Value {
    let (tx, rx) = oneshot::channel();
    m.message(Message::Command(command, None, tx, None));
    rx.blocking_recv().unwrap().unwrap()
}

#[test]
fn inspection_preserves_the_publication_error_until_a_successful_write() {
    let (dir, lib, ids) = fixture(1);
    let id = &ids[0];
    let mut m = manager(&dir, lib);
    let mut draft = m.lib.posts[id].draft.clone();
    let data =
        b"d4:infod6:lengthi1e4:name1:x12:piece lengthi16384e6:pieces20:00000000000000000000ee";
    draft.pages[0]
        .entries
        .push(feedtorrent_posts::publishing::Entry::Torrent {
            name: "x.torrent".into(),
            data: data.to_vec(),
            original: None,
        });
    let saved = send_command(
        &mut m,
        Command::SaveDraft {
            id: id.clone(),
            revision: 1,
            draft,
        },
    );
    let infohash = saved["draft"]["pages"][0]["entries"][0]["data"]["infohash"]
        .as_str()
        .unwrap();
    let operation = enqueue(&mut m, id);
    let path = dir.join("author.json");
    fs::rename(&path, path.with_extension("saved")).unwrap();
    fs::create_dir(&path).unwrap();
    m.finished(
        id.clone(),
        operation,
        Err(PublicationFailure {
            external: None,
            transient: false,
            message: "Publication failed".into(),
        }),
    );
    let error = m.error.clone();
    assert!(error.starts_with("Publishing persistence:"), "{error}");
    send_command(&mut m, Command::GetPost { id: id.clone() });
    assert_eq!(m.views.borrow().error, error);
    let view = send_command(
        &mut m,
        Command::InspectEntry {
            id: id.clone(),
            page: 1,
            infohash: infohash.into(),
            sha256: None,
        },
    );
    assert_eq!(view["source"], serde_json::json!(data.to_vec()));
    let reported = m.views.borrow().error.clone();
    let blocked = !m.error.is_empty();
    fs::remove_dir(&path).unwrap();
    fs::rename(path.with_extension("saved"), &path).unwrap();
    send_command(
        &mut m,
        Command::CancelPublication {
            id: id.clone(),
            operation,
        },
    );
    assert!(m.views.borrow().error.is_empty());
    assert!(load(&dir).unwrap().posts[id].pending.is_none());
    fs::remove_dir_all(dir).unwrap();
    assert_eq!(reported, error);
    assert!(blocked);
    m.pump().unwrap();
    assert!(m.unwritten.is_empty());
    assert_eq!(m.lib.posts[id].state, "Canceled");
    assert!(m.running.is_empty());
}

#[test]
fn startup_reports_cleanup_failure_before_returning_the_first_view() {
    let (dir, _, ids) = fixture(1);
    let id = &ids[0];
    let folder = author::files(&dir, id, true);
    fs::write(&folder, b"not a directory").unwrap();
    let (native, _rx) = mpsc::sync_channel(16);
    let (client, thread) =
        start(&dir, native, Duration::from_secs(30), &Default::default()).unwrap();
    let initial = client.view.borrow().clone();
    client.stop();
    thread.join().unwrap();
    assert_eq!(fs::read(&folder).unwrap(), b"not a directory");
    fs::remove_dir_all(&dir).unwrap();
    assert!(initial.error.is_empty());
    assert!(initial
        .cleanup_warnings
        .get(id)
        .is_some_and(|warning| warning.starts_with("Draft cleanup:")));
}
#[test]
fn post_admission_waits_outside_the_queue_and_survives_disconnect() {
    use std::{
        future::Future,
        task::{Context as PollContext, Poll, Waker},
    };
    let (tx, rx) = mpsc::sync_channel(1);
    let client = Client {
        tx,
        native: mpsc::sync_channel(1).0,
        view: watch::channel(View::default()).1,
        storage: Default::default(),
        admission: Default::default(),
    };
    let create = || {
        Box::pin(client.call(Command::CreatePost {
            title: "Draft".into(),
        }))
    };
    let mut cx = PollContext::from_waker(Waker::noop());
    let reader = client.admission.try_lock().unwrap();
    let mut request = create();
    assert!(request.as_mut().poll(&mut cx).is_pending());
    assert!(matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)));
    drop(reader);
    assert!(request.as_mut().poll(&mut cx).is_pending());
    drop(request);
    let accepted = rx.try_recv().unwrap();
    assert!(client.admission.try_lock().is_err());
    drop(accepted);

    client.tx.try_send(Message::Stop).unwrap();
    assert!(matches!(
        create().as_mut().poll(&mut cx),
        Poll::Ready(Err(_))
    ));
    assert!(client.admission.try_lock().is_ok());
}

#[test]
fn cleanup_excludes_author_mutation_until_its_storage_guard_is_released() {
    let (dir, _, ids) = fixture(1);
    let id = ids[0].clone();
    let (native, _rx) = mpsc::sync_channel(16);
    let (client, thread) =
        start(&dir, native, Duration::from_secs(30), &Default::default()).unwrap();
    let storage = client.storage.clone();
    let guard = storage.lock().unwrap();
    let (reply, result) = oneshot::channel();
    let (done, received) = mpsc::channel();
    client
        .tx
        .try_send(Message::Command(
            Command::SaveDraft {
                id: id.clone(),
                revision: 1,
                draft: Draft::new("After cleanup".into()),
            },
            None,
            reply,
            None,
        ))
        .unwrap();
    let waiter = std::thread::spawn(move || {
        done.send(result.blocking_recv().unwrap()).unwrap();
    });
    let pending = received.recv_timeout(Duration::from_millis(100));
    let before = load(&dir).unwrap();
    drop(guard);
    let saved = received.recv_timeout(Duration::from_secs(10)).unwrap();
    waiter.join().unwrap();
    client.stop();
    thread.join().unwrap();
    let after = load(&dir).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    assert!(matches!(pending, Err(mpsc::RecvTimeoutError::Timeout)));
    assert_eq!(before.posts[&id].revision, 1);
    assert!(saved.is_ok(), "{saved:?}");
    assert_eq!(after.posts[&id].revision, 2);
    assert_eq!(after.posts[&id].draft.pages[0].title, "After cleanup");
}
#[test]
fn draft_save_reports_its_own_cleanup_error_and_retries_it() {
    let (dir, lib, ids) = fixture(1);
    let id = &ids[0];
    let mut m = manager(&dir, lib);
    let folder = author::files(&dir, id, true);
    fs::write(&folder, b"not a directory").unwrap();
    let mut draft = m.lib.posts[id].draft.clone();
    draft.pages[0].body = "new text".into();
    send_command(
        &mut m,
        Command::SaveDraft {
            id: id.clone(),
            revision: 1,
            draft: draft.clone(),
        },
    );
    let reported = m.views.borrow().cleanup_warnings[id].clone();
    assert!(m.views.borrow().error.is_empty());
    assert!(m.cleanup.contains_key(id));
    assert_eq!(fs::read(&folder).unwrap(), b"not a directory");
    fs::remove_file(&folder).unwrap();
    assert_eq!(load(&dir).unwrap().posts[id].draft, draft);
    draft.pages[0].body = "later edit".into();
    send_command(
        &mut m,
        Command::SaveDraft {
            id: id.clone(),
            revision: 2,
            draft,
        },
    );
    assert!(m.cleanup.is_empty());
    assert!(m.views.borrow().cleanup_warnings.is_empty());
    assert!(m.views.borrow().error.is_empty());
    fs::remove_dir_all(dir).unwrap();
    assert!(reported.starts_with("Draft cleanup:"), "{reported}");
}

#[test]
fn failed_draft_cleanup_does_not_stall_another_publication() {
    let (dir, lib, ids) = fixture(2);
    let mut m = manager(&dir, lib);
    let folder = author::files(&dir, &ids[0], true);
    fs::write(&folder, b"not a directory").unwrap();
    let mut draft = m.lib.posts[&ids[0]].draft.clone();
    draft.pages[0].body = "save this text".into();
    send_command(
        &mut m,
        Command::SaveDraft {
            id: ids[0].clone(),
            revision: 1,
            draft,
        },
    );
    assert!(m.cleanup.contains_key(&ids[0]));
    let publish = send_command(
        &mut m,
        Command::Publish {
            id: ids[1].clone(),
            revision: 1,
            password: Password(PASSWORD.into()),
        },
    );
    let op = publish["operation"].as_u64().unwrap();
    assert!(m.secrets.contains_key(&op));
    assert_eq!(
        load(&dir).unwrap().posts[&ids[1]]
            .pending
            .as_ref()
            .unwrap()
            .id,
        op
    );
    m.pump().unwrap();
    let started = m.current(&ids[1], op);
    let view = m.current_view();
    let reported = &view.cleanup_warnings[&ids[0]];
    assert_eq!(view.cleanup_warnings.len(), 1);
    assert!(view.error.is_empty());
    assert!(m.cleanup.contains_key(&ids[0]));
    assert_eq!(fs::read(&folder).unwrap(), b"not a directory");
    m.stop();
    for handle in m.handles {
        handle.join().unwrap();
    }
    fs::remove_dir_all(dir).unwrap();
    assert!(started, "queued publication blocked by {reported}");
    assert!(reported.starts_with("Draft cleanup:"), "{reported}");
}

fn two_torrent_catalog(post: &Owned, names: [&str; 2]) -> BuiltCatalog {
    let key = bep46::parse_magnet(&post.magnet).unwrap();
    let mut draft = post.draft.clone();
    for (name, value) in names.into_iter().zip(["x", "y"]) {
        let data = format!("d4:infod6:lengthi1e4:name1:{value}12:piece lengthi16384e6:pieces20:00000000000000000000ee");
        draft.pages[0]
            .entries
            .push(feedtorrent_posts::publishing::Entry::Torrent {
                name: name.into(),
                data: data.into_bytes(),
                original: None,
            });
    }
    draft
        .build(&key, &BTreeMap::new(), 1)
        .unwrap()
        .catalogs
        .remove(0)
}

#[test]
fn backups_still_read_catalogs_stored_under_their_original_names() {
    check_original_names(false);
    check_original_names(true);
}

fn check_original_names(linked: bool) {
    let (dir, mut lib, ids) = fixture(1);
    let post = lib.posts.get_mut(&ids[0]).unwrap();
    let mut catalog = two_torrent_catalog(post, [".pad", ".1.PAD"]);
    if linked {
        catalog.metainfo = feedtorrent_core::metadata::ordinary(&catalog.metainfo).unwrap();
    }
    let desc = LibtorrentBackend::describe_torrent(&catalog.metainfo).unwrap();
    let hash = desc.id.clone();
    post.history.push(hash.clone());
    let root = package_path(&dir, &hash).unwrap();
    fs::create_dir_all(&root).unwrap();
    fs::write(root.with_extension("source"), &catalog.metainfo).unwrap();
    for (input, file) in catalog.files.iter().zip(&desc.files) {
        let path = root.join(&file.name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, &input.data).unwrap();
    }
    let legacy = root.join(&desc.name).join(".pad");
    let disk = root.join(
        desc.files
            .iter()
            .find(|f| f.name.ends_with("/.1.PAD"))
            .unwrap()
            .disk_name(),
    );
    assert!(legacy.is_file() && !disk.exists());
    files::verify(&files::paths(&dir, &hash).unwrap()).unwrap();
    let bytes = fs::read(backup::export(&dir, &lib, true).unwrap()).unwrap();
    let fresh = dir.join("restored");
    fs::create_dir_all(fresh.join("published")).unwrap();
    for target in [&fresh, &dir] {
        backup::import(
            target,
            &Library::default(),
            &bytes,
            &Password(PASSWORD.into()),
        )
        .unwrap();
    }
    assert!(legacy.is_file() && !disk.exists());
    files::verify(&files::paths(&fresh, &hash).unwrap()).unwrap();

    fs::write(&disk, b"wrong new copy").unwrap();
    assert!(backup::export(&dir, &lib, true).is_err());
    fs::remove_file(&disk).unwrap();
    fs::write(&legacy, b"wrong old copy").unwrap();
    assert!(backup::export(&dir, &lib, true).is_err());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn catalog_round_trip_keeps_distinct_torrent_names_when_disk_paths_collide() {
    let (dir, lib, ids) = fixture(1);
    let catalog = two_torrent_catalog(&lib.posts[&ids[0]], ["Foo.torrent", "foo.torrent"]);
    let id = store_package(&dir, &catalog).unwrap();
    let saved = package(&dir, &id).unwrap();
    for file in &catalog.files {
        assert!(saved
            .files
            .contains(&(file.path.clone(), file.data.clone())));
    }
    let pack = files::paths(&dir, &id).unwrap();
    files::verify(&pack).unwrap();
    // A partial download on a case-insensitive volume is not an old layout.
    let alias = pack
        .files
        .iter()
        .find(|(path, _)| path == &["foo.torrent"])
        .unwrap();
    fs::remove_file(&alias.1).unwrap();
    assert_eq!(files::paths(&dir, &id).unwrap().files, pack.files);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn catalog_round_trip_preserves_the_original_long_name_and_payload() {
    let (dir, lib, ids) = fixture(1);
    let post = &lib.posts[&ids[0]];
    let key = bep46::parse_magnet(&post.magnet).unwrap();
    let mut draft = post.draft.clone();
    let name = "x".repeat(255);
    let data =
        b"d4:infod6:lengthi1e4:name1:x12:piece lengthi16384e6:pieces20:00000000000000000000ee"
            .to_vec();
    draft.pages[0]
        .entries
        .push(feedtorrent_posts::publishing::Entry::Torrent {
            name: name.clone(),
            data: data.clone(),
            original: None,
        });
    let built = draft.build(&key, &BTreeMap::new(), 1).unwrap();
    let mut catalog = built.catalogs.into_iter().next().unwrap();
    let id = store_package(&dir, &catalog).unwrap();
    let saved = package(&dir, &id).unwrap();
    assert!(saved.files.contains(&(vec![name], data)));
    files::verify(&files::paths(&dir, &id).unwrap()).unwrap();

    catalog.files[0].path[0].push('!');
    let error = store_package(&dir, &catalog).unwrap_err();
    assert!(error.to_string().contains("Catalog paths or lengths"));
    #[cfg(windows)]
    {
        draft.pages[0].title = format!("{}?", "x".repeat(240));
        let built = draft.build(&key, &BTreeMap::new(), 1).unwrap();
        let error = store_package(&dir, &built.catalogs[0]).unwrap_err();
        assert!(error.to_string().contains("Windows path component"));
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn reactivation_of_error_durably_retries_the_signed_record_without_publishing_the_draft() {
    let (dir, mut lib, ids) = fixture(1);
    let id = &ids[0];
    let f = lib.posts.get_mut(id).unwrap();
    install_record(f, 4);
    f.published_sequence = Some(4);
    f.revision = 2;
    f.draft.pages[0].body = "Unpublished edits must remain private".into();
    f.state = "Error".into();
    f.error = "Catalog restoration failed".into();
    let before = serde_json::to_value(&*f).unwrap();
    persist(&dir, &lib).unwrap();
    let mut m = manager(&dir, load(&dir).unwrap());
    // A renewal timer from the previous success must not delay explicit recovery.
    m.renewals
        .insert(id.clone(), Instant::now() + Duration::from_secs(900));
    m.command(Command::SetActive {
        id: id.clone(),
        active: true,
    })
    .unwrap();
    let f = &m.lib.posts[id];
    let p = f
        .pending
        .as_ref()
        .expect("reactivation must enqueue signed recovery");
    let operation = p.id;
    assert!(f.active);
    assert_eq!(f.state, "Queued");
    assert!(f.error.is_empty());
    assert_eq!(p.revision, 1);
    assert_eq!(serde_json::to_value(&p.signed).unwrap(), before["record"]);
    assert_eq!(serde_json::to_value(&p.pages).unwrap(), before["pages"]);
    assert!(m.secrets.is_empty());
    for active in [true, false] {
        assert!(m
            .command(Command::SetActive {
                id: id.clone(),
                active
            })
            .is_err());
    }
    let mut restored = load(&dir).unwrap();
    recover(&mut restored).unwrap();
    assert_eq!(restored.posts[id].pending.as_ref().unwrap().id, operation);
    m = manager(&dir, restored);
    m.finished(id.clone(), operation + 1, Ok(1));
    assert_eq!(m.lib.posts[id].state, "Publication pending");
    running(&mut m, id, operation);
    m.finished(id.clone(), operation, Ok(1));
    let after = serde_json::to_value(&load(&dir).unwrap().posts[id]).unwrap();
    assert_eq!(after["state"], "Published");
    assert_eq!(after["active"], true);
    assert_eq!(after["error"], "");
    assert!(after["pending"].is_null());
    for field in [
        "record",
        "pages",
        "history",
        "draft",
        "revision",
        "signed_revision",
        "published_revision",
        "published_sequence",
        "published",
        "changed_at_us",
    ] {
        assert_eq!(after[field], before[field], "{field}");
    }
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn reactivation_without_a_signed_record_requires_publish_and_disabling_preserves_error() {
    let (dir, mut lib, ids) = fixture(1);
    let id = &ids[0];
    let f = lib.posts.get_mut(id).unwrap();
    f.state = "Error".into();
    f.error = "Incorrect password".into();
    persist(&dir, &lib).unwrap();
    let mut m = manager(&dir, lib);
    let before = fs::read(dir.join("author.json")).unwrap();
    let error = m
        .command(Command::SetActive {
            id: id.clone(),
            active: true,
        })
        .unwrap_err();
    assert!(error.to_string().contains("Publish the draft"));
    assert_eq!(fs::read(dir.join("author.json")).unwrap(), before);
    assert!(!m.lib.posts[id].active);
    m.command(Command::SetActive {
        id: id.clone(),
        active: false,
    })
    .unwrap();
    assert_eq!(m.lib.posts[id].state, "Error");
    assert_eq!(m.lib.posts[id].error, "Incorrect password");
    assert!(m.lib.posts[id].pending.is_none());
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn reactivation_failed_persistence_keeps_the_error_and_operation_counter() {
    let (dir, mut lib, ids) = fixture(1);
    let id = &ids[0];
    let f = lib.posts.get_mut(id).unwrap();
    install_record(f, 4);
    f.state = "Error".into();
    f.error = "Catalog restoration failed".into();
    persist(&dir, &lib).unwrap();
    let mut m = manager(&dir, lib);
    let before = serde_json::to_vec(&m.lib).unwrap();
    let path = dir.join("author.json");
    let index = fs::read(&path).unwrap();
    let post = dir.join("posts").join(id).join("post.json");
    let post_bytes = fs::read(&post).unwrap();
    fs::rename(&path, path.with_extension("saved")).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(m
        .command(Command::SetActive {
            id: id.clone(),
            active: true
        })
        .is_err());
    assert_eq!(serde_json::to_vec(&m.lib).unwrap(), before);
    assert_eq!(fs::read(path.with_extension("saved")).unwrap(), index);
    assert_eq!(fs::read(&post).unwrap(), post_bytes);
    fs::remove_dir(&path).unwrap();
    fs::rename(path.with_extension("saved"), &path).unwrap();
    author::recover(&dir).unwrap();
    assert_eq!(serde_json::to_vec(&load(&dir).unwrap()).unwrap(), before);
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn snapshots_are_durable_duplicate_guarded_and_secrets_are_not_serialized() {
    let (dir, lib, ids) = fixture(1);
    let mut m = manager(&dir, lib);
    let operation = enqueue(&mut m, &ids[0]);
    let original = m.lib.posts[&ids[0]].pending.as_ref().unwrap().draft.clone();
    let mut draft = original.clone();
    draft.pages[0].body = "later edit".into();
    m.command(Command::SaveDraft {
        id: ids[0].clone(),
        revision: 1,
        draft,
    })
    .unwrap();
    let saved = load(&m.dir).unwrap();
    assert_eq!(
        saved.posts[&ids[0]].pending.as_ref().unwrap().draft,
        original
    );
    assert_eq!(saved.posts[&ids[0]].pending.as_ref().unwrap().id, operation);
    assert!(m
        .command(Command::Publish {
            id: ids[0].clone(),
            revision: 2,
            password: Password(PASSWORD.into())
        })
        .is_err());
    let json = fs::read_to_string(m.dir.join("author.json")).unwrap();
    assert!(!json.contains(PASSWORD));
    assert!(!json.contains("password"));
    assert!(!json.contains("seed"));
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn stale_callbacks_and_commands_cannot_replace_a_new_job() {
    let (dir, lib, ids) = fixture(1);
    let mut m = manager(&dir, lib);
    let id = &ids[0];
    let first = enqueue(&mut m, id);
    running(&mut m, id, first);
    let token = m.running[id].cancel.clone();
    m.command(Command::CancelPublication {
        id: id.clone(),
        operation: first,
    })
    .unwrap();
    assert!(token.load(Ordering::Acquire));
    assert!(!m.secrets.contains_key(&first));
    let second = enqueue(&mut m, id);
    assert!(second > first);
    assert!(m.phase(id, first, "Preparing".into(), None).is_err());
    assert!(m
        .signed(
            id,
            first,
            record(&m.lib.posts[id], 0, 3),
            BTreeMap::new(),
            vec![]
        )
        .is_err());
    m.finished(id.clone(), first, Ok(4));
    assert_eq!(m.lib.posts[id].pending.as_ref().unwrap().id, second);
    assert_eq!(m.lib.posts[id].published_revision, 0);
    assert!(m
        .command(Command::CancelPublication {
            id: id.clone(),
            operation: first
        })
        .is_err());
    assert!(m
        .command(Command::RetryPublication {
            id: id.clone(),
            operation: first
        })
        .is_err());
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn canceled_signed_record_is_retained_and_unsigned_restart_never_revives_it() {
    let (dir, lib, ids) = fixture(1);
    let mut m = manager(&dir, lib);
    let id = &ids[0];
    let op = enqueue(&mut m, id);
    running(&mut m, id, op);
    let signed = record(&m.lib.posts[id], 7, 4);
    m.signed(id, op, signed.clone(), BTreeMap::new(), vec![])
        .unwrap();
    m.command(Command::CancelPublication {
        id: id.clone(),
        operation: op,
    })
    .unwrap();
    assert_eq!(
        m.lib.posts[id].record.as_ref().unwrap().signature,
        signed.signature
    );
    assert_eq!(m.lib.posts[id].published_revision, 0);
    m.finished(id.clone(), op, Ok(3));
    assert_eq!(m.lib.posts[id].state, "Canceled");
    enqueue(&mut m, id);
    let mut reloaded = load(&m.dir).unwrap();
    recover(&mut reloaded).unwrap();
    assert!(reloaded.posts[id].pending.is_none());
    assert!(!reloaded.posts[id].active);
    assert_eq!(reloaded.posts[id].record.as_ref().unwrap().sequence, 7);
    assert_eq!(reloaded.posts[id].state, "Canceled");
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn old_record_is_not_a_signed_retry_for_a_new_snapshot() {
    let (dir, mut lib, ids) = fixture(1);
    let id = &ids[0];
    install_record(lib.posts.get_mut(id).unwrap(), 4);
    lib.posts.get_mut(id).unwrap().revision = 2;
    let mut m = manager(&dir, lib);
    let op = enqueue(&mut m, id);
    running(&mut m, id, op);
    m.finished(
        id.clone(),
        op,
        Err(PublicationFailure::from(anyhow::Error::new(
            native::Failure::Dht(DhtError::Timeout, None),
        ))),
    );
    let f = &m.lib.posts[id];
    assert!(f.pending.as_ref().unwrap().signed.is_none());
    assert_eq!(f.record.as_ref().unwrap().sequence, 4);
    assert_eq!(f.pending.as_ref().unwrap().revision, 2);
    assert_eq!(f.pending.as_ref().unwrap().phase, "Retrying");
    m.command(Command::RetryPublication {
        id: id.clone(),
        operation: op,
    })
    .unwrap();
    assert_eq!(m.lib.posts[id].pending.as_ref().unwrap().retry_at, None);
    assert_eq!(m.lib.posts[id].pending.as_ref().unwrap().id, op);
    let mut recovered = load(&m.dir).unwrap();
    recover(&mut recovered).unwrap();
    assert!(!recovered.posts[id].active);
    assert!(recovered.posts[id].pending.is_none());
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn legacy_profile_migrates_signatures_managed_sources_and_interrupted_edits() {
    use feedtorrent_posts::publishing::{Entry, SourceFile};
    let (parent, template, ids) = fixture(3);
    for version in [1, 2] {
        let home = parent.join(format!("legacy-{version}"));
        let dir = home.join("user");
        let assets = dir.join("publishing-assets");
        fs::create_dir_all(&assets).unwrap();
        let image = assets.join("old-image");
        fs::write(&image, b"example").unwrap();
        let mut lib = template.clone();
        lib.version = 1;
        let post = lib.posts.get_mut(&ids[0]).unwrap();
        install_record(post, 10);
        post.draft.pages[0].entries.push(Entry::Files {
            name: "test.txt".into(),
            files: vec![SourceFile {
                path: vec!["test.txt".into()],
                source: image.to_str().unwrap().into(),
                length: 7,
                modified: crate::creation::stamp(&image).unwrap(),
            }],
            linked: false,
            copy: false,
        });
        post.synchronization = serde_json::from_value(serde_json::json!({
            "baseline": post.draft.fingerprint(),
        }))
        .unwrap();
        let pending = lib.posts.get_mut(&ids[1]).unwrap();
        install_record(pending, 17);
        pending.revision = 2;
        pending.active = true;
        pending.state = "Publication pending".into();
        pending.draft.pages[0].body = "Unsent edit".into();
        let signed = pending.record.clone().unwrap();
        if version == 2 {
            recover(&mut lib).unwrap();
        }
        let interrupted = lib.posts.get_mut(&ids[2]).unwrap();
        interrupted.state = "Preparing".into();
        interrupted.active = true;
        let mut old = serde_json::to_value(&lib).unwrap();
        if version == 2 {
            old["posts"][&ids[1]]["pending"]
                .as_object_mut()
                .unwrap()
                .remove("snapshot");
        }
        let original = serde_json::to_vec(&old).unwrap();
        platform_fs::atomic_write(&dir.join("publishing.json"), &original).unwrap();
        let args = crate::Args::parse_from([
            "feedtorrent",
            "--isolated",
            "--data-dir",
            dir.to_str().unwrap(),
        ]);
        for _ in 0..2 {
            crate::migration::open(&dir, &args, &home).unwrap();
            let restored = author::load(&dir).unwrap();
            let clean = &restored.posts[&ids[0]];
            assert_eq!(
                serde_json::to_value(&clean.synchronization).unwrap()["baseline"],
                clean.draft.fingerprint()
            );
            let Entry::Files { files, copy, .. } = &clean.draft.pages[0].entries[0] else {
                panic!()
            };
            assert!(copy);
            assert!(files[0].source.starts_with("files/"));
            let managed = author::files(&dir, &ids[0], true).join(&files[0].modified);
            assert_eq!(fs::read(managed).unwrap(), b"example");
            assert_eq!(fs::read(&image).unwrap(), b"example");
            let active = &restored.posts[&ids[1]];
            let job = active.pending.as_ref().unwrap();
            assert_eq!(job.signed.as_ref().unwrap().signature, signed.signature);
            assert_eq!(job.revision, 1);
            assert_eq!(active.draft.pages[0].body, "Unsent edit");
            assert_eq!(active.revision, 2);
            assert_eq!(restored.posts[&ids[2]].state, "Canceled");
            assert_eq!(
                fs::read(dir.join("previous/publishing.json")).unwrap(),
                original
            );
        }
    }
    fs::remove_dir_all(parent).unwrap();
}

#[test]
fn migration_resumes_only_the_matching_signed_revision() {
    let (dir, mut lib, ids) = fixture(2);
    lib.version = 1;
    for id in &ids {
        install_record(lib.posts.get_mut(id).unwrap(), 4);
        let f = lib.posts.get_mut(id).unwrap();
        f.revision = 3;
        f.active = true;
    }
    lib.posts.get_mut(&ids[0]).unwrap().state = "Publication pending".into();
    lib.posts.get_mut(&ids[1]).unwrap().state = "Preparing".into();
    assert!(recover(&mut lib).unwrap());
    assert_eq!(lib.version, 2);
    assert_eq!(lib.posts[&ids[0]].pending.as_ref().unwrap().revision, 1);
    assert_eq!(
        lib.posts[&ids[0]]
            .pending
            .as_ref()
            .unwrap()
            .signed
            .as_ref()
            .unwrap()
            .sequence,
        4
    );
    assert!(lib.posts[&ids[1]].pending.is_none());
    assert_eq!(lib.posts[&ids[1]].state, "Canceled");
    validate(&lib).unwrap();
    persist(&dir, &lib).unwrap();
    let mut again = load(&dir).unwrap();
    let next = again.next_operation;
    recover(&mut again).unwrap();
    assert_eq!(again.next_operation, next);
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn signed_recovery_and_failed_phase_commit_preserve_public_state() {
    let (dir, lib, ids) = fixture(1);
    let mut m = manager(&dir, lib);
    let id = &ids[0];
    let op = enqueue(&mut m, id);
    running(&mut m, id, op);
    let signed = record(&m.lib.posts[id], 2, 3);
    m.signed(id, op, signed.clone(), BTreeMap::new(), vec![])
        .unwrap();
    let original = fs::read(m.dir.join("author.json")).unwrap();
    let path = m.dir.join("author.json");
    fs::rename(&path, path.with_extension("saved")).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(m.phase(id, op, "Publishing".into(), None).is_err());
    assert_eq!(fs::read(path.with_extension("saved")).unwrap(), original);
    fs::remove_dir(&path).unwrap();
    fs::rename(path.with_extension("saved"), &path).unwrap();
    let mut again = load(&m.dir).unwrap();
    recover(&mut again).unwrap();
    assert_eq!(
        again.posts[id]
            .pending
            .as_ref()
            .unwrap()
            .signed
            .as_ref()
            .unwrap()
            .signature,
        signed.signature
    );
    assert_eq!(again.posts[id].pending.as_ref().unwrap().id, op);
    assert_eq!(again.posts[id].pending.as_ref().unwrap().phase, "Queued");
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn cancel_interrupts_a_native_call_before_the_reply() {
    let (native, rx) = mpsc::sync_channel(1);
    let (done, result) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        let cancel = Arc::new(AtomicBool::new(false));
        let error = super::call(&native, Native::Ready(vec![]), cancel)
            .err()
            .unwrap();
        done.send(error.to_string()).unwrap();
    });
    let held = rx.recv_timeout(Duration::from_secs(2)).unwrap();
    held.cancel.store(true, Ordering::Release);
    assert_eq!(
        result.recv_timeout(Duration::from_secs(2)).unwrap(),
        "Publication canceled"
    );
    worker.join().unwrap();
}
#[tokio::test]
async fn fifo_queue_limits_workers_and_cancel_frees_a_slot_without_waiting_for_network() {
    let (dir, _, ids) = fixture(4);
    let (native, rx) = mpsc::sync_channel::<NativeTask>(16);
    let (client, thread) =
        start(&dir, native, Duration::from_secs(30), &Default::default()).unwrap();
    let mut ops = vec![];
    for id in &ids {
        ops.push(
            client
                .call(Command::Publish {
                    id: id.clone(),
                    revision: 1,
                    password: Password(PASSWORD.into()),
                })
                .await
                .unwrap()["operation"]
                .as_u64()
                .unwrap(),
        );
    }
    super::super::tests::until(&client, |v| {
        v.posts.iter().filter(|f| f.phase == "Checking DHT").count() == 2
    })
    .await;
    let first = rx.recv_timeout(Duration::from_secs(2)).unwrap();
    let second = rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(rx.try_recv().is_err());
    let target = |t: &NativeTask| match &t.command {
        Native::Lookup(k) => hex(&k.target()),
        _ => panic!("Unexpected command"),
    };
    assert_eq!(
        BTreeSet::from([target(&first), target(&second)]),
        BTreeSet::from([ids[0].clone(), ids[1].clone()])
    );
    client
        .call(Command::CancelPublication {
            id: ids[0].clone(),
            operation: ops[0],
        })
        .await
        .unwrap();
    let (canceled, active) = if target(&first) == ids[0] {
        (first, second)
    } else {
        (second, first)
    };
    assert!(canceled.cancel.load(Ordering::Acquire));
    assert!(!active.cancel.load(Ordering::Acquire));
    // Keep both replies pending while the next job persists its phase.
    super::super::tests::until(&client, |v| {
        v.posts
            .iter()
            .any(|f| f.id == ids[2] && f.phase == "Checking DHT")
    })
    .await;
    let third = rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(target(&third), ids[2]);
    assert!(canceled.reply.send(Ok(NativeReply::Record(None))).is_err());
    assert!(!active.cancel.load(Ordering::Acquire));
    assert!(rx.try_recv().is_err());
    client.stop();
    thread.join().unwrap();
    let mut saved = load(&dir).unwrap();
    recover(&mut saved).unwrap();
    assert!(saved.posts.values().all(|f| f.pending.is_none()));
    assert_eq!(saved.posts[&ids[3]].draft.pages[0].body, "snapshot 3");
    fs::remove_dir_all(dir).unwrap();
}
#[tokio::test]
async fn a_stale_second_lookup_cannot_overrule_a_newer_known_catalog() {
    let (dir, mut lib, ids) = fixture(1);
    let id = &ids[0];
    install_record(lib.posts.get_mut(id).unwrap(), 1);
    lib.posts.get_mut(id).unwrap().published_sequence = Some(1);
    let mut responses = [record(&lib.posts[id], 9, 9), record(&lib.posts[id], 5, 4)].into_iter();
    lib.posts.get_mut(id).unwrap().revision = 2;
    persist(&dir, &lib).unwrap();
    let (native, rx) = mpsc::sync_channel::<NativeTask>(16);
    let records = Arc::new(Mutex::new(vec![]));
    let observed = records.clone();
    let folder = dir.clone();
    let peer = std::thread::spawn(move || {
        let mut lookups = 0;
        for task in rx {
            let result = match task.command {
                Native::RecoverCatalog { .. } => {
                    panic!("Unexpected recovery in publication fixture")
                }
                Native::Lookup(_) => {
                    lookups += 1;
                    Ok(NativeReply::Record(Some(responses.next().unwrap())))
                }
                Native::Location(hash) => {
                    Ok(NativeReply::Location(folder.join("payload").join(hash)))
                }
                Native::Link { .. }
                | Native::Reserve { .. }
                | Native::Seed(_)
                | Native::Ready(_) => Ok(NativeReply::Ready),
                Native::Put(record) => {
                    observed.lock().unwrap().push(record);
                    Ok(NativeReply::Stored(1))
                }
            };
            let _ = task.reply.send(result);
        }
        assert_eq!(lookups, 2);
    });
    let (client, thread) =
        start(&dir, native, Duration::from_millis(10), &Default::default()).unwrap();
    client
        .call(Command::Publish {
            id: id.clone(),
            revision: 2,
            password: Password(PASSWORD.into()),
        })
        .await
        .unwrap();
    super::super::tests::until(&client, |v| v.posts[0].operation.is_none()).await;
    client.stop();
    thread.join().unwrap();
    drop(client);
    peer.join().unwrap();
    let records = records.lock().unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].sequence(), 10);
    assert_eq!(load(&dir).unwrap().posts[id].published_sequence, Some(10));
    fs::remove_dir_all(dir).unwrap();
}
#[tokio::test]
async fn unsigned_timeout_retries_the_snapshot_and_signs_above_canceled_sequence() {
    let (dir, mut lib, ids) = fixture(1);
    let id = &ids[0];
    install_record(lib.posts.get_mut(id).unwrap(), 7);
    lib.posts.get_mut(id).unwrap().revision = 2;
    persist(&dir, &lib).unwrap();
    let (native, rx) = mpsc::sync_channel::<NativeTask>(16);
    let records = Arc::new(Mutex::new(vec![]));
    let observed = records.clone();
    let folder = dir.clone();
    let peer = std::thread::spawn(move || {
        let mut lookups = 0;
        for task in rx {
            let result = match task.command {
                Native::RecoverCatalog { .. } => {
                    panic!("Unexpected recovery in publication fixture")
                }
                Native::Lookup(_) => {
                    lookups += 1;
                    if lookups == 1 {
                        Err(native::Failure::Dht(DhtError::Timeout, None))
                    } else {
                        Ok(NativeReply::Record(None))
                    }
                }
                Native::Location(hash) => {
                    Ok(NativeReply::Location(folder.join("payload").join(hash)))
                }
                Native::Link { .. }
                | Native::Reserve { .. }
                | Native::Seed(_)
                | Native::Ready(_) => Ok(NativeReply::Ready),
                Native::Put(record) => {
                    observed.lock().unwrap().push(record);
                    Ok(NativeReply::Stored(1))
                }
            };
            let _ = task.reply.send(result);
        }
        assert_eq!(lookups, 3);
    });
    let (client, thread) =
        start(&dir, native, Duration::from_millis(10), &Default::default()).unwrap();
    client
        .call(Command::Publish {
            id: id.clone(),
            revision: 2,
            password: Password(PASSWORD.into()),
        })
        .await
        .unwrap();
    let mut later = lib.posts[id].draft.clone();
    later.pages[0].body = "later draft".into();
    client
        .call(Command::SaveDraft {
            id: id.clone(),
            revision: 2,
            draft: later,
        })
        .await
        .unwrap();
    super::super::tests::until(&client, |v| v.posts[0].state == "Published").await;
    let f = client.view.borrow().posts[0].clone();
    assert_eq!(f.published_revision, 2);
    assert_eq!(f.revision, 3);
    client.stop();
    thread.join().unwrap();
    drop(client);
    peer.join().unwrap();
    let records = records.lock().unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].sequence(), 8);
    let saved = load(&dir).unwrap();
    let hash = saved.posts[id].pages[&saved.posts[id].draft.root]
        .hash
        .clone();
    let package = package(&dir, &hash).unwrap();
    assert!(package.files.iter().any(|(_, b)| b == b"snapshot 0"));
    assert!(!package.files.iter().any(|(_, b)| b == b"later draft"));
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn permanent_failure_does_not_resume_the_previous_record() {
    let (dir, mut lib, ids) = fixture(1);
    let id = &ids[0];
    install_record(lib.posts.get_mut(id).unwrap(), 4);
    let mut m = manager(&dir, lib);
    let op = enqueue(&mut m, id);
    running(&mut m, id, op);
    m.finished(
        id.clone(),
        op,
        Err(PublicationFailure {
            external: None,
            message: "Incorrect password".into(),
            transient: false,
        }),
    );
    assert_eq!(m.lib.posts[id].state, "Error");
    assert!(!m.lib.posts[id].active);
    assert!(m.lib.posts[id].pending.is_none());
    assert!(!m.secrets.contains_key(&op));
    assert_eq!(m.lib.posts[id].record.as_ref().unwrap().sequence, 4);
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn cancellation_during_lookup_checking_and_put_ignores_late_native_results() {
    for stage in ["lookup", "checking", "put"] {
        let (dir, _, ids) = fixture(1);
        let (native, rx) = mpsc::sync_channel::<NativeTask>(16);
        let (observed, held) = mpsc::channel();
        let folder = dir.clone();
        let peer = std::thread::spawn(move || {
            let mut interrupted = false;
            for task in rx {
                let target = matches!(
                    (&task.command, stage),
                    (Native::Lookup(_), "lookup")
                        | (Native::Seed(_), "checking")
                        | (Native::Put(_), "put")
                );
                if target && !interrupted {
                    interrupted = true;
                    observed.send(task).unwrap();
                    continue;
                }
                let result = match task.command {
                    Native::RecoverCatalog { .. } => {
                        panic!("Unexpected recovery in publication fixture")
                    }
                    Native::Lookup(_) => NativeReply::Record(None),
                    Native::Location(hash) => {
                        NativeReply::Location(folder.join("payload").join(hash))
                    }
                    Native::Link { .. }
                    | Native::Reserve { .. }
                    | Native::Seed(_)
                    | Native::Ready(_) => NativeReply::Ready,
                    Native::Put(_) => NativeReply::Stored(1),
                };
                let _ = task.reply.send(Ok(result));
            }
        });
        let (client, thread) =
            start(&dir, native, Duration::from_secs(30), &Default::default()).unwrap();
        let id = &ids[0];
        let op = client
            .call(Command::Publish {
                id: id.clone(),
                revision: 1,
                password: Password(PASSWORD.into()),
            })
            .await
            .unwrap()["operation"]
            .as_u64()
            .unwrap();
        let late = held.recv_timeout(Duration::from_secs(10)).unwrap();
        client
            .call(Command::CancelPublication {
                id: id.clone(),
                operation: op,
            })
            .await
            .unwrap();
        assert!(late.cancel.load(Ordering::Acquire));
        assert_eq!(client.view.borrow().posts[0].published_revision, 0);
        let saved = load(&dir).unwrap();
        assert_eq!(saved.posts[id].record.is_some(), stage == "put");
        let result = match late.command {
            Native::Lookup(_) => NativeReply::Record(None),
            Native::Link { .. } | Native::Reserve { .. } | Native::Seed(_) => NativeReply::Ready,
            Native::Put(_) => NativeReply::Stored(3),
            _ => panic!("Unexpected held command"),
        };
        let _ = late.reply.send(Ok(result));
        let next = client
            .call(Command::Publish {
                id: id.clone(),
                revision: 1,
                password: Password(PASSWORD.into()),
            })
            .await
            .unwrap()["operation"]
            .as_u64()
            .unwrap();
        assert!(next > op);
        super::super::tests::until(&client, |v| v.posts[0].state == "Published").await;
        let expected = if stage == "put" { "1" } else { "0" };
        assert_eq!(
            client.view.borrow().posts[0].sequence.as_deref(),
            Some(expected)
        );
        assert_eq!(client.view.borrow().posts[0].published_revision, 1);
        client.stop();
        thread.join().unwrap();
        drop(client);
        peer.join().unwrap();
        fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn removing_post_cancels_jobs_and_fences_late_callbacks_without_touching_other_data() {
    let (dir, lib, ids) = fixture(2);
    let mut m = manager(&dir, lib);
    let id = &ids[0];
    let other = serde_json::to_vec(&m.lib.posts[&ids[1]]).unwrap();
    let vault = serde_json::to_vec(&m.lib.vault).unwrap();
    let op = enqueue(&mut m, id);
    running(&mut m, id, op);
    let cancel = m.running[id].cancel.clone();
    let credentials = m.secrets[&op].clone();
    let signed = record(&m.lib.posts[id], 3, 9);
    m.renewals.insert(id.clone(), Instant::now());
    let package = m.dir.join("published/keep.json");
    fs::write(&package, b"existing catalog").unwrap();
    m.command(Command::RemovePost { id: id.clone() }).unwrap();
    assert!(cancel.load(Ordering::Acquire));
    assert!(credentials.lock().unwrap().is_none());
    assert!(!m.secrets.contains_key(&op));
    assert!(!m.renewals.contains_key(id));
    assert!(!load(&m.dir).unwrap().posts.contains_key(id));
    assert_eq!(serde_json::to_vec(&m.lib.posts[&ids[1]]).unwrap(), other);
    assert_eq!(serde_json::to_vec(&m.lib.vault).unwrap(), vault);
    assert_eq!(fs::read(package).unwrap(), b"existing catalog");
    assert!(m.phase(id, op, "Publishing".into(), None).is_err());
    assert!(m.signed(id, op, signed, BTreeMap::new(), vec![]).is_err());
    m.finished(id.clone(), op, Ok(2));
    assert!(m
        .command(Command::SaveDraft {
            id: id.clone(),
            revision: 1,
            draft: Draft::new("late".into())
        })
        .is_err());
    assert!(m.command(Command::RemovePost { id: id.clone() }).is_err());
    m.pump().unwrap();
    assert!(!m.lib.posts.contains_key(id));
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn failed_removal_preserves_persistent_draft_and_live_credentials() {
    let (dir, lib, ids) = fixture(1);
    let mut m = manager(&dir, lib);
    let id = &ids[0];
    let op = enqueue(&mut m, id);
    running(&mut m, id, op);
    let cancel = m.running[id].cancel.clone();
    let path = m.dir.join("author.json");
    let before = fs::read(&path).unwrap();
    fs::rename(&path, path.with_extension("saved")).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(m.command(Command::RemovePost { id: id.clone() }).is_err());
    assert!(!cancel.load(Ordering::Acquire));
    assert!(m.secrets[&op].lock().unwrap().is_some());
    assert_eq!(m.lib.posts[id].pending.as_ref().unwrap().id, op);
    assert_eq!(fs::read(path.with_extension("saved")).unwrap(), before);
    fs::remove_dir(&path).unwrap();
    fs::rename(path.with_extension("saved"), &path).unwrap();
    assert!(load(&m.dir).unwrap().posts.contains_key(id));
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn removed_posts_are_absent_from_new_backups_and_old_backups_restore_explicitly() {
    let (dir, lib, ids) = fixture(3);
    let mut m = manager(&dir, lib);
    install_record(m.lib.posts.get_mut(&ids[1]).unwrap(), 5);
    m.lib.posts.get_mut(&ids[2]).unwrap().state = "Error".into();
    let backup = backup::export(&m.dir, &m.lib, false).unwrap();
    for id in &ids {
        m.command(Command::RemovePost { id: id.clone() }).unwrap();
    }
    let mut saved = load(&m.dir).unwrap();
    recover(&mut saved).unwrap();
    assert!(saved.posts.is_empty());
    assert!(saved.vault.is_some());
    let fresh = backup::export(&m.dir, &saved, false).unwrap();
    let fresh = backup::import(
        &m.dir,
        &Library::default(),
        &fs::read(fresh).unwrap(),
        &Password(PASSWORD.into()),
    )
    .unwrap();
    assert!(fresh.posts.is_empty());
    let restored = backup::import(
        &m.dir,
        &saved,
        &fs::read(backup).unwrap(),
        &Password(PASSWORD.into()),
    )
    .unwrap();
    assert_eq!(restored.posts.len(), 3);
    assert!(restored
        .posts
        .values()
        .all(|f| !f.active && f.pending.is_none()));
    assert_eq!(
        restored.vault.unwrap().public_key,
        saved.vault.unwrap().public_key
    );
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn readers_keep_confirmed_dates_through_signed_retries_cancellation_and_backups() {
    let (dir, lib, ids) = fixture(1);
    let mut m = manager(&dir, lib);
    let id = &ids[0];
    let operation = enqueue(&mut m, id);
    let prepared = m.lib.posts[id]
        .pending
        .as_ref()
        .unwrap()
        .prepared_at
        .unwrap();
    let key = bep46::parse_magnet(&m.lib.posts[id].magnet).unwrap();
    let first = m.lib.posts[id]
        .draft
        .build(&key, &BTreeMap::new(), prepared)
        .unwrap();
    let pages = |built: &feedtorrent_posts::publishing::Publication| {
        built
            .pages
            .iter()
            .map(|(&id, p)| {
                (
                    id,
                    PageRef {
                        fingerprint: p.fingerprint.clone(),
                        hash: hex(&Feed::from_metainfo(&p.metainfo).unwrap().infohash()),
                    },
                )
            })
            .collect::<BTreeMap<_, _>>()
    };
    let sign = |root, seq| {
        SignedRecord::from_record(
            TorrentPointer::sign(
                &Bep44Signer::from_seed(&key_seed()),
                root,
                seq,
                key.salt().to_vec(),
            )
            .unwrap()
            .record(),
        )
    };
    for c in &first.catalogs {
        store_package(&m.dir, c).unwrap();
    }
    running(&mut m, id, operation);
    m.signed(
        id,
        operation,
        sign(first.root, 0),
        pages(&first),
        vec![hex(&first.root)],
    )
    .unwrap();
    let get = |m: &mut Manager| m.command(Command::GetPost { id: id.clone() }).unwrap();
    assert_eq!(get(&mut m)["published_dates"], serde_json::json!({}));
    m.finished(id.clone(), operation, Ok(1));
    let dates = get(&mut m)["published_dates"].clone();
    assert_eq!(dates["1"]["created_at"], prepared);
    assert_eq!(dates["1"]["updated_at"], prepared);
    assert_eq!(get(&mut m)["draft_differs"], false);
    let original = m.lib.posts[id].draft.clone();
    let mut draft = original.clone();
    draft.pages[0].body = "second published snapshot".into();
    m.command(Command::SaveDraft {
        id: id.clone(),
        revision: 1,
        draft: draft.clone(),
    })
    .unwrap();
    let second_operation = enqueue(&mut m, id);
    let second_clock = m.lib.posts[id].pending.as_ref().unwrap().prepared_at;
    let second = draft.build(&key, &first.pages, prepared + 100).unwrap();
    for c in &second.catalogs {
        store_package(&m.dir, c).unwrap();
    }
    running(&mut m, id, second_operation);
    m.signed(
        id,
        second_operation,
        sign(second.root, 1),
        pages(&second),
        vec![hex(&second.root)],
    )
    .unwrap();
    assert_eq!(get(&mut m)["published_dates"], dates);
    assert_eq!(get(&mut m)["draft_differs"], true);
    m.finished(
        id.clone(),
        second_operation,
        Err(PublicationFailure {
            external: None,
            message: "temporary DHT failure".into(),
            transient: true,
        }),
    );
    assert_eq!(
        m.lib.posts[id].pending.as_ref().unwrap().prepared_at,
        second_clock
    );
    let loaded = load(&m.dir).unwrap();
    assert_eq!(
        reader_post(&m.dir, &loaded.posts[id])["published_dates"],
        dates
    );
    m.command(Command::CancelPublication {
        id: id.clone(),
        operation: second_operation,
    })
    .unwrap();
    assert_eq!(get(&mut m)["published_dates"], dates);
    // Returning to identical content removes the annotation, even at a newer draft revision.
    m.command(Command::SaveDraft {
        id: id.clone(),
        revision: 2,
        draft: original,
    })
    .unwrap();
    assert_eq!(get(&mut m)["draft_differs"], false);
    let before = package(&m.dir, &hex(&first.root)).unwrap().metainfo;
    for full in [false, true] {
        let archive = backup::export(&m.dir, &m.lib, full).unwrap();
        let restored_dir = dir.join(if full { "full" } else { "minimal" });
        fs::create_dir_all(restored_dir.join("published")).unwrap();
        let restored = backup::import(
            &restored_dir,
            &Library::default(),
            &fs::read(archive).unwrap(),
            &Password(PASSWORD.into()),
        )
        .unwrap();
        let mut reader = feedtorrent_posts::PostManager::new();
        feedtorrent_core::ownership::synchronize(
            &view(&restored, String::new()),
            &mut reader,
            0,
            0,
        )
        .unwrap();
        assert_eq!(restored.posts[id].published_sequence, Some(0));
        assert_eq!(restored.posts[id].record.as_ref().unwrap().sequence, 1);
        assert!(reader.latest_record(id).unwrap().is_none());
        if full {
            assert_eq!(
                reader_post(&restored_dir, &restored.posts[id])["published_dates"],
                dates
            );
            assert_eq!(
                package(&restored_dir, &hex(&first.root)).unwrap().metainfo,
                before
            );
        } else {
            assert!(restored.posts[id].published.is_none());
            assert!(feedtorrent_core::publishing::confirmed(&restored.posts[id]).is_none());
        }
    }
    // Acknowledging the signed version advances only the published dates.
    m.command(Command::SaveDraft {
        id: id.clone(),
        revision: 3,
        draft,
    })
    .unwrap();
    let op = enqueue(&mut m, id);
    running(&mut m, id, op);
    m.signed(id, op, sign(second.root, 1), pages(&second), vec![])
        .unwrap();
    m.finished(id.clone(), op, Ok(2));
    let now = get(&mut m);
    assert_eq!(now["published_dates"]["1"]["created_at"], prepared);
    assert_eq!(now["published_dates"]["1"]["updated_at"], prepared + 100);
    assert_eq!(now["draft_differs"], false);
    fs::remove_dir_all(dir).unwrap();
}

#[path = "version_tests.rs"]
mod version_tests;

#[test]
fn preparation_waits_for_storage_and_rechecks_the_current_queue() {
    for cancel in [false, true] {
        let (dir, lib, ids) = fixture(1);
        let id = &ids[0];
        let mut m = manager(&dir, lib);
        let operation = enqueue(&mut m, id);
        let obstacle = dir.join(".author-transaction");
        fs::write(&obstacle, b"unavailable").unwrap();
        m.pump().unwrap();
        assert!(m.current_view().error.starts_with("Publishing queue:"));
        assert!(m.handles.is_empty());
        fs::remove_file(obstacle).unwrap();
        let saved = load(&dir).unwrap();
        let pending = saved.posts[id].pending.as_ref().unwrap();
        assert_eq!(pending.id, operation);
        assert_eq!(pending.phase, "Queued");

        // A read and an early actor tick must not bypass the delay.
        send_command(&mut m, Command::GetPost { id: id.clone() });
        m.pump().unwrap();
        assert!(m.handles.is_empty());
        assert!(!m.current_view().error.is_empty());
        m.preparation_failure.as_mut().unwrap().retry_at = Instant::now();
        if cancel {
            send_command(
                &mut m,
                Command::CancelPublication {
                    id: id.clone(),
                    operation,
                },
            );
        }
        m.pump().unwrap();
        m.pump().unwrap();
        assert!(m.current_view().error.is_empty());
        let saved = load(&dir).unwrap();
        if cancel {
            assert!(m.running.is_empty() && m.handles.is_empty());
            assert!(saved.posts[id].pending.is_none());
        } else {
            assert_eq!(m.running[id].operation, operation);
            assert_eq!(m.handles.len(), 1);
            let pending = saved.posts[id].pending.as_ref().unwrap();
            assert_eq!(pending.id, operation);
            assert_eq!(pending.phase, "Preparing");
        }
        m.stop();
        for handle in m.handles {
            handle.join().unwrap();
        }
        fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn failed_renewal_preparation_respects_the_update_pause() {
    let (dir, mut lib, ids) = fixture(1);
    let id = &ids[0];
    let post = lib.posts.get_mut(id).unwrap();
    install_record(post, 1);
    post.active = true;
    persist(&dir, &lib).unwrap();
    let mut m = manager(&dir, lib);
    m.retry_delay = Duration::ZERO;
    let operation = m.lib.next_operation;
    let obstacle = dir.join(".author-transaction");
    fs::write(&obstacle, b"unavailable").unwrap();
    m.pump().unwrap();
    assert!(m.current_view().error.starts_with("Publishing queue:"));
    assert_eq!(m.lib.next_operation, operation);
    fs::remove_file(obstacle).unwrap();
    m.update_waiting = true;
    m.pump().unwrap();
    assert!(m.handles.is_empty());
    assert!(load(&dir).unwrap().posts[id].pending.is_none());
    m.update_waiting = false;
    m.pump().unwrap();
    assert_eq!(m.running[id].operation, operation);
    assert_eq!(load(&dir).unwrap().next_operation, operation + 1);
    assert!(m.current_view().error.is_empty());
    m.stop();
    for handle in m.handles {
        handle.join().unwrap();
    }
    fs::remove_dir_all(dir).unwrap();
}

fn pause_renewals(m: &mut Manager, paused: bool) {
    let (tx, rx) = oneshot::channel();
    m.message(Message::PauseRenewals(paused, tx));
    rx.blocking_recv().unwrap();
}

#[test]
fn queued_publications_start_before_renewals_and_during_an_update() {
    let (dir, mut lib, mut ids) = fixture(2);
    // Visit the renewal first in map order, regardless of the generated key.
    ids.sort();
    let (renewal, queued) = (&ids[0], &ids[1]);
    let post = lib.posts.get_mut(renewal).unwrap();
    install_record(post, 1);
    post.active = true;
    let mut m = manager(&dir, lib);
    let operation = enqueue(&mut m, queued);
    let next = m.lib.next_operation;

    assert_eq!(m.next_publication().unwrap().as_ref(), Some(queued));
    pause_renewals(&mut m, true);
    m.pump().unwrap();
    assert_eq!(m.handles.len(), 1);
    assert_eq!(m.running[queued].operation, operation);
    let saved = load(&dir).unwrap();
    let pending = saved.posts[queued].pending.as_ref().unwrap();
    assert_eq!(pending.id, operation);
    assert_eq!(pending.phase, "Preparing");
    assert!(saved.posts[renewal].pending.is_none());
    assert_eq!(saved.next_operation, next);

    pause_renewals(&mut m, false);
    assert_eq!(m.next_publication().unwrap().as_ref(), Some(renewal));
    let saved = load(&dir).unwrap();
    let pending = saved.posts[renewal].pending.as_ref().unwrap();
    assert_eq!(pending.id, next);
    assert_eq!(pending.phase, "Queued");
    m.stop();
    for handle in m.handles {
        handle.join().unwrap();
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn application_update_pauses_new_renewals_and_resumes_them() {
    let (dir, mut lib, ids) = fixture(1);
    let post = lib.posts.get_mut(&ids[0]).unwrap();
    install_record(post, 1);
    post.active = true;
    let mut m = manager(&dir, lib);
    let next = m.lib.next_operation;
    pause_renewals(&mut m, true);
    m.pump().unwrap();
    assert_eq!(m.lib.next_operation, next);
    assert!(m.lib.posts[&ids[0]].pending.is_none());
    pause_renewals(&mut m, false);
    m.pump().unwrap();
    assert!(m.lib.next_operation > next);
    m.stop();
    for handle in m.handles {
        let _ = handle.join();
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn restoration_retains_a_newer_signature_when_the_initial_lookup_times_out() {
    for hash in [9, 1] {
        let (dir, mut lib, ids) = fixture(1);
        let id = &ids[0];
        let post = lib.posts.get_mut(id).unwrap();
        post.record = Some(record(post, 1, 1));
        post.signed_revision = 1;
        post.draft = Draft::new(post.title.clone());
        post.state = "Restored; publishing disabled".into();
        let newer = record(post, 9, hash);
        let mut jobs = BTreeMap::new();
        feedtorrent_core::restoration::discover(&lib, &mut jobs);
        lib.recoveries = jobs;
        feedtorrent_core::restoration::assign_operations(&mut lib).unwrap();
        persist(&dir, &lib).unwrap();
        let mut m = manager(&dir, load(&dir).unwrap());
        let (tx, rx) = mpsc::sync_channel(4);
        let (native, requests) = mpsc::sync_channel(4);
        m.tx = tx;
        m.native = native;
        m.pump_recoveries();
        let task = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(matches!(task.command, Native::Lookup(_)));
        let failure = native::Failure::Dht(DhtError::Timeout, Some(Box::new(newer)));
        task.reply.send(Err(failure)).unwrap();
        m.message(rx.recv_timeout(Duration::from_secs(5)).unwrap());
        m.stop();
        drop(rx);
        for handle in m.handles {
            handle.join().unwrap();
        }
        let saved = load(&dir).unwrap();
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(saved.posts[id].published_sequence, None);
        assert_eq!(saved.recoveries[id].record.sequence, 9);
    }
}

#[test]
fn restoration_retains_a_successful_lookup_when_its_first_write_fails() {
    for hash in [9, 1] {
        let (dir, mut lib, ids) = fixture(1);
        let id = &ids[0];
        let post = lib.posts.get_mut(id).unwrap();
        post.record = Some(record(post, 1, 1));
        post.signed_revision = 1;
        post.draft = Draft::new(post.title.clone());
        post.state = "Restored; publishing disabled".into();
        let newer = record(post, 9, hash);
        let mut jobs = BTreeMap::new();
        feedtorrent_core::restoration::discover(&lib, &mut jobs);
        lib.recoveries = jobs;
        feedtorrent_core::restoration::assign_operations(&mut lib).unwrap();
        persist(&dir, &lib).unwrap();
        let mut m = manager(&dir, load(&dir).unwrap());
        let (tx, rx) = mpsc::sync_channel(4);
        let (native, requests) = mpsc::sync_channel(4);
        m.tx = tx;
        m.native = native;
        m.pump_recoveries();
        let task = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(matches!(task.command, Native::Lookup(_)));
        let path = dir.join("author.json");
        fs::rename(&path, path.with_extension("saved")).unwrap();
        fs::create_dir(&path).unwrap();
        task.reply
            .send(Ok(NativeReply::Record(Some(newer))))
            .unwrap();
        m.message(rx.recv_timeout(Duration::from_secs(5)).unwrap());
        fs::remove_dir(&path).unwrap();
        fs::rename(path.with_extension("saved"), &path).unwrap();
        m.retry_writes();
        m.stop();
        drop(rx);
        for handle in m.handles {
            handle.join().unwrap();
        }
        let saved = load(&dir).unwrap();
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(saved.posts[id].published_sequence, None);
        assert_eq!(saved.recoveries[id].record.sequence, 9);
    }
}

fn restoring_posts(count: usize) -> (PathBuf, Library, Vec<String>) {
    let (dir, mut lib, ids) = fixture(count);
    for post in lib.posts.values_mut() {
        install_record(post, 1);
        post.published_sequence = Some(1);
        post.draft = Draft::new(post.title.clone());
        post.state = "Restored; publishing disabled".into();
    }
    let mut jobs = BTreeMap::new();
    feedtorrent_core::restoration::discover(&lib, &mut jobs);
    lib.recoveries = jobs;
    feedtorrent_core::restoration::assign_operations(&mut lib).unwrap();
    persist(&dir, &lib).unwrap();
    (dir, lib, ids)
}

#[test]
fn repeated_timeouts_leave_room_for_later_recoveries() {
    let (dir, lib, mut ids) = restoring_posts(6);
    ids.sort();
    let mut m = manager(&dir, lib);
    m.lib.recoveries.get_mut(&ids[2]).unwrap().retry_at = u64::MAX;
    let mut seen = BTreeSet::new();
    for _ in 0..3 {
        m.pump_recoveries();
        assert_eq!(m.recovering.len(), 2);
        for h in m.handles.drain(..) {
            h.join().unwrap();
        }
        // Simulate long attempts. Retried jobs are already due when the
        // next two slots become available.
        for id in std::mem::take(&mut m.recovering).into_keys() {
            seen.insert(id);
        }
    }
    fs::remove_dir_all(dir).unwrap();
    ids.remove(2);
    assert_eq!(seen, ids.into_iter().collect());
}

#[test]
fn restoration_cannot_commit_a_disputed_catalog_before_the_author_write_is_retried() {
    let (dir, lib, ids) = restoring_posts(1);
    let id = &ids[0];
    let mut m = manager(&dir, lib);
    let left = record(&m.lib.posts[id], 9, 2);
    let right = record(&m.lib.posts[id], 9, 3);
    m.observe(vec![(id.clone(), left.clone())]);
    let mut old = m.lib.recoveries[id].clone();
    assert_eq!(old.record.sequence, 9);
    old.begin(&m.lib.posts[id].magnet, None).unwrap();
    let path = dir.join("author.json");
    fs::rename(&path, path.with_extension("saved")).unwrap();
    fs::create_dir(&path).unwrap();
    m.observe(vec![(id.clone(), left), (id.clone(), right)]);
    assert_eq!(m.unwritten.len(), 1);
    fs::remove_dir(&path).unwrap();
    fs::rename(path.with_extension("saved"), &path).unwrap();
    let late = m.recovery_step(id, old.revision, old);
    m.retry_writes();
    let saved = load(&dir).unwrap();
    fs::remove_dir_all(dir).unwrap();
    assert!(late.is_err());
    assert_eq!(saved.recoveries[id].record.sequence, 1);
    assert_eq!(saved.renewal_floor(id), Some(10));
}

#[test]
fn automatic_wait_rechecks_storage_after_a_failed_recovery_write() {
    let (dir, mut lib, ids) = fixture(2);
    let id = &ids[0];
    let post = lib.posts.get_mut(id).unwrap();
    install_record(post, 1);
    post.published_sequence = Some(1);
    post.pages.insert(
        1,
        PageRef {
            hash: hex(&[9; 20]),
            fingerprint: String::new(),
        },
    );
    let external = record(post, 2, 3);
    persist(&dir, &lib).unwrap();
    let mut m = manager(&dir, lib);
    m.observe(vec![(id.clone(), external)]);
    let finish = |m: &mut Manager, error: &str| {
        let mut job = m.lib.recoveries[id].clone();
        assert!(job.automatic());
        job.begin_lookup(&m.lib.posts[id].magnet, None).unwrap();
        assert!(!m.recovery_step(id, job.revision, job.clone()).unwrap());
        m.message(Message::RecoveryFinished {
            id: id.clone(),
            revision: job.revision,
            operation: job.operation,
            error: Some(error.into()),
        });
    };
    let wait = "Download update to continue";
    finish(&mut m, wait);
    assert!(load(&dir).unwrap().recoveries[id].waiting());
    let operation = enqueue(&mut m, &ids[1]);
    let path = dir.join(".author-transaction");
    fs::write(&path, b"busy").unwrap();
    finish(&mut m, "Cannot open catalog");
    assert!(m.current_view().error.contains("Recovery persistence"));
    fs::remove_file(path).unwrap();
    finish(&mut m, wait);
    m.pump().unwrap();
    let running = m.running.get(&ids[1]).map(|w| w.operation);
    let saved = load(&dir).unwrap();
    m.stop();
    for h in m.handles {
        h.join().unwrap();
    }
    fs::remove_dir_all(dir).unwrap();
    assert!(saved.recoveries[id].waiting());
    assert_eq!(running, Some(operation));
}

#[test]
fn restoration_drops_late_steps_when_the_reader_advances() {
    let (dir, _lib, ids) = restoring_posts(1);
    let id = &ids[0];
    let mut m = manager(&dir, load(&dir).unwrap());
    let mut old = m.lib.recoveries[id].clone();
    let post = &m.lib.posts[id];
    let update = record(post, 3, 3);
    old.begin(&post.magnet, None).unwrap();
    m.observe(vec![(id.clone(), update)]);
    let view = m.current_view();
    assert!(view.posts[0].restoration.is_some());
    assert!(view.posts[0].synchronization.is_none());
    assert_eq!(view.renewal_floor[id], 3);
    assert_ne!(view.recovery_operations[id], old.operation);
    assert!(m.recovery_step(id, old.revision, old.clone()).is_err());
    m.message(Message::RecoveryFinished {
        id: id.clone(),
        revision: old.revision,
        operation: old.operation,
        error: Some("Late recovery failure".into()),
    });
    let mut saved = load(&dir).unwrap();
    recover(&mut saved).unwrap();
    assert_eq!(saved.recoveries[id].record.sequence, 3);
    assert!(saved.recoveries[id].error.is_empty());
    assert_eq!(saved.posts[id].published_sequence, Some(1));
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn shutdown_drains_an_ack_after_a_second_write_failure() {
    let (dir, lib, ids) = fixture(1);
    let id = &ids[0];
    let mut m = manager(&dir, lib);
    let operation = enqueue(&mut m, id);
    running(&mut m, id, operation);
    let signed = record(&m.lib.posts[id], 2, 3);
    m.signed(id, operation, signed, BTreeMap::new(), vec![])
        .unwrap();
    let path = dir.join("author.json");
    fs::rename(&path, path.with_extension("saved")).unwrap();
    fs::create_dir(&path).unwrap();
    m.finished(id.clone(), operation, Ok(1));
    m.stop();
    assert_eq!(m.unwritten.len(), 1);
    fs::remove_dir(&path).unwrap();
    fs::rename(path.with_extension("saved"), &path).unwrap();
    m.finish_stop().unwrap();
    let saved = load(&dir).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    assert!(m.unwritten.is_empty());
    assert_eq!(saved.posts[id].published_sequence, Some(2));
    assert!(saved.posts[id].pending.is_none());
}

#[test]
fn an_unwritten_ack_is_not_replayed_when_another_publication_commits() {
    let (dir, lib, ids) = fixture(2);
    let mut m = manager(&dir, lib);
    let (first, second) = (&ids[0], &ids[1]);
    let mut start = |id: &str| {
        let op = enqueue(&mut m, id);
        running(&mut m, id, op);
        let signed = record(&m.lib.posts[id], 2, 3);
        m.signed(id, op, signed, BTreeMap::new(), vec![]).unwrap();
        op
    };
    let a = start(first);
    let b = start(second);
    let path = dir.join("author.json");
    let original = fs::read(&path).unwrap();
    fs::rename(&path, path.with_extension("saved")).unwrap();
    fs::create_dir(&path).unwrap();
    m.finished(first.clone(), a, Ok(1));
    assert!(!m.error.is_empty());
    assert_eq!(fs::read(path.with_extension("saved")).unwrap(), original);
    assert_eq!(m.lib.posts[first].published_sequence, None);
    let view = m.current_view();
    assert_eq!(view.renewal_floor.get(first), Some(&2));
    assert!(!view.renewal_floor.contains_key(second));
    fs::remove_dir(&path).unwrap();
    fs::rename(path.with_extension("saved"), &path).unwrap();
    m.finished(second.clone(), b, Ok(1));
    m.pump().unwrap();
    assert!(
        m.running.is_empty(),
        "An acknowledged post was scheduled again"
    );
    assert!(m.unwritten.is_empty());
    let saved = load(&dir).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    for id in ids {
        assert_eq!(saved.posts[&id].published_sequence, Some(2));
        assert!(saved.posts[&id].pending.is_none());
    }
}

#[test]
fn timed_out_lookup_preserves_a_higher_sequence_without_acknowledging_the_first_put() {
    let (dir, lib, ids) = fixture(1);
    let id = &ids[0];
    let mut m = manager(&dir, lib);
    let op = enqueue(&mut m, id);
    running(&mut m, id, op);
    let first = record(&m.lib.posts[id], 1, 9);
    m.signed(id, op, first, BTreeMap::new(), vec![]).unwrap();
    let newer = record(&m.lib.posts[id], 9, 9);
    let failure = native::Failure::Dht(DhtError::Timeout, Some(Box::new(newer)));
    m.finished(
        id.clone(),
        op,
        Err(PublicationFailure::from(anyhow::Error::new(failure))),
    );
    let mut saved = load(&dir).unwrap();
    recover(&mut saved).unwrap();
    let post = &saved.posts[id];
    assert!(post.pending.is_none());
    assert_eq!(post.published_sequence, None);
    assert_eq!(post.published_revision, 0);
    assert_eq!(post.renewal_floor(), Some(9));
    assert!(m.secrets.is_empty());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_superseding_observation_finishes_a_transient_failure_without_credentials() {
    let (dir, mut lib, ids) = fixture(1);
    let id = &ids[0];
    let post = lib.posts.get_mut(id).unwrap();
    install_record(post, 1);
    post.published_sequence = Some(1);
    persist(&dir, &lib).unwrap();
    let mut m = manager(&dir, lib);
    let op = enqueue(&mut m, id);
    running(&mut m, id, op);
    let credentials = m.secrets[&op].clone();
    assert!(credentials.lock().unwrap().is_some());
    let newer = record(&m.lib.posts[id], 9, 9);
    m.finished(
        id.clone(),
        op,
        Err(PublicationFailure {
            transient: true,
            message: "Publishing service busy".into(),
            external: Some(newer),
        }),
    );
    assert!(m.lib.posts[id].pending.is_none());
    assert_eq!(m.lib.posts[id].renewal_floor(), Some(9));
    assert!(m.secrets.is_empty());
    assert!(credentials.lock().unwrap().is_none());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_finished_lookup_blocks_the_disputed_signature_before_the_write_succeeds() {
    let (dir, mut lib, ids) = fixture(1);
    let id = &ids[0];
    let post = lib.posts.get_mut(id).unwrap();
    install_record(post, 1);
    post.published_sequence = Some(1);
    post.pages.insert(
        1,
        PageRef {
            hash: hex(&[9; 20]),
            fingerprint: String::new(),
        },
    );
    let other = record(post, 1, 3);
    persist(&dir, &lib).unwrap();
    let mut m = manager(&dir, lib);
    let op = enqueue(&mut m, id);
    running(&mut m, id, op);
    let path = dir.join("author.json");
    fs::rename(&path, path.with_extension("saved")).unwrap();
    fs::create_dir(&path).unwrap();
    m.finished(
        id.clone(),
        op,
        Err(PublicationFailure {
            transient: false,
            message: "Competing publication".into(),
            external: Some(other),
        }),
    );
    let floor = m.current_view().renewal_floor[id];
    assert_eq!(m.unwritten.len(), 1);
    fs::remove_dir(&path).unwrap();
    fs::rename(path.with_extension("saved"), &path).unwrap();
    m.retry_writes();
    assert!(m.unwritten.is_empty());
    let saved = load(&dir).unwrap();
    fs::remove_dir_all(dir).unwrap();
    assert_eq!(saved.posts[id].published_sequence, Some(1));
    assert_eq!(saved.renewal_floor(id), Some(2));
    assert_eq!(floor, 2);
}

#[test]
fn a_verified_fork_blocks_both_branches_even_while_storage_is_unavailable() {
    let (dir, mut lib, ids) = fixture(1);
    let id = &ids[0];
    let post = lib.posts.get_mut(id).unwrap();
    install_record(post, 1);
    post.published_sequence = Some(1);
    post.pages.insert(
        1,
        PageRef {
            hash: hex(&[9; 20]),
            fingerprint: String::new(),
        },
    );
    let pair = [2, 3].map(|h| (id.clone(), record(post, 9, h)));
    persist(&dir, &lib).unwrap();
    let mut m = manager(&dir, lib);
    let path = dir.join("author.json");
    fs::rename(&path, path.with_extension("saved")).unwrap();
    fs::create_dir(&path).unwrap();
    m.message(Message::Observe(pair.into()));
    let floor = m.current_view().renewal_floor[id];
    assert_eq!(m.unwritten.len(), 1);
    fs::remove_dir(&path).unwrap();
    fs::rename(path.with_extension("saved"), &path).unwrap();
    m.retry_writes();
    assert!(m.unwritten.is_empty());
    let saved = load(&dir).unwrap();
    fs::remove_dir_all(dir).unwrap();
    assert_eq!(saved.posts[id].published_sequence, Some(1));
    assert_eq!(saved.renewal_floor(id), Some(10));
    assert_eq!(floor, 10);
}

#[test]
fn retrying_an_unwritten_conflict_does_not_repeat_the_network_job() {
    enum Interleaving {
        Retry,
        Cancel,
        Observe,
        Replay,
        Delivered,
    }
    use Interleaving::*;
    for step in [Delivered, Retry, Cancel, Replay, Observe] {
        let (dir, mut lib, ids) = fixture(1);
        let id = &ids[0];
        let post = lib.posts.get_mut(id).unwrap();
        install_record(post, 1);
        post.published_sequence = Some(1);
        post.pages.insert(
            1,
            PageRef {
                hash: hex(&[9; 20]),
                fingerprint: String::new(),
            },
        );
        persist(&dir, &lib).unwrap();
        let mut m = manager(&dir, lib);
        m.retry_delay = Duration::ZERO;
        let op = enqueue(&mut m, id);
        running(&mut m, id, op);
        let newer = record(&m.lib.posts[id], 9, 4);
        let path = dir.join("author.json");
        if !matches!(step, Delivered) {
            fs::rename(&path, path.with_extension("saved")).unwrap();
            fs::create_dir(&path).unwrap();
        }
        // A reader may cancel the operation while the worker's verified
        // response is already on its way back to the actor.
        if matches!(step, Replay | Delivered) {
            let earlier = record(&m.lib.posts[id], 2, 5);
            m.message(Message::Observe(vec![(id.clone(), earlier)]));
        }
        m.finished(
            id.clone(),
            op,
            Err(PublicationFailure {
                transient: false,
                message: "Competing publication".into(),
                external: Some(newer.clone()),
            }),
        );
        m.pump().unwrap();
        assert_eq!(m.current_view().renewal_floor[id], 9);
        assert!(m.running.is_empty());
        if matches!(step, Delivered) {
            assert!(m.unwritten.is_empty());
        } else {
            assert_eq!(
                m.unwritten.len(),
                if matches!(step, Replay) { 2 } else { 1 }
            );
            fs::remove_dir(&path).unwrap();
            fs::rename(path.with_extension("saved"), &path).unwrap();
        }
        if matches!(step, Observe) {
            // An older read already queued when the disk recovered can
            // supersede this operation, but cannot undo its newer observation.
            let earlier = record(&m.lib.posts[id], 2, 5);
            m.message(Message::Observe(vec![(id.clone(), earlier)]));
            let saved = load(&dir).unwrap();
            assert!(saved.posts[id].pending.is_none());
            assert_eq!(saved.posts[id].renewal_floor(), Some(9));
        } else if matches!(step, Cancel) {
            send_command(
                &mut m,
                Command::CancelPublication {
                    id: id.clone(),
                    operation: op,
                },
            );
            let saved = load(&dir).unwrap();
            assert_eq!(saved.posts[id].state, "Canceled");
            assert_eq!(saved.posts[id].renewal_floor(), Some(9));
        }
        m.pump().unwrap();
        assert!(m.unwritten.is_empty());
        assert!(m.running.is_empty());
        let saved = load(&dir).unwrap();
        assert!(saved.posts[id].pending.is_none());
        assert_eq!(saved.posts[id].published_sequence, Some(1));
        assert_eq!(view(&saved, String::new()).renewal_floor[id], 9);
        assert_eq!(
            view(&saved, String::new()).posts[0]
                .synchronization
                .as_ref()
                .unwrap()
                .sequence,
            "9"
        );
        fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn observing_a_newer_publication_interrupts_only_the_superseded_work() {
    let (dir, mut lib, ids) = fixture(1);
    let id = &ids[0];
    let post = lib.posts.get_mut(id).unwrap();
    install_record(post, 1);
    post.published_sequence = Some(1);
    post.pages.insert(
        1,
        PageRef {
            hash: hex(&[9; 20]),
            fingerprint: String::new(),
        },
    );
    persist(&dir, &lib).unwrap();
    let mut m = manager(&dir, lib);

    let op = enqueue(&mut m, id);
    running(&mut m, id, op);
    let newer = record(&m.lib.posts[id], 9, 4);
    let cancel = m.running[id].cancel.clone();
    let index = dir.join("author.json");
    fs::rename(&index, index.with_extension("saved")).unwrap();
    fs::create_dir(&index).unwrap();
    m.message(Message::Observe(vec![(id.clone(), newer)]));
    let stopped = cancel.load(Ordering::Acquire);
    assert!(!m.error.is_empty());
    fs::remove_dir(&index).unwrap();
    fs::rename(index.with_extension("saved"), &index).unwrap();
    m.finished(
        id.clone(),
        op,
        Err(PublicationFailure {
            message: "Canceled".into(),
            transient: false,
            external: None,
        }),
    );
    m.stop();
    let saved = load(&dir).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    assert!(stopped);
    assert!(!m.secrets.contains_key(&op));
    assert!(saved.posts[id].pending.is_none());
    assert_eq!(saved.posts[id].published_sequence, Some(1));
    assert_eq!(view(&saved, String::new()).renewal_floor[id], 9);
    assert_eq!(
        view(&saved, String::new()).posts[0]
            .synchronization
            .as_ref()
            .unwrap()
            .sequence,
        "9"
    );
}

#[test]
fn shutdown_drains_observations_from_recovery_workers_after_stop() {
    let (dir, lib, ids) = restoring_posts(1);
    let id = ids[0].clone();
    let newer = record(&lib.posts[&id], 9, 4);
    let (native, requests) = mpsc::sync_channel(4);
    let (client, thread) =
        start(&dir, native, Duration::from_secs(30), &Default::default()).unwrap();
    let task = requests.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(matches!(task.command, Native::Lookup(_)));
    let storage = client.storage.lock().unwrap();
    client.stop();
    client
        .tx
        .send(Message::Observe(vec![(id.clone(), newer)]))
        .unwrap();
    drop(storage);
    thread.join().unwrap();
    drop(task);
    let saved = load(&dir).unwrap();
    fs::remove_dir_all(dir).unwrap();
    assert_eq!(saved.recoveries[&id].record.sequence, 9);
    assert_eq!(saved.renewal_floor(&id), Some(9));
    assert_eq!(saved.posts[&id].published_sequence, Some(1));
}
