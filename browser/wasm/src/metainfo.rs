//! Web-only boundary between draft entries and immutable OPFS sources.
use super::*;
use feedtorrent_core::{application::State, capabilities::Capabilities};
use feedtorrent_posts::publishing::{Entry, StoredMetainfo};
use sha2::{Digest, Sha256};

fn identify(bytes: &[u8], source: String) -> Result<StoredMetainfo> {
    let bep49::ItemContent::Torrent(item) = bep49::inspect_item(bytes) else {
        bail!("Invalid torrent metadata");
    };
    Capabilities::web().check_private(item.is_private())?;
    let data = StoredMetainfo {
        source,
        length: bytes.len(),
        infohash: hex(&item.infohash()),
        sha256: hex(&Sha256::digest(bytes)),
    };
    Ok(data)
}

// The Worker copies each distinct payload directly out of WASM memory and
// flushes it before returning the candidate checkpoint to the application.
#[cfg(target_arch = "wasm32")]
fn stage(source: &str, bytes: &[u8]) -> Result<()> {
    #[link(wasm_import_module = "host")]
    extern "C" {
        fn stage_metainfo(name: *const u8, len: usize, data: *const u8, count: usize);
    }
    unsafe { stage_metainfo(source.as_ptr(), source.len(), bytes.as_ptr(), bytes.len()) };
    Ok(())
}
#[cfg(not(target_arch = "wasm32"))]
fn stage(_: &str, _: &[u8]) -> Result<()> {
    bail!("Browser source unavailable")
}

fn store(entry: &mut Entry, from_opfs: bool) -> Result<()> {
    let Entry::Torrent {
        name,
        data: bytes,
        original,
    } = entry
    else {
        return Ok(());
    };
    let mut data = identify(bytes, String::new())?;
    if let Some(file) = original.as_ref().filter(|_| from_opfs) {
        // Import and recovery have just read this exact file.
        data.source.clone_from(&file.source);
    } else {
        // An older checkpoint may be the only good copy. Never overwrite its
        // original source, even if it is missing or has since changed.
        data.source = format!("sources/meta-{}", data.sha256);
        stage(&data.source, bytes)?;
        if let Some(file) = original {
            file.source.clone_from(&data.source);
        }
    }
    data.validate()?;
    *entry = Entry::StoredTorrent {
        name: std::mem::take(name),
        data,
        original: original.take(),
    };
    Ok(())
}

pub fn store_draft(draft: &mut Draft, from_opfs: bool) -> Result<()> {
    let mut converted = false;
    for entry in draft.pages.iter_mut().flat_map(|page| &mut page.entries) {
        if matches!(entry, Entry::Torrent { .. }) {
            store(entry, from_opfs)?;
            converted = true;
        }
    }
    if converted {
        // A changed source path counts towards the draft limit. Never commit
        // a migrated checkpoint that would be rejected on the next startup.
        draft.validate()?;
    }
    Ok(())
}

pub fn store_state(state: &mut State, from_opfs: bool) -> Result<()> {
    for post in state.library.posts.values_mut() {
        store_draft(&mut post.draft, from_opfs)?;
        if let Some(pending) = &mut post.pending {
            store_draft(&mut pending.draft, from_opfs)?;
        }
    }
    for item in state.creation.drafts.values_mut() {
        store_draft(&mut item.draft, from_opfs)?;
    }
    for job in state
        .library
        .recoveries
        .values_mut()
        .chain(state.restorations.values_mut())
    {
        for entry in job.entries_mut() {
            store(entry, from_opfs)?;
        }
    }
    Ok(())
}

pub fn read(data: &StoredMetainfo) -> Result<Vec<u8>> {
    data.validate()?;
    let mut file = HostFile {
        name: data.source.clone(),
        offset: 0,
        length: data.length as u64,
    };
    let mut bytes = vec![0; data.length];
    file.read_exact(&mut bytes)?;
    if identify(&bytes, data.source.clone())? != *data {
        bail!("Torrent metadata does not match the saved reference");
    }
    Ok(bytes)
}

pub fn for_build(mut draft: Draft) -> Result<Draft> {
    draft.validate()?;
    for entry in draft.pages.iter_mut().flat_map(|page| &mut page.entries) {
        if let Entry::StoredTorrent {
            name,
            data,
            original,
        } = entry
        {
            let bytes = read(data)?;
            *entry = Entry::Torrent {
                name: std::mem::take(name),
                data: bytes,
                original: original.take(),
            };
        }
    }
    Capabilities::web().check_draft(&draft)?;
    Ok(draft)
}
