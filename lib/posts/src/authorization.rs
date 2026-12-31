use super::*;

impl PostManager {
    pub fn download_authorization(&self, id: &str) -> DownloadAuthorization {
        self.authorization(id, None)
    }

    pub(super) fn authorization(
        &self,
        id: &str,
        current: Option<CatalogSelection<'_>>,
    ) -> DownloadAuthorization {
        if self.state.suppressed.contains(id) {
            return DownloadAuthorization::NotRequested;
        }
        if self.state.approvals.contains(id)
            || self.authorized.contains(id)
            || self.visits.iter().any(|((_, h), v)| h == id && v.approved)
        {
            return DownloadAuthorization::Granted;
        }
        let mut requested = false;
        let mut pending = false;
        for (post, subscription) in &self.state.posts {
            if !subscription.followed {
                continue;
            }
            if let Some(v) = self.visits.get(&(post.clone(), id.into())) {
                if !v.trusted || v.foreign.is_some() {
                    continue;
                }
                // A view already selected this catalog for its owner. Other
                // subscribers can request the same hash independently.
                let selected = current
                    .filter(|s| s.post == post)
                    .unwrap_or_else(|| self.select_catalog(post, id, None));
                if !selected.requested {
                    continue;
                }
                requested = true;
                match &v.meta {
                    Some(meta) if v.error.is_empty() => {
                        if self.allowed(post, id, meta.total_length()) {
                            return DownloadAuthorization::Granted;
                        }
                    }
                    _ => pending = true,
                }
            } else if self.content_wanted(post, id)
                && self.catalogs_for(post).any(|(_, v)| {
                    v.entries
                        .values()
                        .any(|e| e.infohash.as_deref() == Some(id))
                })
            {
                requested = true;
                match self.content_totals.get(&(post.clone(), id.into())) {
                    Some(size)
                        if !self
                            .content_failures
                            .contains_key(&(post.clone(), id.into())) =>
                    {
                        if self.allowed(post, id, *size) {
                            return DownloadAuthorization::Granted;
                        }
                    }
                    _ => pending = true,
                }
            }
        }
        if pending {
            DownloadAuthorization::Pending
        } else if requested {
            DownloadAuthorization::Required
        } else {
            DownloadAuthorization::NotRequested
        }
    }
}
