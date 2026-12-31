//! Derived catalog and subscription snapshots. Never persist progress.
use super::*;

#[derive(Default)]
struct MirrorProgress {
    needs_attention: bool,
    running: bool,
}

impl MirrorProgress {
    fn catalog(&mut self, catalog: &CatalogView) {
        self.needs_attention |= !catalog.error.is_empty()
            || matches!(
                catalog.state.as_str(),
                "Awaiting approval" | "Paused" | "Paused or removed" | "Error"
            );
        self.running |= !catalog.ready || catalog.indexed < catalog.count;
    }
    fn payload(&mut self, manager: &PostManager, entry: &EntryView) {
        let hash = entry.infohash.as_ref();
        match hash.and_then(|h| manager.transfer_states.get(h)) {
            Some((state, true)) if state != "Paused" => {}
            Some((state, _))
                if matches!(state.as_str(), "Awaiting approval" | "Paused" | "Error") =>
            {
                self.needs_attention = true
            }
            _ if hash.is_some_and(|h| manager.state.suppressed.contains(h)) => {
                self.needs_attention = true
            }
            _ => self.running = true,
        }
    }
    fn state(&self, ready: bool, has_head: bool) -> &'static str {
        if self.needs_attention {
            "Needs attention"
        } else if ready {
            "Ready"
        } else if has_head {
            "Syncing catalog"
        } else {
            "Resolving post"
        }
    }
    fn status(&self) -> &'static str {
        if self.needs_attention {
            "Incomplete"
        } else if self.running {
            "Syncing observed catalogs"
        } else {
            "Observed catalogs up to date"
        }
    }
}

impl PostManager {
    fn source_error(&self, post: &str, id: &str, v: &Visit) -> Option<&str> {
        if v.meta.is_some() || !v.error.is_empty() || v.stage {
            return None;
        }
        let (parent, index) = self.catalog_source(post, id)?;
        let source = self.visits.get(&(post.to_owned(), parent.to_owned()))?;
        if source.reads.get(&index) != Some(&EntryRead::Failed) {
            return None;
        }
        Some(&source.entries.get(&index)?.error)
    }

    pub(super) fn catalog_view(
        &self,
        post: &str,
        id: &str,
        v: &Visit,
        selected: Option<CatalogSelection<'_>>,
    ) -> CatalogView {
        let (name, total, previous, archive, count) = if let Some(m) = &v.meta {
            (
                m.name().to_string(),
                m.total_length(),
                m.fields().previous.as_ref().map(|l| hex(&l.infohash())),
                m.fields().archive_next.as_ref().map(|l| hex(&l.infohash())),
                m.items().count(),
            )
        } else {
            (id.into(), 0, None, None, 0)
        };
        let source_error = self.source_error(post, id, v);
        CatalogView {
            confirmed_catalog: v.meta.is_some(),
            id: id.into(),
            name,
            total,
            state: if source_error.is_some() {
                "Error".into()
            } else if v.error.is_empty()
                && v.foreign.is_none()
                && !self.state.suppressed.contains(id)
                && !matches!(v.state.as_str(), "Paused" | "Error")
                && !v.approved
            {
                let authorization = self.authorization(id, selected);
                if authorization == DownloadAuthorization::NotRequested {
                    authorization.waiting_state().into()
                } else if v.meta.is_none() {
                    "Waiting for metadata".into()
                } else {
                    authorization.waiting_state().into()
                }
            } else {
                v.state.clone()
            },
            error: source_error.unwrap_or(&v.error).to_owned(),
            ready: v.ready,
            previous,
            archive,
            foreign_post: v.foreign.clone(),
            count,
            indexed: v
                .reads
                .values()
                .filter(|read| **read != EntryRead::Pending)
                .count(),
        }
    }

    fn observe_entries(
        &self,
        progress: &mut MirrorProgress,
        s: &Subscription,
        selected: CatalogSelection<'_>,
        catalog: &str,
        v: &Visit,
    ) {
        if !v.ready || !(selected.requested || selected.manual_only()) {
            return;
        }
        for e in v.entries.values() {
            let manual = selected.history && s.manual_item(catalog, e.index);
            if selected.manual_only() && !manual {
                continue;
            }
            match v.reads.get(&e.index) {
                Some(EntryRead::Failed) => progress.needs_attention = true,
                Some(EntryRead::Indexed) => {}
                _ => progress.running |= selected.manual_only(),
            }
            // An error staging an old payload does not invalidate its index.
            if e.kind == "torrent" && selected.history && !manual {
                continue;
            }
            progress.needs_attention |= !e.error.is_empty();
            if e.kind == "torrent" && selected.mirrors_payloads() {
                progress.payload(self, e);
            }
        }
    }

