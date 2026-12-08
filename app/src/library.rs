use super::*;
pub(super) use feedtorrent_core::library::LibraryPost;
pub(super) fn project(view: &Snapshot) -> Vec<LibraryPost> {
    feedtorrent_core::library::project(&feedtorrent_core::content::Snapshot {
        transfers: view.transfers.clone(),
        posts: view.posts.clone(),
        publishing: view.publishing.clone(),
    })
}
impl Engine {
    pub(super) fn read_post_history(&self, kind: &str, id: &str) -> Result<serde_json::Value> {
        self.with_reader(|reader| reader.read_post_history(kind, id))
    }
}
