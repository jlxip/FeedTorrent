//! Latest-only traversal and durable generation membership, independent of host I/O.
use super::*;
impl PostManager {
    pub(super) fn validate_latest(&self) -> Result<()> {
        for (post, latest) in &self.state.latest {
            if !self.state.posts.contains_key(post) {
                return Err(err("Latest mirror has unknown post"));
            }
            for id in latest
                .candidate
                .iter()
                .chain(latest.complete.iter())
                .chain(&latest.candidate_assets)
                .chain(&latest.retained)
            {
                hash(id)?;
            }
            if latest
                .complete
                .as_ref()
                .is_some_and(|h| !latest.retained.contains(h))
            {
                return Err(err("Latest mirror is missing its complete catalog"));
            }
        }
        for (post, ids) in &self.state.manual_downloads {
            if !self.state.posts.contains_key(post) {
                return Err(err("Manual reference has unknown post"));
            }
            for id in ids {
                hash(id)?;
            }
        }
        for (post, items) in &self.state.resolved_manual {
            let s = self
                .state
                .posts
                .get(post)
                .ok_or_else(|| err("Manual reference has unknown post"))?;
            if !items.is_subset(&s.manual_items) {
                return Err(err("Manual reference is not a requested item"));
            }
        }
        Ok(())
    }
    /// Only item edges from the signed current head. Never follows history links.
    pub(super) fn latest_assets(&self, post: &str) -> (BTreeSet<String>, bool) {
        let Some(head) = self.runtime.get(post).and_then(|r| r.head.as_ref()) else {
            return (BTreeSet::new(), false);
        };
        let mut assets = BTreeSet::new();
        let mut catalogs = BTreeSet::new();
        let mut todo = vec![head.clone()];
        let mut complete = true;
        while let Some(id) = todo.pop() {
            if !catalogs.insert(id.clone()) {
                continue;
            }
            assets.insert(id.clone());
            let Some(v) = self.visits.get(&(post.into(), id.clone())) else {
                complete = false;
                continue;
            };
            if !v.trusted
                || v.foreign.is_some()
                || !v.ready
                || !v.error.is_empty()
                || self.state.suppressed.contains(&id)
                || matches!(
                    v.state.as_str(),
                    "Paused" | "Paused or removed" | "Error" | "Awaiting approval"
                )
            {
                complete = false;
            }
            let Some(meta) = &v.meta else {
                complete = false;
                continue;
            };
            for item in meta.items() {
                let Some(row) = v.entries.get(&item.index()) else {
                    complete = false;
                    continue;
                };
                if v.reads.get(&item.index()) != Some(&EntryRead::Indexed) || !row.error.is_empty()
                {
                    complete = false;
                }
                match row.kind.as_str() {
                    "catalog" => {
                        if let Some(child) = &row.infohash {
                            todo.push(child.clone());
                        } else {
                            complete = false;
                        }
                    }
                    "torrent" => {
                        if let Some(child) = &row.infohash {
                            assets.insert(child.clone());
                            if self.state.suppressed.contains(child)
                                || !self.transfer_states.get(child).is_some_and(|(s, ready)| {
                                    *ready
                                        && !matches!(
                                            s.as_str(),
                                            "Paused" | "Error" | "Awaiting approval"
                                        )
                                })
                            {
                                complete = false;
                            }
                        } else {
                            complete = false;
                        }
                    }
                    "file" | "external_post" => {}
                    _ => complete = false,
                }
            }
        }
        (assets, complete)
    }
    /// Old checkpoints know manual item indices but not their resolved hashes.
    /// Inspect only their authenticated ancestor path, without mirroring its siblings.
    pub(super) fn manual_path_needed(
        &self,
        post: &str,
        id: &str,
        pass: Option<&CatalogPass>,
    ) -> bool {
        match pass {
            Some(pass) => pass
                .manual_paths
                .get_or_init(|| self.manual_paths(post, None))
                .contains(id),
            None => self.manual_paths(post, Some(id)).contains(id),
        }
    }

