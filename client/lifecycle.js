/** Browser suspension cannot be prevented by discovery. Resume the retained
 * ciphertext sessions when execution/network returns, without replacing wires.
 * The tracker adapter is part of the version-checked vendor/webrtc-ice fork. */
export class TorrentLifecycle {
  constructor(client, { window = globalThis.window, document = globalThis.document } = {}) {
    this.client = client;
    this.window = window;
    this.document = document;
    this.closed = false;
    this.schedule = () => {
      if (this.closed || document?.visibilityState === 'hidden' || this.timer) return;
      // Safari delivers socket-close events just after becoming visible.
      // Coalesce focus/pageshow/visibility events and let those drain first.
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.resume();
      }, 250);
    };
    for (const event of ['online', 'pageshow', 'focus'])
      window?.addEventListener(event, this.schedule);
    document?.addEventListener('visibilitychange', this.schedule);
  }
  resume() {
    if (this.closed || this.client.destroyed || this.document?.visibilityState === 'hidden') return;
    for (const torrent of this.client.torrents) {
      if (torrent.destroyed || torrent.paused) continue;
      for (const tracker of torrent.discovery?.tracker?._trackers || [])
        if (!torrent.numPeers || tracker.reconnecting) tracker.resume?.();
    }
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const event of ['online', 'pageshow', 'focus'])
      this.window?.removeEventListener(event, this.schedule);
    this.document?.removeEventListener('visibilitychange', this.schedule);
  }
}
