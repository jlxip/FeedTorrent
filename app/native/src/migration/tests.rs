use super::*;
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
        publishing::save(&stage.join("owner"), b"FeedTorrent storage upgrade 1").unwrap();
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
        publishing::save(&path, &original).unwrap();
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
        let before = fs::metadata(&previous).unwrap();
        assert_eq!(before.permissions().mode() & 0o777, 0o600);
        assert!(author::load(&dir).unwrap().vault.is_none());
        p.open().unwrap();
        assert_eq!(fs::read(&previous).unwrap(), original);
        assert_eq!(before.ino(), fs::metadata(previous).unwrap().ino());
    }
}

#[test]
fn abandoned_preparation_and_malformed_legacy_state_are_non_destructive() {
    let p = Profile::new();
    let dir = p.dir();
    let original = dir.join("creation.json");
    publishing::save(&original, b"damaged").unwrap();
    let stage = p.prepare();
    fs::create_dir(stage.join("next")).unwrap();
    assert!(p.open().is_err());
    assert_eq!(fs::read(&original).unwrap(), b"damaged");
    assert!(!dir.join(MARKER).exists());
    assert!(!dir.join("author.json").exists());
    publishing::save(&original, br#"{"drafts":{}}"#).unwrap();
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
        publishing::save(&dir.join("creation.json"), br#"{"drafts":{}}"#).unwrap();
        p.open().unwrap();
        let stage = p.prepare();
        let prior = stage.join(PREVIOUS);
        let previous = dir.join(PREVIOUS);
        private_directory(&prior).unwrap();
        private_directory(&stage.join("next")).unwrap();
        publishing::save(&prior.join(GENERATION), br#"{"from":1,"to":2}"#).unwrap();
        publishing::save(&stage.join("next/format.json"), br#"{"version":2}"#).unwrap();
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
    publishing::save(&path, br#"{"drafts":{}}"#).unwrap();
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
