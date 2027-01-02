#include "src/native/engine.h"
#include "src/native/filesystem_path.h"
#include "src/native/dht_bridge.h"
#include "src/native/ice_ports.h"
#include "src/native/metadata_gate.h"
#include "src/native/peer_history.h"
#include "src/native/replica_identity.h"
#include "feedtorrent-libtorrent/src/bridge.rs.h"
#include <algorithm>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <libtorrent/alert_types.hpp>
#include <optional>
#include <libtorrent/announce_entry.hpp>
#include <libtorrent/aux_/generate_peer_id.hpp>
#include <libtorrent/aux_/session_settings.hpp>
#include <libtorrent/bdecode.hpp>
#include <libtorrent/bencode.hpp>
#include <libtorrent/entry.hpp>
#include <libtorrent/create_torrent.hpp>
#include <libtorrent/extensions.hpp>
#include <libtorrent/extensions/ut_metadata.hpp>
#include <libtorrent/extensions/ut_pex.hpp>
#include <libtorrent/hasher.hpp>
#include <libtorrent/hex.hpp>
#include <libtorrent/load_torrent.hpp>
#include <libtorrent/io_context.hpp>
#include <libtorrent/ip_filter.hpp>
#include <libtorrent/magnet_uri.hpp>
#include <libtorrent/peer_info.hpp>
#include <libtorrent/peer_connection_handle.hpp>
#include <libtorrent/read_resume_data.hpp>
#include <libtorrent/session.hpp>
#include <libtorrent/session_params.hpp>
#include <libtorrent/session_stats.hpp>
#include <libtorrent/settings_pack.hpp>
#include <libtorrent/torrent_handle.hpp>
#include <libtorrent/torrent_info.hpp>
#include <libtorrent/torrent_status.hpp>
#include <libtorrent/write_resume_data.hpp>
#include <map>
#include <mutex>
#include <set>
#include <stdexcept>
#include <thread>
namespace lt = libtorrent;
namespace fs = std::filesystem;
namespace ft {
static std::string str(rust::Str s) { return std::string(s); }
// libtorrent joins path components using the host separator. Torrent names
// exposed to the UI, the author library and .external always use '/'.
static std::string torrent_name(std::string name) {
#ifdef _WIN32
  std::replace(name.begin(), name.end(), '\\', '/');
#endif
  return name;
}
struct TorrentBuilder::Impl {
  std::vector<lt::create_file_entry> files;
  std::vector<std::string> sources;
  std::unique_ptr<lt::create_torrent> torrent;
  std::ifstream input;
  std::size_t file = 0;
  std::int64_t remaining = 0;
  std::uint64_t done = 0;
  int piece = 0;
  bool padding = false;
  std::shared_ptr<lt::torrent_info const> expected;
  std::vector<std::uint8_t> original;
};
TorrentBuilder::TorrentBuilder(rust::Str name, rust::Slice<const NativeInput> files) : impl(new Impl) {
  auto title = str(name);
  if (title.empty() || fs::u8path(title).filename().u8string() != title || title == "." || title == "..")
    throw std::runtime_error("Invalid torrent title");
  std::set<std::string> names;
  for (auto const& f : files) {
    auto path = fs::u8path(std::string(f.name));
    if (path.empty() || path.is_absolute() || !names.insert(path.generic_u8string()).second)
      throw std::runtime_error("Invalid or duplicate torrent path");
    for (auto const& p : path) if (p == ".." || p == ".") throw std::runtime_error("Unsafe torrent path");
    if (f.length > std::uint64_t(INT64_MAX)) throw std::runtime_error("File too large");
    impl->files.emplace_back(title + "/" + path.generic_u8string(), std::int64_t(f.length));
    impl->sources.emplace_back(std::string(f.source));
  }
  impl->torrent = std::make_unique<lt::create_torrent>(impl->files, 0, lt::create_torrent::v1_only);
  impl->torrent->set_creator("FeedTorrent");
}
TorrentBuilder::~TorrentBuilder() = default;
TorrentBuilder::TorrentBuilder(rust::Slice<const std::uint8_t> data, rust::Slice<const NativeInput> files) : impl(new Impl) {
  if (data.size() > 8 * 1024 * 1024) throw std::runtime_error("Torrent metadata exceeds 8 MiB");
  auto params=lt::load_torrent_buffer(lt::span<char const>(reinterpret_cast<char const*>(data.data()),int(data.size())));
  auto& b=*impl; b.expected=params.ti;
  if (!b.expected || !b.expected->info_hashes().has_v1()) throw std::runtime_error("Expected v1 metainfo");
  std::map<std::string, NativeInput const*> inputs;
  for (auto const& file : files) {
    if (!inputs.emplace(std::string(file.name), &file).second)
      throw std::runtime_error("Unexpected torrent payload files");
  }
  auto const& layout = b.expected->layout();
  for (auto index : layout.file_range()) {
    auto name = torrent_name(layout.file_path(index));
    std::string source;
    if (!layout.pad_file_at(index)) {
      auto it = inputs.find(name);
      if (it == inputs.end() || it->second->length != std::uint64_t(layout.file_size(index)))
        throw std::runtime_error("Missing or mismatched torrent payload");
      source = std::string(it->second->source);
      inputs.erase(it);
    }
    b.files.emplace_back(name, layout.file_size(index), layout.file_flags(index));
    b.sources.push_back(source);
  }
  if (!inputs.empty()) throw std::runtime_error("Unexpected torrent payload files");
  b.torrent=std::make_unique<lt::create_torrent>(b.files,b.expected->piece_length(),lt::create_torrent::v1_only);
  b.original.assign(data.begin(),data.end());
}
std::unique_ptr<TorrentBuilder> torrent_verifier(rust::Slice<const std::uint8_t> data,rust::Slice<const NativeInput> files) {
  return std::make_unique<TorrentBuilder>(data,files);
}
std::unique_ptr<TorrentBuilder> torrent_builder(rust::Str name, rust::Slice<const NativeInput> files) {
  return std::make_unique<TorrentBuilder>(name, files);
}
std::uint64_t TorrentBuilder::step() {
  auto& b = *impl;
  if (b.piece >= b.torrent->num_pieces()) return b.done;
  lt::hasher hash;
  std::vector<char> buffer(64 * 1024);
  std::int64_t left = b.torrent->piece_size(lt::piece_index_t(b.piece));
  while (left > 0) {
    while (b.remaining == 0) {
      if (b.input.is_open()) { if (b.input.peek() != EOF) throw std::runtime_error("Source file changed size"); b.input.close(); }
      if (b.file >= b.files.size()) throw std::runtime_error("Incomplete torrent source");
      auto const index = b.file++;
      auto const source = access_path(fs::u8path(b.sources[index]));
      b.padding=bool(b.files[index].flags & lt::file_storage::flag_pad_file);
      b.remaining = b.files[index].size;
      if(b.padding) { if(b.remaining==0)continue; break; }
      if (!fs::is_regular_file(fs::symlink_status(source))) throw std::runtime_error("Source is no longer a regular file");
      b.input.open(source, std::ios::binary);
      if (!b.input) throw std::runtime_error("Cannot open torrent source");
    }
    auto n = std::min<std::int64_t>({left, b.remaining, std::int64_t(buffer.size())});
    if(b.padding)std::fill(buffer.begin(),buffer.begin()+n,0);
    else {b.input.read(buffer.data(), n);if (b.input.gcount() != n) throw std::runtime_error("Source file changed or cannot be read");}
    hash.update(buffer.data(), int(n));
    b.remaining -= n; left -= n; b.done += std::uint64_t(n);
  }
  auto digest=hash.final();
  if(b.expected && digest!=b.expected->hash_for_piece(lt::piece_index_t(b.piece)))throw std::runtime_error("Torrent piece hash mismatch");
  b.torrent->set_hash(lt::piece_index_t(b.piece++), digest);
  return b.done;
}
rust::Vec<std::uint8_t> TorrentBuilder::finish() const {
  if (impl->piece != impl->torrent->num_pieces()) throw std::runtime_error("Torrent hashing is incomplete");
  auto bytes = impl->torrent->generate_buf();
  if(impl->expected)bytes.assign(impl->original.begin(),impl->original.end());
  if (bytes.size() > 8 * 1024 * 1024) throw std::runtime_error("Torrent metadata exceeds 8 MiB");
  rust::Vec<std::uint8_t> out;
  out.reserve(bytes.size()); for (auto c : bytes) out.push_back(std::uint8_t(c));
  return out;
}
static std::pair<bool, std::int64_t> creation_date(rust::Slice<const std::uint8_t> data) {
  lt::error_code ec;
  auto root = lt::bdecode(lt::span<char const>(reinterpret_cast<char const *>(data.data()), static_cast<int>(data.size())), ec);
  if (ec || root.type() != lt::bdecode_node::dict_t) return {false, 0};
  auto date = root.dict_find("creation date");
  if (date.type() != lt::bdecode_node::int_t) return {false, 0};
  return {true, date.int_value()};
}
static std::string hash(lt::info_hash_t const &h) {
  if (!h.has_v1())
    throw std::runtime_error(
        "Only v1 torrents and v1-compatible hybrids are supported");
  return lt::aux::to_hex(h.v1);
}
static void validate(lt::torrent_info const &ti) {
  hash(ti.info_hashes());
  if (ti.layout().num_files() == 0)
    throw std::runtime_error("Torrent contains no files");
  for (auto i : ti.layout().file_range()) {
    auto p = fs::u8path(ti.layout().file_path(i));
    if (p.has_root_path())
      throw std::runtime_error("Unsafe torrent path");
    for (auto const &part : p)
      if (part == "..")
        throw std::runtime_error("Unsafe torrent path");
    if (ti.layout().file_flags(i) & lt::file_storage::flag_symlink)
      throw std::runtime_error("Torrent symlinks are not supported");
  }
}
static lt::add_torrent_params magnet_params(rust::Str uri) {
  auto text = str(uri);
  if (text.find("urn:btpk:") != std::string::npos)
    throw std::runtime_error("Feed magnets are not supported yet");
  auto p = lt::parse_magnet_uri(text);
  hash(p.info_hashes);
  return p;
}
static void validate_private_trackers(lt::add_torrent_params const& p) {
  // load_torrent_buffer filters malformed URLs and unsupported transports.
  if (p.ti && p.ti->priv() && p.trackers.empty())
    throw std::runtime_error("Private torrent requires a supported tracker in the .torrent file");
}
static lt::add_torrent_params
torrent_params(rust::Slice<const std::uint8_t> bytes) {
  if (bytes.size() > 8 * 1024 * 1024)
    throw std::runtime_error("Torrent metadata exceeds 8 MiB");
  auto p = lt::load_torrent_buffer(
      lt::span<char const>(reinterpret_cast<char const *>(bytes.data()),
                           static_cast<int>(bytes.size())));
  validate(*p.ti);
  validate_private_trackers(p);
  p.info_hashes = p.ti->info_hashes();
  return p;
}
// Recompute libtorrent's relative disk names from the original info dictionary.
// Resume data can carry other mappings, including external absolute paths.
static lt::add_torrent_params cached_metadata(lt::span<char const> info, std::string const& key) {
  if (info.size() > 8 * 1024 * 1024)
    throw std::runtime_error("Cached metadata exceeds 8 MiB");
  std::string data = "d4:info";
  data.append(info.data(), info.size());
  data += 'e';
  auto metadata = lt::load_torrent_buffer(
      lt::span<char const>(data.data(), static_cast<int>(data.size())));
  validate(*metadata.ti);
  if (hash(metadata.ti->info_hashes()) != key)
    throw std::runtime_error("Cached metadata infohash mismatch");
  return metadata;
}
rust::String inspect_magnet(rust::Str s) {
  return hash(magnet_params(s).info_hashes);
}
rust::String inspect_torrent(rust::Slice<const std::uint8_t> b) {
  return hash(torrent_params(b).info_hashes);
}
static std::vector<char> read(fs::path const &p) {
  if (!fs::exists(p))
    return {};
  if (fs::file_size(p) > 32 * 1024 * 1024)
    throw std::runtime_error("Saved state exceeds 32 MiB");
  std::ifstream f(p, std::ios::binary);
  if (!f)
    throw std::runtime_error("Cannot read " + p.u8string());
  return {std::istreambuf_iterator<char>(f), std::istreambuf_iterator<char>()};
}
static void write(fs::path const &p, std::vector<char> const &data) {
  write_state(p.u8string(), rust::Slice<const std::uint8_t>(
      reinterpret_cast<std::uint8_t const*>(data.data()), data.size()));
}
// A native lookup has no caller userdata. Keep its key reserved until its
// terminal alert is consumed, including after a host-side timeout.
struct DhtSlot {
  std::uint64_t id;
  std::uint8_t kind;
  std::shared_ptr<std::atomic<bool>> conflict;
  std::int64_t compare_sequence = -1;
  std::vector<char> comparison{};
};
static std::string dht_key(lt::sha1_hash const &hash) {
  return hash.to_string();
}
static std::string dht_key(std::array<char, 32> const &pk,
                           std::string const &salt) {
  lt::hasher h(pk.data(), 32);
  h.update(salt.data(), int(salt.size()));
  return h.final().to_string();
}
static std::vector<char> encoded(lt::entry const &value) {
  std::vector<char> out;
  lt::bencode(std::back_inserter(out), value);
  return out;
}
template <typename T> static rust::Vec<std::uint8_t> binary(T const &bytes) {
  rust::Vec<std::uint8_t> out;
  for (auto byte : bytes)
    out.push_back(std::uint8_t(byte));
  return out;
}
static void item_event(NativeDhtEvent &event, lt::entry const &value) {
  event.has_value = true;
  event.value = binary(encoded(value));
}
static lt::tcp::endpoint peer_endpoint(lt::tcp::endpoint const &endpoint) {
  auto address = endpoint.address();
  if (address.is_v6() && address.to_v6().is_v4_mapped())
    address = lt::make_address_v4(lt::v4_mapped, address.to_v6());
  return {address, endpoint.port()};
}
static bool loopback_peer(lt::tcp::endpoint const &endpoint) {
  return peer_endpoint(endpoint).address().is_loopback();
}
struct KnownPeers : ft::metadata_gate {
  bool const allow_loopback;
  explicit KnownPeers(bool isolated) : allow_loopback(isolated) {}
  bool allows(lt::tcp::endpoint const &endpoint) const {
    return allow_loopback || !loopback_peer(endpoint);
  }
  std::mutex mutex;
  ft::peer_history<lt::tcp::endpoint> endpoints;
  void remember(lt::tcp::endpoint const &endpoint) {
    auto peer = peer_endpoint(endpoint);
    if (!allows(peer) || peer.port() == 0 || peer.address().is_unspecified() || peer.address().is_multicast()) return;
    std::lock_guard<std::mutex> lock(mutex);
    endpoints.remember(peer);
  }
  void connected(lt::tcp::endpoint const& endpoint) {
    auto peer = peer_endpoint(endpoint);
    if (!allows(peer) || peer.port() == 0 || peer.address().is_unspecified() || peer.address().is_multicast()) return;
    std::lock_guard<std::mutex> lock(mutex);
    endpoints.connected(peer);
  }
  void disconnected(lt::tcp::endpoint const& endpoint) {
    std::lock_guard<std::mutex> lock(mutex);
    endpoints.disconnected(peer_endpoint(endpoint));
  }
  std::set<lt::tcp::endpoint> snapshot() {
    std::lock_guard<std::mutex> lock(mutex);
    return endpoints.snapshot();
  }
};
// Metadata-only upload_mode must not make a native seed reject the peer
// before the host validates metadata and releases the existing payload guard.
struct ObservedPeer final : lt::peer_plugin {
  std::shared_ptr<KnownPeers> known;
  lt::peer_connection_handle peer;
  lt::tcp::endpoint endpoint;
  bool tracking = true;
  bool released;
  ObservedPeer(std::shared_ptr<KnownPeers> state, lt::peer_connection_handle connection)
      : known(std::move(state)), peer(std::move(connection)), endpoint(peer.remote()),
        released(!known->pending.load()) {
    // Include registered connections still negotiating; they have the same
    // native connection budget and must not age out of the known-peer view.
    known->connected(endpoint);
  }
  ~ObservedPeer() override { release_connection(); }
  void on_disconnect(lt::error_code const&) override { release_connection(); }
  void release_connection() {
    if (!tracking) return;
    tracking = false;
    known->disconnected(endpoint);
  }
  bool can_disconnect(lt::error_code const& ec) override {
    return !known->pending.load() ||
        (ec != lt::errors::upload_upload_connection && ec != lt::errors::uninteresting_upload_peer);
  }
  void tick() override {
    if (released || known->pending.load() || peer.is_disconnecting()) return;
    released = true;
    // The helper runs inside libtorrent with its exact build configuration.
    // It preserves every native redundancy condition, including interest,
    // share mode and close_redundant_connections.
    ft::restore_metadata_peer_cleanup(peer);
  }
};
struct BlockedPeer final : lt::peer_plugin {
  lt::peer_connection_handle peer;
  explicit BlockedPeer(lt::peer_connection_handle connection) : peer(std::move(connection)) {}
  void on_connected() override {
    peer.disconnect(lt::errors::banned_by_ip_filter, lt::operation_t::bittorrent);
  }
};
struct PeerObserver final : lt::torrent_plugin {
  std::shared_ptr<KnownPeers> known;
  explicit PeerObserver(std::shared_ptr<KnownPeers> peers) : known(std::move(peers)) {}
  void on_add_peer(lt::tcp::endpoint const &endpoint, lt::peer_source_flags_t,
                   lt::add_peer_flags_t flags) override {
    if (!(flags & lt::torrent_plugin::filtered)) known->remember(endpoint);
  }
  std::shared_ptr<lt::peer_plugin> new_connection(lt::peer_connection_handle const &peer) override {
    // RTC streams bypass libtorrent's ordinary add_peer IP filter. Reject them
    // before the BitTorrent handshake, after native connection registration.
    if (!known->allows(peer.remote())) return std::make_shared<BlockedPeer>(peer);
    return std::make_shared<ObservedPeer>(known, peer);
  }
};
struct Session::Impl {
  fs::path dir;
  bool isolated = false;
  std::unique_ptr<lt::session> session;
  std::map<std::string, lt::torrent_handle> handles;
#ifdef _WIN32
  // libtorrent can report a verified file (even a seed) while Windows
  // readers still see a sparse or truncated file. Keep its last partial
  // count until the disk thread confirms all writes in this batch.
  struct DiskProgress {
    std::vector<std::int64_t> visible, pending;
  };
  std::map<lt::torrent_handle, DiskProgress> disk;
#endif
  std::vector<std::int64_t> file_progress(lt::torrent_handle const& h,
      lt::torrent_status const& status, lt::file_storage const& layout) {
    auto progress = h.file_progress(lt::torrent_handle::piece_granularity);
#ifdef _WIN32
    if (status.errc || status.state == lt::torrent_status::checking_files ||
        status.state == lt::torrent_status::checking_resume_data) {
      disk.erase(h);
      std::fill(progress.begin(), progress.end(), 0);
      return progress;
    }
    auto& batch = disk[h];
    batch.visible.resize(progress.size());
    bool flush = false;
    for (auto i : layout.file_range()) {
      if (layout.pad_file_at(i)) continue;
      auto const n = int(i);
      if (progress.at(n) < layout.file_size(i)) {
        batch.visible[n] = progress[n];
        if (!batch.pending.empty()) batch.pending[n] = progress[n];
      } else if (batch.visible[n] < progress[n]) {
        flush = true;
      }
    }
    if (flush && batch.pending.empty()) {
      h.flush_cache();
      batch.pending = std::move(progress);
    }
    return batch.visible;
#else
    (void)status;
    (void)layout;
    return progress;
#endif
  }
  rust::Vec<NativeFile> read_files(lt::torrent_handle const&, std::optional<std::uint32_t>);
  std::map<std::string, std::vector<lt::announce_entry>> source_trackers;
  std::vector<std::string> webtorrent_trackers;
  struct PrivateTrackers {
    std::vector<lt::announce_entry> entries;
    std::vector<lt::time_point32> retry;
    std::vector<lt::announce_infohash> backoff;
    std::size_t active = 0;
    bool pending = false;
  };
  std::map<std::string, PrivateTrackers> private_trackers;
  void update_private_trackers() {
    for (auto& [key, policy] : private_trackers) {
      auto h = handles.at(key);
      if (!policy.pending || (h.flags() & lt::torrent_flags::paused)) continue;
      // Skip candidates whose native backoff has not expired. Original tier
      // order breaks ties; a long Retry-After cannot starve other trackers.
      for (std::size_t offset = 0; offset < policy.entries.size(); ++offset) {
        auto index = (policy.active + offset) % policy.entries.size();
        if (lt::clock_type::now() < policy.retry[index]) continue;
        policy.active = index;
        h.replace_trackers({policy.entries[index]});
        policy.pending = false;
        break;
      }
    }
  }
  void private_tracker_failed(std::string const& key, char const* url) {
    auto found = private_trackers.find(key);
    if (found == private_trackers.end()) return;
    auto& policy = found->second;
    auto h = handles.at(key);
    if (policy.pending || (h.flags() & lt::torrent_flags::paused)
        || policy.entries.size() < 2 || policy.entries[policy.active].url != url) return;
    // replace_trackers() does not restore endpoint timers in this libtorrent.
    // Retain its computed backoff explicitly before removing the failed tracker.
    for (auto const& entry : h.trackers()) if (entry.url == url) {
      policy.entries[policy.active].trackerid = entry.trackerid;
      policy.entries[policy.active].fail_limit = entry.fail_limit;
      for (auto const& endpoint : entry.endpoints)
        for (auto const& info : endpoint.info_hashes)
          if (entry.fail_limit && info.fails >= entry.fail_limit)
            policy.retry[policy.active] = lt::time_point32::max();
          else
            policy.retry[policy.active] = std::max(policy.retry[policy.active], std::max(info.next_announce, info.min_announce));
    }
    // This public ABI-2 helper preserves libtorrent's failure-count growth.
    // Endpoint state is discarded by replace_trackers, so retain it per URL.
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
    policy.backoff[policy.active].failed(session->get_settings().get_int(lt::settings_pack::tracker_backoff));
#pragma GCC diagnostic pop
    policy.retry[policy.active] = std::max(policy.retry[policy.active], policy.backoff[policy.active].next_announce);
    h.clear_peers();
    h.replace_trackers({});
    // FIFO barrier: no old connections or peer hints survive a tracker switch.
    (void)h.trackers();
    policy.active = (policy.active + 1) % policy.entries.size();
    policy.pending = true;
  }
  void update_announce_policy() {
    bool webtorrent = !webtorrent_trackers.empty();
    for (auto const& [key, trackers] : source_trackers) {
      (void)key;
      webtorrent = webtorrent || std::any_of(trackers.begin(), trackers.end(), [](auto const& t) {
        return t.url.compare(0, 6, "wss://") == 0 || t.url.compare(0, 5, "ws://") == 0;
      });
    }
    // WSS signaling must coexist with an already successful HTTP/UDP tracker,
    // including when WSS belongs only to the source and globals are empty.
    lt::settings_pack settings;
    settings.set_bool(lt::settings_pack::announce_to_all_trackers, webtorrent);
    settings.set_bool(lt::settings_pack::announce_to_all_tiers, webtorrent);
    // Distinct browsers behind one NAT must coexist with TCP peers. Otherwise
    // libtorrent rejects RTC even when the same-IP TCP peer is disconnected.
    settings.set_bool(lt::settings_pack::allow_multiple_connections_per_ip, webtorrent || isolated);
    session->apply_settings(settings);
  }
  void update_trackers(std::string const& key) {
    if (private_trackers.count(key)) return;
    auto h = handles.at(key);
    auto trackers = source_trackers.at(key);
    auto ti = h.torrent_file();
    if (!ti || !ti->priv()) {
      for (auto const& url : webtorrent_trackers) {
        if (std::none_of(trackers.begin(), trackers.end(), [&](auto const& t) { return t.url == url; }))
          trackers.emplace_back(url);
      }
    }
    h.replace_trackers(trackers);
    h.force_reannounce();
  }
  std::map<std::string, std::shared_ptr<KnownPeers>> known_peers;
  struct TransferRoot { fs::path directory; bool original_names; };
  std::map<std::string, TransferRoot> transfer_roots;
  std::map<std::string, std::pair<bool, std::int64_t>> dates;
  std::map<std::string, std::string> errors, warnings;
  std::set<std::string> metadata_guard, approval_guard, pending, external_guard;
  struct Original { fs::path path; std::uintmax_t size; fs::file_time_type time; };
  std::map<std::string, std::vector<Original>> originals;
  std::string warning;
  std::shared_ptr<replica_identity const> replica;
  std::shared_ptr<replica_state> replica_cache = std::make_shared<replica_state>();
  int nodes = 0;
  int node_metric = -1;
  bool stopped = false;
  bool dht_alerts = false;
  lt::torrent_handle bridge_handle;
  std::shared_ptr<bridge_requests> bridge;
  std::shared_ptr<bridge_notifier> bridge_signal;
  std::map<std::string, DhtSlot> dht_slots;
  class DhtBatch {
    NativeDhtEvent last{};
    // At most the two sides of the latest fork, even if a newer value
    // replaces the head before Rust polls. Rust verifies both signatures.
    std::vector<NativeDhtEvent> fork;
    // One reply can also contradict the local catalog below the head.
    std::optional<NativeDhtEvent> competing;

