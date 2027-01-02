#pragma once
#include <cstddef>
#include <list>
#include <map>
#include <set>

namespace ft {
// Connection lifetimes have their own native budget. Retain at most this many
// other endpoints, ordered by their last discovery or disconnection.
// The caller serializes access; a smaller capacity is useful for unit tests.
template <typename Endpoint> class peer_history {
public:
  explicit peer_history(std::size_t capacity = 4096) : capacity(capacity) {}
  peer_history(peer_history const&) = delete;
  peer_history& operator=(peer_history const&) = delete;

  void remember(Endpoint const& endpoint) {
    if (active.count(endpoint)) return;
    auto found = recent.find(endpoint);
    if (found != recent.end()) {
      order.splice(order.begin(), order, found->second);
      return;
    }
    if (capacity == 0) return;
    order.push_front(endpoint);
    recent.emplace(endpoint, order.begin());
    if (recent.size() > capacity) {
      recent.erase(order.back());
      order.pop_back();
    }
  }

  void connected(Endpoint const& endpoint) {
    ++active[endpoint];
    auto found = recent.find(endpoint);
    if (found == recent.end()) return;
    order.erase(found->second);
    recent.erase(found);
  }

  void disconnected(Endpoint const& endpoint) {
    auto found = active.find(endpoint);
    if (found == active.end() || --found->second != 0) return;
    active.erase(found);
    remember(endpoint);
  }

  std::set<Endpoint> snapshot() const {
    std::set<Endpoint> result(order.begin(), order.end());
    for (auto const& entry : active) result.insert(entry.first);
    return result;
  }

private:
  std::size_t const capacity;
  std::list<Endpoint> order;
  std::map<Endpoint, typename std::list<Endpoint>::iterator> recent;
  std::map<Endpoint, std::size_t> active;
};
} // namespace ft
