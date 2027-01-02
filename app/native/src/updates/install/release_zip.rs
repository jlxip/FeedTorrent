use super::MAX_UNPACKED;
use crate::platform_fs;
use anyhow::{bail, Context, Result};
use std::{
    collections::BTreeMap,
    io::{Cursor, Read, Seek, SeekFrom},
    path::Path,
};

const DIRECTORY_OR_REPARSE_POINT: u16 = 0x410;
const REQUIRED: [&str; 5] = [
    "feedtorrent.exe",
    "BUILD-INFO.json",
    "THIRD_PARTY.json",
    "licenses/FEEDTORRENT-LICENSE",
    "licenses/FEEDTORRENT-BEP-LICENSE",
];

// A release has one exact root, three files and an ASCII license tree.
// Check aliases for directory components as well as for the final filename.
#[derive(Default)]
struct Names(BTreeMap<String, (String, bool)>);

impl Names {
    fn insert(&mut self, root: &str, name: &str) -> Result<()> {
        let path = name
            .strip_prefix(root)
            .and_then(|s| s.strip_prefix('/'))
            .context("Unexpected Windows package root")?;
        if path.len() > 1024
            || path.split('/').count() > 8
            || (!REQUIRED[..3].contains(&path) && !path.starts_with("licenses/"))
        {
            bail!("Unexpected Windows package entry");
        }
        let mut prefix = String::new();
        for part in path.split('/') {
            if part.is_empty()
                || part.len() > 255
                || part.ends_with('.')
                || !part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._+-".contains(&c))
            {
                bail!("Unsafe Windows package path");
            }
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(part);
            let dir = prefix != path;
            match self.0.get(&prefix.to_ascii_lowercase()) {
                Some((existing, true)) if dir && existing == &prefix => {}
                Some(_) => bail!("Duplicate or ambiguous Windows package path"),
                None => {
                    self.0
                        .insert(prefix.to_ascii_lowercase(), (prefix.clone(), dir));
                }
            }
        }
        platform_fs::validate_member(Path::new(path))?;
        Ok(())
    }

    fn complete(&self) -> Result<()> {
        for name in REQUIRED {
            if !matches!(self.0.get(&name.to_ascii_lowercase()), Some((s, false)) if s == name) {
                bail!("Windows package is missing {name}");
            }
        }
        Ok(())
    }
}

// Windows x64 can launch 32-bit programs too, so --version alone cannot
// establish that the package targets the installed architecture.
pub(super) fn verify_executable(mut file: impl Read + Seek) -> Result<()> {
    let mut dos = [0; 64];
    file.read_exact(&mut dos)?;
    let offset = u32::from_le_bytes(dos[60..64].try_into().unwrap());
    if !dos.starts_with(b"MZ") || offset < 64 {
        bail!("Invalid Windows executable");
    }
    file.seek(SeekFrom::Start(offset.into()))?;
    let mut pe = [0; 26];
    file.read_exact(&mut pe)?;
    if !pe.starts_with(b"PE\0\0\x64\x86") || pe[24..26] != [0x0b, 0x02] {
        bail!("Expected an x64 PE32+ executable");
    }
    Ok(())
}