    // Stop at the first match for a single decision. A full pass shares all paths.
    fn manual_paths(&self, post: &str, stop: Option<&str>) -> BTreeSet<String> {
        let subscription = &self.state.posts[post];
        let mut paths = BTreeSet::new();
        // Resolved rows are a validated subset of the manual requests.
        if subscription.manual_items.len()
            == self
                .state
                .resolved_manual
                .get(post)
                .map_or(0, BTreeSet::len)
        {
            return paths;
        }
        let refs = self.state.references.get(post);
        for item in &subscription.manual_items {
            if self.manual_resolved(post, item) {
                continue;
            }
            // Shared ancestors and cycles end at the first known path.
            let mut parent = &item.0;
            while paths.insert(parent.clone()) {
                if stop == Some(parent.as_str()) {
                    return paths;
                }
                let Some(Origin::Item(next, _)) =
                    refs.and_then(|r| r.get(parent)).map(|r| &r.origin)
                else {
                    break;
                };
                parent = next;
            }
            // An isolated lookup only needs cycle detection on the current path.
            if stop.is_some() {
                paths.clear();
            }
        }
        paths
    }
    pub(super) fn manual_resolved(&self, post: &str, item: &(String, usize)) -> bool {
        self.state
            .resolved_manual
            .get(post)
            .is_some_and(|items| items.contains(item))
    }
    fn manual_assets(&self, post: &str) -> (BTreeSet<String>, bool) {
        let s = &self.state.posts[post];
        let mut ids = self
            .state
            .manual_downloads
            .get(post)
            .cloned()
            .unwrap_or_default();
        ids.extend(s.manual_catalogs.iter().cloned());
        let mut resolved = true;
        for (parent, index) in &s.manual_items {
            match self
                .visits
                .get(&(post.into(), parent.clone()))
                .and_then(|v| v.entries.get(index))
                .and_then(|e| e.infohash.as_ref())
            {
                Some(id) => {
                    ids.insert(id.clone());
                }
                None if self.manual_resolved(post, &(parent.clone(), *index)) => {}
                None => resolved = false,
            }
        }
        (ids, resolved)
    }
    pub(super) fn content_wanted(&self, post: &str, id: &str) -> bool {
        match self.state.posts[post].config.mode {
            Mode::LatestRecursiveMirror => {
                self.latest_assets(post).0.contains(id)
                    || self
                        .state
                        .manual_downloads
                        .get(post)
                        .is_some_and(|ids| ids.contains(id))
            }
            Mode::MirrorAll => true,
            _ => self.state.approvals.contains(id),
        }
    }
    pub(super) fn update_latest(&mut self) {
        let before = self.state.latest.len();
        self.state.latest.retain(|post, _| {
            self.state
                .posts
                .get(post)
                .is_some_and(|s| s.followed && s.config.mode == Mode::LatestRecursiveMirror)
        });
        if before != self.state.latest.len() {
            self.dirty = true;
        }
        let posts: Vec<_> = self
            .state
            .posts
            .iter()
            .filter(|(_, s)| s.followed && s.config.mode == Mode::LatestRecursiveMirror)
            .map(|(id, _)| id.clone())
            .collect();
        for post in posts {
            let head = self.runtime.get(&post).and_then(|r| r.head.clone());
            let (assets, complete) = self.latest_assets(&post);
            let (_, manual_ready) = self.manual_assets(&post);
            let latest = self.state.latest.entry(post).or_default();
            let before = latest.clone();
            latest.candidate = head.clone();
            latest.candidate_assets.extend(assets.iter().cloned());
            if complete && manual_ready {
                latest.complete = head;
                latest.retained = assets.clone();
                latest.candidate_assets = assets;
            }
            if *latest != before {
                self.dirty = true;
            }
        }
    }
    /// Reconnect historical links from the host's saved retention graph.
    /// These edges can keep local files, but never validate a visit or
    /// authorize a download. The host still needs to read the parent.
    pub fn restore_retention_edges(&mut self, edges: &BTreeMap<String, BTreeSet<String>>) {
        for (post, refs) in &self.state.references {
            for parent in refs.keys() {
                let Some(children) = edges.get(parent) else {
                    continue;
                };
                for child in children {
                    if refs
                        .get(child)
                        .is_some_and(|r| matches!(r.origin, Origin::Link(_)))
                    {
                        if let Some(v) = self.visits.get_mut(&(post.clone(), child.clone())) {
                            v.link_parents.insert(parent.clone());
                        }
                    }
                }
            }
        }
    }

