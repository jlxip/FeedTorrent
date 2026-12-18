//! Local retention graph. Counts are derived from roots, never incremented blindly.
use crate::valid_id;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::collections::BTreeSet;
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Target {
    Post {
        post_kind: String,
        id: String,
    },
    Unpin {
        id: String,
    },
    /// Internal, already committed ownership replacement; never a manual removal.
    Mirror {
        id: String,
    },
    #[default]
    Nothing,
    Torrent {
        id: String,
        #[serde(default)]
        delete_files: bool,
    },
}
impl Target {
    pub fn root(&self) -> Option<String> {
        match self {
            Self::Post { post_kind, id } => Some(format!("{post_kind}:{id}")),
            _ => None,
        }
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cleanup {
    pub id: u64,
    pub target: Target,
    pub detached: bool,
    pub remaining: BTreeSet<String>,
    pub error: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Graph {
    pub initialized: bool,
    pub revision: u64,
    pub next_job: u64,
    pub roots: BTreeMap<String, BTreeSet<String>>,
    #[serde(default)]
    pub exact_roots: BTreeSet<String>,
    pub edges: BTreeMap<String, BTreeSet<String>>,
    pub pins: BTreeSet<String>,
    pub assets: BTreeSet<String>,
    pub jobs: BTreeMap<u64, Cleanup>,
}
impl Default for Graph {
    fn default() -> Self {
        Self {
            initialized: false,
            revision: 1,
            next_job: 1,
            roots: BTreeMap::new(),
            exact_roots: BTreeSet::new(),
            edges: BTreeMap::new(),
            pins: BTreeSet::new(),
            assets: BTreeSet::new(),
            jobs: BTreeMap::new(),
        }
    }
}
#[derive(Clone, Debug, Serialize)]
pub struct Preview {
    pub revision: String,
    pub target: Target,
    pub deleting: Vec<String>,
    pub shared: Vec<String>,
    pub protected: Vec<String>,
}
impl Graph {
    pub fn bump(&mut self) -> Result<()> {
        self.revision = self
            .revision
            .checked_add(1)
            .context("Reference revision exhausted")?;
        Ok(())
    }
    pub fn validate(&self) -> Result<()> {
        if self.revision == 0 || self.next_job == 0 {
            bail!("Invalid reference registry")
        }
        for id in self
            .assets
            .iter()
            .chain(self.pins.iter())
            .chain(self.edges.keys())
            .chain(self.edges.values().flatten())
            .chain(self.roots.values().flatten())
        {
            if !valid_id(id) {
                bail!("Invalid reference identifier")
            }
        }
        for root in self.roots.keys().chain(&self.exact_roots) {
            Self::check_root(root)?;
        }
        if self
            .exact_roots
            .iter()
            .any(|root| !self.roots.contains_key(root))
        {
            bail!("Explicit reference root unavailable")
        }
        for (id, j) in &self.jobs {
            if *id == 0
                || *id != j.id
                || *id >= self.next_job
                || j.remaining.iter().any(|h| !valid_id(h))
            {
                bail!("Invalid cleanup job")
            }
            match &j.target {
                Target::Post { post_kind, id } => Self::check_root(&format!("{post_kind}:{id}"))?,
                Target::Unpin { id } | Target::Torrent { id, .. } | Target::Mirror { id }
                    if valid_id(id) => {}
                _ => bail!("Invalid cleanup target"),
            }
        }
        Ok(())
    }
    fn check_root(root: &str) -> Result<()> {
        let (kind, id) = root.split_once(':').context("Invalid post root")?;
        if !matches!(kind, "own" | "followed") || !valid_id(id) {
            bail!("Invalid post root")
        };
        Ok(())
    }
    pub fn blocked(&self, root: &str) -> bool {
        self.jobs
            .values()
            .any(|j| j.target.root().as_deref() == Some(root) || matches!(&j.target,Target::Post{post_kind,id} if post_kind=="own" && root==format!("followed:{id}")))
    }
    pub fn ensure_root(&mut self, root: &str) -> Result<()> {
        Self::check_root(root)?;
        if self.blocked(root) {
            bail!("Post is being deleted")
        }
        if !self.roots.contains_key(root) {
            self.roots.insert(root.into(), BTreeSet::new());
            self.bump()?;
        }
        Ok(())
    }
    pub fn claim(&mut self, root: &str, id: &str, parent: Option<&str>) -> Result<()> {
        if !valid_id(id) || parent.is_some_and(|p| !valid_id(p)) {
            bail!("Invalid reference identifier")
        }
        self.ensure_root(root)?;
        let mut changed = self.assets.insert(id.into());
        changed |= self.roots.get_mut(root).unwrap().insert(id.into());
        if let Some(parent) = parent {
            changed |= self
                .edges
                .entry(parent.into())
                .or_default()
                .insert(id.into());
        }
        if changed {
            self.bump()?;
        }
        Ok(())
    }
    pub fn link(&mut self, parent: &str, id: &str) -> Result<()> {
        if !valid_id(parent) || !valid_id(id) {
            bail!("Invalid catalog reference")
        }
        let changed = self
            .edges
            .entry(parent.into())
            .or_default()
            .insert(id.into());
        if changed {
            self.bump()?;
        }
        Ok(())
    }
    pub fn register_asset(&mut self, id: &str) -> Result<()> {
        if !valid_id(id) {
            bail!("Invalid asset identifier")
        }
        if self.assets.insert(id.into()) {
            self.bump()?;
        }
        Ok(())
    }
    pub fn pin(&mut self, id: &str) -> Result<()> {
        if !valid_id(id) {
            bail!("Invalid pin identifier")
        }
        let changed = self.assets.insert(id.into()) | self.pins.insert(id.into());
        if changed {
            self.bump()?;
        }
        Ok(())
    }
    pub fn closure(&self, initial: impl IntoIterator<Item = String>) -> BTreeSet<String> {
        let mut todo: Vec<_> = initial.into_iter().collect();
        let mut seen = BTreeSet::new();
        while let Some(id) = todo.pop() {
            if seen.insert(id.clone()) {
                if let Some(children) = self.edges.get(&id) {
                    todo.extend(children.iter().cloned());
                }
            }
        }
        seen
    }
    fn root_assets(&self, root: &str, ids: &BTreeSet<String>) -> BTreeSet<String> {
        if self.exact_roots.contains(root) {
            ids.clone()
        } else {
            self.closure(ids.iter().cloned())
        }
    }
    fn reachable_without(&self, target: &Target) -> BTreeSet<String> {
        let excluded = target.root();
        let mut live = BTreeSet::new();
        for (root, ids) in &self.roots {
            let paired = matches!(target,Target::Post{post_kind,id} if post_kind=="own" && *root==format!("followed:{id}"));
            if Some(root) != excluded.as_ref() && !paired {
                live.extend(self.root_assets(root, ids));
            }
        }
        for id in &self.pins {
            if !matches!(target, Target::Unpin { id: removed } if removed == id) {
                live.extend(self.closure([id.clone()]));
            }
        }
        live
    }
    /// Changing ownership and journaling collection is one durable store mutation.
    pub fn replace_mirror(
        &mut self,
        id: &str,
        mut assets: BTreeSet<String>,
        collect: bool,
    ) -> Result<()> {
        let root = format!("followed:{id}");
        self.ensure_root(&root)?;
        if assets.iter().any(|h| !valid_id(h)) {
            bail!("Invalid mirror reference")
        }
        let old = self.root_assets(&root, &self.roots[&root]);
        if !collect {
            assets.extend(old.iter().cloned());
        }
        let changed = !self.exact_roots.contains(&root) || self.roots[&root] != assets;
        self.exact_roots.insert(root.clone());
        self.roots.insert(root, assets.clone());
        let remaining: BTreeSet<_> = old.difference(&assets).cloned().collect();
        if !remaining.is_empty() {
            if let Some(job) = self
                .jobs
                .values_mut()
                .find(|j| matches!(&j.target,Target::Mirror{id: p} if p == id))
            {
                job.remaining.extend(remaining);
            } else {
                let job = self.next_job;
                self.next_job = job
                    .checked_add(1)
                    .context("Cleanup identifiers exhausted")?;
                self.jobs.insert(
                    job,
                    Cleanup {
                        id: job,
                        target: Target::Mirror { id: id.into() },
                        detached: true,
                        remaining,
                        error: String::new(),
                    },
                );
            }
        }
        if changed {
            self.bump()?;
        }
        Ok(())
    }
    pub fn protected_by(&self, id: &str) -> Vec<String> {
        self.pins
            .iter()
            .filter(|p| self.closure([(*p).clone()]).contains(id))
            .cloned()
            .collect()
    }
    pub fn used_by(&self, id: &str) -> Vec<String> {
        self.roots
            .iter()
            .filter(|(root, ids)| self.root_assets(root, ids).contains(id))
            .map(|(root, _)| root.clone())
            .collect()
    }
    pub fn preview(&self, target: Target) -> Result<Preview> {
        let affected = match &target {
            Target::Post { post_kind, id } => {
                let root = target.root().unwrap();
                Self::check_root(&root)?;
                let mut affected =
                    self.root_assets(&root, self.roots.get(&root).context("Post unavailable")?);
                if post_kind == "own" {
                    let paired = format!("followed:{id}");
                    if let Some(ids) = self.roots.get(&paired) {
                        affected.extend(self.root_assets(&paired, ids));
                    }
                }
                if post_kind == "followed" || post_kind == "own" {
                    for job in self.jobs.values() {
                        if matches!(&job.target, Target::Mirror { id: post } if post == id) {
                            affected.extend(job.remaining.iter().cloned());
                        }
                    }
                }
                affected
            }
            Target::Unpin { id } => {
                if !self.pins.contains(id) {
                    bail!("Torrent does not have Pin")
                };
                self.closure([id.clone()])
            }
            Target::Torrent { id, .. } => {
                if !self.assets.contains(id) {
                    bail!("Torrent unavailable")
                };
                if !self.protected_by(id).is_empty() {
                    bail!("Remove Pin protection before deleting this torrent")
                };
                BTreeSet::from([id.clone()])
            }
            Target::Nothing | Target::Mirror { .. } => bail!("Invalid removal target"),
        };
        let live = self.reachable_without(&target);
        let mut out = Preview {
            revision: self.revision.to_string(),
            target: target.clone(),
            deleting: vec![],
            shared: vec![],
            protected: vec![],
        };
        for id in affected.intersection(&self.assets) {
            let pins = self
                .protected_by(id)
                .into_iter()
                .filter(|p| !matches!(&target,Target::Unpin{id} if id==p))
                .collect::<Vec<_>>();
            if !pins.is_empty() {
                out.protected.push(id.clone());
            } else if matches!(target, Target::Torrent { .. }) || !live.contains(id) {
                out.deleting.push(id.clone());
            } else {
                out.shared.push(id.clone());
            }
        }
        Ok(out)
    }
    pub fn begin(&mut self, target: Target, revision: &str) -> Result<u64> {
        if self.revision.to_string() != revision {
            bail!("References changed; review the updated deletion preview")
        }
        if self.jobs.values().any(|j| j.target == target) {
            bail!("Deletion already pending")
        }
        let preview = self.preview(target.clone())?;
        let id = self.next_job;
        self.next_job = self
            .next_job
            .checked_add(1)
            .context("Cleanup identifiers exhausted")?;
        self.jobs.insert(
            id,
            Cleanup {
                id,
                target,
                detached: false,
                remaining: preview
                    .deleting
                    .into_iter()
                    .chain(preview.shared)
                    .chain(preview.protected)
                    .collect(),
                error: String::new(),
            },
        );
        self.bump()?;
        Ok(id)
    }
    pub fn detach(&mut self, id: u64) -> Result<()> {
        let j = self.jobs.get(&id).context("Cleanup unavailable")?;
        if j.detached {
            return Ok(());
        }
        let target = j.target.clone();
        // Keep the full affected set, including copies currently shared or pinned.
        // Two confirmed removals may retire their roots before either collector runs.
        if !matches!(target, Target::Torrent { .. }) {
            let current = self.preview(target.clone())?;
            self.jobs.get_mut(&id).unwrap().remaining.extend(
                current
                    .deleting
                    .into_iter()
                    .chain(current.shared)
                    .chain(current.protected),
            );
        }
        match &target {
            Target::Post { post_kind, id } => {
                if post_kind == "own" {
                    let paired = format!("followed:{id}");
                    self.roots.remove(&paired);
                    self.exact_roots.remove(&paired);
                }
                let root = target.root().unwrap();
                self.roots.remove(&root);
                self.exact_roots.remove(&root);
            }
            Target::Unpin { id } => {
                self.pins.remove(id);
            }
            _ => {}
        }
        self.jobs.get_mut(&id).unwrap().detached = true;
        self.bump()?;
        Ok(())
    }
    pub fn abort(&mut self, id: u64) -> Result<()> {
        if self.jobs.get(&id).is_some_and(|j| j.detached) {
            bail!("Deletion already committed")
        };
        self.jobs.remove(&id);
        self.bump()
    }
    pub fn catalog_edges(&mut self, edges: BTreeMap<String, BTreeSet<String>>) -> Result<()> {
        for (parent, children) in edges {
            if self.assets.contains(&parent) {
                for child in children {
                    self.link(&parent, &child)?;
                }
            }
        }
        Ok(())
    }
    pub fn decorate(&self, transfer: &mut crate::transfer::Transfer) {
        transfer.pinned = self.pins.contains(&transfer.id);
        transfer.protected_by = self.protected_by(&transfer.id);
        transfer.used_by = self.used_by(&transfer.id);
    }
    pub fn writer_busy(&self, job: u64, id: &str, busy: &BTreeSet<String>) -> bool {
        self.jobs.get(&job).is_some_and(|j|matches!(&j.target,Target::Post{post_kind,id} if post_kind=="own"&&busy.contains(id)))||self.used_by(id).iter().any(|root|root.strip_prefix("own:").is_some_and(|post|busy.contains(post)))
    }
    pub fn may_delete(&self, job: u64, id: &str) -> bool {
        let Some(j) = self.jobs.get(&job) else {
            return false;
        };
        j.detached
            && (!matches!(&j.target, Target::Mirror { id: post }
                if !self.exact_roots.contains(&format!("followed:{post}"))))
            && j.remaining.contains(id)
            && self.protected_by(id).is_empty()
            && (matches!(j.target, Target::Torrent { .. })
                || !self.reachable_without(&Target::Nothing).contains(id))
    }
    pub fn acknowledge(&mut self, job: u64, id: &str, deleted: bool) -> Result<()> {
        if deleted {
            self.assets.remove(id);
        }
        let j = self.jobs.get_mut(&job).context("Cleanup unavailable")?;
        j.remaining.remove(id);
        j.error.clear();
        if j.remaining.is_empty() {
            self.jobs.remove(&job);
        }
        self.bump()
    }
    pub fn set_error(&mut self, job: u64, message: String) -> Result<()> {
        self.jobs
            .get_mut(&job)
            .context("Cleanup unavailable")?
            .error = message;
        Ok(())
    }
    pub fn finish_empty(&mut self, job: u64) -> Result<()> {
        if self
            .jobs
            .get(&job)
            .is_some_and(|j| j.detached && j.remaining.is_empty())
        {
            self.jobs.remove(&job);
            self.bump()?;
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct AssetRecord {
    pub id: String,
    pub kind: String,
}
pub struct ReconcileInput<'a> {
    pub publishing: &'a crate::publishing::View,
    pub followed: Vec<feedtorrent_posts::PostView>,
    pub records: Vec<AssetRecord>,
    pub stored: BTreeSet<String>,
    pub recovery: Vec<u64>,
    pub latest: Option<Vec<feedtorrent_posts::LatestRetention>>,
    pub edges: Vec<(String, String)>,
    pub references: Vec<(String, String, Option<String>)>,
}
pub fn reconcile(graph: &Graph, input: ReconcileInput<'_>) -> Result<Graph> {
    let mut next = graph.clone();
    let view = input.publishing;
    let followed = input.followed;
    if !view.error.is_empty() {
        if !next.initialized {
            for r in &input.records {
                next.pin(&r.id)?;
            }
            next.initialized = true;
            next.bump()?;
        }
        return Ok(next);
    }
    for job in input.recovery {
        let Some(pending) = next.jobs.get(&job).cloned() else {
            continue;
        };
        if pending.detached {
            next.jobs.get_mut(&job).unwrap().error.clear();
            continue;
        }
        let post_exists = match &pending.target {
            Target::Post { post_kind, id } if post_kind == "own" => {
                view.posts.iter().any(|p| &p.id == id)
            }
            Target::Post { id, .. } => followed.iter().any(|p| &p.id == id),
            _ => false,
        };
        if !post_exists {
            next.detach(job)?;
        }
        // A confirmed intent whose post still exists is resumed by the
        // asynchronous coordinator, outside the native actor.
    }
    let record_ids: BTreeSet<_> = input.records.iter().map(|r| r.id.clone()).collect();
    next.assets.extend(record_ids.iter().cloned());
    for p in &view.posts {
        let root = format!("own:{}", p.id);
        if next.blocked(&root) {
            continue;
        }
        next.ensure_root(&root)?;
        for hash in view.retention.get(&p.id).into_iter().flatten() {
            if record_ids.contains(hash) || input.stored.contains(hash) {
                next.claim(&root, hash, None)?;
            }
        }
        for hash in view.entries.get(&p.id).into_iter().flatten() {
            if record_ids.contains(hash) {
                next.claim(&root, hash, None)?;
            }
        }
    }
    for p in &followed {
        let root = format!("followed:{}", p.id);
        if !next.blocked(&root) {
            next.ensure_root(&root)?;
        }
    }
    let latest = input.latest;
    // Missing post state cannot authorize canceling durable cleanup intents.
    if let Some(latest) = &latest {
        let exact: BTreeSet<_> = latest
            .iter()
            .map(|l| format!("followed:{}", l.post))
            .collect();
        let exact_count = next.exact_roots.len();
        next.exact_roots.retain(|root| exact.contains(root));
        if next.exact_roots.len() != exact_count {
            next.bump()?;
        }
        let canceled: Vec<_> = next
            .jobs
            .iter()
            .filter_map(|(job, j)| match &j.target {
                Target::Mirror { id } if !exact.contains(&format!("followed:{id}")) => {
                    Some((*job, id.clone(), j.remaining.clone()))
                }
                _ => None,
            })
            .collect();
        for (job, post, remaining) in canceled {
            let root = format!("followed:{post}");
            if followed.iter().any(|p| p.id == post) && !next.blocked(&root) {
                for id in remaining {
                    next.claim(&root, &id, None)?;
                }
            }
            if next.jobs.remove(&job).is_some() {
                next.bump()?;
            }
        }
    }
    for (parent, child) in input.edges {
        next.link(&parent, &child)?;
    }
    for (post, id, parent) in input.references {
        let root = format!("followed:{post}");
        if record_ids.contains(&id) && !next.blocked(&root) {
            next.claim(&root, &id, parent.as_deref())?;
        }
    }
    for plan in latest.unwrap_or_default() {
        let root = format!("followed:{}", plan.post);
        if next.blocked(&root) {
            continue;
        }
        let mut assets = plan.assets;
        assets.extend(next.closure(plan.manual));
        next.replace_mirror(&plan.post, assets, plan.collect)?;
    }
    if !next.initialized {
        for record in &input.records {
            if record.kind.is_empty() || next.used_by(&record.id).is_empty() {
                next.pin(&record.id)?;
            }
        }
        next.initialized = true;
        next.bump()?;
    }
    next.validate()?;
    Ok(next)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn latest_exact_roots_collect_history_but_preserve_pin_and_other_posts() {
        let mut g = Graph::default();
        let post = h('a');
        let followed = format!("followed:{post}");
        g.claim(&followed, &h('1'), None).unwrap();
        g.claim(&followed, &h('2'), None).unwrap();
        g.link(&h('2'), &h('1')).unwrap();
        g.link(&h('1'), &h('3')).unwrap();
        g.register_asset(&h('3')).unwrap();
        g.replace_mirror(&post, BTreeSet::from([h('2')]), false)
            .unwrap();
        assert!(
            g.roots[&followed].contains(&h('3')),
            "first transition conserves existing closure"
        );
        assert!(g.jobs.is_empty());
        let revision = g.revision;
        g.replace_mirror(&post, BTreeSet::from([h('2')]), true)
            .unwrap();
        assert!(g.revision > revision);
        assert_eq!(g.used_by(&h('1')), Vec::<String>::new());
        let job = *g.jobs.keys().next().unwrap();
        assert!(g.may_delete(job, &h('1')));
        g.pin(&h('1')).unwrap();
        assert!(!g.may_delete(job, &h('1')));
        assert!(
            !g.may_delete(job, &h('3')),
            "Pin still inherits catalog edges"
        );
        g.pins.clear();
        g.claim(&root('b'), &h('1'), None).unwrap();
        assert!(!g.may_delete(job, &h('1')));
        assert!(!g.may_delete(job, &h('3')));
        let bytes = serde_json::to_vec(&g).unwrap();
        let restored: Graph = serde_json::from_slice(&bytes).unwrap();
        restored.validate().unwrap();
        assert_eq!(restored.exact_roots, g.exact_roots);
        assert!(!restored.may_delete(job, &h('1')));
    }
    #[test]
    fn latest_replacement_rechecks_new_claims_and_removal_uses_exact_membership() {
        let mut g = Graph::default();
        let post = h('a');
        let followed = format!("followed:{post}");
        g.claim(&followed, &h('1'), None).unwrap();
        g.replace_mirror(&post, BTreeSet::from([h('2')]), true)
            .unwrap();
        let job = *g.jobs.keys().next().unwrap();
        assert!(g.may_delete(job, &h('1')));
        g.replace_mirror(&post, BTreeSet::from([h('1'), h('2')]), false)
            .unwrap();
        assert!(!g.may_delete(job, &h('1')));
        g.link(&h('2'), &h('3')).unwrap();
        g.register_asset(&h('3')).unwrap();
        let preview = g
            .preview(Target::Post {
                post_kind: "followed".into(),
                id: post,
            })
            .unwrap();
        assert!(!preview.deleting.contains(&h('3')));
        g.exact_roots.clear();
        assert!(!g.may_delete(job, &h('1')));
        assert!(g.preview(Target::Mirror { id: h('a') }).is_err());
    }
    #[test]
    fn deleting_latest_post_captures_pending_automatic_collection() {
        let mut g = Graph::default();
        let post = h('a');
        let followed = format!("followed:{post}");
        for id in [h('1'), h('2')] {
            g.claim(&followed, &id, None).unwrap();
        }
        g.replace_mirror(&post, BTreeSet::from([h('2')]), true)
            .unwrap();
        let target = Target::Post {
            post_kind: "followed".into(),
            id: post,
        };
        let preview = g.preview(target.clone()).unwrap();
        assert_eq!(
            preview.deleting,
            BTreeSet::from([h('1'), h('2')])
                .into_iter()
                .collect::<Vec<_>>()
        );
        let job = g.begin(target, &preview.revision).unwrap();
        g.detach(job).unwrap();
        assert!(g.may_delete(job, &h('1')));
        assert!(g.may_delete(job, &h('2')));
    }
    fn h(c: char) -> String {
        c.to_string().repeat(40)
    }
    fn root(c: char) -> String {
        format!("own:{}", h(c))
    }
    #[test]
    fn overlapping_confirmed_removals_collect_the_last_shared_copy() {
        let mut g = Graph::default();
        g.claim(&root('a'), &h('1'), None).unwrap();
        g.claim(&root('b'), &h('1'), None).unwrap();
        let pa = g
            .preview(Target::Post {
                post_kind: "own".into(),
                id: h('a'),
            })
            .unwrap();
        assert!(pa.deleting.is_empty());
        let ja = g.begin(pa.target, &pa.revision).unwrap();
        let pb = g
            .preview(Target::Post {
                post_kind: "own".into(),
                id: h('b'),
            })
            .unwrap();
        assert!(pb.deleting.is_empty());
        let jb = g.begin(pb.target, &pb.revision).unwrap();
        g.detach(ja).unwrap();
        assert!(!g.may_delete(ja, &h('1')));
        g.acknowledge(ja, &h('1'), false).unwrap();
        g.detach(jb).unwrap();
        assert!(g.may_delete(jb, &h('1')));
        g.acknowledge(jb, &h('1'), true).unwrap();
        assert!(!g.assets.contains(&h('1')));
    }
    #[test]
    fn shared_content_and_cycles_are_collected_by_reachability() {
        let mut g = Graph::default();
        g.claim(&root('a'), &h('1'), None).unwrap();
        g.assets.insert(h('2'));
        g.link(&h('1'), &h('2')).unwrap();
        g.link(&h('2'), &h('1')).unwrap();
        g.claim(&root('b'), &h('2'), None).unwrap();
        assert!(g
            .preview(Target::Post {
                post_kind: "own".into(),
                id: h('a')
            })
            .unwrap()
            .deleting
            .is_empty());
        g.roots.remove(&root('b'));
        let p = g
            .preview(Target::Post {
                post_kind: "own".into(),
                id: h('a'),
            })
            .unwrap();
        assert_eq!(p.deleting, vec![h('1'), h('2')]);
    }
    #[test]
    fn pins_inherit_and_unpin_collects_only_when_no_other_root_exists() {
        let mut g = Graph::default();
        g.claim(&root('a'), &h('1'), None).unwrap();
        g.assets.insert(h('2'));
        g.link(&h('1'), &h('2')).unwrap();
        g.pin(&h('1')).unwrap();
        assert_eq!(g.protected_by(&h('2')), vec![h('1')]);
        assert!(g
            .preview(Target::Torrent {
                id: h('2'),
                delete_files: true
            })
            .is_err());
        assert!(g
            .preview(Target::Unpin { id: h('1') })
            .unwrap()
            .deleting
            .is_empty());
        g.roots.clear();
        assert_eq!(
            g.preview(Target::Unpin { id: h('1') })
                .unwrap()
                .deleting
                .len(),
            2
        );
    }
    #[test]
    fn previews_are_fenced_and_new_references_rescue_pending_cleanup() {
        let mut g = Graph::default();
        g.claim(&root('a'), &h('1'), None).unwrap();
        let p = g
            .preview(Target::Post {
                post_kind: "own".into(),
                id: h('a'),
            })
            .unwrap();
        g.pin(&h('2')).unwrap();
        assert!(g.begin(p.target.clone(), &p.revision).is_err());
        let j = g.begin(p.target, &g.revision.to_string()).unwrap();
        g.detach(j).unwrap();
        assert!(g.may_delete(j, &h('1')));
        g.claim(&root('b'), &h('1'), None).unwrap();
        assert!(!g.may_delete(j, &h('1')));
        g.acknowledge(j, &h('1'), false).unwrap();
        assert!(g.assets.contains(&h('1')));
    }
    #[test]
    fn durable_intent_preserves_root_until_detached_and_rejects_late_claims() {
        let mut g = Graph::default();
        g.claim(&root('a'), &h('1'), None).unwrap();
        let j = g
            .begin(
                Target::Post {
                    post_kind: "own".into(),
                    id: h('a'),
                },
                &g.revision.to_string(),
            )
            .unwrap();
        assert!(g.roots.contains_key(&root('a')));
        assert!(!g.may_delete(j, &h('1')));
        assert!(g.claim(&root('a'), &h('2'), None).is_err());
        let bytes = serde_json::to_vec(&g).unwrap();
        let mut again: Graph = serde_json::from_slice(&bytes).unwrap();
        again.validate().unwrap();
        again.detach(j).unwrap();
        assert!(again.may_delete(j, &h('1')));
    }
    #[test]
    fn independent_open_is_idempotent_and_abort_keeps_retention() {
        let mut g = Graph::default();
        g.pin(&h('1')).unwrap();
        let rev = g.revision;
        g.pin(&h('1')).unwrap();
        assert_eq!(rev, g.revision);
        let j = g
            .begin(Target::Unpin { id: h('1') }, &rev.to_string())
            .unwrap();
        g.abort(j).unwrap();
        assert!(g.pins.contains(&h('1')));
    }
}

pub fn preview_value(
    graph: &Graph,
    p: &Preview,
    transfers: &[crate::transfer::Transfer],
) -> Result<serde_json::Value> {
    let mut value = serde_json::to_value(p)?;
    let bytes = p.deleting.iter().try_fold(0u64, |sum, id| {
        let amount = transfers
            .iter()
            .find(|t| &t.id == id)
            .map(|t| t.verified)
            .unwrap_or(0);
        sum.checked_add(amount).context("Deletion size overflow")
    })?;
    let names = |ids: &Vec<String>| {
        ids.iter()
            .map(|id| {
                transfers
                    .iter()
                    .find(|t| &t.id == id)
                    .map(|t| t.name.clone())
                    .unwrap_or_else(|| id.clone())
            })
            .collect::<Vec<_>>()
    };
    value["bytes"] = serde_json::json!(bytes);
    value["names"] = serde_json::json!(names(&p.deleting));
    value["shared_names"] = serde_json::json!(names(&p.shared));
    value["protected_names"] = serde_json::json!(names(&p.protected));
    if let Target::Torrent { id, .. } = &p.target {
        value["used_by"] = serde_json::json!(graph.used_by(id));
    }
    Ok(value)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SourceOrigin {
    Own {
        id: String,
    },
    Catalog {
        parent: String,
    },
    #[serde(skip)]
    Followed {
        id: String,
    },
    #[serde(skip)]
    Publication {
        id: String,
        operation: u64,
    },
}

pub enum SourceClaim {
    Pin,
    Root(String),
    Link(String),
}
pub fn source_claim(
    graph: &Graph,
    id: &str,
    origin: Option<&SourceOrigin>,
    publication: Option<&crate::publishing::View>,
    suppressed: bool,
    catalog_available: bool,
    catalog_reference: bool,
) -> Result<SourceClaim> {
    if !valid_id(id) {
        bail!("Invalid torrent identity");
    }
    match origin {
        Some(SourceOrigin::Own { id: post }) => {
            let view = publication.context("Publishing service unavailable")?;
            if !view.posts.iter().any(|p| p.id == *post)
                || !view.entries.get(post).is_some_and(|ids| ids.contains(id))
            {
                bail!("Torrent is not referenced by this post");
            }
            Ok(SourceClaim::Root(format!("own:{post}")))
        }
        Some(SourceOrigin::Publication {
            id: post,
            operation,
        }) => {
            if suppressed {
                bail!("Catalog is paused or removed; restore it explicitly before publishing");
            }
            let view = publication.context("Publishing service unavailable")?;
            if !view
                .posts
                .iter()
                .any(|p| p.id == *post && p.operation == Some(*operation))
            {
                bail!("Publication canceled or replaced");
            }
            Ok(SourceClaim::Root(format!("own:{post}")))
        }
        Some(SourceOrigin::Followed { id: post }) => {
            Ok(SourceClaim::Root(format!("followed:{post}")))
        }
        Some(SourceOrigin::Catalog { parent }) => {
            if !catalog_available {
                bail!("Catalog unavailable");
            }
            if graph.jobs.values().any(|j| graph.may_delete(j.id, parent)) {
                bail!("Catalog is being deleted; Pin it before downloading");
            }
            if !catalog_reference {
                bail!("Torrent is not available from this catalog");
            }
            Ok(SourceClaim::Link(parent.clone()))
        }
        None => Ok(SourceClaim::Pin),
    }
}
impl SourceClaim {
    pub fn root(&self) -> Option<&str> {
        match self {
            Self::Root(root) => Some(root),
            _ => None,
        }
    }
    pub fn apply(&self, graph: &mut Graph, id: &str) -> Result<()> {
        graph.register_asset(id)?;
        match self {
            Self::Pin => graph.pin(id),
            Self::Root(root) => graph.claim(root, id, None),
            Self::Link(parent) => graph.link(parent, id),
        }
    }
}

pub fn scan_catalogs(reader: &crate::content::Reader<'_>) -> BTreeMap<String, BTreeSet<String>> {
    let mut edges = BTreeMap::new();
    for transfer in &reader.view.transfers {
        let mut offset = 0usize;
        loop {
            let Ok(value) = reader.read_content(&transfer.id, None, offset) else {
                break;
            };
            if value["kind"] != "catalog" {
                break;
            }
            let children = edges
                .entry(transfer.id.clone())
                .or_insert_with(BTreeSet::new);
            if let Some(entries) = value["entries"].as_array() {
                for entry in entries {
                    if let Some(id) = entry["infohash"].as_str().filter(|id| valid_id(id)) {
                        children.insert(id.to_owned());
                    }
                }
            }
            for field in ["previous", "archive"] {
                if let Some(id) = value[field].as_str().filter(|id| valid_id(id)) {
                    children.insert(id.to_owned());
                }
            }
            let shown = value["entries"].as_array().map_or(0, Vec::len);
            let count = value["count"].as_u64().unwrap_or(0) as usize;
            if shown == 0 || offset.saturating_add(shown) >= count {
                break;
            }
            offset += shown;
        }
    }
    edges
}

#[cfg(test)]
mod unified_ownership_tests {
    use super::*;
    #[test]
    fn removing_an_own_post_removes_both_roots_and_keeps_pinned_content() {
        let id = "1".repeat(40);
        let file = "2".repeat(40);
        let pin = "3".repeat(40);
        let own = format!("own:{id}");
        let followed = format!("followed:{id}");
        let mut graph = Graph::default();
        graph.claim(&own, &file, None).unwrap();
        graph.claim(&followed, &file, None).unwrap();
        graph.claim(&followed, &pin, None).unwrap();
        graph.pin(&pin).unwrap();
        let target = Target::Post {
            post_kind: "own".into(),
            id: id.clone(),
        };
        let preview = graph.preview(target.clone()).unwrap();
        assert!(preview.deleting.contains(&file));
        assert!(preview.protected.contains(&pin));
        let job = graph.begin(target, &preview.revision).unwrap();
        assert!(graph.blocked(&followed));
        graph.detach(job).unwrap();
        assert!(!graph.roots.contains_key(&own));
        assert!(!graph.roots.contains_key(&followed));
        assert!(graph.may_delete(job, &file));
        assert!(!graph.may_delete(job, &pin));
    }
}
