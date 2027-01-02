# Post format
Each version of a [post](post.md) is distributed as a [BEP 49](https://www.bittorrent.org/beps/bep_0049.html)-compatible torrent. Not only does FeedTorrent need to be compatible with all torrents, but posts should also be compatible with future clients. For this reason, the structure of a post is very relaxed. None of the following files are required, but they are supported:

```
Welcome to FeedTorrent!/
└─ metadata/
   ├─ body.md
   └─ dates.json
```

## `body.md`
The body of the post, a [CommonMark](https://commonmark.org) file.

## `dates.json`
Has the following structure:

```json
{
    "created_at": 1796698903,
    "updated_at": 1797887669
}
```

1. Exactly these two fields are required
2. UNIX timestamp in seconds
3. `created_at` can be `null`
4. `updated_at >= created_at` (if not `null`)
5. If any of the above do not hold, the file is ignored

## Attachments
Files at the root of a post are attachments, or _feed items_ as they're called in BEP 49. Files in subdirectories are considered metadata. Attachments are explained in [post](post.md#attachments).
