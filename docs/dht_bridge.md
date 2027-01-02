# Introduction
Native FeedTorrent uses the [DHT](https://en.wikipedia.org/wiki/Distributed_hash_table) both as the primary peer discovery mechanism and, more importantly, to [resolve a post](post.md).

However, DHT queries are made over UDP, and since [the web version](web_version.md) cannot open arbitrary UDP sockets, a bridge is needed.

`dht_bridge` is a [BEP 10-compatible](https://www.bittorrent.org/beps/bep_0010.html) WebTorrent extension that allows peers to perform mutable BEP 44 DHT operations over WebRTC.

> [!IMPORTANT]
> Please consider enabling `Offer DHT access over WebRTC` in your native FeedTorrent install to help our web friends!

# Discovery
Since WebTorrent peers will often not be compatible with `dht_bridge`, it's natural to set up a meeting point. This is `dht-control.torrent`.

| Field          | Value                                      |
| -------------- | ------------------------------------------ |
| `name`         | `dht-bridge`                               |
| `length`       | 1 byte                                     |
| `piece length` | 16384                                      |
| `pieces`       | `DHT Bridge Control!!`                     |
| Infohash       | `a503da95bbc74f1c572b793072dc3ad2bf9e29c7` |

No pieces are exchanged. The control torrent exists solely as a rendezvous point; hence the human-readable piece hash.

Native FeedTorrent instances with the bridge enabled join this swarm to offer DHT access. FeedTorrent web joins this torrent's swarm through WebTorrent trackers and performs a handshake to check `dht_bridge` compatibility.

The web browser announces the following (bencoded) BEP 10 extended handshake:

```json
{
  "m": { "dht_bridge": 3 },
  "dht_bridge": { "v": 1 }
}
```

The bridge announces:

```json
{
  "m": { "dht_bridge": 43 },
  "dht_bridge": {
    "v": 1,
    "read": 1,
    "write": 1
  }
}
```

If `v=1` and `read=1`, the peer supports DHT lookups. If `write=1` too, publishing is also supported. `3` and `43` are implementation-chosen identifiers, not protocol constants. Each end sends messages using the other party's announced identifier.

The web browser then sends BEP 10 extension messages over the WebRTC connection. The bridge executes those operations on the Mainline DHT over UDP and returns the result.

# Messages
## Format
`dht_bridge` messages are bencoded dictionaries transported over BEP 10 extension messages.

| Field    | Type        | Present in | Comment                  |
| -------- | ----------- | ---------- | ------------------------ |
| `id`     | Integer     | Always     | Request identifier       |
| `op`     | Byte string | Requests   | `get`, `put` or `cancel` |
| `status` | Byte string | Responses  | Operation status         |

The client assigns each `get` or `put` request a unique, non-negative integer `id`, typically using a per-connection counter. The bridge echoes this `id` in its responses, allowing concurrent requests and out-of-order responses.

## `get`

`get` looks up a mutable BEP 44 item by its public key and salt. FeedTorrent uses it to find the infohash of the current version of a post.

The request has four fields. This example looks up *Welcome to FeedTorrent!* by jlxip.

```json
{
  "id": 1,
  "op": "get",
  "key": "f06e8643399cde68d059352ac559afbe7804d60957160386f2a7f1071e69373e",
  "salt": "64726166743a38303733343866383134323336653935656534356436633962326637636334643132383133326332"
}
```

The examples show `key`, `salt`, `sig` and `value` in hex. On the wire, all four are raw byte strings.

- `key` is the 32-byte Ed25519 public key.
- `salt` can be up to 64 bytes long. If the magnet has no salt, send an empty byte string.


> [!IMPORTANT]
> The bridge may find several versions of the same item while querying the DHT, and even have one cached. It can send zero or more `record` responses before the final response. This allows for much lower latency at the cost of a possible later refresh.

| `status`  | Meaning                                                        |
| --------- | -------------------------------------------------------------- |
| `record`  | The bridge found a signed item and is still looking            |
| `ok`      | The lookup finished and this is the best item the bridge found |
| `missing` | The lookup finished without finding the item                   |

Both `record` and `ok` include the full item, even if the final response repeats a previous one.

```json
{
  "id": 1,
  "status": "ok",
  "key": "f06e8643399cde68d059352ac559afbe7804d60957160386f2a7f1071e69373e",
  "salt": "64726166743a38303733343866383134323336653935656534356436633962326637636334643132383133326332",
  "seq": "3",
  "sig": "8c6bd2235a72230801520dc401822ec669301454a78f5f8ba12a1cd7e305e53b392973e66964081fda0122372090d71336c92c618b1ded483395d265f3cb4e05",
  "value": "64323a696832303ab60dffda505990d0119501e88d0e2f2418e773c065"
}
```

| Field         | Type        | Contents                                                                               |
| ------------- | ----------- | -------------------------------------------------------------------------------------- |
| `key`, `salt` | Byte string | Same as in the request                                                                 |
| `seq`         | Byte string | Sequence number in ASCII decimal, from 0 to 9223372036854775807, without leading zeros |
| `sig`         | Byte string | 64-byte Ed25519 signature                                                              |
| `value`       | Byte string | The bencoded BEP 44 value, up to 1000 bytes                                            |

Before using either response, check that `key` and `salt` match the request and verify the BEP 44 signature. Clients should keep the highest verified sequence number. When reconstructing the signed data, encode `seq` as a bencoded integer and use the contents of `value` as they are already bencoded.

For revision `seq=3`, decoding `value` yields a BEP 46 dictionary whose `ih` is the 20-byte infohash `b60dffda505990d0119501e88d0e2f2418e773c0`.

A `missing` response or an error ends the lookup and contains only `id` and `status`.

## `put`

`put` asks a bridge that advertised `write=1` to publish a signed BEP 44 item to the DHT. FeedTorrent only accepts items containing a valid BEP 46 torrent pointer.

To publish a post, the author signs a BEP 46 torrent pointer and sends it to the bridge. Each new revision must have a higher sequence number.

Anyone who has the signed item can republish it. This allows seeders to keep a post's pointer available in the DHT while the author is offline.

```json
{
  "id": 2,
  "op": "put",
  "key": "f06e8643399cde68d059352ac559afbe7804d60957160386f2a7f1071e69373e",
  "salt": "64726166743a38303733343866383134323336653935656534356436633962326637636334643132383133326332",
  "seq": "3",
  "sig": "8c6bd2235a72230801520dc401822ec669301454a78f5f8ba12a1cd7e305e53b392973e66964081fda0122372090d71336c92c618b1ded483395d265f3cb4e05",
  "value": "64323a696832303ab60dffda505990d0119501e88d0e2f2418e773c065"
}
```

The bridge verifies the signature and checks the pointer before writing to the DHT. If three nodes acknowledge the write, the bridge replies with:

```json
{
  "id": 2,
  "status": "stored",
  "target": "11aeb9cc2e2a08dccd88e976b02ada14554aee6f",
  "acks": 3
}
```

| Field    | Type        | Contents                                                                               |
| -------- | ----------- | -------------------------------------------------------------------------------------- |
| `target` | Byte string | 20-byte SHA-1 digest of the raw public key followed by the raw salt, shown here in hex |
| `acks`   | Integer     | Number of DHT nodes that acknowledged the write, at least one                          |

Check that `target` matches the requested key and salt, since it doesn't change across revisions.

> [!NOTE]
> `acks` counts acknowledgements for the pointer, but says nothing about how many peers are seeding the catalog.

On failure, the bridge can reply with just `id` and `status`. Possible errors are `forbidden`, `invalid`, `busy`, `conflict`, `timeout` and `error`. A `conflict` means the bridge saw a higher sequence number or a different value at the same sequence number.

## `cancel`

To cancel a pending `get` or `put`, send `cancel` on the same connection using the original request's `id`. For example, if the user closes a post after receiving a provisional `record`, the client can cancel the lookup:

```json
{
  "id": 1,
  "op": "cancel"
}
```

The bridge sends no reply to `cancel` and ignores unknown IDs. The client should ignore any responses already in flight.

> [!WARNING]
> A `put` already sent to the DHT may still succeed after cancellation.
