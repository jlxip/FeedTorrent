#pragma once
#include "rust/cxx.h"
#include <memory>
namespace ft {
struct NativeSnapshot;
struct NativePeer;
struct NativeDescription;
struct NativeFile;
struct NativeDhtRequest;
struct BridgeRequest;
struct BridgeWake;
struct BridgeResult;
struct NativePeerHints;
struct NativeDhtEvent;
struct NativeInput;
struct NativeReplicaScope;
class TorrentBuilder {
public:
  TorrentBuilder(rust::Str name, rust::Slice<const NativeInput> files);
  TorrentBuilder(rust::Slice<const std::uint8_t> data, rust::Slice<const NativeInput> files);
  ~TorrentBuilder();
  std::uint64_t step();
  rust::Vec<std::uint8_t> finish() const;
private:
  struct Impl;
  std::unique_ptr<Impl> impl;
};
std::unique_ptr<TorrentBuilder> torrent_builder(rust::Str name, rust::Slice<const NativeInput> files);
std::unique_ptr<TorrentBuilder> torrent_verifier(rust::Slice<const std::uint8_t> data, rust::Slice<const NativeInput> files);
class Session {
public:
  Session(rust::Str state, std::uint16_t port, rust::Str bootstrap,
          bool isolated, bool ipv6_only);
  ~Session();
  void add(rust::Str id, rust::Slice<const std::uint8_t> source, bool magnet,
           rust::Str path, bool active, bool restore, bool held,
           rust::Slice<const std::uint8_t> metainfo, bool original_names);
  NativeDescription description(rust::Str id) const;
  rust::Vec<NativeFile> file_snapshot(rust::Str id) const;
  NativeFile file_at(rust::Str id, std::uint32_t index) const;
  void allow_download(rust::Str id);
  void configure_webtorrent(rust::Slice<const rust::String> trackers, rust::Str stun);
  void pause(rust::Str id);
  void resume(rust::Str id);
  void remove(rust::Str id);
  NativeSnapshot snapshot();
  void replica_scopes(rust::Slice<const NativeReplicaScope> scopes);
  rust::Vec<NativePeer> read_peers(rust::Str id) const;
  void checkpoint();
  void shutdown();
  rust::Vec<std::uint8_t> info_bytes(rust::Str id) const;
  bool is_closed() const;
  void peer_discover(rust::Slice<const std::uint8_t> target, std::uint16_t port);
  rust::Vec<NativePeerHints> peer_hints();
  void set_bridge_wake(rust::Box<BridgeWake> wake);
  void start_bridge(rust::Slice<const std::uint8_t> metainfo, bool allow_publish);
  void stop_bridge();
  rust::Vec<BridgeRequest> bridge_requests_poll();
  bool bridge_pending(std::uint64_t token) const;
  void bridge_reply(BridgeResult const& result);
  bool dht_ready() const;
  void dht_start(NativeDhtRequest const &request);
  rust::Vec<NativeDhtEvent> dht_poll();
  void dht_release(std::uint64_t id);

private:
  struct Impl;
  std::unique_ptr<Impl> impl;
};
std::unique_ptr<Session> new_session(rust::Str state, std::uint16_t port,
                                     rust::Str bootstrap, bool isolated, bool ipv6_only);
rust::String inspect_magnet(rust::Str uri);
rust::String inspect_torrent(rust::Slice<const std::uint8_t> data);
NativeDescription describe_torrent(rust::Slice<const std::uint8_t> data);
bool saved_original_names(rust::Slice<const std::uint8_t> resume, rust::Str id);
} // namespace ft
