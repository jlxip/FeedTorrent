use super::*;

struct Profile(PathBuf);
impl Profile {
    fn new() -> Self {
        let mut nonce = [0; 16];
        getrandom::fill(&mut nonce).unwrap();
        let base = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!(
                "feedtorrent-profile-{}",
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
        open(&dir, &args).map(|p| p.0)
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn rejects_old_or_incomplete_storage_without_rewriting_it() {
    for name in [
        "transfers.json",
        "creation.json",
        "publishing.json",
        ".format-upgrade",
    ] {
        let p = Profile::new();
        let data = p.dir().join(name);
        fs::write(&data, b"preserve").unwrap();
        assert!(p.open().is_err());
        assert_eq!(fs::read(data).unwrap(), b"preserve");
        assert!(!p.dir().join(MARKER).exists());
        assert!(!p.0.join("torrents").exists());
    }
    for version in [1, 2, 3, 4, 6] {
        let p = Profile::new();
        let mut store = p.open().unwrap();
        store.version = version;
        location::write_registry(&p.dir(), &store).unwrap();
        assert!(p.open().is_err());
        assert_eq!(location::read_registry(&p.dir()).unwrap().version, version);
    }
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
    let previous = p.open().unwrap().layout.current;
    let args = Args::parse_from([
        "feedtorrent",
        "--isolated",
        "--download-dir",
        platform_fs::display_path(&custom).to_str().unwrap(),
    ]);
    let mut store = open(&dir, &args).unwrap().0;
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
    location::write_registry(&dir, &store).unwrap();
    let saved = p.open().unwrap();
    assert_eq!(saved.layout.current, custom);
    assert!(saved.layout.previous.contains(&previous));
    assert!(!saved.records[0].active);
    assert!(saved.records[0].held);
    fs::rename(&custom, p.0.join("disconnected")).unwrap();
    let absent = p.open().unwrap();
    assert_eq!(absent.layout.current, custom);
    assert_eq!(absent.records[0].path, custom.join(&id));
    assert!(storage::current_root(&dir).is_err());
    assert!(storage::root_for(&dir, &id).is_err());
    assert!(!custom.exists());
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
    open(&source.dir(), &args).unwrap();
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
