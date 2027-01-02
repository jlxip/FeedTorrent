#include "peer_history.h"
#include <cassert>
#include <iostream>
#include <set>

int main() {
  ft::peer_history<int> peers(2);
  auto expect = [&](std::set<int> const& expected) {
    assert(peers.snapshot() == expected);
  };
  peers.remember(1);
  peers.remember(2);
  peers.remember(1); // Refresh recency without duplicating an endpoint.
  peers.remember(3);
  expect({1, 3});
  peers.connected(1);
  peers.connected(1); // Two connections may share the same endpoint.
  peers.remember(4);
  peers.remember(5);
  expect({1, 4, 5}); // Live connections do not consume the history allowance.
  peers.disconnected(1);
  peers.remember(6);
  expect({1, 5, 6}); // The second connection still owns the endpoint.
  peers.disconnected(1);
  expect({1, 6}); // Last disconnect becomes the most recent history entry.
  peers.disconnected(1); // Releasing an already closed connection is harmless.
  expect({1, 6});
  peers.connected(1); // Resume preserves the same deduplicated endpoint.
  peers.remember(7);
  expect({1, 6, 7});
  peers.disconnected(1); // Pause retains it with zero active connections.
  expect({1, 7});
  peers.connected(7);
  peers.connected(8);
  peers.connected(9);
  peers.remember(10);
  expect({1, 7, 8, 9, 10}); // All live peers remain even above the history cap.
  auto first = peers.snapshot();
  assert(first == peers.snapshot()); // Read-only snapshots do not change recency.
  peers.remember(11);
  expect({7, 8, 9, 10, 11});
  ft::peer_history<int> other(2);
  other.remember(1);
  assert(other.snapshot() == std::set<int>{1});
  ft::peer_history<int> no_history(0);
  no_history.remember(1);
  assert(no_history.snapshot().empty());
  no_history.connected(1);
  assert(no_history.snapshot() == std::set<int>{1});
  no_history.disconnected(1);
  assert(no_history.snapshot().empty());
  std::cout << "PASS peer history: bounded retention, recency, live ownership, pause/resume and deduplication\n";
}
