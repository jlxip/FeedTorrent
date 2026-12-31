use super::*;
#[cfg(test)]
use feedtorrent_core::organization::Node;
use feedtorrent_core::organization::Organization as State;
pub use feedtorrent_core::organization::{Input, View};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Organization(pub State);
impl std::ops::Deref for Organization {
    type Target = State;
    fn deref(&self) -> &State {
        &self.0
    }
}
impl std::ops::DerefMut for Organization {
    fn deref_mut(&mut self) -> &mut State {
        &mut self.0
    }
}
impl Organization {
    pub fn load(dir: &Path) -> Result<Self> {
        Ok(crate::post_state::load(dir)?.organization)
    }
    fn commit(&mut self, dir: &Path, next: State) -> Result<()> {
        if next.revision == self.revision {
            return Ok(());
        }
        let mut state = crate::post_state::load(dir)?;
        state.organization = Self(next.clone());
        state.save(dir)?;
        self.0 = next;
        Ok(())
    }
    pub fn sync(&mut self, dir: &Path, input: Vec<Input>) -> Result<()> {
        let mut next = self.0.clone();
        next.synchronize(input)?;
        self.commit(dir, next)
    }
    pub fn change(
        &mut self,
        dir: &Path,
        revision: &str,
        key: &str,
        action: &str,
        parent: Option<String>,
        before: Option<String>,
    ) -> Result<()> {
        let mut next = self.0.clone();
        next.change(revision, key, action, parent, before)?;
        self.commit(dir, next)
    }
}

