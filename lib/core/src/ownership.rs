use crate::publishing::{Library, Owned, View};
use anyhow::{bail, Context, Result};
use feedtorrent_bep::{bep46, bep46::TorrentPointer};
use feedtorrent_posts::{hex, publishing::Draft, Config, PostManager, PostView, SignedRecord};
use std::collections::BTreeMap;

pub fn matches(public_key: &str, magnet: &str) -> bool {
    bep46::parse_magnet(magnet).is_ok_and(|key| hex(&key.public_key()) == public_key)
}
pub fn editable(view: &View, posts: &[PostView]) -> Vec<String> {
    posts
        .iter()
        .filter(|p| view.has_key && matches(&view.public_key, &p.magnet))
        .map(|p| p.id.clone())
        .collect()
}
pub fn prepare(
    library: &Library,
    magnet: String,
    title: String,
    record: Option<SignedRecord>,
) -> Result<Library> {
    let mut candidate = library.clone();
    prepare_candidate(&mut candidate, &magnet, title, record)?;
    Ok(candidate)
}

/// The caller discards the candidate on error.
pub(crate) fn prepare_candidate(
    candidate: &mut Library,
    magnet: &str,
    title: String,
    record: Option<SignedRecord>,
) -> Result<String> {
    let vault = candidate
        .vault
        .as_ref()
        .context("No publishing key imported")?;
    if !matches(&vault.public_key, magnet) {
        bail!("Post does not belong to the imported key");
    }
    let key = bep46::parse_magnet(magnet)?;
    let id = hex(&key.target());
    let new_post = !candidate.posts.contains_key(&id);
    if new_post {
        let record = record.context("Wait for a verified published version before editing")?;
        TorrentPointer::from_record(&key, record.verify(&key)?)?;
        candidate.posts.insert(
            id.clone(),
            Owned {
                synchronization: Default::default(),
                id: id.clone(),
                magnet: bep46::format_magnet(&key),
                title: title.clone(),
                draft: Draft::new(title),
                revision: 1,
                published_revision: 0,
                published_sequence: None,
                published: None,
                changed_at_us: 0,
                signed_revision: 0,
                pages: BTreeMap::new(),
                record: Some(record),
                history: vec![],
                active: false,
                state: "Restored; publishing disabled".into(),
                error: String::new(),
                pending: None,
            },
        );
    }
    let mut jobs = std::mem::take(&mut candidate.recoveries);
    crate::restoration::discover(candidate, &mut jobs);
    candidate.recoveries = jobs;
    crate::restoration::assign_operations(candidate)?;
    if new_post {
        // PrepareEdit starts with a record from a subscription or a profile GET.
        candidate
            .recoveries
            .get_mut(&id)
            .context("Post recovery not scheduled")?
            .observed = Some(true);
        crate::publishing::validate(candidate)?;
    }
    Ok(id)
}
// Only advance a subscription. Its own signed high-water record can be
// newer or conflicting, in which case synchronization pauses the publisher.
fn follow_publication(
    manager: &mut PostManager,
    id: &str,
    key: &feedtorrent_bep::bep44::MutableKey,
    record: &SignedRecord,
    now: u64,
) -> Result<()> {
    let verified = record.verify(key)?;
    if manager
        .latest_record(id)?
        .is_none_or(|old| old.sequence < record.sequence)
    {
        manager.receive_record(id, verified, now)?;
    }
    Ok(())
}

