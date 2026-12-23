#pragma once
#include "feedtorrent-libtorrent/src/bridge.rs.h"
#include <libtorrent/alert_types.hpp>
#include <libtorrent/aux_/peer_connection.hpp>
#include <libtorrent/bdecode.hpp>
#include <libtorrent/bencode.hpp>
#include <libtorrent/extensions.hpp>
#include <libtorrent/peer_connection_handle.hpp>
#include <chrono>
#include <atomic>
#include <map>
#include <memory>
#include <mutex>
#include <string_view>

namespace ft {
namespace lt = libtorrent;

class bridge_peer;
struct bridge_notifier;

struct bridge_requests {
  static constexpr std::size_t limit = 8;
  struct query {
    std::uint64_t connection;
    std::int64_t request;
    std::string key, salt, sequence, signature, value;
    bool publish;
    bool dispatched = false;
    std::vector<char> observation, response;
    std::weak_ptr<bridge_peer> first_observation;
  };
  std::atomic<bool> allow_publish{false};
  std::mutex mutex;
  std::uint64_t next_connection = 0;
  inline static std::atomic<std::uint64_t> next_query{0};
  std::map<std::uint64_t, query> pending;
  std::shared_ptr<bridge_notifier> notifier;
};

// One plugin per session, including across mode changes. libtorrent calls
// on_alert under its alert mutex. Never wait for the owner, drain alerts or
// call back into the session here. Contention falls back to the normal poll.
struct bridge_notifier final : lt::plugin {
  explicit bridge_notifier(rust::Box<BridgeWake> wake) : wake(std::move(wake)) {}
  lt::feature_flags_t implemented_features() override { return alert_feature; }

  void watch(std::shared_ptr<bridge_requests> const& state) {
    std::lock_guard<std::mutex> guard(mutex);
    current = state;
  }

  void on_alert(lt::alert const* alert) override {
    auto item = lt::alert_cast<lt::dht_mutable_item_alert>(alert);
    if (!item || item->item.type() == lt::entry::undefined_t) return;
    std::unique_lock<std::mutex> guard(mutex, std::try_to_lock);
    if (!guard) return;
    auto state = current.lock();
    guard.unlock();
    if (!state) return;
    std::unique_lock<std::mutex> lock(state->mutex, std::try_to_lock);
    if (!lock) return;
    auto key = std::string_view(item->key.data(), item->key.size());
    for (auto const& [token, q] : state->pending) {
      if (!q.dispatched || q.publish || q.first_observation.expired() ||
          !q.response.empty() || q.key != key || q.salt != item->salt) continue;
      lock.unlock();
      wake->notify();
      return;
    }
  }

  rust::Box<BridgeWake> wake;
private:
  std::mutex mutex;
  std::weak_ptr<bridge_requests> current;
};

class bridge_peer final : public lt::peer_plugin, public std::enable_shared_from_this<bridge_peer> {
public:
  bridge_peer(lt::peer_connection_handle peer, std::shared_ptr<bridge_requests> state)
    : peer(std::move(peer)), state(std::move(state)) {
    std::lock_guard<std::mutex> lock(this->state->mutex);
    connection = ++this->state->next_connection;
  }

  ~bridge_peer() override { release(); }

  lt::string_view type() const override { return extension_name; }

  void add_handshake(lt::entry& message) override {
    message["m"][extension_name] = extension_id;
    auto& capabilities = message[extension_name];
    capabilities["v"] = version;
    capabilities["read"] = 1;
    capabilities["write"] = state->allow_publish.load() ? 1 : 0;
  }

  bool on_extension_handshake(lt::bdecode_node const& message) override {
    auto extensions = message.dict_find_dict("m");
    auto id = extensions ? extensions.dict_find_int_value(extension_name, 0) : 0;
    auto capabilities = message.dict_find_dict(extension_name);
    bool compatible = capabilities && capabilities.dict_find_int_value("v", 0) == version;
    remote_id = compatible && id > 0 && id <= 255 ? static_cast<int>(id) : 0;
    return remote_id != 0;
  }

  bool can_disconnect(lt::error_code const& error) override {
    if (error != lt::errors::upload_upload_connection
        && error != lt::errors::uninteresting_upload_peer) return true;
    return remote_id == 0 && std::chrono::steady_clock::now() >= handshake_deadline;
  }

