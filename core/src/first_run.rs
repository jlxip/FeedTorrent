use anyhow::Result;
use feedtorrent_posts::{Config, PostManager};

pub const MAGNET: &str = "magnet:?xs=urn:btpk:f06e8643399cde68d059352ac559afbe7804d60957160386f2a7f1071e69373e&s=64726166743a38303733343866383134323336653935656534356436633962326637636334643132383133326332";

pub fn prepare() -> Result<(String, String)> {
    let mut manager = PostManager::new();
    let id = manager.follow(MAGNET, Config::default(), 0)?;
    let checkpoint = String::from_utf8(manager.checkpoint()?)?;
    Ok((id, checkpoint))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initial_post_is_a_normal_durable_follow() {
        let (id, checkpoint) = prepare().unwrap();
        let manager = PostManager::restore(checkpoint.as_bytes()).unwrap();
        let views = manager.views();
        assert_eq!(views.len(), 1);
        assert_eq!(views[0].id, id);
        assert_eq!(views[0].magnet, MAGNET);
        assert_eq!(views[0].mode, Config::default().mode);
        assert_eq!(views[0].automatic_limit, Some(8 * 1024 * 1024));
    }
}
