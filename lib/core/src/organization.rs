//! Local navigation metadata. Never encoded into torrents or publishing backups.
use crate::valid_id;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::collections::BTreeSet;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Node {
    pub key: String,
    pub parent: Option<String>,
    pub archived: bool,
    pub restore_parent: Option<String>,
}
#[derive(Clone, Default, Debug, Serialize)]
pub struct View {
    pub revision: String,
    pub nodes: Vec<Node>,
    pub error: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Organization {
    pub version: u32,
    pub revision: u64,
    pub nodes: Vec<Node>,
    pub stamps: BTreeMap<String, String>,
}
impl Default for Organization {
    fn default() -> Self {
        Self {
            version: 1,
            revision: 0,
            nodes: vec![],
            stamps: BTreeMap::new(),
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Input {
    pub key: String,
    pub stamp: String,
    pub changed_at: u64,
}
impl Organization {
    pub fn view(&self, error: String) -> View {
        View {
            revision: self.revision.to_string(),
            nodes: self.nodes.clone(),
            error,
        }
    }
    pub fn validate(&self) -> Result<()> {
        if self.version != 1 || self.nodes.len() > 1024 {
            bail!("Invalid post organization");
        }
        let keys: BTreeSet<_> = self.nodes.iter().map(|n| n.key.as_str()).collect();
        if keys.len() != self.nodes.len() {
            bail!("Duplicate navigation entry");
        }
        for n in &self.nodes {
            let (kind, id) = n.key.split_once(':').context("Invalid post key")?;
            if !matches!(kind, "own" | "followed") || !valid_id(id) {
                bail!("Invalid post key");
            }
            let mut parent = n.parent.as_deref();
            let mut seen = BTreeSet::from([n.key.as_str()]);
            while let Some(key) = parent {
                if !seen.insert(key) || seen.len() > 64 {
                    bail!("Post cycle or nesting beyond 64 levels");
                }
                let p = self
                    .nodes
                    .iter()
                    .find(|p| p.key == key)
                    .context("Unknown parent")?;
                if p.archived != n.archived {
                    bail!("Parent belongs to another archive");
                }
                parent = p.parent.as_deref();
            }
        }
        Ok(())
    }
    fn commit(&mut self, mut next: Self) -> Result<()> {
        next.revision = self
            .revision
            .checked_add(1)
            .context("Organization revision exhausted")?;
        next.validate()?;
        *self = next;
        Ok(())
    }
    fn first(&mut self, key: &str) {
        let index = self.nodes.iter().position(|n| n.key == key).unwrap();
        let node = self.nodes.remove(index);
        let index = self
            .nodes
            .iter()
            .position(|n| n.parent == node.parent && n.archived == node.archived)
            .unwrap_or(self.nodes.len());
        self.nodes.insert(index, node);
    }
    fn remove(&mut self, key: &str) {
        let i = self.nodes.iter().position(|n| n.key == key).unwrap();
        let old = self.nodes[i].clone();
        let before = self.nodes[i + 1..]
            .iter()
            .find(|n| n.parent == old.parent && n.archived == old.archived)
            .map(|n| n.key.clone());
        self.nodes.remove(i);
        let children: Vec<_> = self
            .nodes
            .iter()
            .filter(|n| n.parent.as_deref() == Some(key))
            .cloned()
            .collect();
        self.nodes.retain(|n| n.parent.as_deref() != Some(key));
        let index = before
            .and_then(|key| self.nodes.iter().position(|n| n.key == key))
            .unwrap_or(self.nodes.len());
        for (offset, mut n) in children.into_iter().enumerate() {
            n.parent = old.parent.clone();
            self.nodes.insert(index + offset, n);
        }
        self.stamps.remove(key);
    }
    pub fn synchronize(&mut self, input: Vec<Input>) -> Result<()> {
        let mut next = self.clone();
        let initial = self.revision == 0;
        for item in input.iter().filter(|i| i.key.starts_with("own:")) {
            let alias = item.key.replacen("own:", "followed:", 1);
            if let Some(index) = next.nodes.iter().position(|n| n.key == alias) {
                if !next.nodes.iter().any(|n| n.key == item.key) {
                    next.nodes[index].key = item.key.clone();
                    if let Some(stamp) = next.stamps.remove(&alias) {
                        next.stamps.insert(item.key.clone(), stamp);
                    }
                    for node in &mut next.nodes {
                        if node.parent.as_ref() == Some(&alias) {
                            node.parent = Some(item.key.clone());
                        }
                        if node.restore_parent.as_ref() == Some(&alias) {
                            node.restore_parent = Some(item.key.clone());
                        }
                    }
                }
            }
        }
        let missing: Vec<_> = next
            .nodes
            .iter()
            .filter(|n| !input.iter().any(|i| i.key == n.key))
            .map(|n| n.key.clone())
            .collect();
        for key in missing {
            next.remove(&key);
        }
        let mut changed = Vec::new();
        for i in input {
            if !next.nodes.iter().any(|n| n.key == i.key) {
                next.nodes.push(Node {
                    key: i.key.clone(),
                    parent: None,
                    archived: false,
                    restore_parent: None,
                });
                if !initial {
                    changed.push((i.changed_at, i.key.clone()));
                }
            } else if !i.stamp.is_empty() && next.stamps.get(&i.key) != Some(&i.stamp) {
                changed.push((i.changed_at, i.key.clone()));
            }
            // A transient unresolved head must not erase the last observed version.
            if !i.stamp.is_empty() {
                next.stamps.insert(i.key, i.stamp);
            }
        }
        changed.sort();
        for (_, key) in changed {
            next.first(&key);
        }
        if next.nodes != self.nodes || next.stamps != self.stamps || initial {
            self.commit(next)?;
        }
        Ok(())
    }
    fn branch(&self, key: &str) -> BTreeSet<String> {
        let mut keys = BTreeSet::from([key.to_string()]);
        loop {
            let old = keys.len();
            for n in &self.nodes {
                if n.parent.as_ref().is_some_and(|p| keys.contains(p)) {
                    keys.insert(n.key.clone());
                }
            }
            if old == keys.len() {
                return keys;
            }
        }
    }
    pub fn change(
        &mut self,
        revision: &str,
        key: &str,
        action: &str,
        parent: Option<String>,
        before: Option<String>,
    ) -> Result<()> {
        if revision != self.revision.to_string() {
            bail!("Post organization changed in another tab; try again");
        }
        let mut next = self.clone();
        let i = next
            .nodes
            .iter()
            .position(|n| n.key == key)
            .context("Post no longer exists")?;
        let branch = next.branch(key);
        match action {
            "move" => {
                if parent.as_ref().is_some_and(|p| branch.contains(p)) {
                    bail!("Cannot move a post inside itself");
                }
                if let Some(p) = &parent {
                    let p = next
                        .nodes
                        .iter()
                        .find(|n| &n.key == p)
                        .context("Unknown parent")?;
                    if p.archived != next.nodes[i].archived {
                        bail!("Use Archive or Restore to change archive");
                    }
                }
                let mut node = next.nodes.remove(i);
                node.parent = parent;
                let index = if let Some(key) = before {
                    next.nodes
                        .iter()
                        .position(|n| {
                            n.key == key && n.parent == node.parent && n.archived == node.archived
                        })
                        .context("Destination changed; try again")?
                } else {
                    next.nodes.len()
                };
                next.nodes.insert(index, node);
            }
            "archive" => {
                if next.nodes[i].archived {
                    bail!("Post is already archived");
                }
                next.nodes[i].restore_parent = next.nodes[i].parent.take();
                for n in &mut next.nodes {
                    if branch.contains(&n.key) {
                        n.archived = true;
                    }
                }
                next.first(key);
            }
            "restore" => {
                if !next.nodes[i].archived {
                    bail!("Post is not archived");
                }
                let target = next.nodes[i]
                    .restore_parent
                    .take()
                    .or_else(|| next.nodes[i].parent.clone());
                next.nodes[i].parent =
                    target.filter(|p| next.nodes.iter().any(|n| &n.key == p && !n.archived));
                for n in &mut next.nodes {
                    if branch.contains(&n.key) {
                        n.archived = false;
                    }
                }
                next.first(key);
            }
            _ => bail!("Unknown organization action"),
        }
        self.commit(next)
    }
}