/// Publication provenance is local state, not inferred from the shared author key.
pub fn synchronize(view: &View, manager: &mut PostManager, now: u64, wall_ms: u64) -> Result<()> {
    let mut read = Vec::new();
    for post in &view.posts {
        // A signature awaiting its first ACK is not a published post. Following it
        // would introduce a second publisher before the original operation finishes.
        if post.published_revision == 0 {
            if post.awaiting_observation && !manager.followed(&post.id) {
                manager.follow(&post.magnet, Config::default(), now)?;
            }
            continue;
        }
        let Some(record) = view.records.get(&post.id) else {
            continue;
        };
        let key = bep46::parse_magnet(&post.magnet)?;
        let new = !manager.followed(&post.id);
        if new {
            manager.follow(&post.magnet, Config::default(), now)?;
            // Backups can also contain a newer, canceled signature. Only
            // seed a subscription from the exact published edition.
            if post.published_sequence.as_deref() == Some(&record.sequence.to_string()) {
                follow_publication(manager, &post.id, &key, record, now)?;
                if !view.externally_adopted.contains(&post.id) {
                    read.push((post.id.clone(), record.clone()));
                }
            }
        }
        // The author may be the only observer of a newer signed revision.
        // Advance the reader too, without marking an external catalog read.
        if !new
            && view.externally_adopted.contains(&post.id)
            && post.published_sequence.as_deref() == Some(&record.sequence.to_string())
        {
            follow_publication(manager, &post.id, &key, record, now)?;
        }
        // While preparing, the second GET can still dispute the first.
        if let Some(record) = view
            .observed
            .get(&post.id)
            .filter(|_| post.operation.is_none())
        {
            follow_publication(manager, &post.id, &key, record, now)?;
        }
        if let Some(record) = view.local_records.get(&post.id) {
            if post.published_sequence.as_deref() == Some(&record.sequence.to_string()) {
                follow_publication(manager, &post.id, &key, record, now)?;
            }
            read.push((post.id.clone(), record.clone()));
        }
        if let Some(known) = manager.latest_record(&post.id)? {
            let verified = known.verify(&key)?;
            let Ok(hash) = bep46::decode_payload(verified.value()) else {
                continue;
            };
            let root = hex(&hash);
            if record.sequence == known.sequence
                && !view.externally_adopted.contains(&post.id)
                && view.published_roots.get(&post.id).and_then(|r| r.as_ref()) == Some(&root)
                && post
                    .published_sequence
                    .as_ref()
                    .is_none_or(|seq| seq == &known.sequence.to_string())
            {
                // Only the author's exact signed value can mark news read.
                // Two editions can share both the root and the sequence.
                read.push((post.id.clone(), record.clone()));
            }
        }
    }
    manager.observe_news(wall_ms)?;
    for (id, record) in read {
        manager.mark_publication_read(&id, &record)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use feedtorrent_bep::{
        bep44::{Bep44Signer, MutableKey},
        bep46::TorrentPointer,
    };
    use feedtorrent_keys::{Password, Vault};
    fn fixture() -> (Library, Bep44Signer, MutableKey, SignedRecord) {
        let signer = Bep44Signer::from_seed(&[47; 32]);
        let key = MutableKey::new(signer.public_key(), vec![0, 255]).unwrap();
        let record = SignedRecord::from_record(
            TorrentPointer::sign(&signer, [23; 20], 9007199254740993, key.salt().to_vec())
                .unwrap()
                .record(),
        );
        let library = Library {
            vault: Some(
                Vault::create_with_entropy(
                    &Password("ownership test password".into()),
                    [47; 32],
                    [19; 28],
                )
                .unwrap(),
            ),
            ..Library::default()
        };
        (library, signer, key, record)
    }
    #[test]
    fn absent_backup_post_is_recovered_only_on_edit_with_a_durable_fence() {
        let (library, _, key, record) = fixture();
        let magnet = bep46::format_magnet(&key);
        let id = hex(&key.target());
        assert!(library.posts.is_empty());
        assert!(matches(
            &library.vault.as_ref().unwrap().public_key,
            &magnet
        ));
        let mut prepared = prepare(
            &library,
            magnet.clone(),
            "Welcome!".into(),
            Some(record.clone()),
        )
        .unwrap();
        assert_eq!(library.posts.len(), 0);
        assert!(!prepared.posts[&id].active);
        assert_eq!(prepared.recoveries[&id].record.sequence, 9007199254740993);
        let operation = prepared.recoveries[&id].operation;
        assert!(operation > 0);
        let repeated = prepare(&prepared, magnet.clone(), "Other name".into(), None).unwrap();
        assert_eq!(
            serde_json::to_value(&prepared).unwrap(),
            serde_json::to_value(&repeated).unwrap()
        );
        let decoded: Library =
            serde_json::from_slice(&serde_json::to_vec(&prepared).unwrap()).unwrap();
        assert_eq!(decoded.recoveries[&id].operation, operation);
        assert!(crate::publishing::command(
            &prepared,
            crate::publishing::Command::SaveDraft {
                id: id.clone(),
                revision: 1,
                draft: Draft::new("overwrite".into())
            },
            Default::default(),
            0,
            [0; 64]
        )
        .is_err());
        prepared.posts.remove(&id);
        prepared.recoveries.remove(&id);
        let again = prepare(&prepared, magnet, "Welcome!".into(), Some(record)).unwrap();
        assert_ne!(again.recoveries[&id].operation, operation);
    }
    #[test]
    fn retired_owner_cannot_collect_a_catalog_needed_for_recovery() {
        use crate::retention::{self, Graph, SourceOrigin, Target};
        let (library, _, key, record) = fixture();
        let magnet = bep46::format_magnet(&key);
        let id = hex(&key.target());
        let hash = hex(&[23; 20]);
        let owner = format!("own:{id}");
        let mut graph = Graph::default();
        graph.claim(&owner, &hash, None).unwrap();
        let deletion = graph
            .begin(
                Target::Post {
                    post_kind: "own".into(),
                    id: id.clone(),
                },
                &graph.revision.to_string(),
            )
            .unwrap();
        let mut restored =
            prepare(&library, magnet.clone(), "Rescued".into(), Some(record)).unwrap();
        // The signed head needs protection even before lookup populates wanted.
        let view = crate::publishing::view(&restored, String::new());
        assert!(view.retention[&id].contains(&hash));
        let job = restored.recoveries.get_mut(&id).unwrap();
        job.begin(&magnet, None).unwrap();
        let operation = job.operation;
        let child = hex(&[24; 20]);
        job.wanted.insert(child.clone(), None);
        let view = crate::publishing::view(&restored, String::new());
        assert!(view.retention[&id].contains(&child));
        let claim = |graph: &Graph, operation| {
            retention::source_claim(
                graph,
                &hash,
                Some(&SourceOrigin::Recovery {
                    id: id.clone(),
                    operation,
                    hash: hash.clone(),
                }),
                Some(&view),
                false,
                false,
                false,
            )
        };
        assert!(claim(&graph, operation)
            .unwrap()
            .apply(&mut graph, &hash)
            .is_err());
        graph.detach(deletion).unwrap();
        assert!(graph.may_delete(deletion, &hash));
        assert!(claim(&graph, operation + 1).is_err());
        assert!(graph.claim(&owner, &hash, None).is_err());
        claim(&graph, operation)
            .unwrap()
            .apply(&mut graph, &hash)
            .unwrap();
        assert!(!graph.may_delete(deletion, &hash));
    }

    #[test]
    fn key_salt_and_signature_are_checked_without_changing_the_library() {
        let (library, signer, key, mut record) = fixture();
        let before = serde_json::to_vec(&library).unwrap();
        let foreign = MutableKey::new(
            Bep44Signer::from_seed(&[48; 32]).public_key(),
            key.salt().to_vec(),
        )
        .unwrap();
        assert!(!matches(
            &library.vault.as_ref().unwrap().public_key,
            &bep46::format_magnet(&foreign)
        ));
        assert!(prepare(
            &library,
            bep46::format_magnet(&foreign),
            "Foreign".into(),
            Some(record.clone())
        )
        .is_err());
        let another = MutableKey::new(signer.public_key(), vec![1, 255]).unwrap();
        assert!(prepare(
            &library,
            bep46::format_magnet(&another),
            "Wrong salt".into(),
            Some(record.clone())
        )
        .is_err());
        record.signature[0] ^= 1;
        assert!(prepare(
            &library,
            bep46::format_magnet(&key),
            "Bad signature".into(),
            Some(record)
        )
        .is_err());
        assert!(prepare(
            &library,
            bep46::format_magnet(&key),
            "Unresolved".into(),
            None
        )
        .is_err());
        assert_eq!(before, serde_json::to_vec(&library).unwrap());
    }
    #[test]
    fn an_existing_edited_draft_is_never_replaced() {
        let (library, _, key, record) = fixture();
        let magnet = bep46::format_magnet(&key);
        let id = hex(&key.target());
        let mut current =
            prepare(&library, magnet.clone(), "Welcome!".into(), Some(record)).unwrap();
        current.recoveries.clear();
        current.posts.get_mut(&id).unwrap().draft.pages[0].body = "Unpublished local work".into();
        let before = serde_json::to_vec(&current).unwrap();
        assert_eq!(
            before,
            serde_json::to_vec(&prepare(&current, magnet, "Remote title".into(), None).unwrap())
                .unwrap()
        );
    }
    #[test]
    fn a_matching_root_does_not_make_another_signed_edition_local() {
        let (library, signer, key, local) = fixture();
        let magnet = bep46::format_magnet(&key);
        let id = hex(&key.target());
        let mut current =
            prepare(&library, magnet.clone(), "Post".into(), Some(local.clone())).unwrap();
        current.recoveries.clear();
        let own = current.posts.get_mut(&id).unwrap();
        own.published_revision = 1;
        own.signed_revision = 1;
        own.published_sequence = Some(local.sequence);
        own.pages.insert(
            1,
            crate::publishing::PageRef {
                hash: hex(&[23; 20]),
                fingerprint: String::new(),
            },
        );
        current.local_records.insert(id.clone(), local.clone());
        let value = [b"d2:ih20:".as_slice(), &[23; 20], b"1:xi1ee"].concat();
        let other = signer
            .sign(
                feedtorrent_bep::bep44::BencodedValue::parse(&value).unwrap(),
                local.sequence,
                key.salt().to_vec(),
            )
            .unwrap();
        for (record, unread) in [(local.verify(&key).unwrap(), 0), (other, 1)] {
            let mut reader = PostManager::new();
            reader.follow(&magnet, Config::default(), 0).unwrap();
            reader.receive_record(&id, record, 1).unwrap();
            reader.observe_news(1).unwrap();
            assert_eq!(reader.news_unread(), 1);
            let view = crate::publishing::view(&current, String::new());
            assert_eq!(view.published_roots[&id], Some(hex(&[23; 20])));
            synchronize(&view, &mut reader, 2, 2).unwrap();
            assert_eq!(reader.news_unread(), unread);
        }
    }

    #[test]
    fn own_posts_follow_and_local_signatures_mark_only_their_exact_news_read() {
        let (library, signer, key, baseline) = fixture();
        let magnet = bep46::format_magnet(&key);
        let id = hex(&key.target());
        let mut current = prepare(
            &library,
            magnet.clone(),
            "Welcome!".into(),
            Some(baseline.clone()),
        )
        .unwrap();
        current.recoveries.clear();
        current.posts.get_mut(&id).unwrap().published_revision = 1;
        current.posts.get_mut(&id).unwrap().published_sequence = Some(baseline.sequence);
        let mut manager = PostManager::new();
        synchronize(
            &crate::publishing::view(&current, String::new()),
            &mut manager,
            1,
            1,
        )
        .unwrap();
        assert!(manager.followed(&id));
        assert_eq!(manager.news_unread(), 0);
        let config = Config {
            name: "Custom".into(),
            mode: feedtorrent_posts::Mode::MirrorAll,
            automatic_limit: None,
        };
        manager.configure(&id, config.clone()).unwrap();
        let remote = SignedRecord::from_record(
            TorrentPointer::sign(
                &signer,
                [24; 20],
                baseline.sequence + 1,
                key.salt().to_vec(),
            )
            .unwrap()
            .record(),
        );
        manager
            .receive_record(&id, remote.verify(&key).unwrap(), 3)
            .unwrap();
        synchronize(
            &crate::publishing::view(&current, String::new()),
            &mut manager,
            4,
            4,
        )
        .unwrap();
        assert_eq!(manager.news_unread(), 1);
        let remote_anchor = manager.news_page(0, None, true).unwrap().anchor;
        let local = SignedRecord::from_record(
            TorrentPointer::sign(
                &signer,
                [25; 20],
                baseline.sequence + 2,
                key.salt().to_vec(),
            )
            .unwrap()
            .record(),
        );
        current.posts.get_mut(&id).unwrap().published_sequence = Some(local.sequence);
        current.local_records.insert(id.clone(), local.clone());
        current.posts.get_mut(&id).unwrap().record = Some(local.clone());
        synchronize(
            &crate::publishing::view(&current, String::new()),
            &mut manager,
            5,
            5,
        )
        .unwrap();
        assert_eq!(
            manager.news_unread(),
            0,
            "the current version is local and read"
        );
        assert_eq!(manager.news_page(0, None, true).unwrap().total, 0);
        let remote_page = manager.news_page(0, Some(&remote_anchor), true).unwrap();
        assert_eq!(remote_page.entries[0].sequence, remote.sequence.to_string());
        assert!(!remote_page.entries[0].read);
        let view = manager.views().pop().unwrap();
        assert_eq!(view.local_name, config.name);
        assert_eq!(view.automatic_limit, None);
        let exported = crate::backup::export_library(&current, false).unwrap();
        assert!(exported.local_records.is_empty());
        assert!(exported.recoveries.is_empty());
        let mut other = PostManager::new();
        other.follow(&magnet, Config::default(), 0).unwrap();
        other
            .receive_record(&id, baseline.verify(&key).unwrap(), 1)
            .unwrap();
        other.observe_news(1).unwrap();
        other.mark_publication_read(&id, &baseline).unwrap();
        other
            .receive_record(&id, local.verify(&key).unwrap(), 2)
            .unwrap();
        synchronize(
            &crate::publishing::view(&exported, String::new()),
            &mut other,
            3,
            3,
        )
        .unwrap();
        assert_eq!(
            other.news_unread(),
            1,
            "another device does not inherit local provenance"
        );
    }
}

#[cfg(test)]
mod publication_boundary_tests {
    use super::*;
    use feedtorrent_bep::{
        bep44::{Bep44Signer, MutableKey},
        bep46::TorrentPointer,
    };
    use feedtorrent_keys::{Password, Vault};
    #[test]
    fn unsigned_and_unacknowledged_posts_do_not_start_a_second_publisher() {
        let signer = Bep44Signer::from_seed(&[47; 32]);
        let key = MutableKey::new(signer.public_key(), vec![7]).unwrap();
        let id = hex(&key.target());
        let record = SignedRecord::from_record(
            TorrentPointer::sign(&signer, [23; 20], 0, key.salt().to_vec())
                .unwrap()
                .record(),
        );
        let library = Library {
            vault: Some(
                Vault::create_with_entropy(
                    &Password("ownership boundary".into()),
                    [47; 32],
                    [19; 28],
                )
                .unwrap(),
            ),
            ..Library::default()
        };
        let mut library = prepare(
            &library,
            bep46::format_magnet(&key),
            "Pending".into(),
            Some(record.clone()),
        )
        .unwrap();
        library.recoveries.clear();
        library.local_records.insert(id.clone(), record);
        let mut manager = PostManager::new();
        synchronize(
            &crate::publishing::view(&library, String::new()),
            &mut manager,
            1,
            1,
        )
        .unwrap();
        assert!(!manager.followed(&id));
        let post = library.posts.get_mut(&id).unwrap();
        post.published_revision = 1;
        post.published_sequence = Some(0);
        synchronize(
            &crate::publishing::view(&library, String::new()),
            &mut manager,
            2,
            2,
        )
        .unwrap();
        assert!(manager.followed(&id));
        manager.notice(&id, "Conflicting signed version".into());
        synchronize(
            &crate::publishing::view(&library, String::new()),
            &mut manager,
            3,
            3,
        )
        .unwrap();
        assert!(manager.views()[0]
            .error
            .contains("Conflicting signed version"));
    }
}
