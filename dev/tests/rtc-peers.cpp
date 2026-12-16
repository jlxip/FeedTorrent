#include <libtorrent/aux_/peer_list.hpp>
#include <libtorrent/aux_/torrent_peer_allocator.hpp>
#include <iostream>

int main()
{
    namespace lt = libtorrent;
    lt::aux::torrent_peer_allocator allocator;
    lt::aux::peer_list peers(allocator);
    lt::aux::torrent_state state;
    state.allow_multiple_connections_per_ip = true;
    auto const ip = lt::address_v4::loopback();
    auto* first = peers.add_rtc_peer({ip, 41001}, {}, {}, &state);
    auto* second = peers.add_rtc_peer({ip, 41002}, {}, {}, &state);
    if (!first || !second || first == second || peers.num_peers() != 2) return 1;
    peers.erase_peer(first, &state);
    if (peers.num_peers() != 1 || *peers.begin() != second) {
        std::cerr << "RTC disconnect removed the other peer on the same IP\n";
        return 2;
    }
    peers.erase_peer(second, &state);
    return peers.num_peers() != 0 || allocator.live_allocations() != 0;
}
