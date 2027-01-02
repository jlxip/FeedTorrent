/** WebRTC signaling for the control swarm and publication torrents. */
export const DEFAULT_TORRENT_SOURCES = Object.freeze({ trackers: Object.freeze([]) });
const fail = (message) => Object.assign(new Error(message), { code: 'INVALID_SOURCE' });
function tracker(value) {
  let url;
  try {
    if (typeof value !== 'string' || value.length > 2048) throw Error();
    url = new URL(value);
  } catch {
    throw fail('Invalid WebRTC tracker URL');
  }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    !(url.protocol === 'wss:' || (local && url.protocol === 'ws:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw fail('Use WSS signaling');
  return url.href.replace(/\/+$/, '');
}
export function torrentSources(value = DEFAULT_TORRENT_SOURCES) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => key !== 'trackers') ||
    !Array.isArray(value.trackers ?? []) ||
    value.trackers?.length > 16
  )
    throw fail('Invalid torrent sources');
  return { trackers: [...new Set((value.trackers ?? []).map(tracker))] };
}
