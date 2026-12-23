use super::*;
use feedtorrent_bep::{
    bep44::Bep44Signer,
    bep46::{self, TorrentPointer},
};
use feedtorrent_keys::{Password, Vault};
use feedtorrent_posts::SignedRecord;
use std::io::{Cursor, Read, Write};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

#[test]
fn keys_preserve_signed_references_without_drafts_or_runtime_state() {
    let password = Password("archive test".into());
    let seed = [71; 32];
    let vault = Vault::create_with_entropy(&password, seed, [19; 28]).unwrap();
    let mut lib = publishing::command(
        &Library {
            vault: Some(vault),
            ..Library::default()
        },
        publishing::Command::CreatePost {
            title: "Test".into(),
        },
        Default::default(),
        1,
        [44; 64],
    )
    .unwrap()
    .library;
    let post = lib.posts.values_mut().next().unwrap();
    let key = bep46::parse_magnet(&post.magnet).unwrap();
    let sequence = 9_007_199_254_740_993;
    let signed = TorrentPointer::sign(
        &Bep44Signer::from_seed(&seed),
        [9; 20],
        sequence,
        key.salt().to_vec(),
    )
    .unwrap();
    post.record = Some(SignedRecord::from_record(signed.record()));
    post.published_revision = 1;
    post.signed_revision = 1;
    post.published_sequence = Some(sequence);
    post.draft.pages[0].body = "Unreleased edit".into();
    post.revision = 2;
    let bytes = archive::export_keys(&lib).unwrap();
    let text = archive::keys_header(&bytes).unwrap();
    assert!(!text.contains("Unreleased edit"));
    let header: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(header["kind"], "keys");
    assert_eq!(header["version"], 4);
    assert!(header.get("library").is_none());
    assert!(header["posts"][0].get("draft").is_none());
    let copy = import_keys(
        &Library::default(),
        keys_manifest(&text).unwrap(),
        &password,
    )
    .unwrap();
    let restored = copy.posts.values().next().unwrap();
    assert_eq!(restored.published_sequence, Some(sequence));
    assert_eq!(restored.record.as_ref().unwrap().sequence, sequence);
    assert!(!restored.active);
    assert!(restored.pending.is_none());
    assert!(restored.draft.pages[0].body.is_empty());
    assert!(import_keys(&lib, keys_manifest(&text).unwrap(), &password).is_err());
    let mut corrupt = bytes;
    let index = 30 + archive::MANIFEST.len();
    corrupt[index] ^= 0x80;
    assert!(archive::keys_header(&corrupt).is_err());
}

#[test]
fn zip64_entries_are_accepted_and_duplicate_records_rejected() {
    let mut writer = ZipWriter::new(Cursor::new(vec![]));
    let options = SimpleFileOptions::default()
        .large_file(true)
        .compression_method(CompressionMethod::Stored);
    writer.start_file("asset-1", options).unwrap();
    writer.write_all(b"first").unwrap();
    writer.start_file("asset-2", options).unwrap();
    writer.write_all(b"second").unwrap();
    let mut bytes = writer.finish().unwrap().into_inner();
    let mut zip = archive::checked_zip(Cursor::new(&bytes), 2).unwrap();
    let mut content = String::new();
    zip.by_index(1)
        .unwrap()
        .read_to_string(&mut content)
        .unwrap();
    assert_eq!(content, "second");
    drop(zip);
    assert!(archive::checked_zip(Cursor::new(&bytes), 1).is_err());
    for i in 0..=bytes.len() - 7 {
        if &bytes[i..i + 7] == b"asset-2" {
            bytes[i + 6] = b'1';
        }
    }
    assert!(archive::checked_zip(Cursor::new(&bytes), 2).is_err());
}

#[test]
fn unknown_versions_and_repeated_drafts_do_not_decode() {
    let error = archive::decode_header(br#"{"version":123,"unknown":true}"#)
        .err()
        .unwrap();
    assert!(error.to_string().contains("version 123"));
    let id = "11".repeat(20);
    let bytes = serde_json::to_vec(&serde_json::json!({
        "version":4,"kind":"author","vault":null,"posts":[],"drafts":[id,id]
    }))
    .unwrap();
    assert!(archive::decode_header(&bytes).is_err());
}
