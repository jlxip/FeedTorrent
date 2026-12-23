# FeedTorrent

> [!CAUTION]
> FeedTorrent is still in alpha and under development.

FeedTorrent is a post-driven Torrent client. You can follow posts which update automatically when the creator publishes a new version, so you can:

1. Follow blogs and receive automatic updates, like RSS.
2. Automatically mirror large amounts of organized files.

Blogs and mirrors are the same thing: posts that link to other posts or torrents. Posts peers are discovered over DHT, so no need for trackers. However, mirrors for existing torrents should use torrent files instead of magnets if they are available, to preserve the full torrent metadata.

FeedTorrent can also act as a regular Torrent client, for regular non-post torrents. You can create those too from the webui.

## Quickstart: web

Open [feedtorrent.net](https://feedtorrent.net), or run it locally with `make runweb`. The web version is slightly less powerful than the native version, but still very usable for most tasks.

> [!WARNING]
> Everything is saved in browser storage, including the keys, so make sure to back them up.

## Quickstart: native

Download the latest release for your platform [here](https://github.com/jlxip/FeedTorrent/releases/latest), and run the executable. You can update with one click from inside the UI.

> [!TIP]
> All your instance files and encrypted private keys are stored in `user/`.
> All posts and torrents, including downloaded and published, are in `torrents/`.

## Technology

This project is special because it doesn't invent anything. It follows official BitTorrent Enhancement Proposal drafts:

- [BEP 44](https://www.bittorrent.org/beps/bep_0044.html) allows storing signed arbitrary data in the DHT.
- [BEP 46](https://www.bittorrent.org/beps/bep_0046.html) uses that to provide mutable pubkey-indexed torrents, so new versions can be published on the same key.
- [BEP 49](https://www.bittorrent.org/beps/bep_0049.html) implements _feeds_: torrents that include other torrents inside.
- [BEP 50](https://www.bittorrent.org/beps/bep_0050.html) provides a publish/subscribe protocol for fast updates. *Only native version*.

This way, even if FeedTorrent ceases to be updated, the torrents are ready to be seeded by another client.

Backends:

- Web version: [WebTorrent](https://webtorrent.io)
- Native version: [libtorrent-rasterbar](https://libtorrent.org)
