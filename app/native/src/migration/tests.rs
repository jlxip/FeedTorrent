use super::*;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

struct Profile(PathBuf);
impl Profile {
    fn new() -> Self {
        let mut nonce = [0; 16];
        getrandom::fill(&mut nonce).unwrap();
        let base = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!(
                "feedtorrent-upgrade-{}",
                feedtorrent_posts::hex(&nonce)
            ));
        fs::create_dir_all(base.join("user")).unwrap();
        Self(base)
    }
    fn dir(&self) -> PathBuf {
        self.0.join("user")
    }
    fn open(&self) -> Result<Store> {
        let dir = self.dir();
        let args = Args::parse_from([
            "feedtorrent",
            "--data-dir",
            dir.to_str().unwrap(),
            "--isolated",
        ]);
        open(&dir, &args, &self.0).map(|p| p.0)
    }
    fn prepare(&self) -> PathBuf {
        let dir = self.dir();
        let stage = dir.join(STAGE);
        private_directory(&stage).unwrap();
        platform_fs::atomic_write_from(&dir, &stage.join("owner"), OWNER).unwrap();
        stage
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn legacy_empty_profile_keeps_exactly_one_previous_generation_and_resumes_activation() {
    for version in [1, 2] {
        let p = Profile::new();
        let dir = p.dir();
        let original =
            serde_json::to_vec(&serde_json::json!({"version":version,"feeds":{},"vault":null}))
                .unwrap();
        let path = dir.join("publishing.json");
        platform_fs::atomic_write(&path, &original).unwrap();
        let stage = p.prepare();
        let mut store = default_store();
        store.layout.current = p.0.join("torrents");
        store.layout.profile = dir.clone();
        store.settings.download_dir = store.layout.current.to_string_lossy().into_owned();
        fs::create_dir(&store.layout.current).unwrap();
        prepare(&dir, &stage, store, vec![], u64::MAX).unwrap();
        assert_eq!(fs::read(&path).unwrap(), original);
        assert!(!dir.join(PREVIOUS).exists());
        rename(&path, &stage.join("previous/publishing.json")).unwrap();
        rename(&stage.join("next/author.json"), &dir.join("author.json")).unwrap();
        p.open().unwrap();
        assert_eq!(read_version(&dir).unwrap(), FORMAT);
        assert!(!stage.exists());
        assert_eq!(generation(&dir.join(PREVIOUS)).unwrap().from, 0);
        let previous = dir.join("previous/publishing.json");
        let before = platform_fs::identity(&File::open(&previous).unwrap()).unwrap();
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(&previous).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(author::load(&dir).unwrap().vault.is_none());
        p.open().unwrap();
        assert_eq!(fs::read(&previous).unwrap(), original);
        assert_eq!(
            before,
            platform_fs::identity(&File::open(previous).unwrap()).unwrap()
        );
    }
}

#[test]
fn interrupted_owner_install_leaves_an_empty_stage_and_preserves_unowned_files() {
    let p = Profile::new();
    let dir = p.dir();
    let stage = dir.join(STAGE);
    private_directory(&stage).unwrap();
    let tmp = platform_fs::staging_path(&dir, &stage.join("owner"), "tmp-1");
    fs::write(&tmp, b"partial").unwrap();
    p.open().unwrap();
    assert!(!stage.exists());
    assert_eq!(fs::read(&tmp).unwrap(), b"partial");

    private_directory(&stage).unwrap();
    fs::write(stage.join("unknown"), b"unrelated").unwrap();
    assert!(p.open().is_err());
    assert_eq!(fs::read(stage.join("unknown")).unwrap(), b"unrelated");
}

#[test]
fn abandoned_preparation_and_malformed_legacy_state_are_non_destructive() {
    let p = Profile::new();
    let dir = p.dir();
    let original = dir.join("creation.json");
    platform_fs::atomic_write(&original, b"damaged").unwrap();
    let stage = p.prepare();
    fs::create_dir(stage.join("next")).unwrap();
    assert!(p.open().is_err());
    assert_eq!(fs::read(&original).unwrap(), b"damaged");
    assert!(!dir.join(MARKER).exists());
    assert!(!dir.join("author.json").exists());
    platform_fs::atomic_write(&original, br#"{"drafts":{}}"#).unwrap();
    p.open().unwrap();
    assert_eq!(
        fs::read(dir.join("previous/creation.json")).unwrap(),
        br#"{"drafts":{}}"#
    );
    assert!(!stage.exists());
}

#[test]
fn a_newer_format_does_not_trigger_conversion_or_root_creation() {
    let p = Profile::new();
    let dir = p.dir();
    let original = br#"{"version":998,"new":"data"}"#;
    fs::write(dir.join(MARKER), original).unwrap();
    assert!(p.open().unwrap_err().to_string().contains("998"));
    assert_eq!(fs::read(dir.join(MARKER)).unwrap(), original);
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    assert!(!p.0.join("torrents").exists());
}

#[test]
fn custom_location_and_unavailable_records_survive_without_a_replacement_directory() {
    let p = Profile::new();
    let dir = p.dir();
    let custom = p.0.join("custom");
    fs::create_dir(&custom).unwrap();
    let id = "f1".repeat(20);
    let mut store = default_store();
    store.version = 4;
    store.settings.download_dir = custom.to_str().unwrap().into();
    store.records.push(Record {
        id: id.clone(),
        magnet: true,
        path: custom.join(&id),
        active: false,
        seed: false,
        held: true,
        kind: "content".into(),
        post: None,
    });
    fs::create_dir(custom.join(&id)).unwrap();
    fs::write(
        dir.join("transfers.json"),
        serde_json::to_vec(&store).unwrap(),
    )
    .unwrap();
    let saved = p.open().unwrap();
    assert_eq!(saved.layout.current, custom);
    assert!(!saved.records[0].active);
    assert!(saved.records[0].held);
    fs::rename(&custom, p.0.join("disconnected")).unwrap();
    let absent = p.open().unwrap();
    assert_eq!(absent.records[0].path, custom.join(&id));
    assert!(storage::root_for(&dir, &id).is_err());
    assert!(!custom.exists());
}

#[test]
fn two_confirmed_migrations_keep_only_the_preceding_format() {
    for interrupted in 0..=3 {
        let p = Profile::new();
        let dir = p.dir();
        platform_fs::atomic_write(&dir.join("creation.json"), br#"{"drafts":{}}"#).unwrap();
        p.open().unwrap();
        let stage = p.prepare();
        let prior = stage.join(PREVIOUS);
        let previous = dir.join(PREVIOUS);
        private_directory(&prior).unwrap();
        private_directory(&stage.join("next")).unwrap();
        platform_fs::atomic_write(&prior.join(GENERATION), br#"{"from":1,"to":2}"#).unwrap();
        platform_fs::atomic_write(&stage.join("next/format.json"), br#"{"version":2}"#).unwrap();
        assert_eq!(generation(&previous).unwrap().from, 0);
        assert!(previous.join("creation.json").is_file());
        rename(&dir.join(MARKER), &prior.join(MARKER)).unwrap();
        if interrupted >= 1 {
            rename(&previous, &stage.join("retired")).unwrap();
        }
        if interrupted >= 2 {
            rename(&prior, &previous).unwrap();
        }
        if interrupted >= 3 {
            rename(&stage.join("next/format.json"), &dir.join(MARKER)).unwrap();
        }
        confirm(&dir, &stage, 1, 2).unwrap();
        assert_eq!(generation(&previous).unwrap().from, 1);
        assert_eq!(read_version(&previous).unwrap(), 1);
        assert!(!previous.join("creation.json").exists());
        assert!(!stage.exists());
        assert!(p.open().is_err()); // This binary still only understands format 1.
        assert_eq!(generation(&previous).unwrap().from, 1);
    }
}

#[test]
fn full_disk_or_unrelated_previous_folder_never_displaces_the_originals() {
    let p = Profile::new();
    let dir = p.dir();
    let path = dir.join("creation.json");
    platform_fs::atomic_write(&path, br#"{"drafts":{}}"#).unwrap();
    let stage = p.prepare();
    let err = prepare(&dir, &stage, default_store(), vec![], 0).unwrap_err();
    assert!(err.to_string().contains("free space"));
    assert!(!stage.join("commit.json").exists());
    fs::create_dir(dir.join(PREVIOUS)).unwrap();
    fs::write(dir.join("previous/personal"), b"keep").unwrap();
    assert!(p.open().is_err());
    assert_eq!(fs::read(dir.join("previous/personal")).unwrap(), b"keep");
    assert_eq!(fs::read(&path).unwrap(), br#"{"drafts":{}}"#);
    assert!(!dir.join(MARKER).exists());
    fs::rename(dir.join(PREVIOUS), p.0.join("other")).unwrap();
    p.open().unwrap();
    assert_eq!(
        fs::read(dir.join("previous/creation.json")).unwrap(),
        br#"{"drafts":{}}"#
    );
}

#[test]
fn torrent_locks_move_to_the_worker_and_reject_a_replaced_root() {
    let p = Profile::new();
    let root = p.0.join("torrents");
    fs::create_dir(&root).unwrap();
    let mut locks = Locks::default();
    locks.acquire(&root).unwrap();
    let locks = std::thread::spawn(move || locks).join().unwrap();
    assert!(locks.holds(&root));
    assert!(Locks::default().acquire(&root).is_err());
    let saved = p.0.join("saved");
    fs::rename(&root, &saved).unwrap();
    fs::create_dir(&root).unwrap();
    assert!(!locks.holds(&root));
    assert!(Locks::default().acquire(&saved).is_err());
    drop(locks);
    Locks::default().acquire(&saved).unwrap();
}

#[cfg(windows)]
#[test]
fn copied_installation_follows_only_the_managed_sibling_even_after_switching_drives() {
    let source = Profile::new();
    let copy = Profile::new();
    let mut store = source.open().unwrap();
    let sibling = source.0.join("torrents");
    let moved = copy.0.join("torrents");
    let custom = source.0.join("Descargas privadas 🔵");
    assert_eq!(store.layout.portable.as_ref(), Some(&sibling));
    fs::create_dir(&custom).unwrap();
    let active = "01".repeat(20);
    let detached = "02".repeat(20);
    for root in [&sibling, &moved] {
        fs::create_dir_all(root.join(&active)).unwrap();
        fs::create_dir(root.join(&detached)).unwrap();
    }
    store.layout.previous.insert(sibling.clone());
    store.layout.current = custom.clone();
    store.settings.download_dir = platform_fs::display_path(&custom).display().to_string();
    store
        .layout
        .detached
        .insert(detached.clone(), sibling.clone());
    store.records.push(Record {
        id: active.clone(),
        magnet: true,
        path: sibling.join(&active),
        active: false,
        seed: true,
        held: false,
        kind: "content".into(),
        post: None,
    });
    let _guard = platform_fs::DirectoryLock::acquire(&sibling).unwrap();
    location::write_registry(&copy.dir(), &store).unwrap();
    fs::copy(source.dir().join(MARKER), copy.dir().join(MARKER)).unwrap();
    for _ in 0..2 {
        let saved = copy.open().unwrap();
        assert_eq!(saved.layout.current, custom);
        assert_eq!(saved.layout.portable.as_ref(), Some(&moved));
        assert_eq!(saved.layout.previous, BTreeSet::from([moved.clone()]));
        assert_eq!(saved.layout.detached[&detached], moved);
        assert_eq!(saved.records[0].path, moved.join(&active));
        assert!(!saved.records[0].active);
    }
    fs::rename(&custom, source.0.join("offline")).unwrap();
    let saved = copy.open().unwrap();
    assert_eq!(saved.layout.current, custom);
    assert!(!custom.exists());
}

#[cfg(windows)]
#[test]
fn explicitly_selected_sibling_is_not_implicitly_portable() {
    let source = Profile::new();
    let copy = Profile::new();
    let chosen = source.0.join("torrents");
    let args = Args::parse_from([
        "feedtorrent",
        "--isolated",
        "--download-dir",
        chosen.to_str().unwrap(),
    ]);
    open(&source.dir(), &args, &source.0).unwrap();
    for name in [MARKER, "transfers.json"] {
        fs::copy(source.dir().join(name), copy.dir().join(name)).unwrap();
    }
    let saved = copy.open().unwrap();
    assert_eq!(saved.layout.current, chosen);
    assert!(saved.layout.portable.is_none());
    assert!(!copy.0.join("torrents").exists());
}

#[cfg(windows)]
#[test]
fn displaced_upgrade_resumes_only_in_its_original_location() {
    let p = Profile::new();
    let dir = p.dir();
    let original = br#"{"drafts":{}}"#;
    platform_fs::atomic_write(&dir.join("creation.json"), original).unwrap();
    let stage = p.prepare();
    let mut store = default_store();
    store.layout.profile = dir.clone();
    store.layout.current = p.0.join("torrents");
    store.settings.download_dir = store.layout.current.display().to_string();
    fs::create_dir(&store.layout.current).unwrap();
    prepare(&dir, &stage, store, vec![], u64::MAX).unwrap();
    let moved = p.0.join("relocated");
    fs::rename(&dir, &moved).unwrap();
    let args = Args::parse_from(["feedtorrent", "--isolated"]);
    assert!(open(&moved, &args, &p.0).is_err());
    assert!(moved.join(STAGE).join("commit.json").is_file());
    assert_eq!(fs::read(moved.join("creation.json")).unwrap(), original);
    fs::rename(&moved, &dir).unwrap();
    p.open().unwrap();
    assert_eq!(
        fs::read(dir.join(PREVIOUS).join("creation.json")).unwrap(),
        original
    );
}

#[cfg(windows)]
#[test]
fn linked_author_manifest_is_rejected_before_applying_permissions() {
    let p = Profile::new();
    let outside = p.0.join("original.json");
    fs::write(&outside, b"outside").unwrap();
    let author = p.dir().join("author.json");
    fs::hard_link(&outside, &author).unwrap();
    assert!(portable::protect_manifests(&p.dir()).is_err());
    assert_eq!(fs::read(outside).unwrap(), b"outside");
}

#[cfg(windows)]
#[test]
fn locked_manifest_survives_failed_replacement_and_can_be_retried() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
    let p = Profile::new();
    let file = p.dir().join("metadata.json");
    platform_fs::atomic_write(&file, b"old").unwrap();
    let reader = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&file)
        .unwrap();
    assert!(platform_fs::atomic_write(&file, b"new").is_err());
    assert_eq!(fs::read(&file).unwrap(), b"old");
    assert_eq!(fs::read_dir(p.dir()).unwrap().count(), 1);
    drop(reader);
    platform_fs::atomic_write(&file, b"new").unwrap();
    assert_eq!(fs::read(file).unwrap(), b"new");
}
