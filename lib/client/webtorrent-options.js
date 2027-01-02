export function rtcConfig(stun) {
  // An explicit empty list also disables the peer library's default servers.
  return { iceServers: stun ? [{ urls: 'stun:' + stun }] : [] };
}

export function webTorrentOptions(stun) {
  return {
    dht: false,
    lsd: false,
    webSeeds: false,
    tracker: { rtcConfig: rtcConfig(stun) },
  };
}
