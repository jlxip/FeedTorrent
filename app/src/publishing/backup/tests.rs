use super::*;
use feedtorrent_core::backup::Manifest;

fn profile() -> Scratch {
    Scratch(fs::canonicalize(crate::publishing::tests::root()).unwrap())
}

fn external_draft(dir: &Path) -> drafts::Library {
    let source = dir.join("original.bin");
    fs::write(&source, b"immutable original").unwrap();
    let mut creation = drafts::Library::default();
    let id = drafts::create(&mut creation, [1; 20], false).unwrap().id;
    let item = creation.drafts.get_mut(&id).unwrap();
    item.copy_files = false;
    item.draft.pages[0].entries.push(Entry::Files {
        name: "original.bin".into(),
        linked: false,
        copy: false,
        files: vec![SourceFile {
            path: vec!["original.bin".into()],
            source: source.to_str().unwrap().into(),
            length: fs::metadata(&source).unwrap().len(),
            modified: crate::creation::stamp(&source).unwrap(),
        }],
    });
    creation
}

fn assert_restored(dir: &Path) {
    let creation = author::load_creation(dir).unwrap();
    assert_eq!(creation.drafts.len(), 1);
    let restored = creation.drafts.values().next().unwrap();
    assert!(restored.copy_files);
    let Entry::Files {
        files, copy: true, ..
    } = &restored.draft.pages[0].entries[0]
    else {
        panic!("Missing restored file")
    };
    let hash = files[0].source.strip_prefix("files/").unwrap();
    assert_eq!(hash, hex(&Sha256::digest(b"immutable original")));
    assert_eq!(
        fs::read(author::files(dir, &restored.id, false).join(hash)).unwrap(),
        b"immutable original"
    );
}

#[test]
fn author_archive_without_a_key_survives_missing_original_and_failed_install() {
    let profile = profile();
    let dir = &profile.0;
    let mut creation = external_draft(dir);
    author::save_creation(dir, &Default::default(), &mut creation).unwrap();
    let library = Library::default();
    assert!(export(dir, &library, false).is_err());
    let bytes = fs::read(export(dir, &library, true).unwrap()).unwrap();
    assert!(archive::keys_header(&bytes).is_err());
    let mut zip = archive::checked_zip(Cursor::new(&bytes), 3).unwrap();
    let mut text = String::new();
    zip.by_name(&format!("drafts/{}.json", "01".repeat(20)))
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    assert!(!text.contains(dir.to_str().unwrap()));
    assert_eq!(
        fs::read(dir.join("original.bin")).unwrap(),
        b"immutable original"
    );
    fs::remove_file(dir.join("original.bin")).unwrap();
    assert!(export(dir, &library, true).is_err());
    let target = dir.join("target");
    fs::create_dir_all(target.join("author.json")).unwrap();
    let password = Password(String::new());
    assert!(import(&target, &library, &bytes, &password).is_err());
    assert!(target.join("author.json").is_dir());
    assert!(author::load_creation(&target).unwrap().drafts.is_empty());
    assert!(!fs::read_dir(&target).unwrap().any(|e| e
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".restore-")));
    fs::remove_dir(target.join("author.json")).unwrap();
    let restored = import(&target, &library, &bytes, &password).unwrap();
    assert!(restored.vault.is_none());
    assert!(author::load(&target).unwrap().vault.is_none());
    assert_restored(&target);
}

fn tar_bytes(manifest: &Manifest, assets: &[(&str, &[u8])]) -> Vec<u8> {
    let mut archive = tar::Builder::new(vec![]);
    let data = serde_json::to_vec(manifest).unwrap();
    for (name, data) in
        std::iter::once((archive::MANIFEST, data.as_slice())).chain(assets.iter().copied())
    {
        let mut h = tar::Header::new_ustar();
        h.set_size(data.len() as u64);
        h.set_mode(0o600);
        h.set_cksum();
        archive.append_data(&mut h, name, data).unwrap();
    }
    archive.into_inner().unwrap()
}

#[test]
fn import_tar_v2_keys_and_v3_author_with_archived_source() {
    let source = profile();
    let target = profile();
    let password = Password("backup test password".into());
    let mut manifest = Manifest {
        version: 2,
        full: false,
        library: Library {
            vault: Some(Vault::create(&password).unwrap()),
            ..Library::default()
        },
        creation: None,
    };
    let current = import(
        &target.0,
        &Library::default(),
        &tar_bytes(&manifest, &[]),
        &password,
    )
    .unwrap();
    assert_eq!(
        current.vault.as_ref().unwrap().public_key,
        manifest.library.vault.as_ref().unwrap().public_key
    );
    manifest.version = 3;
    manifest.full = true;
    let mut creation = external_draft(&source.0);
    manifest.creation = Some(serde_json::to_value(&creation).unwrap());
    assert!(import(&target.0, &current, &tar_bytes(&manifest, &[]), &password).is_err());
    let token = "02".repeat(20);
    let draft = creation.drafts.values_mut().next().unwrap();
    let Entry::Files { files, .. } = &mut draft.draft.pages[0].entries[0] else {
        panic!("Missing attachment")
    };
    files[0].source = format!("archive:{token}");
    manifest.creation = Some(serde_json::to_value(&creation).unwrap());
    let bytes = tar_bytes(
        &manifest,
        &[(&format!("assets/{token}"), b"immutable original")],
    );
    import(&target.0, &current, &bytes, &password).unwrap();
    assert_restored(&target.0);
    assert_eq!(
        fs::read(source.0.join("original.bin")).unwrap(),
        b"immutable original"
    );
}

#[test]
fn unsafe_paths_links_tampered_assets_and_host_references_are_rejected() {
    let temp = profile();
    let target = &temp.0;
    let mut symlink = tar::Builder::new(vec![]);
    let mut h = tar::Header::new_ustar();
    h.set_size(0);
    h.set_mode(0o600);
    h.set_entry_type(tar::EntryType::Symlink);
    h.set_link_name("outside").unwrap();
    h.set_cksum();
    symlink
        .append_data(&mut h, archive::MANIFEST, Cursor::new([]))
        .unwrap();
    let reject = |bytes: Vec<u8>| {
        assert!(import(
            target,
            &Library::default(),
            &bytes,
            &Password(String::new())
        )
        .is_err());
        assert!(!target.join("author.json").exists());
    };
    reject(symlink.into_inner().unwrap());
    let mut creation = external_draft(target);
    let (id, d) = creation.drafts.pop_first().unwrap();
    let data = Unbound {
        revision: d.revision,
        post: d.post,
        profile: d.profile,
        draft: d.draft,
    };
    let options = SimpleFileOptions::default();
    for name in [
        "../outside".to_owned(),
        format!("assets/{}", "00".repeat(32)),
        format!("drafts/{id}.json"),
    ] {
        let mut archive = ZipWriter::new(Cursor::new(vec![]));
        archive::write_header(&mut archive, &Library::default(), Some(vec![id.clone()])).unwrap();
        archive.start_file(name, options).unwrap();
        archive
            .write_all(&serde_json::to_vec(&data).unwrap())
            .unwrap();
        reject(archive.finish().unwrap().into_inner());
    }
    let mut archive = ZipWriter::new(Cursor::new(vec![]));
    archive
        .add_symlink(archive::MANIFEST, "outside", options)
        .unwrap();
    reject(archive.finish().unwrap().into_inner());
    assert_eq!(
        fs::read(target.join("original.bin")).unwrap(),
        b"immutable original"
    );
}
