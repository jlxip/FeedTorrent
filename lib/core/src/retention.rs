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
impl Cleanup {
    // The failed withdrawal is now committed. Its error must not prevent
    // file collection after recovery or a retry.
    fn mark_detached(&mut self) {
        self.detached = true;
        self.error.clear();
    }
    fn removes_root(&self, root: &str) -> bool {
        let Target::Post { post_kind, id } = &self.target else {
            return false;
        };
        root.strip_prefix("followed:") == Some(id)
            || (post_kind == "own" && root.strip_prefix("own:") == Some(id))
    }

    pub fn check_catalogs(&self, graph: &Graph, checks: &CatalogChecks) -> Result<()> {
        // Once detached, all remaining owners count. Only explicit Remove
        // overrides post ownership, and even then it must respect every Pin.
        let target = match &self.target {
            Target::Torrent { .. } => &self.target,
            _ => &Target::Nothing,
        };
        let check = checks.check(graph, target);
        // An unreadable parent can add protection, never revoke it. A new
        // reference can rescue the very transfer whose handle was removed.
        if check.is_err()
            && self.detached
            && !self
                .remaining
                .iter()
                .any(|id| graph.may_delete(self.id, id))
        {
            return Ok(());
        }
        check
    }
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
        // Reconciliation must not reclaim files from an earlier subscription.
        self.jobs.values().any(|job| job.removes_root(root))
    }
    fn withdrawing(&self, root: &str) -> bool {
        self.jobs
            .values()
            .any(|job| !job.detached && job.removes_root(root))
    }
    // A verified, current author or subscription can keep writing after
    // the previous owner was detached, even while its files await cleanup.
    pub fn check_live_root(&self, root: &str) -> Result<()> {
        Self::check_root(root)?;
        if self.withdrawing(root) {
            bail!("Post is being deleted");
        }
        Ok(())
    }
    // Check an explicit Follow before accepting the subscription. A pending
    // removal can still withdraw it until the old root has been detached.
    pub fn check_claim(&self, root: &str) -> Result<()> {
        Self::check_root(root)?;
        // An unverified claim cannot bring a deleted author back. Live
        // author requests are checked against the publication view in source_claim.
        if self
            .jobs
            .values()
            .any(|job| job.removes_root(root) && (!job.detached || root.starts_with("own:")))
        {
            bail!("Post is being deleted")
        }
        Ok(())
    }
    pub fn ensure_root(&mut self, root: &str) -> Result<()> {
        self.check_claim(root)?;
        self.insert_root(root)
    }
    fn insert_root(&mut self, root: &str) -> Result<()> {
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
        self.record_claim(root, id, parent)
    }
    fn record_claim(&mut self, root: &str, id: &str, parent: Option<&str>) -> Result<()> {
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
        self.retained_assets(target, |root, ids| self.root_assets(root, ids))
    }

    fn retained_assets(
        &self,
        target: &Target,
        root_assets: impl Fn(&str, &BTreeSet<String>) -> BTreeSet<String>,
    ) -> BTreeSet<String> {
        let excluded = target.root();
        let mut live = BTreeSet::new();
        for (root, ids) in &self.roots {
            let paired = matches!(target,Target::Post{post_kind,id} if post_kind=="own" && *root==format!("followed:{id}"));
            if Some(root) != excluded.as_ref() && !paired {
                live.extend(root_assets(root, ids));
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
    // A confirmed removal of the owner also commits the unfollow. The
    // earlier job still owns its cleanup list, never a later subscription.
    fn finish_paired_unfollows(&mut self) -> Result<()> {
        let mut changed = false;
        for job in self.jobs.values_mut().filter(|j| !j.detached) {
            if let Target::Post { post_kind, id } = &job.target {
                if post_kind == "followed" && !self.roots.contains_key(&format!("followed:{id}")) {
                    job.mark_detached();
                    changed = true;
                }
            }
        }
        if changed {
            self.bump()?;
        }
        Ok(())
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
                    self.finish_paired_unfollows()?;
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
        self.jobs.get_mut(&id).unwrap().mark_detached();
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
        if !j.detached
            || !j.remaining.contains(id)
            || !self.assets.contains(id)
            || !self.protected_by(id).is_empty()
        {
            return false;
        }
        // Only the latest explicit Remove controls the files, even if an
        // earlier Unpin or another Remove resumes first after a restart.
        if let Some(explicit) = self.latest_removal(id) {
            return explicit.id == job;
        }
        if let Target::Mirror { id: post } = &j.target {
            if !self.exact_roots.contains(&format!("followed:{post}")) {
                return false;
            }
        }
        !self.reachable_without(&Target::Nothing).contains(id)
    }
    fn latest_removal(&self, id: &str) -> Option<&Cleanup> {
        self.jobs
            .values()
            .rfind(|job| matches!(&job.target, Target::Torrent { id: target, .. } if target == id))
    }
    // A browser can save the absence of a transfer before acknowledging its
    // removal. A new copy must not inherit that cleanup on retry or restart.
    pub fn replace_removed_transfer(&mut self, id: &str) -> Result<()> {
        if let Some(previous) = self.latest_removal(id).filter(|job| job.detached) {
            self.acknowledge(previous.id, id, false)?;
        }
        Ok(())
    }
    pub fn acknowledge(&mut self, job: u64, id: &str, deleted: bool) -> Result<()> {
        if deleted {
            self.assets.remove(id);
        }
        let j = self.jobs.get_mut(&job).context("Cleanup unavailable")?;
        j.remaining.remove(id);
        j.error.clear();
        if j.remaining.is_empty() {
            let explicit = matches!(j.target, Target::Torrent { .. });
            self.jobs.remove(&job);
            if explicit {
                // Older attempts belong to the same copy. They must not regain
                // authority over a later download when the last Remove is gone.
                self.jobs.retain(|number, prior| {
                    *number > job
                        || !matches!(&prior.target, Target::Torrent { id: target, .. } if target == id)
                });
            }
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
    pub followed: Vec<feedtorrent_posts::SubscriptionRef<'a>>,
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
    if !input.recovery.is_empty() {
        // Older profiles can still have an attached unfollow after the
        // owner's deletion retired both roots in a previous session.
        next.finish_paired_unfollows()?;
    }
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
            // An unreadable checkpoint supplies no views, not proof of an
            // unfollow. The native coordinator reports the pending job.
            Target::Post { .. } if input.latest.is_none() => continue,
            Target::Post { post_kind, id } if post_kind == "own" => {
                // The native publisher and the followed copy commit separately.
                // Keep the intent attached until both writes have completed.
                view.posts.iter().any(|p| &p.id == id) || followed.iter().any(|p| p.id == id)
            }
            Target::Post { id, .. } => followed.iter().any(|p| p.id == id),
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
        // Detachment requires the old post to be absent. A committed post
        // with that id is now a new owner (e.g. a restored backup). Only the
        // authoritative view may reestablish it, never a late worker claim.
        if next.withdrawing(&root) {
            continue;
        }
        next.insert_root(&root)?;
        for hash in view.retention.get(&p.id).into_iter().flatten() {
            if record_ids.contains(hash) || input.stored.contains(hash) {
                next.record_claim(&root, hash, None)?;
            }
        }
        for hash in view.entries.get(&p.id).into_iter().flatten() {
            if record_ids.contains(hash) {
                next.record_claim(&root, hash, None)?;
            }
        }
    }
    for p in &followed {
        let root = format!("followed:{}", p.id);
        if next.withdrawing(&root) {
            continue;
        }
        next.ensure_root(&root)?;
        // A new subscription already owns its signed head. Stage can be
        // delayed, and Web may have removed the transfer before its pieces.
        // Leave the previous subscription's other references fenced below.
        if let Some(head) = p.head {
            if next.assets.contains(head)
                && next
                    .jobs
                    .values()
                    .any(|job| job.removes_root(&root) && job.remaining.contains(head))
            {
                next.record_claim(&root, head, None)?;
            }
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
    fn a_completed_removal_never_deletes_a_later_subscription_download() {
        let hash = h('a');
        let mut graph = Graph::default();
        let subscription = format!("followed:{}", h('b'));
        graph.claim(&subscription, &hash, None).unwrap();
        let remove = |graph: &mut Graph, delete_files| {
            let target = Target::Torrent {
                id: hash.clone(),
                delete_files,
            };
            let job = graph.begin(target, &graph.revision.to_string()).unwrap();
            graph.detach(job).unwrap();
            job
        };
        let old = remove(&mut graph, true);
        graph.set_error(old, "Unexpected file".into()).unwrap();
        let keep = remove(&mut graph, false);
        assert!(graph.may_delete(keep, &hash));
        graph.acknowledge(keep, &hash, true).unwrap();
        let mut graph: Graph =
            serde_json::from_slice(&serde_json::to_vec(&graph).unwrap()).unwrap();
        graph.claim(&subscription, &hash, None).unwrap();
        assert!(!graph.may_delete(old, &hash));
        assert!(!graph.jobs.contains_key(&old));
    }

    #[test]
    fn replacing_a_removed_copy_only_retires_its_own_detached_removal() {
        let mut graph = Graph::default();
        let hash = h('a');
        let other = h('b');
        let post = format!("followed:{}", h('c'));
        for id in [&hash, &other] {
            graph.claim(&post, id, None).unwrap();
            let target = Target::Torrent {
                id: id.clone(),
                delete_files: true,
            };
            let job = graph.begin(target, &graph.revision.to_string()).unwrap();
            graph.replace_removed_transfer(id).unwrap();
            graph.detach(job).unwrap();
            graph.set_error(job, "Confirmation failed".into()).unwrap();
        }
        // Reconciliation can repeat the claim without actually replacing a copy.
        graph.claim(&post, &hash, None).unwrap();
        assert_eq!(graph.jobs.len(), 2);
        graph.replace_removed_transfer(&hash).unwrap();
        assert_eq!(graph.jobs.len(), 1);
        assert!(graph.assets.contains(&hash));
        assert!(graph.latest_removal(&hash).is_none());
        assert!(graph.latest_removal(&other).is_some());
    }

    #[test]
    fn only_the_last_explicit_removal_can_dispose_of_the_file() {
        for keep in [true, false] {
            let hash = h('a');
            let mut graph = Graph::default();
            graph.pin(&hash).unwrap();
            let start = |graph: &mut Graph, target| {
                let job = graph.begin(target, &graph.revision.to_string()).unwrap();
                graph.detach(job).unwrap();
                job
            };
            let unpin = start(&mut graph, Target::Unpin { id: hash.clone() });
            let remove = |delete_files| Target::Torrent {
                id: hash.clone(),
                delete_files,
            };
            let first = start(&mut graph, remove(keep));
            let last = start(&mut graph, remove(!keep));
            let mut graph: Graph =
                serde_json::from_slice(&serde_json::to_vec(&graph).unwrap()).unwrap();
            assert!(!graph.may_delete(unpin, &hash));
            assert!(!graph.may_delete(first, &hash));
            assert!(graph.may_delete(last, &hash));
            graph.acknowledge(last, &hash, true).unwrap();
            assert!(!graph.may_delete(first, &hash));
            assert!(!graph.may_delete(unpin, &hash));
        }
    }

    #[test]
    fn unreadable_rescued_transfer_blocks_only_actual_deletion() {
        let mut graph = Graph::default();
        let root = format!("own:{}", h('a'));
        let rescued = h('1');
        let child = h('2');
        graph.pin(&rescued).unwrap();
        graph.register_asset(&child).unwrap();
        graph.link(&rescued, &child).unwrap();
        let job = graph
            .begin(
                Target::Unpin {
                    id: rescued.clone(),
                },
                &graph.revision.to_string(),
            )
            .unwrap();
        graph.detach(job).unwrap();
        graph.claim(&root, &rescued, None).unwrap();
        let unavailable =
            CatalogChecks::new(BTreeMap::from([(rescued.clone(), "No handle".into())]));
        assert!(!graph.may_delete(job, &rescued));
        assert!(!graph.may_delete(job, &child));
        graph.jobs[&job]
            .check_catalogs(&graph, &unavailable)
            .unwrap();
        // Another candidate still needs the unreadable parent's links.
        let other = h('3');
        graph.pin(&other).unwrap();
        let next = graph
            .begin(
                Target::Unpin { id: other.clone() },
                &graph.revision.to_string(),
            )
            .unwrap();
        graph.detach(next).unwrap();
        assert!(graph.may_delete(next, &other));
        assert!(graph.jobs[&next]
            .check_catalogs(&graph, &unavailable)
            .is_err());
    }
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
        assert!(again.claim(&root('a'), &h('2'), None).is_err());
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
        #[serde(skip_serializing_if = "Option::is_none")]
        instance: Option<String>,
    },
    Catalog {
        parent: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        index: Option<usize>,
    },
    #[serde(skip)]
    Followed { id: String },
    #[serde(skip)]
    Recovery {
        id: String,
        operation: u64,
        hash: String,
    },
    #[serde(skip)]
    Publication { id: String, operation: u64 },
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
        Some(SourceOrigin::Own { id: post, instance }) => {
            let view = publication.context("Publishing service unavailable")?;
            if let Some(expected) = instance {
                view.require_instance(post, expected)?;
            } else if !view.posts.iter().any(|p| p.id == *post) {
                bail!("Torrent is not referenced by this post");
            }
            if !view.entries.get(post).is_some_and(|ids| ids.contains(id)) {
                bail!("Torrent is not referenced by this post");
            }
            Ok(SourceClaim::Root(format!("own:{post}")))
        }
        Some(SourceOrigin::Recovery {
            id: post,
            operation,
            hash,
        }) => {
            if hash != id {
                bail!("Recovery catalog identity mismatch");
            }
            if !publication.is_some_and(|view| {
                view.recovery_operations.get(post) == Some(operation)
                    && view
                        .recovery_ids
                        .get(post)
                        .is_some_and(|ids| ids.contains(hash))
            }) {
                bail!("Post recovery canceled");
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
        Some(SourceOrigin::Catalog { parent, .. }) => {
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
            Self::Root(root) => {
                graph.check_live_root(root)?;
                graph.insert_root(root)?;
                graph.record_claim(root, id, None)
            }
            Self::Link(parent) => graph.link(parent, id),
        }
    }
}

#[derive(Default, Serialize)]
pub struct CatalogScan {
    pub edges: BTreeMap<String, BTreeSet<String>>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub unavailable: BTreeMap<String, String>,
}

impl CatalogScan {
    pub fn inspect(
        &mut self,
        reader: &crate::content::Reader<'_>,
        transfer: &crate::transfer::Transfer,
    ) {
        let id = &transfer.id;
        let catalog = match reader.read_catalog(id) {
            Ok(Some(catalog)) => catalog,
            Ok(None) => return,
            Err(error) => {
                // A failed restore can leave a pinned catalog without a handle.
                self.unavailable.insert(id.clone(), error.to_string());
                return;
            }
        };
        let children = self.edges.entry(id.clone()).or_default();
        if let Err(error) = reader.catalog_edges(transfer, &catalog, children) {
            self.unavailable.insert(id.clone(), error.to_string());
        }
    }
    pub fn apply(self, graph: &mut Graph, target: &Target) -> Result<()> {
        self.index(graph, Some(&[]))?.check(graph, target)
    }

    pub fn index(
        self,
        graph: &mut Graph,
        latest: Option<&[feedtorrent_posts::LatestRetention]>,
    ) -> Result<CatalogChecks> {
        graph.catalog_edges(self.edges)?;
        let mut checks = CatalogChecks::new(self.unavailable);
        // Latest mirrors normally ignore history. A manual download within
        // one follows all its links, including those just found by this scan.
        if let Some(plans) = latest {
            for plan in plans.iter().filter(|plan| !plan.manual.is_empty()) {
                let root = format!("followed:{}", plan.post);
                if graph.exact_roots.contains(&root) {
                    checks
                        .manual
                        .insert(root, graph.closure(plan.manual.iter().cloned()));
                }
            }
        } else {
            // With a damaged post checkpoint there is no way to distinguish
            // manual roots from automatic ones. Preserve existing links until
            // the manager can establish the exact generation again.
            for root in &graph.exact_roots {
                checks.manual.insert(
                    root.clone(),
                    graph.closure(graph.roots[root].iter().cloned()),
                );
            }
        }
        for (root, manual) in &checks.manual {
            let known = graph.roots.get_mut(root).context("Unknown mirror root")?;
            if !manual.is_subset(known) {
                known.extend(manual.iter().cloned());
                graph.bump()?;
            }
        }
        Ok(checks)
    }
}

pub struct CatalogChecks {
    unavailable: BTreeMap<String, String>,
    manual: BTreeMap<String, BTreeSet<String>>,
}

impl CatalogChecks {
    pub fn new(unavailable: BTreeMap<String, String>) -> Self {
        Self {
            unavailable,
            manual: BTreeMap::new(),
        }
    }
    pub fn check(&self, graph: &Graph, target: &Target) -> Result<()> {
        if self.unavailable.is_empty() {
            return Ok(());
        }
        // Only pins and recursive roots can protect a child through a new link.
        // Include newly verified parents, but exclude the claim being removed.
        // Explicit Remove acts on one transfer. As in preview and may_delete,
        // other pins still protect it, but a post subscription does not.
        let explicit = matches!(target, Target::Torrent { .. });
        let parents = graph.retained_assets(target, |root, ids| {
            if explicit {
                BTreeSet::new()
            } else if graph.exact_roots.contains(root) {
                self.manual.get(root).cloned().unwrap_or_default()
            } else {
                graph.root_assets(root, ids)
            }
        });
        for (id, error) in &self.unavailable {
            if parents.contains(id) {
                // A new link can only add protection. A paused revision must
                // not prevent removing a post when every download will stay.
                if matches!(target, Target::Post { .. })
                    && graph.preview(target.clone())?.deleting.is_empty()
                {
                    return Ok(());
                }
                bail!("Unable to check catalog {id}: {error}");
            }
        }
        Ok(())
    }
}

pub fn scan_catalogs(reader: &crate::content::Reader<'_>) -> CatalogScan {
    let mut scan = CatalogScan::default();
    for transfer in reader.view.transfers {
        scan.inspect(reader, transfer);
    }
    scan
}

#[cfg(test)]
mod unified_ownership_tests {
    use super::*;
    #[test]
    fn a_manual_branch_of_an_exact_mirror_follows_new_links_in_the_same_scan() {
        let catalog = "a".repeat(40);
        let child = "b".repeat(40);
        let history = "c".repeat(40);
        let post = "d".repeat(40);
        let plan = feedtorrent_posts::LatestRetention {
            post: post.clone(),
            assets: BTreeSet::from([history.clone()]),
            manual: BTreeSet::from([catalog.clone()]),
            collect: true,
        };
        let mut graph = Graph::default();
        graph.register_asset(&catalog).unwrap();
        graph.pin(&child).unwrap();
        graph
            .replace_mirror(
                &post,
                BTreeSet::from([history.clone(), catalog.clone()]),
                true,
            )
            .unwrap();
        let latest = [plan];
        let target = Target::Unpin { id: child.clone() };
        let mut scan = CatalogScan::default();
        scan.unavailable.insert(catalog.clone(), "Offline".into());
        let checks = scan.index(&mut graph, Some(&latest)).unwrap();
        assert!(checks.check(&graph, &target).is_err());
        checks
            .check(
                &graph,
                &Target::Torrent {
                    id: child.clone(),
                    delete_files: false,
                },
            )
            .unwrap();
        checks
            .check(
                &graph,
                &Target::Post {
                    post_kind: "followed".into(),
                    id: post,
                },
            )
            .unwrap();
        let mut damaged = graph.clone();
        let mut scan = CatalogScan::default();
        scan.unavailable.insert(catalog.clone(), "Offline".into());
        assert!(scan
            .index(&mut damaged, None)
            .unwrap()
            .check(&damaged, &target)
            .is_err());
        let mut scan = CatalogScan::default();
        scan.edges
            .insert(catalog.clone(), BTreeSet::from([child.clone()]));
        scan.index(&mut damaged, None).unwrap();
        assert_eq!(
            damaged.preview(target.clone()).unwrap().shared,
            std::slice::from_ref(&child)
        );
        let mut scan = CatalogScan::default();
        scan.unavailable.insert(history, "Unrelated".into());
        scan.edges.insert(catalog, BTreeSet::from([child.clone()]));
        let checks = scan.index(&mut graph, Some(&latest)).unwrap();
        checks.check(&graph, &target).unwrap();
        assert_eq!(graph.preview(target).unwrap().shared, [child]);
    }

    #[test]
    fn an_unreadable_catalog_blocks_removal_only_if_it_can_still_protect_files() {
        let root = "a".repeat(40);
        let catalog = "b".repeat(40);
        let child = "c".repeat(40);
        let mut graph = Graph::default();
        graph.register_asset(&catalog).unwrap();
        graph.pin(&root).unwrap();
        graph.pin(&child).unwrap();
        let scan = || CatalogScan {
            unavailable: BTreeMap::from([(catalog.clone(), "File busy".into())]),
            ..Default::default()
        };
        let unpin_child = Target::Unpin { id: child };
        scan().apply(&mut graph, &unpin_child).unwrap();
        let mut mirror = graph.clone();
        mirror
            .replace_mirror(&"d".repeat(40), BTreeSet::from([catalog.clone()]), true)
            .unwrap();
        scan().apply(&mut mirror, &unpin_child).unwrap();

        let mut linked = scan();
        linked
            .edges
            .insert(root.clone(), BTreeSet::from([catalog.clone()]));
        assert!(linked
            .apply(&mut graph.clone(), &unpin_child)
            .unwrap_err()
            .to_string()
            .contains("File busy"));
        graph.pin(&catalog).unwrap();
        assert!(scan().apply(&mut graph, &Target::Nothing).is_err());
        scan()
            .apply(
                &mut graph,
                &Target::Unpin {
                    id: catalog.clone(),
                },
            )
            .unwrap();
    }

    #[test]
    fn a_paused_revision_does_not_block_removing_a_fully_protected_post() {
        let post = "a".repeat(40);
        let head = "b".repeat(40);
        let previous = "c".repeat(40);
        let file = "d".repeat(40);
        let mut graph = Graph::default();
        let own = format!("own:{post}");
        graph.claim(&own, &head, None).unwrap();
        graph.claim(&own, &previous, Some(&head)).unwrap();
        graph.pin(&head).unwrap();
        let target = Target::Post {
            post_kind: "own".into(),
            id: post.clone(),
        };
        let checks = CatalogChecks::new(BTreeMap::from([(previous.clone(), "Checking".into())]));
        checks.check(&graph, &target).unwrap();
        // The followed copy is retired with the author. A single exposed
        // download must still wait for the previous catalog to be checked.
        graph
            .claim(&format!("followed:{post}"), &file, None)
            .unwrap();
        assert_eq!(
            graph.preview(target.clone()).unwrap().deleting,
            std::slice::from_ref(&file)
        );
        assert!(checks.check(&graph, &target).is_err());
        graph.link(&previous, &file).unwrap();
        checks.check(&graph, &target).unwrap();
        let preview = graph.preview(target.clone()).unwrap();
        assert_eq!(preview.protected.len(), 3);
        let job = graph.begin(target, &preview.revision).unwrap();
        graph.detach(job).unwrap();
        graph.jobs[&job].check_catalogs(&graph, &checks).unwrap();
        assert!(!graph.may_delete(job, &file));
    }

    #[test]
    fn deleting_the_owner_completes_an_earlier_unfollow_without_losing_its_cleanup() {
        let id = "a".repeat(40);
        let file = "b".repeat(40);
        let mut graph = Graph::default();
        let followed = format!("followed:{id}");
        graph.claim(&followed, &file, None).unwrap();
        graph.ensure_root(&format!("own:{id}")).unwrap();
        let target = |kind: &str| Target::Post {
            post_kind: kind.into(),
            id: id.clone(),
        };
        let first = graph
            .begin(target("followed"), &graph.revision.to_string())
            .unwrap();
        graph.set_error(first, "Cannot persist".into()).unwrap();
        let second = graph
            .begin(target("own"), &graph.revision.to_string())
            .unwrap();
        graph.set_error(second, "Write failed".into()).unwrap();
        graph.detach(second).unwrap();
        assert!(graph.jobs[&second].error.is_empty());
        let pending = &graph.jobs[&first];
        assert!(pending.detached);
        assert!(pending.error.is_empty());
        assert!(pending.remaining.contains(&file));
        graph.claim(&followed, &file, None).unwrap();
        graph.detach(first).unwrap();
        assert!(graph.roots[&followed].contains(&file));
        assert!(!graph.may_delete(first, &file));
        assert!(!graph.may_delete(second, &file));
    }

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