pub fn now_us() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static LAST: AtomicU64 = AtomicU64::new(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros()
        .min(u64::MAX as u128 - 1) as u64;
    let previous = LAST
        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |old| {
            Some(now.max(old.saturating_add(1)))
        })
        .unwrap();
    now.max(previous.saturating_add(1))
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!(
                "post-organization-{}-{}",
                std::process::id(),
                now_us()
            ));
            fs::create_dir(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn key(n: u64) -> String {
        format!(
            "{}:{n:040x}",
            if n.is_multiple_of(2) {
                "own"
            } else {
                "followed"
            }
        )
    }
    fn input(n: u64, stamp: u64) -> Input {
        Input {
            key: key(n),
            stamp: stamp.to_string(),
            changed_at: stamp,
        }
    }
    fn sync(o: &mut Organization, p: &Path, values: &[(u64, u64)]) {
        o.sync(p, values.iter().map(|&(n, s)| input(n, s)).collect())
            .unwrap();
    }
    fn change(
        o: &mut Organization,
        p: &Path,
        n: u64,
        action: &str,
        parent: Option<u64>,
        before: Option<u64>,
    ) -> Result<()> {
        o.change(
            p,
            &o.revision.to_string(),
            &key(n),
            action,
            parent.map(key),
            before.map(key),
        )
    }
    fn siblings(o: &Organization, parent: Option<u64>, archived: bool) -> Vec<String> {
        o.nodes
            .iter()
            .filter(|n| n.parent == parent.map(key) && n.archived == archived)
            .map(|n| n.key.clone())
            .collect()
    }
    #[test]
    fn migration_manual_order_activity_and_restart() {
        let t = Temp::new();
        let p = &t.0;
        let mut o = Organization::load(p).unwrap();
        sync(&mut o, p, &[(1, 1), (2, 1), (3, 1)]);
        assert_eq!(siblings(&o, None, false), vec![key(1), key(2), key(3)]);
        change(&mut o, p, 3, "move", None, Some(1)).unwrap();
        let revision = o.revision;
        sync(&mut o, p, &[(1, 1), (2, 1), (3, 1)]);
        assert_eq!(o.revision, revision);
        assert_eq!(siblings(&o, None, false), vec![key(3), key(1), key(2)]);
        sync(&mut o, p, &[(1, 1), (2, 2), (3, 1)]);
        assert_eq!(siblings(&o, None, false), vec![key(2), key(3), key(1)]);
        let restored = Organization::load(p).unwrap();
        assert_eq!(restored.nodes, o.nodes);
        assert_eq!(restored.revision, o.revision);
        sync(&mut o, p, &[(1, 1), (2, 2), (3, 1), (4, 3)]);
        assert_eq!(siblings(&o, None, false)[0], key(4));
    }
    #[test]
    fn child_activity_does_not_bump_ancestors_and_rejects_cycles() {
        let t = Temp::new();
        let p = &t.0;
        let mut o = Organization::default();
        sync(&mut o, p, &[(1, 1), (2, 1), (3, 1), (4, 1)]);
        change(&mut o, p, 3, "move", Some(2), None).unwrap();
        change(&mut o, p, 4, "move", Some(2), Some(3)).unwrap();
        let roots = siblings(&o, None, false);
        sync(&mut o, p, &[(1, 1), (2, 1), (3, 2), (4, 1)]);
        assert_eq!(siblings(&o, Some(2), false), vec![key(3), key(4)]);
        assert_eq!(siblings(&o, None, false), roots);
        assert!(change(&mut o, p, 2, "move", Some(3), None).is_err());
        assert!(change(&mut o, p, 2, "move", Some(2), None).is_err());
        assert!(change(&mut o, p, 2, "move", Some(999), None).is_err());
    }
    #[test]
    fn archive_activity_restore_and_parent_removal() {
        let t = Temp::new();
        let p = &t.0;
        let mut o = Organization::default();
        sync(&mut o, p, &[(1, 1), (2, 1), (3, 1), (4, 1)]);
        change(&mut o, p, 2, "move", Some(1), None).unwrap();
        change(&mut o, p, 3, "move", Some(2), None).unwrap();
        change(&mut o, p, 2, "archive", None, None).unwrap();
        assert!(o.nodes.iter().find(|n| n.key == key(3)).unwrap().archived);
        sync(&mut o, p, &[(1, 1), (2, 2), (3, 2), (4, 1)]);
        assert_eq!(siblings(&o, None, true), vec![key(2)]);
        change(&mut o, p, 2, "restore", None, None).unwrap();
        assert_eq!(siblings(&o, Some(1), false), vec![key(2)]);
        change(&mut o, p, 2, "archive", None, None).unwrap();
        change(&mut o, p, 1, "archive", None, None).unwrap();
        change(&mut o, p, 2, "restore", None, None).unwrap();
        assert_eq!(siblings(&o, None, false)[0], key(2));
        sync(&mut o, p, &[(1, 1), (3, 2), (4, 1)]);
        assert!(o
            .nodes
            .iter()
            .find(|n| n.key == key(3))
            .unwrap()
            .parent
            .is_none());
        assert!(!o.nodes.iter().find(|n| n.key == key(3)).unwrap().archived);
    }
    #[test]
    fn promotion_preserves_order_and_optimistic_conflicts_are_atomic() {
        let t = Temp::new();
        let p = &t.0;
        let mut o = Organization::default();
        sync(&mut o, p, &[(1, 1), (2, 1), (3, 1), (4, 1)]);
        change(&mut o, p, 2, "move", Some(1), None).unwrap();
        change(&mut o, p, 3, "move", Some(1), None).unwrap();
        let stale = o.revision.to_string();
        change(&mut o, p, 4, "move", None, Some(1)).unwrap();
        let before = o.nodes.clone();
        assert!(o.change(p, &stale, &key(1), "archive", None, None).is_err());
        assert_eq!(o.nodes, before);
        sync(&mut o, p, &[(2, 1), (3, 1), (4, 1)]);
        assert_eq!(siblings(&o, None, false), vec![key(4), key(2), key(3)]);
        let bad = p.join("file");
        fs::write(&bad, b"blocked").unwrap();
        let revision = o.revision;
        assert!(change(&mut o, &bad, 3, "archive", None, None).is_err());
        assert_eq!(o.revision, revision);
    }
    #[test]
    fn promotion_keeps_the_parent_slot_after_moving_whole_branches() {
        let t = Temp::new();
        let p = &t.0;
        let mut o = Organization::default();
        sync(&mut o, p, &[(1, 1), (2, 1), (3, 1), (4, 1), (5, 1)]);
        change(&mut o, p, 3, "move", Some(1), None).unwrap();
        change(&mut o, p, 5, "move", Some(1), None).unwrap();
        change(&mut o, p, 1, "move", None, None).unwrap();
        change(&mut o, p, 4, "move", None, None).unwrap();
        assert_eq!(siblings(&o, None, false), vec![key(2), key(1), key(4)]);
        sync(&mut o, p, &[(2, 1), (3, 1), (4, 1), (5, 1)]);
        assert_eq!(
            siblings(&o, None, false),
            vec![key(2), key(3), key(5), key(4)]
        );
    }
    #[test]
    fn legacy_surplus_preserves_archives_and_fills_vacancies() {
        let mut state = State::default();
        let entries = |start| (start..=1025).map(|id| input(id, 1)).collect();
        state.synchronize(entries(1)).unwrap();
        assert_eq!(state.nodes.len(), 1024);
        assert!(!state.stamps.contains_key(&key(1025)));
        state
            .change(&state.revision.to_string(), &key(2), "archive", None, None)
            .unwrap();
        let archived = state.clone();
        state.synchronize(entries(1)).unwrap();
        assert_eq!(state, archived);
        state.synchronize(entries(2)).unwrap();
        assert!(state.nodes.iter().any(|n| n.key == key(2) && n.archived));
        assert!(state.nodes.iter().any(|n| n.key == key(1025)));
        assert_eq!(state.nodes.len(), 1024);
        state.validate().unwrap();
    }
    #[test]
    fn depth_limit_and_corrupt_state_are_rejected() {
        let t = Temp::new();
        let p = &t.0;
        let mut o = Organization(State {
            nodes: (1..=65)
                .map(|n| Node {
                    key: key(n),
                    parent: if n == 1 { None } else { Some(key(n - 1)) },
                    archived: false,
                    restore_parent: None,
                })
                .collect(),
            ..State::default()
        });
        assert!(o.validate().is_err());
        o.nodes.pop();
        o.validate().unwrap();
        fs::write(p.join("posts.json"), b"broken").unwrap();
        assert!(Organization::load(p).is_err());
        assert_eq!(fs::read(p.join("posts.json")).unwrap(), b"broken");
    }
    #[test]
    fn transient_unresolved_versions_and_mixed_identical_identities() {
        let t = Temp::new();
        let p = &t.0;
        let mut o = Organization::default();
        let id = format!("{:040x}", 1);
        o.sync(
            p,
            vec![
                input(1, 1),
                Input {
                    key: format!("own:{id}"),
                    stamp: "1".into(),
                    changed_at: 1,
                },
            ],
        )
        .unwrap();
        assert_eq!(o.nodes.len(), 2);
        let rev = o.revision;
        o.sync(
            p,
            vec![
                Input {
                    key: key(1),
                    stamp: String::new(),
                    changed_at: 2,
                },
                Input {
                    key: format!("own:{id}"),
                    stamp: "1".into(),
                    changed_at: 1,
                },
            ],
        )
        .unwrap();
        assert_eq!(o.revision, rev);
    }
}