  public:
    void immutable_item(DhtSlot const &slot,
                        lt::dht_immutable_item_alert const &item) {
      last.id = slot.id;
      last.terminal = true;
      if (item.item.type() != lt::entry::undefined_t)
        item_event(last, item.item);
    }
    void mutable_item(DhtSlot const &slot,
                      lt::dht_mutable_item_alert const &item) {
      last.id = slot.id;
      last.terminal = last.terminal || item.authoritative;
      if (item.item.type() != lt::entry::undefined_t) {
        auto record = [&](NativeDhtEvent &out) {
          out.id = slot.id;
          item_event(out, item.item);
          out.key = binary(item.key);
          out.signature = binary(item.signature);
          out.salt = binary(item.salt);
          out.sequence = item.seq;
        };
        if (!competing && item.seq == slot.compare_sequence &&
            encoded(item.item) != slot.comparison)
          record(competing.emplace());
        if (!last.has_value || item.seq > last.sequence) {
          record(last);
        } else if (item.seq == last.sequence &&
                   (!last.conflict || item.seq > last.conflict_sequence) &&
                   encoded(item.item) !=
                       std::vector<char>(last.value.begin(),
                                         last.value.end())) {
          fork.clear();
          fork.push_back(last);
          fork.front().terminal = false;
          record(fork.emplace_back());
          last.conflict = true;
          last.conflict_sequence = item.seq;
        }
      }
    }
    void put_result(DhtSlot const &slot, lt::dht_put_alert const &item) {
      last.id = slot.id;
      last.terminal = true;
      last.acknowledged_nodes = std::uint32_t(std::max(item.num_success, 0));
      last.conflict = slot.conflict && slot.conflict->load();
    }
    void append_to(rust::Vec<NativeDhtEvent> &out) {
      // A lower fork does not describe the competing catalog. Keep both
      // until Rust can verify the replies and select the higher dispute.
      if (competing && competing->sequence < last.sequence &&
          (fork.empty() ||
           fork.front().sequence < competing->sequence))
        out.push_back(std::move(*competing));
      for (auto &branch : fork)
        out.push_back(std::move(branch));
      out.push_back(std::move(last));
    }
  };
  std::map<std::uint64_t, DhtBatch> dht_events;
  std::map<std::string, std::set<std::string>> peer_events;
  lt::torrent_handle handle(rust::Str id) { return handles.at(str(id)); }
  void alerts() {
    std::vector<lt::alert *> alerts;
    session->pop_alerts(&alerts);

    for (auto *a : alerts) {
#ifdef _WIN32
      if (auto* dropped = lt::alert_cast<lt::alerts_dropped_alert>(a);
          dropped && dropped->dropped_alerts.test(lt::cache_flushed_alert::alert_type)) {
        for (auto& entry : disk) entry.second.pending.clear();
      }
      if (auto* flushed = lt::alert_cast<lt::cache_flushed_alert>(a)) {
        auto it = disk.find(flushed->handle);
        if (it != disk.end() && !it->second.pending.empty()) {
          it->second.visible.swap(it->second.pending);
          it->second.pending.clear();
        }
      }
#endif
      if (auto *p = lt::alert_cast<lt::dht_get_peers_reply_alert>(a)) {
        const auto key = dht_key(p->info_hash);
        if (peer_events.count(key) || peer_events.size() < 1024) {
          auto &peers = peer_events[key];
          for (auto const &ep : p->peers()) {
            if (peers.size() >= 512) break;
            auto address = ep.address().to_string();
            if (ep.address().is_v6()) address = "[" + address + "]";
            peers.insert(address + ":" + std::to_string(ep.port()));
          }
        }
      }
      if (auto *t = lt::alert_cast<lt::dht_immutable_item_alert>(a)) {
        auto slot = dht_slots.find(dht_key(t->target));
        if (slot != dht_slots.end() && slot->second.kind == 0) {
          dht_events[slot->second.id].immutable_item(slot->second, *t);
        }
      }
      if (auto *t = lt::alert_cast<lt::dht_mutable_item_alert>(a)) {
        auto slot = dht_slots.find(dht_key(t->key, t->salt));
        if (slot != dht_slots.end() && slot->second.kind == 1) {
          dht_events[slot->second.id].mutable_item(slot->second, *t);
        }
      }
      if (auto *t = lt::alert_cast<lt::dht_put_alert>(a)) {
        auto key = t->public_key != std::array<char, 32>{}
                       ? dht_key(t->public_key, t->salt)
                       : dht_key(t->target);
        auto slot = dht_slots.find(key);
        if (slot != dht_slots.end() && slot->second.kind >= 2) {
          dht_events[slot->second.id].put_result(slot->second, *t);
        }
      }

      if (auto *t = lt::alert_cast<lt::metadata_received_alert>(a)) {
        auto id = hash(t->handle.info_hashes());
        try {
          auto ti = t->handle.torrent_file();
          if (!ti)
            throw std::runtime_error("Missing metadata");
          validate(*ti);
          if (ti->priv() && !private_trackers.count(id)) {
            t->handle.set_flags(lt::torrent_flags::disable_dht | lt::torrent_flags::disable_lsd | lt::torrent_flags::disable_pex);
            t->handle.replace_trackers({});
            t->handle.clear_peers();
            throw std::runtime_error("Private magnets are not supported. Open the .torrent file.");
          }
          metadata_guard.erase(id);
          bool const allow = !approval_guard.count(id) && !external_guard.count(id);
          if (allow) {
            t->handle.unset_flags(lt::torrent_flags::upload_mode);
            // The queued flag change must precede release of the wire gate.
            (void)t->handle.flags();
          }
          if (auto known = known_peers.find(id); known != known_peers.end())
            known->second->pending.store(false);
        } catch (std::exception const &e) {
          errors[id] = e.what();
          t->handle.pause();
          if (auto known = known_peers.find(id); known != known_peers.end())
            known->second->pending.store(false);
        }
      }
      if (auto *t = lt::alert_cast<lt::torrent_error_alert>(a))
        errors[hash(t->handle.info_hashes())] = t->error.message();
      if (auto *t = lt::alert_cast<lt::file_error_alert>(a)) {
        errors[hash(t->handle.info_hashes())] = t->error.message();
        t->handle.pause();
      }
      auto *failure = lt::alert_cast<lt::tracker_error_alert>(a);
      auto *reply = lt::alert_cast<lt::tracker_reply_alert>(a);
      if (failure || reply) {
        auto const hashes = (failure ? failure->handle : reply->handle).info_hashes();
        if (!hashes.has_v1()) continue;
        auto const id = hash(hashes);
        if (failure) {
          warnings[id] = failure->message();
          private_tracker_failed(id, failure->tracker_url());
          continue;
        }
        warnings.erase(id);
        auto found = private_trackers.find(id);
        if (found != private_trackers.end()) {
          auto& policy = found->second;
          if (!policy.pending && policy.entries[policy.active].url == reply->tracker_url()) {
            policy.backoff[policy.active] = lt::announce_infohash{};
            policy.retry[policy.active] = lt::time_point32::min();
          }
        }
      }
      if (auto *t = lt::alert_cast<lt::listen_failed_alert>(a))
        warning = "Listen: " + t->error.message();
      if (auto *t = lt::alert_cast<lt::dht_error_alert>(a))
        warning = "DHT: " + t->error.message();
      if (auto *t = lt::alert_cast<lt::session_stats_alert>(a)) {
        auto c = t->counters();
        if (node_metric >= 0 && node_metric < int(c.size()))
          nodes = int(c[node_metric]);
      }
      if (auto *t = lt::alert_cast<lt::save_resume_data_alert>(a)) {
        auto id = hash(t->params.info_hashes);
        try {
          if (transfer_roots.count(id))
            write(transfer_roots.at(id).directory / (id + ".resume"), lt::write_resume_data_buf(t->params));
        } catch (std::exception const &e) {
          warning = e.what();
        }
        pending.erase(id);
      }
      if (auto *t = lt::alert_cast<lt::save_resume_data_failed_alert>(a)) {
        pending.erase(hash(t->handle.info_hashes()));
        warning = "Resume data: " + t->error.message();
      }
    }
  }
};
Session::Session(rust::Str dir, std::uint16_t port, rust::Str bootstrap,
                 bool isolated, bool ipv6_only)
    : impl(std::make_unique<Impl>()) {
  ice_port_range(); // Reject invalid process configuration before starting the session.
  impl->isolated = isolated;
  impl->dir = fs::u8path(str(dir));
  fs::create_directories(impl->dir);
  try { impl->replica = std::make_shared<replica_identity>(impl->dir); }
  catch (std::exception const& error) { impl->warning = std::string("Replica identification unavailable: ") + error.what(); }
  lt::session_params params;
  try {
    auto b = read(impl->dir / "session.state");
    if (!b.empty())
      params = lt::read_session_params(b, lt::session_handle::save_dht_state);
  } catch (std::exception const &e) {
    impl->warning = std::string("Saved DHT state: ") + e.what();
  }
  if (!isolated) {
    for (auto const &range : {std::pair{"127.0.0.0", "127.255.255.255"},
                              std::pair{"::1", "::1"},
                              std::pair{"::ffff:127.0.0.0", "::ffff:127.255.255.255"}})
      params.ip_filter.add_rule(lt::make_address(range.first), lt::make_address(range.second), lt::ip_filter::blocked);
  }
  auto &s = params.settings;
  s.set_bool(lt::settings_pack::apply_ip_filter_to_trackers, false);
  s.set_str(lt::settings_pack::listen_interfaces,
            isolated ? (ipv6_only ? "[::1]:" : "127.0.0.1:") + std::to_string(port)
                     : "0.0.0.0:" + std::to_string(port) +
                           ",[::]:" + std::to_string(port));
  s.set_str(lt::settings_pack::user_agent, "FeedTorrent/" FEEDTORRENT_VERSION);
  // A WSS socket multiplexes torrents, but trackers bind its lifetime to one
  // peer ID. Per-torrent IDs leave stale sockets in the other swarms on close.
  // Generate one ephemeral client ID per session, including the wire handshake.
  s.set_str(lt::settings_pack::peer_fingerprint, lt::aux::generate_peer_id(lt::aux::session_settings(s)).to_string());
  if (isolated) s.set_str(lt::settings_pack::webtorrent_stun_server, "");
  s.set_bool(lt::settings_pack::enable_dht, true);
  s.set_bool(lt::settings_pack::enable_lsd, !isolated);
  s.set_bool(lt::settings_pack::enable_upnp, !isolated);
  s.set_bool(lt::settings_pack::enable_natpmp, !isolated);
  s.set_int(lt::settings_pack::connections_limit, 150);
  s.set_int(lt::settings_pack::alert_mask,
            static_cast<std::uint32_t>(
                lt::alert_category::error | lt::alert_category::status |
                lt::alert_category::storage | lt::alert_category::tracker |
                lt::alert_category::stats | lt::alert_category::connect));
  if (!bootstrap.empty() || isolated)
    s.set_str(lt::settings_pack::dht_bootstrap_nodes, str(bootstrap));
  if (isolated) {
    // Local fixtures use short tracker intervals without changing production policy.
    s.set_int(lt::settings_pack::min_announce_interval, 1);
    // Local fixtures share loopback; identify them by IP and port.
    s.set_bool(lt::settings_pack::allow_multiple_connections_per_ip, true);
    s.set_bool(lt::settings_pack::dht_restrict_routing_ips, false);
    s.set_bool(lt::settings_pack::dht_restrict_search_ips, false);
    s.set_bool(lt::settings_pack::dht_enforce_node_id, false);
    s.set_bool(lt::settings_pack::dht_ignore_dark_internet, false);
    // Many independent test nodes share one loopback IP.
    s.set_int(lt::settings_pack::dht_block_ratelimit, 1000);
  }
  impl->session = std::make_unique<lt::session>(std::move(params));
  impl->node_metric = lt::find_metric_idx("dht.dht_nodes");
}
Session::~Session() = default;
std::unique_ptr<Session> new_session(rust::Str d, std::uint16_t p, rust::Str b,
                                     bool i, bool v6) {
  return std::make_unique<Session>(d, p, b, i, v6);
}
void Session::add(rust::Str id, rust::Slice<const std::uint8_t> bytes,
                  bool magnet, rust::Str path, bool active, bool restore, bool held,
                  rust::Slice<const std::uint8_t> metainfo, bool original_names) {
  std::string uri(reinterpret_cast<char const *>(bytes.data()), bytes.size());
  auto p = magnet ? magnet_params(uri) : torrent_params(bytes);
  auto key = str(id);
  if (hash(p.info_hashes) != key)
    throw std::runtime_error("Infohash mismatch");
  if (impl->handles.count(key))
    throw std::runtime_error("Transfer already exists");
  if (magnet && !metainfo.empty()) {
    auto cached = torrent_params(metainfo);
    if (hash(cached.info_hashes) != key)
      throw std::runtime_error("Cached metadata infohash mismatch");
    p.ti = std::move(cached.ti);
    p.renamed_files = std::move(cached.renamed_files);
  }
  if (restore) {
    try {
      auto data = read(fs::u8path(str(path)).parent_path() / (key + ".resume"));
      if (!data.empty()) {
        auto saved = lt::read_resume_data(data);
        if (hash(saved.info_hashes) != key)
          throw std::runtime_error("Saved infohash mismatch");
        if (saved.ti)
          validate(*saved.ti);
        // Reuse metadata and peer hints, never the fast-resume piece map.
        // force_recheck() issued during checking_resume_data is ignored by
        // libtorrent. Fresh add parameters force ordinary disk hashing even
        // when a corrupted file retains the recorded size and timestamp.
        if (!p.ti && saved.ti) {
          auto metadata = cached_metadata(saved.ti->info_section(), key);
          p.ti = std::move(saved.ti);
          p.renamed_files = std::move(metadata.renamed_files);
        }
        p.peers = std::move(saved.peers);
      }
    } catch (std::exception const &e) {
      impl->warning = "Rebuilding resume data: " + std::string(e.what());
    }
  }
  if (restore && !p.ti) {
    try {
      auto cached = read(fs::u8path(str(path)).parent_path() / (key + ".info"));
      if (!cached.empty()) {
        auto metadata = cached_metadata(lt::span<char const>(cached), key);
        p.ti = std::move(metadata.ti);
        p.renamed_files = std::move(metadata.renamed_files);
      }
    } catch (std::exception const &e) { impl->warning = "Rebuilding cached metadata: " + std::string(e.what()); }
  }
  std::vector<lt::announce_entry> private_entries;
  if (p.ti && p.ti->priv()) {
    if (magnet) throw std::runtime_error("Private magnets are not supported. Open the .torrent file.");
    validate_private_trackers(p);
    // The loader preserves announce-list tier order, including tiers beyond
    // announce_entry's 8-bit tier field. Keep that order in the policy vector.
    for (std::size_t i = 0; i < p.trackers.size(); ++i) {
      if (std::any_of(private_entries.begin(), private_entries.end(), [&](auto const& e) { return e.url == p.trackers[i]; })) continue;
      lt::announce_entry entry(p.trackers[i]);
      entry.tier = i < p.tracker_tiers.size() ? p.tracker_tiers[i] : 0;
      private_entries.push_back(std::move(entry));
    }
    p.trackers = {private_entries.front().url}; p.tracker_tiers = {0};
    p.peers.clear(); p.dht_nodes.clear(); p.url_seeds.clear();
    p.flags |= lt::torrent_flags::disable_dht | lt::torrent_flags::disable_lsd | lt::torrent_flags::disable_pex;
  }
  p.save_path = str(path);
  if (original_names) {
    if (!p.ti || magnet) throw std::runtime_error("Missing legacy catalog metadata");
    // An empty map lets the storage backend assign its own aliases again.
    // Supply the original relative names explicitly for a complete old layout.
    auto const& layout = p.ti->layout();
    for (auto& [index, name] : p.renamed_files) name = layout.file_path(index);
    // When padding comes first, its directory may be a regular file in
    // the old layout. Give these virtual entries independent disk names.
    for (auto i : layout.file_range()) {
      if (layout.pad_file_at(i)) p.renamed_files[i] = "." + key + ".pad-" + std::to_string(int(i));
    }
  }
  // This local-only sidecar is never part of metainfo or received from peers.
  // Storage mappings are installed before adding the torrent, not after checking starts.
  auto mapping = access_path(fs::u8path(str(path)).parent_path() / (key + ".external"));
  if (fs::exists(mapping)) {
    if (!p.ti || !fs::is_regular_file(fs::symlink_status(mapping)))
      throw std::runtime_error("Invalid external source manifest");
    std::ifstream manifest(mapping);
    std::vector<Impl::Original> originals;
    std::string line;
    while (std::getline(manifest, line)) {
      auto tab = line.find('\t');
      if (tab == std::string::npos) throw std::runtime_error("Invalid external source entry");
      int index = -1;
      auto const& layout = p.ti->layout();
      for (auto i : layout.file_range()) {
        if (layout.pad_file_at(i) || torrent_name(layout.file_path(i)) != line.substr(0, tab)) continue;
        if (index >= 0) throw std::runtime_error("Ambiguous external source");
        index = int(i);
      }
      auto const original_name = fs::u8path(line.substr(tab + 1));
      auto original = access_path(original_name);
      if (index < 0 || index >= p.ti->num_files() || !original_name.is_absolute() ||
          !fs::is_regular_file(fs::symlink_status(original)))
        throw std::runtime_error("External source missing or not a regular file");
      for (auto parent = source_parent(original_name); !parent.empty(); parent = source_parent(parent)) {
        if (fs::is_symlink(fs::symlink_status(access_path(parent)))) throw std::runtime_error("External source symlinks are not supported");
      }
      if (fs::file_size(original) != std::uintmax_t(p.ti->layout().file_size(lt::file_index_t(index))))
        throw std::runtime_error("External source changed size");
      p.renamed_files[lt::file_index_t(index)] = original_name.u8string();
      originals.push_back({original, fs::file_size(original), fs::last_write_time(original)});
    }
    if (originals.empty()) throw std::runtime_error("Empty external source manifest");
    impl->external_guard.insert(key);
    impl->originals[key] = std::move(originals);
  }
  if (original_names) {
    // A transfer can be detached or moved before its first checkpoint.
    // Preserve the name mapping for as long as the original files remain.
    auto const resume = fs::u8path(str(path)).parent_path() / (key + ".resume");
    if (fs::exists(resume) && !fs::is_regular_file(fs::symlink_status(resume)))
      throw std::runtime_error("Invalid resume file");
    write(resume, lt::write_resume_data_buf(p));
    // Recheck the older layout in upload mode, without writing to it.
    impl->external_guard.insert(key);
    impl->originals.try_emplace(key);
  }
  p.flags &= ~lt::torrent_flags::auto_managed;
  p.flags &= ~lt::torrent_flags::seed_mode;
  p.flags &= ~lt::torrent_flags::stop_when_ready;
  p.flags &= ~lt::torrent_flags::upload_mode;
  if (impl->external_guard.count(key)) p.flags |= lt::torrent_flags::upload_mode;
  p.flags |= lt::torrent_flags::paused;
  if (!held) impl->approval_guard.erase(key);
  if (held) {
    p.flags |= lt::torrent_flags::upload_mode;
    impl->approval_guard.insert(key);
  }
  if (!p.ti) {
    p.flags |= lt::torrent_flags::upload_mode;
    impl->metadata_guard.insert(key);
  }
  if (!impl->isolated) {
    p.flags |= lt::torrent_flags::apply_ip_filter;
    p.peers.erase(std::remove_if(p.peers.begin(), p.peers.end(), loopback_peer), p.peers.end());
  }
  auto known = std::make_shared<KnownPeers>(impl->isolated);
  known->pending.store(!p.ti);
  p.userdata = static_cast<ft::metadata_gate*>(known.get());
  // Startup can consume resume hints before torrent extensions are attached.
  for (auto const &peer : p.peers) known->remember(peer);
  p.extensions.push_back([known](lt::torrent_handle const &, lt::client_data_t) {
    return std::make_shared<PeerObserver>(known);
  });
  if (auto identity = impl->replica) p.extensions.push_back(
    [identity, state = impl->replica_cache, own = replica_raw(key)](lt::torrent_handle const&, lt::client_data_t) {
      return std::make_shared<replica_torrent>(identity, state, own);
    });
  auto h = impl->session->add_torrent(std::move(p));
  impl->handles[key] = h;
  impl->source_trackers[key] = private_entries.empty() ? h.trackers() : private_entries;
  if (!private_entries.empty()) {
    std::vector<lt::time_point32> retry(private_entries.size(), lt::time_point32::min());
    std::vector<lt::announce_infohash> backoff(private_entries.size());
    impl->private_trackers[key] = {std::move(private_entries), std::move(retry), std::move(backoff), 0, false};
  }
  impl->update_announce_policy();
  impl->update_trackers(key);
  impl->known_peers[key] = std::move(known);
  impl->transfer_roots[key] = {fs::u8path(str(path)).parent_path(), original_names};
  impl->dates[key] = magnet ? std::make_pair(false, std::int64_t(0)) : creation_date(bytes);
  if (active)
    h.resume();
}
void Session::configure_webtorrent(rust::Slice<const rust::String> trackers, rust::Str stun) {
  if (impl->stopped) throw std::runtime_error("Backend closed");
  lt::settings_pack settings;
  settings.set_str(lt::settings_pack::webtorrent_stun_server, str(stun));
  impl->session->apply_settings(settings);
  std::vector<std::string> urls;
  for (auto const& url : trackers) urls.emplace_back(std::string(url));
  if (urls == impl->webtorrent_trackers) return;
  impl->webtorrent_trackers = std::move(urls);
  impl->update_announce_policy();
  for (auto const& [key, handle] : impl->handles) impl->update_trackers(key);
  if (impl->bridge_handle.is_valid()) {
    std::vector<lt::announce_entry> entries;
    for (auto const& url : impl->webtorrent_trackers) entries.emplace_back(url);
    impl->bridge_handle.replace_trackers(entries);
    impl->bridge_handle.force_reannounce();
  }
}
void Session::pause(rust::Str id) { impl->handle(id).pause(); }
void Session::resume(rust::Str id) {
  auto h = impl->handle(id);
  if (auto ti = h.torrent_file()) {
    validate(*ti);
    if (ti->priv() && !impl->private_trackers.count(str(id))) throw std::runtime_error("Private magnets are not supported. Open the .torrent file.");
  }
  const bool recover = !impl->errors[str(id)].empty() || bool(h.status().errc);
  if (impl->external_guard.count(str(id))) {
    for (auto& f : impl->originals.at(str(id))) {
      if (!fs::is_regular_file(fs::symlink_status(f.path)) || fs::file_size(f.path) != f.size)
        throw std::runtime_error("Original file missing or changed size");
      f.time = fs::last_write_time(f.path);
    }
    h.set_flags(lt::torrent_flags::upload_mode);
    h.force_recheck();
  }
  impl->errors.erase(str(id));
  if (recover)
    h.pause();
  h.clear_error();
  if (recover && h.torrent_file()) {
    if (!impl->approval_guard.count(str(id)) && !impl->external_guard.count(str(id))) h.unset_flags(lt::torrent_flags::upload_mode);
    h.force_recheck();
  }
  h.resume();
}
void Session::remove(rust::Str id) {
  auto key = str(id);
  auto h = impl->handle(id);
  // Removing the cached state can fail. Leave the handle usable in that
  // case so the caller can retry or cancel the cleanup. Originals need
  // their saved name mapping even after a successful detach.
  auto const root = impl->transfer_roots.find(key);
  if (root != impl->transfer_roots.end() && !root->second.original_names) {
    auto const resume = root->second.directory / (key + ".resume");
    auto const status = fs::symlink_status(resume);
    if (fs::exists(status)) {
      if (!fs::is_regular_file(status) || fs::hard_link_count(resume) != 1)
        throw std::runtime_error("Invalid resume file");
      fs::remove(resume);
    }
  }
  impl->session->remove_torrent(h);
  auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
  while (h.is_valid() && std::chrono::steady_clock::now() < deadline)
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  if (h.is_valid())
    throw std::runtime_error(
        "Timed out detaching transfer; files were preserved");
#ifdef _WIN32
  impl->disk.erase(h);
#endif
  impl->handles.erase(key);
  impl->source_trackers.erase(key);
  impl->private_trackers.erase(key);
  impl->update_announce_policy();
  impl->known_peers.erase(key);
  impl->dates.erase(key);
  impl->metadata_guard.erase(key);
  impl->approval_guard.erase(key);
  impl->external_guard.erase(key);
  impl->originals.erase(key);
  impl->errors.erase(key);
  impl->warnings.erase(key);
  impl->transfer_roots.erase(key);
}
rust::Vec<NativePeer> Session::read_peers(rust::Str id) const {
  auto it = impl->handles.find(str(id));
  if (it == impl->handles.end()) throw std::runtime_error("Torrent unavailable");
  std::vector<lt::peer_info> peers;
  // This synchronous network-thread call must happen outside the observer lock.
  it->second.get_peer_info(peers);
  auto endpoints = impl->known_peers.at(str(id))->snapshot();
  std::map<lt::tcp::endpoint, lt::peer_info const *> connected;
  for (auto const &p : peers) {
    if (p.flags & lt::peer_info::i2p_socket) continue;
    auto endpoint = peer_endpoint(p.remote_endpoint());
    if (!impl->known_peers.at(str(id))->allows(endpoint)) continue;
    endpoints.insert(endpoint);
    if (!(p.flags & (lt::peer_info::connecting | lt::peer_info::handshake)))
      connected[endpoint] = &p;
  }
  rust::Vec<NativePeer> out;
  for (auto const &endpoint : endpoints) {
    NativePeer row;
    row.address = endpoint.address().to_string();
    row.port = endpoint.port();
    auto live = connected.find(endpoint);
    row.connected = live != connected.end();
    row.down = row.connected ? std::max(live->second->payload_down_speed, 0) : 0;
    row.up = row.connected ? std::max(live->second->payload_up_speed, 0) : 0;
    out.push_back(std::move(row));
  }
  return out;
}
void Session::replica_scopes(rust::Slice<const NativeReplicaScope> input) {
  std::map<std::string, std::vector<std::string>> scopes;
  for (auto const& scope : input) {
    if (scope.components.empty() || scope.components.size() > 16) continue;
    auto root = replica_raw(std::string(scope.root));
    auto& parts = scopes[root];
    for (auto const& part : scope.components) parts.push_back(replica_raw(std::string(part)));
  }
  std::lock_guard<std::mutex> guard(impl->replica_cache->mutex);
  impl->replica_cache->scopes = std::move(scopes);
}
NativeSnapshot Session::snapshot() {
  impl->alerts();
  impl->update_private_trackers();
  impl->session->post_session_stats();
  NativeSnapshot out;
  out.dht_nodes = impl->nodes;
  out.listen_port = impl->session->listen_port();
  out.warning = impl->warning;
  std::set<std::string> watched;
  { std::lock_guard<std::mutex> guard(impl->replica_cache->mutex);
    for (auto const& scope : impl->replica_cache->scopes)
      watched.insert(scope.second.begin(), scope.second.end());
    // Keep measuring already observed handles while a catalog is rechecked.
    // Missing handles drop out below and remain explicit absence; a handle
    // still being verified is reported as unknown instead of false loss.
    for (auto const& transfer : impl->replica_cache->transfers) watched.insert(transfer.first); }
  std::map<std::string, replica_state::transfer> replica_transfers;
  for (auto const &[id, h] : impl->handles) {
    if (impl->external_guard.count(id)) {
      try {
        for (auto const& f : impl->originals.at(id)) {
          if (!fs::is_regular_file(fs::symlink_status(f.path)) || fs::file_size(f.path) != f.size || fs::last_write_time(f.path) != f.time)
            throw std::runtime_error("Original file changed or disappeared; source files preserved");
        }
      } catch (std::exception const& error) {
        h.pause(); impl->errors[id] = error.what();
      }
    }
    auto s = h.status();
    if (impl->external_guard.count(id) && s.state != lt::torrent_status::checking_files &&
        s.state != lt::torrent_status::checking_resume_data && !s.is_finished) {
      h.pause(); impl->errors[id] = "Original files do not match this torrent; files preserved";
    }
    NativeTransfer t;
    t.id = id;
    t.name = s.name;
    t.total = std::max<std::int64_t>(s.total_wanted, 0);
    // total_done can include unfinished blocks; only verified pieces count.
    t.verified = std::max<std::int64_t>(s.total_wanted_done, 0);
    t.down = std::max(s.download_payload_rate, 0);
    t.up = std::max(s.upload_payload_rate, 0);
    t.peers = std::max(s.num_peers, 0);
    t.error = impl->errors[id];
    if (s.errc)
      t.error = s.errc.message();
    t.warning = impl->warnings[id];
    t.finished = s.is_finished;
    if (!t.error.empty())
      t.state = "Error";
    else if (s.flags & lt::torrent_flags::paused)
      t.state = "Paused";
    else if (s.state == lt::torrent_status::checking_files ||
             s.state == lt::torrent_status::checking_resume_data)
      t.state = "Checking";
    else if (!s.has_metadata)
      t.state = "Waiting for metadata";
    else if (s.is_finished)
      t.state = "Seeding";
    else if (!s.num_peers)
      t.state = "Waiting for peers";
    else
      t.state = "Downloading";
    auto raw = replica_raw(id);
    if (watched.count(raw)) replica_transfers[raw] = {0, -1};
    t.is_private = false;
    if (auto ti = h.torrent_file()) {
      t.is_private = ti->priv();
      if (watched.count(raw)) {
        auto pieces = h.status(lt::torrent_handle::query_pieces);
        auto& replica = replica_transfers[raw];
        replica.size = ti->total_size();
        if (t.error.empty() && !impl->metadata_guard.count(id) && !impl->approval_guard.count(id)
            && pieces.state != lt::torrent_status::checking_files && pieces.state != lt::torrent_status::checking_resume_data) {
          replica.have = 0;
          for (int i = 0; i < ti->num_pieces(); ++i)
            if (i < pieces.pieces.size() && pieces.pieces[lt::piece_index_t(i)]) replica.have += ti->piece_size(lt::piece_index_t(i));
        }
      }
      auto const &files = ti->layout();
      auto progress = impl->file_progress(h, s, files);
      t.verified = 0;
      t.total = 0;
      for (auto i : files.file_range()) {
        if (files.pad_file_at(i))
          continue;
        NativeProgress f;
        f.name = torrent_name(files.file_path(i));
        f.length = files.file_size(i);
        f.verified = std::max<std::int64_t>(progress.at(int(i)), 0);
        t.verified += f.verified;
        t.total += f.length;
        t.files.push_back(std::move(f));
      }
    }
#ifdef _WIN32
    if (t.finished && (t.verified != t.total || t.state == "Checking" || !t.error.empty())) {
      t.finished = false;
      if (t.state == "Seeding") t.state = "Checking";
    }
#endif
    out.transfers.push_back(std::move(t));
  }
  { std::lock_guard<std::mutex> guard(impl->replica_cache->mutex);
    impl->replica_cache->transfers = std::move(replica_transfers); }
  return out;
}
rust::Vec<std::uint8_t> Session::info_bytes(rust::Str id) const {
  if (impl->stopped) throw std::runtime_error("Backend closed");
  auto handle = impl->handles.find(str(id));
  if (handle == impl->handles.end()) throw std::runtime_error("Unknown transfer");
  auto file = handle->second.torrent_file();
  rust::Vec<std::uint8_t> out;
  if (!file) return out;
  auto info = file->info_section();
  if (info.size() > 8 * 1024 * 1024) throw std::runtime_error("Torrent metadata exceeds 8 MiB");
  out.reserve(info.size());
  for (char byte : info) out.push_back(static_cast<std::uint8_t>(byte));
  return out;
}
bool Session::is_closed() const { return impl->stopped; }
void Session::peer_discover(rust::Slice<const std::uint8_t> target, std::uint16_t port) {
  if (impl->stopped) throw std::runtime_error("Backend closed");
  if (!dht_ready()) throw std::runtime_error("DHT not running");
  if (target.size() != 20) throw std::runtime_error("Invalid target");
  auto mask = impl->session->get_settings().get_int(lt::settings_pack::alert_mask);
  lt::settings_pack settings;
  settings.set_int(lt::settings_pack::alert_mask, mask | int(static_cast<std::uint32_t>(lt::alert_category::dht_operation)));
  impl->session->apply_settings(settings);
  lt::sha1_hash hash(reinterpret_cast<char const *>(target.data()));
  if (port) impl->session->dht_announce(hash, port);
  else impl->session->dht_get_peers(hash);
}
rust::Vec<NativePeerHints> Session::peer_hints() {
  if (impl->stopped) throw std::runtime_error("Backend closed");
  impl->alerts();
  rust::Vec<NativePeerHints> out;
  for (auto const &entry : impl->peer_events) {
    NativePeerHints item;
    item.target = binary(entry.first);
    for (auto const &peer : entry.second) item.peers.push_back(peer);
    out.push_back(std::move(item));
  }
  impl->peer_events.clear();
  return out;
}
void Session::set_bridge_wake(rust::Box<BridgeWake> wake) {
  if (impl->stopped || impl->bridge_signal)
    throw std::runtime_error("Cannot install bridge wake");
  auto notifier = std::make_shared<bridge_notifier>(std::move(wake));
  impl->session->add_extension(notifier);
  if (impl->bridge) {
    notifier->watch(impl->bridge);
    std::lock_guard<std::mutex> lock(impl->bridge->mutex);
    impl->bridge->notifier = notifier;
  }
  impl->bridge_signal = std::move(notifier);
}
void Session::start_bridge(rust::Slice<const std::uint8_t> metainfo, bool allow_publish) {
  if (impl->stopped) throw std::runtime_error("Backend closed");
  if (impl->bridge && impl->bridge->allow_publish.load() == allow_publish) return;
  stop_bridge();
  auto source = lt::span<char const>(reinterpret_cast<char const*>(metainfo.data()),
                                    static_cast<int>(metainfo.size()));
  auto params = lt::load_torrent_buffer(source);
  params.save_path = impl->dir.u8string();
  params.trackers = impl->webtorrent_trackers;
  params.flags &= ~(lt::torrent_flags::auto_managed | lt::torrent_flags::paused);
  params.flags |= lt::torrent_flags::duplicate_is_error;
  // Upload mode blocks piece requests without making the torrent finished.
  // An all-deselected torrent announces "paused", which disables incoming WSS offers.
  params.flags |= lt::torrent_flags::disable_dht | lt::torrent_flags::disable_lsd
    | lt::torrent_flags::disable_pex | lt::torrent_flags::upload_mode;
  auto state = std::make_shared<bridge_requests>();
  state->notifier = impl->bridge_signal;
  if (state->notifier) state->notifier->watch(state);
  state->allow_publish.store(allow_publish);
  params.extensions.push_back([state](lt::torrent_handle const&, lt::client_data_t) {
    return std::make_shared<bridge_torrent>(state);
  });
  impl->bridge_handle = impl->session->add_torrent(std::move(params));
  impl->bridge = std::move(state);
}
void Session::stop_bridge() {
  if (impl->bridge) {
    std::lock_guard<std::mutex> lock(impl->bridge->mutex);
    impl->bridge->pending.clear();
    impl->bridge->notifier.reset();
  }
  if (impl->bridge_handle.is_valid() && !impl->stopped)
    impl->session->remove_torrent(impl->bridge_handle);
  impl->bridge_handle = {};
  impl->bridge.reset();
}
bool Session::bridge_pending(std::uint64_t token) const {
  if (!impl->bridge) return false;
  std::lock_guard<std::mutex> lock(impl->bridge->mutex);
  return impl->bridge->pending.count(token) != 0;
}
rust::Vec<BridgeRequest> Session::bridge_requests_poll() {
  rust::Vec<BridgeRequest> out;
  if (!impl->bridge) return out;
  std::lock_guard<std::mutex> lock(impl->bridge->mutex);
  for (auto& [token, query] : impl->bridge->pending) {
    if (query.dispatched) continue;
    BridgeRequest read;
    read.token = token;
    read.key = binary(query.key);
    read.salt = binary(query.salt);
    read.publish = query.publish;
    read.sequence = binary(query.sequence);
    read.signature = binary(query.signature);
    read.value = binary(query.value);
    out.push_back(std::move(read));
    query.dispatched = true;
  }
  return out;
}
void Session::bridge_reply(BridgeResult const& result) {
  if (!impl->bridge) return;
  std::unique_lock<std::mutex> lock(impl->bridge->mutex);
  auto it = impl->bridge->pending.find(result.token);
  if (it == impl->bridge->pending.end() || !it->second.response.empty()) return;
  auto& query = it->second;
  lt::entry response;
  response["id"] = query.request;
  response["status"] = std::string(result.status);
  if (result.status == "ok" || result.status == "record") {
    response["key"] = query.key;
    response["salt"] = query.salt;
    response["seq"] = std::to_string(result.sequence);
    response["sig"] = std::string(result.signature.begin(), result.signature.end());
    response["value"] = std::string(result.value.begin(), result.value.end());
  }
  if (result.status == "stored") {
    response["target"] = std::string(result.target.begin(), result.target.end());
    response["acks"] = result.acknowledgements;
  }
  auto& payload = result.status == "record" ? query.observation : query.response;
  payload.clear();
  lt::bencode(std::back_inserter(payload), response);

  // Wake the wire once per GET. Keep later observations coalesced until tick().
  if (result.status != "record" || query.first_observation.expired()) return;
  auto peer = std::move(query.first_observation);
  lock.unlock();
  try {
    lt::post(impl->session->get_context(), [peer = std::move(peer), token = result.token] {
      try {
        if (auto plugin = peer.lock()) plugin->send_observation(token);
      } catch (...) {
        // A failed provisional send must not abort the session or finish the GET.
      }
    });
  } catch (...) {
    // The observation is still queued for the normal tick.
  }
}
bool Session::dht_ready() const {
  return !impl->stopped && impl->session->is_dht_running();
}
void Session::dht_start(NativeDhtRequest const &r) {
  if (!dht_ready())
    throw std::runtime_error("DHT not running");
  if (r.target.size() != 20 || r.kind > 3)
    throw std::runtime_error("Invalid DHT request");
  std::string key(reinterpret_cast<char const *>(r.target.data()),
                  r.target.size());
  if (impl->dht_slots.count(key))
    throw std::runtime_error("DHT key busy");
  if (!impl->dht_alerts) {
    auto mask =
        impl->session->get_settings().get_int(lt::settings_pack::alert_mask);
    lt::settings_pack settings;
    settings.set_int(
        lt::settings_pack::alert_mask,
        mask | int(static_cast<std::uint32_t>(lt::alert_category::dht)));
    impl->session->apply_settings(settings);
    impl->dht_alerts = true;
  }
  lt::sha1_hash target(key.data());
  std::array<char, 32> pk{};
  std::string salt(reinterpret_cast<char const *>(r.salt.data()),
                   r.salt.size());
  if (r.kind == 1 || r.kind == 3) {
    if (r.key.size() != 32 || r.salt.size() > 64)
      throw std::runtime_error("Invalid mutable key");
    std::copy(r.key.begin(), r.key.end(), pk.begin());
    if (dht_key(pk, salt) != key)
      throw std::runtime_error("DHT identity mismatch");
  }
  lt::entry value;
  if (r.kind >= 2) {
    if (r.value.empty() || r.value.size() > 1000)
      throw std::runtime_error("Invalid DHT value size");
    lt::error_code ec;
    auto node = lt::bdecode({reinterpret_cast<char const *>(r.value.data()),
                             static_cast<std::ptrdiff_t>(r.value.size())},
                            ec, nullptr, 65, 2048);
    if (ec)
      throw std::runtime_error(ec.message());
    value = lt::entry(node);
    if (encoded(value) != std::vector<char>(r.value.begin(), r.value.end()))
      throw std::runtime_error("Noncanonical DHT value");
    if (r.kind == 2 && lt::hasher(encoded(value)).final() != target)
      throw std::runtime_error("DHT hash mismatch");
  }
  if (r.kind == 3 && (r.signature.size() != 64 || r.sequence < 0))
    throw std::runtime_error("Invalid signed DHT record");
  auto conflict = std::make_shared<std::atomic<bool>>(false);
  DhtSlot slot{r.id, r.kind, conflict};
  if (r.kind == 1 && !r.value.empty()) {
    // Match locally while coalescing alerts. Only key and salt go on the wire.
    slot.compare_sequence = r.sequence;
    slot.comparison.assign(r.value.begin(), r.value.end());
  }
  impl->dht_slots.emplace(key, std::move(slot));
  if (r.kind == 0)
    impl->session->dht_get_item(target);
  else if (r.kind == 1)
    impl->session->dht_get_item(pk, salt);
  else if (r.kind == 2)
    impl->session->dht_put_item(value);
  else {
    std::array<char, 64> sig{};
    std::copy(r.signature.begin(), r.signature.end(), sig.begin());
    auto sequence = r.sequence;
    auto bytes = encoded(value);
    impl->session->dht_put_item(
        pk,
        [value, sig, sequence, bytes,
         conflict](lt::entry &current, std::array<char, 64> &signature,
                   std::int64_t &seq, std::string const &) {
          if (current.type() != lt::entry::undefined_t &&
              (seq > sequence ||
               (seq == sequence && encoded(current) != bytes))) {
            // Preserve the existing signed native item. In particular do not
            // publish an equivocation after reporting this request as failed.
            conflict->store(true);
            return;
          }
          current = value;
          signature = sig;
          seq = sequence;
        },
        salt);
  }
}
rust::Vec<NativeDhtEvent> Session::dht_poll() {
  impl->alerts();
  rust::Vec<NativeDhtEvent> out;
  for (auto &[id, batch] : impl->dht_events) {
    batch.append_to(out);
  }
  impl->dht_events.clear();
  return out;
}
void Session::dht_release(std::uint64_t id) {
  for (auto i = impl->dht_slots.begin(); i != impl->dht_slots.end(); ++i) {
    if (i->second.id == id) {
      impl->dht_slots.erase(i);
      break;
    }
  }
  impl->dht_events.erase(id);
}
void Session::checkpoint() {
  for (auto const &[id, h] : impl->handles) {
    h.save_resume_data(lt::torrent_handle::save_info_dict |
                       lt::torrent_handle::flush_disk_cache);
    impl->pending.insert(id);
  }
  auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
  while (!impl->pending.empty() &&
         std::chrono::steady_clock::now() < deadline) {
    impl->session->wait_for_alert(std::chrono::milliseconds(50));
    impl->alerts();
  }
  auto p = impl->session->session_state(lt::session_handle::save_dht_state);
  write(impl->dir / "session.state",
        lt::write_session_params_buf(p, lt::session_handle::save_dht_state));
  if (!impl->pending.empty())
    throw std::runtime_error(
        "Timed out saving resume data; next start will recheck files");
}
void Session::shutdown() {
  if (!impl->stopped) {
    checkpoint();
    impl->session->pause();
    impl->stopped = true;
  }
}
} // namespace ft

