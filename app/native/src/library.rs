use super::*;
use serde_json::{json, Value};

pub(super) use feedtorrent_core::library::LibraryPost;
pub(super) fn project(view: &Snapshot) -> Vec<LibraryPost> {
    feedtorrent_core::library::project(&feedtorrent_core::content::Snapshot {
        transfers: &view.transfers,
        posts: &view.posts,
        publishing: &view.publishing,
    })
}

impl Engine {
    fn post_manager(&self) -> Result<&feedtorrent_posts::PostManager> {
        Ok(&self
            .posts
            .as_ref()
            .context("Post service unavailable")?
            .manager)
    }

    pub(super) fn prepare_post_edit(&self, id: &str) -> Result<Value> {
        let publication = self
            .publication_view
            .as_ref()
            .context("Publishing unavailable")?
            .borrow();
        let owned = publication
            .posts
            .iter()
            .find(|p| p.id == id)
            .map(|p| (p.magnet.as_str(), p.title.as_str()));
        feedtorrent_core::library::edit_source(id, owned, self.posts.as_ref().map(|h| &h.manager))
    }

    pub(super) fn read_post_version(
        &self,
        post: &str,
        catalog: &str,
        sequence: Option<&str>,
    ) -> Result<Value> {
        let sequence = self
            .post_manager()?
            .read_post_version(post, catalog, sequence)?;
        Ok(json!({"sequence": sequence}))
    }

    pub(super) fn catalog_page(&self, post: &str, catalog: &str, offset: usize) -> Result<Value> {
        let page = self.post_manager()?.page(post, catalog, offset)?;
        let dates = self.catalog_dates(&page.catalog.id);
        Ok(json!({
            "catalog": page.catalog,
            "entries": page.entries,
            "offset": page.offset,
            "total": page.total,
            "created_at": dates.and_then(|d| d.created_at),
            "updated_at": dates.map(|d| d.updated_at)
        }))
    }

    pub(super) fn news_page(
        &self,
        offset: usize,
        anchor: Option<&str>,
        hide_read: bool,
    ) -> Result<Value> {
        let page = self.post_manager()?.news_page(offset, anchor, hide_read)?;
        Ok(serde_json::to_value(page)?)
    }

    pub(super) fn mark_catalog_read(
        &mut self,
        post: &str,
        catalog: &str,
        sequence: Option<&str>,
        through: Option<&str>,
    ) -> Result<()> {
        if let Some(seq) = self
            .post_manager()?
            .news_for_catalog_at(post, catalog, sequence, through)
        {
            self.news_read(post, &seq)?;
        }
        Ok(())
    }

    pub(super) fn organize_post(
        &mut self,
        revision: &str,
        key: &str,
        action: &str,
        parent: Option<String>,
        before: Option<String>,
    ) -> Result<()> {
        self.sync_organization()?;
        self.organization
            .change(&self.dir, revision, key, action, parent, before)
    }

    pub(super) fn read_post_history(&self, kind: &str, id: &str) -> Result<Value> {
        self.with_reader(|reader| reader.read_post_history(kind, id))
    }
}
