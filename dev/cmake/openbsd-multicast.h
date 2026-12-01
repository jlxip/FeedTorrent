#pragma once
#include <cstddef>
#include <sys/types.h>
#include <sys/socket.h>
#include <netinet/in.h>

namespace ft {
// Boost 1.91 passes an int for IPv4 IP_MULTICAST_LOOP. OpenBSD requires a
// byte (EINVAL otherwise). Use Asio's public SocketOption concept for LSD;
// retain the native int representation for IPV6_MULTICAST_LOOP.
class multicast_loopback {
  unsigned char ipv4_;
  int ipv6_;
public:
  explicit multicast_loopback(bool enabled) : ipv4_(enabled), ipv6_(enabled) {}
  template <typename Protocol> int level(Protocol const& p) const {
    return p.family() == AF_INET ? IPPROTO_IP : IPPROTO_IPV6;
  }
  template <typename Protocol> int name(Protocol const& p) const {
    return p.family() == AF_INET ? IP_MULTICAST_LOOP : IPV6_MULTICAST_LOOP;
  }
  template <typename Protocol> const void* data(Protocol const& p) const {
    return p.family() == AF_INET ? static_cast<const void*>(&ipv4_) : &ipv6_;
  }
  template <typename Protocol> std::size_t size(Protocol const& p) const {
    return p.family() == AF_INET ? sizeof(ipv4_) : sizeof(ipv6_);
  }
};
}
