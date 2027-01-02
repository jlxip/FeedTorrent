# What is a post?
A post is a publication distributed over BitTorrent that can be updated over time.



## Identity
BitTorrent's DHT can be used to store mutable short arbitrary data with [BEP 44](https://www.bittorrent.org/beps/bep_0044.html). Entries must be linked to an Ed25519 public key and a salt, so that they can be signed. This can naturally be used to store an infohash ([BEP 46](https://www.bittorrent.org/beps/bep_0046.html)).

## Attachments
