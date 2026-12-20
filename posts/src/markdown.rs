//! CommonMark to a restricted presentation tree. Never emits an HTML string.
use crate::{err, Result};
use pulldown_cmark::{Event, HeadingLevel, Parser, Tag};
use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Node {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub library_target: Option<LibraryTarget>,
    pub children: Vec<Node>,
}
impl Node {
    fn new(kind: &str) -> Self {
        Self {
            kind: kind.into(),
            text: None,
            target: None,
            library_target: None,
            children: vec![],
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", content = "id", rename_all = "snake_case")]
pub enum LibraryTarget {
    Post(String),
    Torrent(String),
}

impl LibraryTarget {
    pub fn from_magnet(uri: &str) -> Option<Self> {
        if !uri.starts_with("magnet:") {
            return None;
        }
        if let Ok(key) = feedtorrent_bep::bep46::parse_magnet(uri) {
            return Some(Self::Post(crate::hex(&key.target())));
        }
        let uri = feedtorrent_bep::normalize_magnet_input(uri).ok()?;
        let link = feedtorrent_bep::bep49::TorrentLink::parse(&uri).ok()?;
        Some(Self::Torrent(crate::hex(&link.infohash())))
    }
}

pub fn link_target(input: &str) -> Option<String> {
    if input
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return None;
    }
    if input.starts_with("http://") || input.starts_with("https://") {
        return Some(input.into());
    }
    if input.starts_with("magnet:")
        && (feedtorrent_bep::normalize_magnet_input(input).is_ok()
            || feedtorrent_bep::bep46::parse_magnet(input).is_ok())
    {
        return Some(input.into());
    }
    if !input.is_empty()
        && !input.starts_with('/')
        && !input.contains(':')
        && !input.split('/').any(|p| p == ".." || p == ".")
    {
        return Some(input.into());
    }
    None
}
pub fn image_target(input: &str) -> Option<String> {
    if input.is_empty() || input.chars().any(|c| c.is_control() || c == '\\') {
        return None;
    }
    let path = input.split(['?', '#']).next()?;
    if path.to_ascii_lowercase().ends_with(".torrent") {
        return None;
    }
    if input
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
        || input
            .get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
    {
        return Some(input.into());
    }
    if !input.starts_with('/')
        && !input.contains(':')
        && !input.split('/').any(|p| matches!(p, "" | "." | ".."))
    {
        return Some(input.into());
    }
    None
}
pub fn parse(input: &str) -> Result<Node> {
    if input.len() > super::publishing::MAX_BODY {
        return Err(err("Markdown exceeds 1 MiB"));
    }
    let mut stack = vec![Node::new("document")];
    let mut count = 0;
    for event in Parser::new(input) {
        count += 1;
        if count > 100_000 || stack.len() > 64 {
            return Err(err("Markdown structure exceeds presentation limits"));
        }
        match event {
            Event::Start(tag) => {
                let kind = match &tag {
                    Tag::Paragraph | Tag::HtmlBlock => "p",
                    Tag::Heading { level, .. } => match level {
                        HeadingLevel::H1 => "h1",
                        HeadingLevel::H2 => "h2",
                        HeadingLevel::H3 => "h3",
                        HeadingLevel::H4 => "h4",
                        HeadingLevel::H5 => "h5",
                        HeadingLevel::H6 => "h6",
                    },
                    Tag::BlockQuote(_) => "blockquote",
                    Tag::CodeBlock(_) => "pre",
                    Tag::List(Some(_)) => "ol",
                    Tag::List(None) => "ul",
                    Tag::Item => "li",
                    Tag::Emphasis => "em",
                    Tag::Strong => "strong",
                    Tag::Link { .. } => "link",
                    Tag::Image { .. } => "image",
                    _ => "span",
                };
                let mut node = Node::new(kind);
                if let Tag::Link { dest_url, .. } = tag {
                    node.target = link_target(&dest_url);
                    node.library_target =
                        node.target.as_deref().and_then(LibraryTarget::from_magnet);
                } else if let Tag::Image { dest_url, .. } = tag {
                    node.target = image_target(&dest_url)
                }
                stack.push(node);
            }
            Event::End(_) => {
                let n = stack.pop().ok_or_else(|| err("Invalid Markdown nesting"))?;
                stack
                    .last_mut()
                    .ok_or_else(|| err("Invalid Markdown nesting"))?
                    .children
                    .push(n)
            }
            Event::Text(t) | Event::Html(t) | Event::InlineHtml(t) => {
                let mut n = Node::new("text");
                n.text = Some(t.into_string());
                stack.last_mut().unwrap().children.push(n)
            }
            Event::Code(t) => {
                let mut n = Node::new("code");
                n.text = Some(t.into_string());
                stack.last_mut().unwrap().children.push(n)
            }
            Event::SoftBreak | Event::HardBreak => {
                stack.last_mut().unwrap().children.push(Node::new("br"))
            }
            Event::Rule => stack.last_mut().unwrap().children.push(Node::new("hr")),
            _ => {}
        }
    }
    if stack.len() != 1 {
        return Err(err("Invalid Markdown nesting"));
    }
    Ok(stack.remove(0))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn links_carry_canonical_library_identity() {
        let hex = "56f31e2d486209003454e245d11561cd252be30f";
        let public_key = "8543d3e6115f0f98c944077a4493dcd543e49c739fd998550a1f614ab36ed63e";
        let post = format!("magnet:?xs=urn:btpk:{public_key}");
        let markdown = format!(
            "[hex](magnet:?xt=urn:btih:{hex}) \
             [base32](magnet:?xt=urn:btih:K3ZR4LKIMIEQANCU4JC5CFLBZUSSXYYP&dn=Different) \
             [profile]({post}) [explicit]({post}&s=) [post]({post}&s=6e6f746573) \
             [web](https://example.invalid) [relative](a.torrent)"
        );
        let tree = parse(&markdown).unwrap();
        let links: Vec<_> = tree.children[0]
            .children
            .iter()
            .filter(|node| node.kind == "link")
            .map(|node| node.library_target.as_ref())
            .collect();
        assert_eq!(links.len(), 7);
        assert_eq!(links[0], Some(&LibraryTarget::Torrent(hex.into())));
        assert_eq!(links[0], links[1]);
        assert!(matches!(links[2], Some(LibraryTarget::Post(_))));
        assert_eq!(links[2], links[3]);
        assert!(matches!(links[4], Some(LibraryTarget::Post(_))));
        assert_ne!(links[2], links[4]);
        assert_eq!(&links[5..], &[None, None]);
    }

    #[test]
    fn hostile_content_is_data() {
        let n=parse("# Hi\n\n<script>alert(1)</script>\n\n![alt](https://evil.invalid/image.svg) [x](javascript:alert%281%29)").unwrap();
        let s = serde_json::to_string(&n).unwrap();
        assert!(s.contains("<script>"));
        assert!(s.contains("evil.invalid"));
        assert!(s.contains("\"kind\":\"image\""));
        assert!(
            image_target("magnet:?xt=urn:btih:1111111111111111111111111111111111111111").is_none()
        );
        assert!(image_target("image.torrent").is_none());
        assert!(!s.contains("javascript:"));
        assert!(link_target("//evil.invalid").is_none());
        assert!(link_target("../escape").is_none());
    }
}

#[cfg(test)]
mod image_tests {
    #[test]
    fn image_destinations_keep_spaces_and_reject_non_image_schemes() {
        let tree = super::parse("![Photo](<photos/a b.png>)").unwrap();
        assert_eq!(
            tree.children[0].children[0].target.as_deref(),
            Some("photos/a b.png")
        );
        assert!(super::image_target("HTTPS://example.invalid/a.png").is_some());
        for target in [
            "../a.png",
            "//example.invalid/a.png",
            "data:image/png;base64,x",
            "javascript:alert(1)",
            "image.torrent",
        ] {
            assert!(super::image_target(target).is_none());
        }
    }
}
