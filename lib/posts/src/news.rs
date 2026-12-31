use super::*;

/// Opaque rollback for a synchronous host persistence transaction.
pub struct NewsReadUndo {
    entries: Vec<u64>,
    revision: u64,
}

impl PostManager {
    pub(super) fn initialize_news(&mut self, legacy: bool) -> Result<()> {
        if legacy {
            self.state.news = NewsState::default();
            // Existing history is a baseline, not a stream of new posts.
            for (id, s) in self.state.posts.clone() {
                if let Some(r) = s.records.last() {
                    self.state.news.observed.insert(id.clone(), r.sequence);
                    if s.followed {
                        if let Ok(h) =
                            bep46::decode_payload(r.verify(&identity(&s.magnet)?)?.value())
                        {
                            self.push_news(&id, r.sequence, hex(&h), None)?;
                        }
                    }
                }
            }
            self.state.version = 2;
            self.dirty = true;
        }
        self.stamp_news = self
            .state
            .news
            .entries
            .iter()
            .any(|entry| entry.detected_ms.is_none());
        for (id, post) in &self.state.posts {
            if post.followed && !post.records.is_empty() {
                self.pending_news.insert(id.clone());
            }
        }
        let mut last = 0;
        let mut identities = std::collections::BTreeSet::new();
        for n in &self.state.news.entries {
            let s = self
                .state
                .posts
                .get(&n.post)
                .ok_or_else(|| err("Unknown news post"))?;
            let record = s
                .records
                .iter()
                .find(|r| r.sequence == n.sequence)
                .ok_or_else(|| err("News entry has no signed record"))?;
            let h = bep46::decode_payload(record.verify(&identity(&s.magnet)?)?.value())
                .map_err(err)?;
            if hex(&h) != n.catalog
                || n.order <= last
                || n.order > self.state.news.next_order
                || !identities.insert((n.post.clone(), n.sequence))
            {
                return Err(err("Invalid news identity or order"));
            }
            last = n.order;
            if self
                .state
                .news
                .observed
                .get(&n.post)
                .is_none_or(|s| *s < n.sequence)
            {
                return Err(err("News entry exceeds its observed sequence"));
            }
        }
        for (id, seq) in &self.state.news.observed {
            if !self
                .state
                .posts
                .get(id)
                .is_some_and(|s| s.records.iter().any(|r| r.sequence == *seq))
            {
                return Err(err("Invalid news baseline"));
            }
        }
        Ok(())
    }
    fn push_news(
        &mut self,
        post: &str,
        sequence: i64,
        catalog: String,
        detected_ms: Option<u64>,
    ) -> Result<()> {
        self.state.news.next_order = self
            .state
            .news
            .next_order
            .checked_add(1)
            .ok_or_else(|| err("News order exhausted"))?;
        self.state.news.entries.push(NewsRecord {
            post: post.into(),
            sequence,
            catalog,
            detected_ms,
            order: self.state.news.next_order,
            read: false,
        });
        self.news_changed();
        Ok(())
    }
    fn news_changed(&mut self) {
        self.state.news.revision = self.state.news.revision.wrapping_add(1);
        self.dirty = true;
    }
    /// Reconcile authoritative signed history, never the bounded event queue.
    /// The host supplies civil time, separately from the network's monotonic time.
    pub fn observe_news(&mut self, wall_ms: u64) -> Result<()> {
        if std::mem::take(&mut self.stamp_news) {
            for n in &mut self.state.news.entries {
                if n.detected_ms.is_none() {
                    n.detected_ms = Some(wall_ms);
                    self.dirty = true;
                }
            }
        }
        while let Some(id) = self.pending_news.first().cloned() {
            self.observe_post(&id, wall_ms)?;
            self.pending_news.remove(&id);
        }
        Ok(())
    }

    fn observe_post(&mut self, id: &str, wall_ms: u64) -> Result<()> {
        let s = &self.state.posts[id];
        let Some(last) = s.records.last() else {
            return Ok(());
        };
        let latest = last.sequence;
        let baseline = self.state.news.observed.get(id).copied();
        let initial = !self.state.news.entries.iter().any(|n| n.post == id);
        if baseline == Some(latest) && !initial {
            return Ok(());
        }
        let key = identity(&s.magnet)?;
        let mut previous = s
            .records
            .iter()
            .rev()
            .filter(|r| baseline.is_some_and(|b| r.sequence <= b))
            .find_map(|r| bep46::decode_payload(r.verify(&key).ok()?.value()).ok());
        let mut updates = Vec::new();
        for r in s
            .records
            .iter()
            .filter(|r| baseline.is_none_or(|b| r.sequence > b))
        {
            if let Ok(hash) = bep46::decode_payload(r.verify(&key)?.value()) {
                if previous != Some(hash) {
                    updates.push((r.sequence, hash));
                }
                previous = Some(hash);
            }
        }
        // A formerly unfollowed legacy subscription has no initial entry.
        if initial && updates.is_empty() {
            if let Ok(hash) = bep46::decode_payload(last.verify(&key)?.value()) {
                updates.push((latest, hash));
            }
        }
        for (sequence, hash) in updates {
            self.push_news(id, sequence, hex(&hash), Some(wall_ms))?;
        }
        if baseline.is_none_or(|b| latest > b) {
            self.state.news.observed.insert(id.to_owned(), latest);
            self.dirty = true;
        }
        Ok(())
    }

    pub fn news_revision(&self) -> String {
        self.state.news.revision.to_string()
    }
    fn latest_news(&self, anchor: u64) -> impl Iterator<Item = &NewsRecord> {
        let mut seen = std::collections::HashSet::new();
        self.state.news.entries.iter().rev().filter(move |entry| {
            entry.order <= anchor && seen.insert(entry.post.as_str()) && self.followed(&entry.post)
        })
    }