  bool on_extended(int length, int message, lt::span<char const> body) override {
    if (message != extension_id) return false;
    if (remote_id == 0 || length <= 0 || length > 1536 || body.size() != length) return true;
    lt::error_code error;
    auto query = lt::bdecode(body, error, nullptr, 3, 24);
    if (error || query.type() != lt::bdecode_node::dict_t) return true;
    auto id = query.dict_find_int_value("id", -1);
    auto op = query.dict_find_string_value("op");
    if (id < 0) return true;
    if (op == "cancel" && query.dict_size() == 2) {
      std::lock_guard<std::mutex> lock(state->mutex);
      for (auto it = state->pending.begin(); it != state->pending.end(); ++it) {
        if (it->second.connection != connection || it->second.request != id) continue;
        state->pending.erase(it);
        break;
      }
      return true;
    }
    auto now = std::chrono::steady_clock::now();
    if (now > request_window) {
      request_window = now + std::chrono::seconds(1);
      requests_in_window = 0;
    }
    if (requests_in_window == 4) return true;
    ++requests_in_window;
    bool publish = op == "put";
    auto key = query.dict_find_string("key"), salt = query.dict_find_string("salt");
    if ((!publish && op != "get") || query.dict_size() != (publish ? 7 : 4)
        || !key || key.string_length() != 32 || !salt || salt.string_length() > 64) {
      send_status(id, "invalid");
      return true;
    }
    if (publish && !state->allow_publish.load()) {
      send_status(id, "forbidden");
      return true;
    }
    std::string sequence, signature, value;
    if (publish) {
      auto seq = query.dict_find_string("seq"), sig = query.dict_find_string("sig");
      auto payload = query.dict_find_string("value");
      if (!seq || seq.string_length() == 0 || seq.string_length() > 19
          || !sig || sig.string_length() != 64 || !payload
          || payload.string_length() == 0 || payload.string_length() > 1000) {
        send_status(id, "invalid");
        return true;
      }
      sequence = std::string(seq.string_value());
      signature = std::string(sig.string_value());
      value = std::string(payload.string_value());
    }
    {
      std::unique_lock<std::mutex> lock(state->mutex);
      unsigned active = 0;
      for (auto const& [token, pending] : state->pending) {
        if (pending.connection != connection) continue;
        if (pending.request == id) return true;
        ++active;
      }
      if (state->pending.size() < bridge_requests::limit && active < 2) {
        state->pending.emplace(++state->next_query, bridge_requests::query{
          connection, id, std::string(key.string_value()), std::string(salt.string_value()),
          std::move(sequence), std::move(signature), std::move(value), publish, false, {}, {},
          weak_from_this()});
        auto notifier = state->notifier;
        lock.unlock();
        if (!publish && notifier) notifier->wake->notify();
        return true;
      }
    }
    send_status(id, "busy");
    return true;
  }

  void on_disconnect(lt::error_code const&) override { release(); }
  bool on_request(lt::peer_request const&) override { return true; }
  bool on_piece(lt::peer_request const&, lt::span<char const>) override { return true; }

  // Only the session thread may touch the wire. A cancel, tick or terminal
  // reply can supersede the observation between posting and running this job.
  void send_observation(std::uint64_t token) {
    auto handle = peer.native_handle();
    if (!handle || !remote_id || peer.is_disconnecting()) return;
    std::vector<char> payload;
    {
      std::lock_guard<std::mutex> lock(state->mutex);
      auto it = state->pending.find(token);
      if (it == state->pending.end() || it->second.connection != connection
          || !it->second.response.empty()) return;
      payload.swap(it->second.observation);
    }
    if (!payload.empty()) send(payload);
  }

  void tick() override {
    std::vector<std::vector<char>> ready;
    {
      std::lock_guard<std::mutex> lock(state->mutex);
      for (auto it = state->pending.begin(); it != state->pending.end();) {
        auto& pending = it->second;
        if (pending.connection != connection) {
          ++it;
          continue;
        }
        if (!pending.response.empty()) {
          ready.push_back(std::move(pending.response));
          it = state->pending.erase(it);
        } else {
          if (!pending.observation.empty()) {
            ready.push_back(std::move(pending.observation));
            pending.observation.clear();
          }
          ++it;
        }
      }
    }
    if (remote_id && !peer.is_disconnecting())
      for (auto const& response : ready) send(response);
  }

private:
  static constexpr char extension_name[] = "dht_bridge";
  static constexpr int version = 1;
  static constexpr int extension_id = 43;
  lt::peer_connection_handle peer;
  std::shared_ptr<bridge_requests> state;
  std::uint64_t connection;
  int remote_id = 0;
  std::chrono::steady_clock::time_point request_window{};
  unsigned requests_in_window = 0;
  const std::chrono::steady_clock::time_point handshake_deadline =
    std::chrono::steady_clock::now() + std::chrono::seconds(2);

  void release() {
    std::lock_guard<std::mutex> lock(state->mutex);
    for (auto it = state->pending.begin(); it != state->pending.end();) {
      if (it->second.connection == connection) it = state->pending.erase(it);
      else ++it;
    }
  }

  void send_status(std::int64_t id, char const* status) {
    lt::entry response;
    response["id"] = id;
    response["status"] = status;
    std::vector<char> encoded;
    lt::bencode(std::back_inserter(encoded), response);
    send(encoded);
  }

  void send(std::vector<char> const& payload) {
    auto size = static_cast<std::uint32_t>(payload.size() + 2);
    std::vector<char> packet{char(size >> 24), char(size >> 16), char(size >> 8),
      char(size), char(20), char(remote_id)};
    packet.insert(packet.end(), payload.begin(), payload.end());
    peer.send_buffer(packet.data(), static_cast<int>(packet.size()));
  }
};

struct bridge_torrent final : lt::torrent_plugin {
  explicit bridge_torrent(std::shared_ptr<bridge_requests> state) : state(std::move(state)) {}

  std::shared_ptr<lt::peer_plugin> new_connection(lt::peer_connection_handle const& peer) override {
    auto connection = peer.native_handle();
    if (!connection || !lt::aux::is_rtc(connection->get_socket())) return {};
    return std::make_shared<bridge_peer>(peer, state);
  }

  std::shared_ptr<bridge_requests> state;
};
} // namespace ft