namespace ft {
static NativeFile member(lt::file_storage const& layout, lt::file_index_t i,
                         lt::renamed_files const& names) {
  NativeFile file;
  auto logical = torrent_name(layout.file_path(i));
  file.name = logical;
  file.length = std::uint64_t(layout.file_size(i));
  file.verified = 0;
  file.padding = layout.pad_file_at(i);
  if (!file.padding) {
    auto disk = names.file_path(layout, i);
    if (!names.file_absolute_path(layout, i)) disk = torrent_name(std::move(disk));
    if (disk != logical) file.renamed = disk;
  }
  return file;
}
static NativeDescription describe(lt::torrent_info const &ti, lt::renamed_files const& names) {
  NativeDescription out;
  out.name = ti.name();
  out.is_private = ti.priv();
  auto info = ti.info_section();
  if (info.size() > 8*1024*1024) throw std::runtime_error("Torrent metadata exceeds 8 MiB");
  for (char c : info) out.info.push_back(static_cast<std::uint8_t>(c));
  auto const &files = ti.layout();
  for (auto i : files.file_range()) {
    auto file = member(files, i, names);
    out.total += file.length;
    out.files.push_back(std::move(file));
  }
  try { validate(ti); out.id = hash(ti.info_hashes()); }
  catch (std::exception const &e) { out.error = e.what(); }
  return out;
}
bool saved_original_names(rust::Slice<const std::uint8_t> resume, rust::Str id) {
  auto const saved = lt::read_resume_data(lt::span<char const>(
      reinterpret_cast<char const*>(resume.data()), static_cast<int>(resume.size())));
  if (!saved.ti || hash(saved.info_hashes) != str(id)) return false;
  auto const expected = cached_metadata(saved.ti->info_section(), str(id));
  auto const& layout = expected.ti->layout();
  for (auto const& entry : expected.renamed_files) {
    auto const index = entry.first;
    auto const name = saved.renamed_files.find(index);
    if (!layout.pad_file_at(index) && name != saved.renamed_files.end() &&
        name->second == layout.file_path(index)) return true;
  }
  return false;
}
NativeDescription describe_torrent(rust::Slice<const std::uint8_t> data) {
  if (data.size()>8*1024*1024) throw std::runtime_error("Torrent metadata exceeds 8 MiB");
  auto p=lt::load_torrent_buffer(lt::span<char const>(reinterpret_cast<char const *>(data.data()),static_cast<int>(data.size())));
  if (!p.ti) throw std::runtime_error("Missing torrent metadata");
  lt::renamed_files names;
  names.import_filenames(p.ti->layout(), p.renamed_files);
  auto out = describe(*p.ti, names);
  try { validate_private_trackers(p); } catch (std::exception const& e) { out.error = e.what(); }
  auto date = creation_date(data);
  out.has_creation_date = date.first; out.creation_date = date.second;
  return out;
}
NativeDescription Session::description(rust::Str id) const {
  if (impl->stopped) throw std::runtime_error("Backend closed");
  auto it=impl->handles.find(str(id));
  if(it==impl->handles.end()) throw std::runtime_error("Unknown transfer");
  auto ti=it->second.torrent_file();
  if(!ti) throw std::runtime_error("Metadata unavailable");
  auto out = describe(*ti, it->second.get_renamed_files());
  auto date = impl->dates.at(str(id));
  out.has_creation_date = date.first; out.creation_date = date.second;
  return out;
}
rust::Vec<NativeFile> Session::Impl::read_files(lt::torrent_handle const& handle, std::optional<std::uint32_t> index) {
  auto ti = handle.torrent_file();
  if (!ti || (index && *index >= std::uint32_t(ti->layout().num_files())))
    throw std::runtime_error("Unknown file index");
  auto status = handle.status();
  auto progress = file_progress(handle, status, ti->layout());
  const bool checking = status.state == lt::torrent_status::checking_files ||
                        status.state == lt::torrent_status::checking_resume_data;
  rust::Vec<NativeFile> files;
  auto const& layout = ti->layout();
  int start = index ? int(*index) : 0;
  int end = index ? start + 1 : layout.num_files();
  files.reserve(end - start);
  for (int n = start; n < end; ++n) {
    auto i = lt::file_index_t(n);
    auto out = member(layout, i, status.renamed_files);
    out.verified = checking ? 0 : std::uint64_t(std::max<std::int64_t>(progress.at(n), 0));
    files.push_back(std::move(out));
  }
  return files;
}
rust::Vec<NativeFile> Session::file_snapshot(rust::Str id) const {
  if (impl->stopped) throw std::runtime_error("Backend closed");
  return impl->read_files(impl->handle(id), std::nullopt);
}
NativeFile Session::file_at(rust::Str id, std::uint32_t index) const {
  if (impl->stopped) throw std::runtime_error("Backend closed");
  auto files = impl->read_files(impl->handle(id), index);
  return std::move(files[0]);
}
void Session::allow_download(rust::Str id) {
  if (impl->stopped) throw std::runtime_error("Backend closed");
  if (impl->external_guard.count(str(id))) {
    // Following an existing external catalog may authorize reading it. Recheck
    // the originals without ever enabling payload writes to them.
    resume(id);
    impl->approval_guard.erase(str(id));
    return;
  }
  auto h=impl->handle(id);
  auto ti=h.torrent_file();
  if(!ti) throw std::runtime_error("Metadata unavailable");
  validate(*ti);
  if (ti->priv() && !impl->private_trackers.count(str(id))) throw std::runtime_error("Private magnets are not supported. Open the .torrent file.");
  impl->approval_guard.erase(str(id));
  h.unset_flags(lt::torrent_flags::upload_mode);
  h.resume();
}
}
