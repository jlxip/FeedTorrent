# Context
DHT stands for Distributed Hash Table. BitTorrent uses DHT to let peers to find each other without the need of a centralized tracker. Though many trackers can be used at once, they still are centralized infrastructure. DHT solves this issue.

DHT queries are made over UDP. Since the [web version](Web%20version.md) cannot open arbitrary UDP sockets, a bridge is needed. Though WebTorrent requires its own trackers, a bridge decouples peer discovery from DHT lookup.

# `dht_bridge`
`dht_bridge` is a BEP 10 WebTorrent extension that allows peers to share DHT packets over WebRTC trackers.