    fn available(&self, id: &str, s: &Subscription, head: Option<&str>) -> Option<String> {
        let ready = |h: &str| {
            self.visits
                .get(&(id.into(), h.into()))
                .is_some_and(|v| v.ready)
        };
        head.filter(|h| ready(h)).map(str::to_owned).or_else(|| {
            if s.records.is_empty() {
                return None;
            }
            let key = identity(&s.magnet).ok()?;
            s.records
                .iter()
                .rev()
                .filter_map(|record| record.verify(&key).ok())
                .filter_map(|record| bep46::decode_payload(record.value()).ok())
                .map(|h| hex(&h))
                .find(|h| ready(h))
        })
    }

    fn display_name(&self, id: &str, s: &Subscription, head: Option<&str>) -> String {
        if !s.config.name.is_empty() {
            return s.config.name.clone();
        }
        head.and_then(|h| self.visits.get(&(id.into(), h.into())))
            .and_then(|v| v.meta.as_ref())
            .map(|m| m.name().to_string())
            .unwrap_or_else(|| format!("{}…", &id[..12]))
    }

    fn post_view(&self, id: &str, s: &Subscription) -> PostView {
        let r = self.runtime.get(id);
        let head = r.and_then(|r| r.head.clone());
        let available = self.available(id, s, head.as_deref());
        let mut progress = MirrorProgress {
            running: head.is_none(),
            ..Default::default()
        };
        let pass = CatalogPass::default();
        let mut catalogs = Vec::new();
        for (h, v) in self.catalogs_for(id) {
            let selected = v
                .foreign
                .is_none()
                .then(|| self.select_catalog(id, h, Some(&pass)));
            let catalog = self.catalog_view(id, h, v, selected);
            if let Some(selected) = selected {
                if selected.requested {
                    progress.catalog(&catalog);
                }
                self.observe_entries(&mut progress, s, selected, h, v);
            }
            catalogs.push(catalog);
        }
        // A requested child can depend on a row outside the active
        // mirror, even before that row has revalidated its identity.
        progress.needs_attention |= self.pending_sources(id, s).iter().any(|(parent, index)| {
            self.visits
                .get(&(id.to_owned(), (*parent).to_owned()))
                .is_some_and(|source| {
                    !source.error.is_empty()
                        || index.is_some_and(|i| source.reads.get(&i) == Some(&EntryRead::Failed))
                })
        });
        PostView {
            local_name: s.config.name.clone(),
            id: id.to_owned(),
            name: self.display_name(id, s, head.as_deref()),
            magnet: s.magnet.clone(),
            mode: s.config.mode,
            automatic_limit: s.config.automatic_limit,
            sequence: s.records.last().map(|record| record.sequence.to_string()),
            head_sequence: r
                .and_then(|r| r.head_sequence)
                .filter(|seq| {
                    s.records
                        .last()
                        .is_some_and(|latest| latest.sequence != *seq)
                })
                .map(|seq| seq.to_string()),
            state: progress.state(available.is_some(), head.is_some()).into(),
            head,
            available,
            error: r.map(|r| r.error.clone()).unwrap_or_default(),
            update_peers: r.map_or(0, |r| r.peers),
            last_checked_ms: r.and_then(|r| r.last_checked),
            catalogs,
            mirror_status: progress.status().into(),
        }
    }

    fn followed_posts(&self) -> impl Iterator<Item = (&str, &Subscription)> {
        self.state
            .posts
            .iter()
            .filter(|(_, s)| s.followed)
            .map(|(id, s)| (id.as_str(), s))
    }

    /// The current runtime head may be absent or still have no local files.
    pub fn subscriptions(&self) -> impl Iterator<Item = SubscriptionRef<'_>> {
        self.followed_posts().map(|(id, s)| SubscriptionRef {
            id,
            magnet: &s.magnet,
            head: self.runtime.get(id).and_then(|r| r.head.as_deref()),
            config: &s.config,
        })
    }

    /// Magnet and display name of one followed post, using the same fallback as views.
    pub fn subscription_label(&self, id: &str) -> Option<(&str, String)> {
        let s = self.state.posts.get(id).filter(|s| s.followed)?;
        let head = self.runtime.get(id).and_then(|r| r.head.as_deref());
        Some((&s.magnet, self.display_name(id, s, head)))
    }

    pub fn views(&self) -> Vec<PostView> {
        self.followed_posts()
            .map(|(id, s)| self.post_view(id, s))
            .collect()
    }
}