pub(super) fn extract(stage: &Path, root: &str, bytes: &[u8]) -> Result<()> {
    // Reuse only the ZIP container checks: original entry count (before
    // zip's name index can collapse duplicates), contiguous records, no links.
    let mut zip = feedtorrent_core::backup::archive::checked_zip(Cursor::new(bytes), 10_000)
        .map_err(|_| anyhow::anyhow!("Invalid Windows release ZIP"))?;
    let mut names = Names::default();
    let mut total = 0u64;
    for i in 0..zip.len() {
        let entry = zip.by_index_raw(i)?;
        let name = entry.name_raw();
        let decoded_name = entry.name()?;
        if entry.size() == 0
            && REQUIRED
                .iter()
                .any(|file| decoded_name == format!("{root}/{file}"))
        {
            bail!("Empty required Windows package file");
        }
        let start = usize::try_from(entry.header_start())?;
        let central = usize::try_from(entry.central_header_start())?;
        // The release writer emits ordinary files with matching local and
        // central names and no data descriptors, alternate names or extras.
        let local = bytes.get(start..start + 30).context("Missing ZIP header")?;
        let directory = bytes
            .get(central..central + 46)
            .context("Missing ZIP directory")?;
        let attributes = u16::from_le_bytes([directory[38], directory[39]]);
        if local[6..8] != [0, 0]
            || entry.compression() != zip::CompressionMethod::Deflated
            || !entry.comment().is_empty()
            || local[6..10] != directory[8..12]
            || local[14..30] != directory[16..32]
            || local[28..30] != [0, 0]
            || bytes.get(start + 30..start + 30 + name.len()) != Some(name)
            || entry.extra_data().is_some_and(|extra| !extra.is_empty())
            || attributes & DIRECTORY_OR_REPARSE_POINT != 0
        {
            bail!("Invalid Windows ZIP entry header");
        }
        names.insert(root, &decoded_name)?;
        total = total
            .checked_add(entry.size())
            .context("Package size overflow")?;
        if total > MAX_UNPACKED {
            bail!("Unpacked package exceeds 1 GiB");
        }
    }
    names.complete()?;

    for i in 0..zip.len() {
        let entry = zip.by_index(i)?;
        let path = entry
            .name()?
            .split('/')
            .fold(stage.to_owned(), |p, name| p.join(name));
        platform_fs::private_dir_all(path.parent().unwrap())?;
        let mut file = platform_fs::private_file(&path)?;
        let size = entry.size();
        if std::io::copy(&mut entry.take(size + 1), &mut file)? != size {
            bail!("Windows package entry length mismatch");
        }
        file.sync_all()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Write};
    use zip::{write::SimpleFileOptions, ZipWriter};

    #[test]
    fn rejects_windows_aliases_and_partial_layouts() {
        let mut names = Names::default();
        for entry in [
            "root/../escape",
            "root/licenses//file",
            "root/licenses/../file",
            "root/licenses/a./file",
            "root/licenses/a /file",
            "root/licenses/name:stream",
            r"root/licenses/..\outside",
            "root/licenses/SHORT~1",
            "root/FEEDTORRENT.EXE",
            "other/feedtorrent.exe",
        ] {
            assert!(names.insert("root", entry).is_err(), "{entry}");
        }
        names.insert("root", "root/licenses/Alpha/one").unwrap();
        assert!(names.insert("root", "root/licenses/ALPHA/two").is_err());
        assert!(names.insert("root", "root/licenses/Alpha").is_err());
        assert!(names.insert("root", "root/licenses/Alpha/ONE").is_err());
        assert!(names.complete().is_err());
    }

    #[cfg(windows)]
    #[test]
    fn rejects_dos_device_names_even_with_extensions() {
        for entry in ["NUL.txt", "aux.dat", "COM1.exe", "LPT9"] {
            let name = format!("root/licenses/{entry}");
            assert!(Names::default().insert("root", &name).is_err());
        }
    }

    #[test]
    fn checks_machine_and_optional_header_before_running_the_program() {
        let mut bytes = vec![0; 90];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[60] = 64;
        bytes[64..70].copy_from_slice(b"PE\0\0\x64\x86");
        bytes[88..].copy_from_slice(&[0x0b, 0x02]);
        verify_executable(Cursor::new(&bytes)).unwrap();
        for index in [0, 60, 64, 68, 89] {
            bytes[index] ^= 0xff;
            assert!(verify_executable(Cursor::new(&bytes)).is_err());
            bytes[index] ^= 0xff;
        }
    }

    #[test]
    fn extracts_only_consistent_windows_packages() {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let options =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for path in REQUIRED {
            zip.start_file(format!("root/{path}"), options).unwrap();
            zip.write_all(b"test bytes").unwrap();
        }
        let mut bytes = zip.finish().unwrap().into_inner();
        let dir = std::env::temp_dir().join(format!(
            "ft-release-zip-{}",
            crate::updates::random_id().unwrap()
        ));
        platform_fs::private_dir(&dir).unwrap();
        extract(&dir, "root", &bytes).unwrap();
        assert_eq!(
            fs::read(dir.join("root").join("feedtorrent.exe")).unwrap(),
            b"test bytes"
        );
        fs::remove_dir_all(&dir).unwrap();
        // Compressed entries and unambiguous ASCII names need no flags.
        bytes[6] = 8;
        assert!(extract(&dir, "root", &bytes).is_err());
        assert!(!dir.exists());
        bytes[6] = 0;
        bytes[30] = b'X';
        assert!(extract(&dir, "root", &bytes).is_err());
        assert!(!dir.exists());
    }
}