    pub fn news_unread(&self) -> usize {
        self.latest_news(self.state.news.next_order)
            .filter(|entry| !entry.read)
            .count()
    }
    /// An anchor freezes membership while paging; later posts stay outside it.
    pub fn news_page(
        &self,
        offset: usize,
        anchor: Option<&str>,
        hide_read: bool,
    ) -> Result<NewsPage> {
        let anchor = match anchor {
            Some(a) => a.parse::<u64>().map_err(|_| err("Invalid news anchor"))?,
            None => self.state.news.next_order,
        };
        let rows: Vec<_> = self
            .latest_news(anchor)
            .filter(|entry| !hide_read || !entry.read)
            .collect();
        let posts = self.views();
        let entries = rows
            .iter()
            .skip(offset)
            .take(100)
            .map(|n| {
                let f = posts.iter().find(|f| f.id == n.post).unwrap();
                let c = f.catalogs.iter().find(|c| c.id == n.catalog);
                NewsEntry {
                    post: n.post.clone(),
                    sequence: n.sequence.to_string(),
                    catalog: n.catalog.clone(),
                    post_name: f.name.clone(),
                    name: c
                        .map(|c| c.name.clone())
                        .filter(|n| !n.is_empty())
                        .unwrap_or_else(|| f.name.clone()),
                    detected_ms: n.detected_ms,
                    read: n.read,
                    ready: c.is_some_and(|c| c.ready),
                    state: c
                        .map(|c| c.state.clone())
                        .unwrap_or_else(|| "Waiting for metadata".into()),
                    error: c.map(|c| c.error.clone()).unwrap_or_default(),
                }
            })
            .collect();
        Ok(NewsPage {
            entries,
            offset,
            total: rows.len(),
            anchor: anchor.to_string(),
        })
    }
    /// Mutates local state only. The host must persist before confirming success.
    /// Mark only this exact locally signed publication; older remote news stays unread.
    pub fn mark_publication_read(&mut self, post: &str, record: &SignedRecord) -> Result<()> {
        let s = self
            .state
            .posts
            .get(post)
            .ok_or_else(|| err("Post not found"))?;
        let key = identity(&s.magnet)?;
        record.verify(&key)?;
        if !s.records.iter().any(|r| {
            r.sequence == record.sequence
                && r.signature == record.signature
                && r.value == record.value
        }) {
            return Ok(());
        }
        let mut changed = false;
        for n in &mut self.state.news.entries {
            if n.post == post && n.sequence == record.sequence && !n.read {
                n.read = true;
                changed = true;
            }
        }
        if changed {
            self.news_changed();
        }
        Ok(())
    }
    pub fn mark_news_read(&mut self, post: &str, sequence: &str) -> Result<Option<NewsReadUndo>> {
        if !self.followed(post) {
            return Err(err("Post not followed"));
        }
        let seq = sequence
            .parse::<i64>()
            .map_err(|_| err("Invalid news sequence"))?;
        let n = self
            .state
            .news
            .entries
            .iter()
            .find(|n| n.post == post && n.sequence == seq)
            .ok_or_else(|| err("News entry not found"))?;
        let through = n.sequence;
        let mut undo = NewsReadUndo {
            entries: Vec::new(),
            revision: self.state.news.revision,
        };
        for n in &mut self.state.news.entries {
            if n.post == post && n.sequence <= through && !n.read {
                undo.entries.push(n.order);
                n.read = true;
            }
        }
        if undo.entries.is_empty() {
            return Ok(None);
        }
        self.news_changed();
        Ok(Some(undo))
    }
    pub fn rollback_news_read(&mut self, undo: NewsReadUndo) {
        for n in &mut self.state.news.entries {
            if undo.entries.contains(&n.order) {
                n.read = false;
            }
        }
        self.state.news.revision = undo.revision;
        // A host may have failed after replacement (for example directory sync).
        // Keep the rollback dirty so it also restores the persisted checkpoint.
        self.dirty = true;
    }
    pub fn news_for_catalog(
        &self,
        post: &str,
        catalog: &str,
        sequence: Option<&str>,
    ) -> Option<String> {
        self.news_for_catalog_at(post, catalog, sequence, None)
    }

    /// The caller can be reading an older snapshot, even on the first attempt.
    /// Resolve a missing selection against that snapshot, not against a later
    /// return to the same catalog already present in the manager.
    pub fn news_for_catalog_at(
        &self,
        post: &str,
        catalog: &str,
        sequence: Option<&str>,
        through: Option<&str>,
    ) -> Option<String> {
        let limit = match through {
            Some(value) => value.parse::<i64>().ok()?,
            None => i64::MAX,
        };
        let news = &self.state.news;
        let mut entries = news.entries.iter().rev().filter(|n| n.post == post);
        let Some(selected) = sequence else {
            return entries
                .find(|n| n.catalog == catalog && n.sequence <= limit)
                .map(|n| n.sequence.to_string());
        };
        // A re-signature belongs to the most recent catalog change at or
        // before the selected version, never to a later return to that root.
        let seq = selected.parse::<i64>().ok()?;
        let entry = entries.find(|n| n.sequence <= seq)?;
        if seq > limit || entry.catalog != catalog || seq > *news.observed.get(post)? {
            return None;
        }
        let start = entry.sequence.to_string();
        if selected != start {
            self.read_post_version(post, catalog, Some(selected))
                .ok()??;
        }
        Some(start)
    }
}
