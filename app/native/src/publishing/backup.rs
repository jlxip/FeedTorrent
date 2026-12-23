use super::*;
use crate::{author, storage};
use feedtorrent_core::{backup::archive, creation as drafts};
use feedtorrent_posts::publishing::{Entry, SourceFile, StoredMetainfo};
use sha2::{Digest, Sha256};
#[cfg(test)]
use std::io::Cursor;
use std::{
    io::{self, Seek},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

mod export;
mod legacy;
mod packages;
mod restore;
#[cfg(test)]
mod tests;

pub(super) use export::export;
pub(super) use restore::import_reader;

type Entries = BTreeMap<String, PathBuf>;
const MAX_METAINFO: u64 = feedtorrent_bep::bep49::MAX_METAINFO as u64;
const MAX_ENTRIES: usize = 1_000_000;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Unbound {
    revision: u64,
    post: bool,
    profile: bool,
    draft: Draft,
}

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn scratch(dir: &Path) -> Result<Scratch> {
    let path = dir.join(format!(".restore-{}", nonce()?));
    fs::DirBuilder::new().mode(0o700).create(&path)?;
    Ok(Scratch(path))
}

fn nonce() -> Result<String> {
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|_| anyhow!("Cannot obtain backup entropy"))?;
    Ok(hex(&random))
}

fn create(path: &Path) -> Result<File> {
    Ok(OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)?)
}

fn digest_name(name: &str) -> bool {
    name.len() == 64
        && name
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn copy_checked(mut input: impl Read, mut output: impl Write, length: u64) -> Result<String> {
    let mut buffer = [0; 65536];
    let mut hash = Sha256::new();
    let mut left = length;
    loop {
        let n = input.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        left = left
            .checked_sub(n as u64)
            .context("Backup entry exceeds declared size")?;
        hash.update(&buffer[..n]);
        output.write_all(&buffer[..n])?;
    }
    if left != 0 {
        bail!("Incomplete backup entry");
    }
    Ok(hex(&hash.finalize()))
}

fn owned_hashes(post: &Owned) -> impl Iterator<Item = &String> {
    post.history
        .iter()
        .chain(post.pages.values().map(|p| &p.hash))
        .chain(
            post.published
                .iter()
                .flat_map(|p| p.pages.values().map(|p| &p.hash)),
        )
}

#[cfg(test)]
pub(super) fn import(
    dir: &Path,
    current: &Library,
    bytes: &[u8],
    password: &Password,
) -> Result<Library> {
    import_reader(dir, current, Cursor::new(bytes), password)
}

fn read_metainfo(path: &Path) -> Result<Vec<u8>> {
    let mut data = vec![];
    File::open(path)?
        .take(MAX_METAINFO + 1)
        .read_to_end(&mut data)?;
    if data.len() as u64 > MAX_METAINFO {
        bail!("Backup metainfo exceeds 8 MiB");
    }
    Ok(data)
}
