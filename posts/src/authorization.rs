use super::*;

impl PostManager {
    pub fn download_authorization(&self, id: &str) -> DownloadAuthorization {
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
                if !v.trusted || v.foreign.is_some() || !self.desired(post, id) {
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
            } else if self.content_wanted(post, id) {
                // Content is relevant only when this post actually references it.
                let referenced = self.visits.iter().any(|((owner, _), v)| {
                    owner == post
                        && v.entries
                            .values()
                            .any(|e| e.infohash.as_deref() == Some(id))
                });
                if !referenced {
                    continue;
                }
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
