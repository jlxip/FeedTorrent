use anyhow::{bail, Result};
use feedtorrent_bep::bep46;
use feedtorrent_posts::hex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Names(BTreeMap<String, String>);

impl Names {
    pub fn set(&mut self, key: &str, name: &str) -> Result<()> {
        let key = key.trim();
        if key.len() != 64 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            bail!("Expected a 32-byte hexadecimal public key");
        }
        let name = name.trim();
        if name.chars().count() > 256 {
            bail!("Name must have at most 256 characters");
        }
        let key = key.to_ascii_lowercase();
        if name.is_empty() {
            self.0.remove(&key);
        } else {
            self.0.insert(key, name.into());
        }
        Ok(())
    }

    pub fn effective(&self) -> BTreeMap<String, String> {
        let initial = bep46::parse_magnet(crate::first_run::MAGNET).expect("initial post magnet");
        let mut names = self.0.clone();
        names
            .entry(hex(&initial.public_key()))
            .or_insert_with(|| "jlxip".into());
        names
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_overrides_are_persisted_and_keys_are_canonical() {
        let key = hex(&bep46::parse_magnet(crate::first_run::MAGNET)
            .unwrap()
            .public_key());
        let mut names = Names::default();
        assert_eq!(names.effective()[&key], "jlxip");
        assert_eq!(serde_json::to_string(&names).unwrap(), "{}");
        assert!(names.set("invalid key", "new").is_err());
        assert!(names.set(&key, &"界".repeat(257)).is_err());
        names.set(&key.to_ascii_uppercase(), "  Example  ").unwrap();
        let data = serde_json::to_string(&names).unwrap();
        let mut loaded: Names = serde_json::from_str(&data).unwrap();
        assert_eq!(loaded.effective()[&key], "Example");
        loaded.set(&key, "  ").unwrap();
        assert_eq!(loaded.effective()[&key], "jlxip");
        assert_eq!(serde_json::to_string(&loaded).unwrap(), "{}");
    }
}