    fn needs_source(&self, post: &str, id: &str, v: &Visit) -> bool {
        v.foreign.is_none()
            && !self.state.suppressed.contains(id)
            && !self.authorized.contains(id)
            && v.meta
                .as_ref()
                .is_none_or(|meta| !v.approved && self.allowed(post, id, meta.total_length()))
    }

    // A staged file may still be held. Keep the exact local paths needed
    // to revalidate its source on restart, up to the nearest signed root.
    pub(super) fn pending_sources<'a>(
        &'a self,
        post: &str,
        s: &'a Subscription,
    ) -> BTreeSet<(&'a str, Option<usize>)> {
        let mut sources = BTreeSet::new();
        let mut todo = vec![];
        let parents = |v: &'a Visit, todo: &mut Vec<(&'a str, Option<usize>)>| {
            if v.head {
                return;
            }
            match &v.origin {
                Origin::Item(parent, index) => todo.push((parent, Some(*index))),
                Origin::Link(_) => todo.extend(v.link_parents.iter().map(|p| (p.as_str(), None))),
            }
        };
        for child in &s.manual_catalogs {
            if let Some(v) = self.visits.get(&(post.to_owned(), child.clone())) {
                if self.needs_source(post, child, v) {
                    parents(v, &mut todo);
                }
            }
        }
        for (parent, index) in &s.manual_items {
            let Some(v) = self.visits.get(&(post.to_owned(), parent.clone())) else {
                continue;
            };
            if let Some(id) = v.entries.get(index).and_then(|row| row.infohash.as_ref()) {
                if self.state.suppressed.contains(id) || self.authorized.contains(id) {
                    continue;
                }
                if self
                    .visits
                    .get(&(post.to_owned(), id.clone()))
                    .is_some_and(|child| !self.needs_source(post, id, child))
                {
                    continue;
                }
            }
            // The chosen row can differ from the last link to this child.
            todo.push((parent.as_str(), Some(*index)));
        }
        while let Some((id, index)) = todo.pop() {
            if self.transfer_states.contains_key(id)
                && !self.state.suppressed.contains(id)
                && sources.insert((id, index))
            {
                if let Some(v) = self.visits.get(&(post.to_owned(), id.to_owned())) {
                    parents(v, &mut todo);
                }
            }
        }
        sources
    }
    /// Collection requires the checkpoint barrier and fresh whole-generation validation.
    pub fn latest_retention(&self) -> Vec<LatestRetention> {
        self.state
            .posts
            .iter()
            .filter(|(_, s)| s.followed && s.config.mode == Mode::LatestRecursiveMirror)
            .map(|(post, s)| {
                let (mut assets, complete) = self.latest_assets(post);
                assets.extend(
                    self.pending_sources(post, s)
                        .into_iter()
                        .map(|(h, _)| h.to_owned()),
                );
                let (manual, resolved) = self.manual_assets(post);
                let latest = self.state.latest.get(post);
                if let Some(latest) = latest {
                    assets.extend(latest.retained.iter().cloned());
                    assets.extend(latest.candidate_assets.iter().cloned());
                }
                let head = self.runtime.get(post).and_then(|r| r.head.as_ref());
                LatestRetention {
                    post: post.clone(),
                    assets,
                    manual,
                    collect: !self.dirty
                        && complete
                        && resolved
                        && head.is_some()
                        && latest.is_some_and(|l| l.complete.as_ref() == head),
                }
            })
            .collect()
    }
}
