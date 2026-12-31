import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { setDefaultCACertificates, getCACertificates } from 'node:tls';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  temporary,
  startApp,
  seed,
  reference,
  wait,
  complete,
  hash,
  cleanup,
  tracker,
} from './helpers.mjs';
import { evidencePath } from './runtime.mjs';
import { signaling, completeNodeIce } from './webtorrent-fixture.mjs';
import WebSocketTracker from 'bittorrent-tracker/websocket-tracker';
// The last updates at timeout can be far newer than the only offer.
// Keep the first exchange and the receiver's progress for this download.
export function traceDownload(tracker) {
  const started = performance.now(),
    first = tracker.announces.length,
    sent = tracker.deliveries.length;
  const phasesMs = {};
  let ice;
  const observe = (emitter, events) => {
    for (const event of events)
      emitter.once(event, () => {
        phasesMs[event] ??= Math.round(performance.now() - started);
      });
  };
  const signals = (messages, offset) =>
    messages
      .slice(offset)
      .filter((m) => m.offers || m.offer || m.answer)
      .slice(0, 4);
  return {
    peer(peer) {
      observe(peer, ['signal', 'connect', 'close']);
      peer.on('iceStateChange', (connection, gathering) => {
        ice = { connection, gathering };
      });
    },
    torrent(torrent) {
      observe(torrent, ['wire', 'metadata', 'ready', 'done']);
    },
    report() {
      return {
        phasesMs,
        ice,
        announced: signals(tracker.announces, first),
        forwarded: signals(tracker.deliveries, sent),
      };
    },
  };
}

export async function admissionRegression() {
  let attempt;
  const createPeer = WebSocketTracker.prototype._createPeer;
  WebSocketTracker.prototype._createPeer = function (opts) {
    const peer = completeNodeIce(createPeer.call(this, opts));
    attempt?.peer(peer);
    return peer;
  };
  const root = await temporary(),
    oldCAs = getCACertificates('default'),
    samples = [];
  let tr,
    http,
    source,
    app,
    receiver,
    nativeSocket,
    lastOffer,
    nativeAnnounces = 0,
    answers = 0,
    flooding = false;
  const rss = () =>
    process.platform === 'win32'
      ? Number(
          execFileSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              '(Get-Process -Id ' + app.child.pid + ').WorkingSet64',
            ],
            { encoding: 'utf8' },
          ).trim(),
        ) / 1024
      : Number(
          execFileSync('ps', ['-o', 'rss=', '-p', String(app.child.pid)], {
            encoding: 'utf8',
          }).trim(),
        );
  try {
    tr = await signaling(join(root, 'tls'), { ipv4Only: true });
    tr.setOfferer('browser');
    setDefaultCACertificates([...oldCAs, await readFile(tr.ca, 'utf8')]);
    const request = tr.tracker._onWebSocketRequest.bind(tr.tracker);
    tr.tracker._onWebSocketRequest = (socket, opts, data) => {
      const m = JSON.parse(data.toString());
      if (m.peer_id?.startsWith('-LT')) {
        nativeSocket = socket;
        if (m.offers) nativeAnnounces++;
        if (m.answer) {
          answers++;
          if (flooding) return;
        }
      }
      return request(socket, opts, data);
    };
    tr.tracker.ws.on('connection', (socket) => {
      const send = socket.send;
      socket.send = function (data, ...args) {
        const m = JSON.parse(data.toString());
        if (socket === nativeSocket && m.offer) lastOffer = m;
        return send.call(this, data, ...args);
      };
    });
    http = await tracker();
    source = await seed(join(root, 'source'), [65537], { tracker: true, announce: [http.http] });
    app = await startApp(join(root, 'app'), [], { env: tr.env });
    const configure = (trackers) =>
      app.command({
        type: 'configure',
        settings: { ...settings, webtorrent_trackers: trackers, webtorrent_stun_server: '' },
      });
    const settings = (await app.api()).settings;
    await configure([]);
    await app.command({ type: 'add_torrent', data: source.bytes });
    await complete(app, source.id);
    const id = source.id,
      expected = source.originals[0];
    await source.stop();
    source = undefined;
    await http.stop();
    http = undefined;
    await configure([tr.url]);
    await wait(() => nativeAnnounces === 1, 'initial native announce');
    const generation = nativeAnnounces;
    async function download(label) {
      receiver = await reference({ tracker: { rtcConfig: { iceServers: [] } } });
      const started = performance.now();
      // One receiver needs one negotiation. The tracker's one-second updates
      // must not create extra offers that survive after this client closes and
      // fill the native concurrent-negotiation limit with orphaned attempts.
      let requested = false;
      const before = tr.announces.length;
      attempt = traceDownload(tr);
      const dest = join(root, label),
        torrent = receiver.client.add('magnet:?xt=urn:btih:' + id, {
          path: dest,
          announce: [tr.url],
          getAnnounceOpts: () => {
            const numwant = requested ? 0 : 1;
            requested = true;
            return { numwant };
          },
        });
      attempt.torrent(torrent);
      // This checks admission without reannounces, not a four-second throughput
      // guarantee on a shared CI machine. Keep the suite's normal wait budget.
      await wait(() => torrent.done, label + ' exact WebRTC download');
      const bytes = await readFile(join(dest, 'source', 'file-0.bin'));
      assert.equal(hash(bytes), hash(expected));
      await receiver.stop();
      receiver = undefined;
      attempt = undefined;
      const offers = tr.announces
        .slice(before)
        .filter((m) => !Buffer.from(m.peer, 'hex').toString().startsWith('-LT'))
        .reduce((n, m) => n + (m.offers || 0), 0);
      assert.equal(offers, 1, 'one receiver must send exactly one offer');
      samples.push({
        label,
        ms: performance.now() - started,
        bytes: bytes.length,
        sha256: hash(bytes),
        offers,
      });
    }
    for (let n = 1; n <= 24; n++) {
      await download('sequential-' + n);
      assert.equal(nativeAnnounces, generation, 'no native reannounce may refill admission');
    }
    console.log('PASS 24 sequential exact WebRTC downloads without a native reannounce');
    assert(lastOffer && nativeSocket);
    const duplicate = JSON.stringify(lastOffer),
      beforeDuplicates = answers;
    for (let i = 0; i < 1000; i++) nativeSocket.send(duplicate);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(answers, beforeDuplicates, 'duplicates must not create negotiations');
    await download('after-duplicate-flood');
    assert.equal(nativeAnnounces, generation);
    console.log(
      'PASS 1000 duplicate offers spend no admission credits; fresh client still downloads',
    );
    // Keep ghost answers at the hostile tracker instead of routing them to a
    // disconnected peer; all injected offers must reach the live native socket.
    flooding = true;
    const beforeFlood = answers,
      rssBefore = rss(),
      floodStart = performance.now();
    for (let i = 0; i < 1000; i++) {
      const bytes = Buffer.alloc(20);
      bytes.writeUInt32BE(i + 10000);
      nativeSocket.send(JSON.stringify({ ...lastOffer, offer_id: bytes.toString('binary') }));
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Native offer backlog did not drain')), 4000);
      nativeSocket.once('pong', () => {
        clearTimeout(timer);
        resolve();
      });
      nativeSocket.ping('admission-barrier');
    });
    await wait(() => answers > beforeFlood, 'bounded hostile offers answered', 4000);
    await new Promise((r) => setTimeout(r, 500));
    const floodAnswers = answers - beforeFlood,
      rssAfter = rss();
    assert(floodAnswers <= 10, 'concurrent unanswered negotiations remain bounded by 10');
    assert(rssAfter - rssBefore < 64 * 1024, 'hostile burst must not allocate unbounded RTC state');
    // Remove this private pinned fixture, cancelling all pending negotiations.
    // Recreate the exact payload in the same application process, not after a
    // 120-second expiry or application restart.
    const preview = await app.command({ type: 'preview_removal', target: { kind: 'unpin', id } });
    await app.command({ type: 'set_pin', id, pinned: false, revision: preview.revision });
    await wait(
      async () => {
        const s = await app.api();
        return !s.transfers.some((t) => t.id === id) && s.cleanup.length === 0;
      },
      'transfer detached',
      4000,
    );
    flooding = false;
    http = await tracker();
    source = await seed(join(root, 'recovery-source'), [65537], {
      tracker: true,
      announce: [http.http],
    });
    assert.equal(source.id, id);
    await app.command({ type: 'add_torrent', data: source.bytes });
    await complete(app, id);
    await source.stop();
    source = undefined;
    await http.stop();
    http = undefined;
    await download('after-hostile-cancellation');
    await writeFile(
      evidencePath('webtorrent-admission.json'),
      JSON.stringify(
        {
          status: 'PASS',
          samples,
          nativeAnnouncesBeforeFlood: generation,
          floodAnswers,
          floodMs: performance.now() - floodStart,
          rssBeforeKiB: rssBefore,
          rssAfterKiB: rssAfter,
        },
        null,
        2,
      ) + '\n',
    );
    console.log(
      'PASS 1000 fresh hostile offers retain concurrent/RSS bounds; cancellation/reattach recovers exact transfer',
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        error: error.message,
        samples,
        nativeAnnounces,
        answers,
        referenceErrors: receiver?.errors,
        pending: receiver?.client.torrents.map((t) => ({
          id: t.infoHash,
          progress: t.progress,
          done: t.done,
          wires: t.wires.map((w) => w.type),
        })),
        negotiation: attempt?.report(),
        announces: tr?.announces.slice(-15),
        appLogs: app?.logs,
      }),
    );
    throw error;
  } finally {
    WebSocketTracker.prototype._createPeer = createPeer;
    setDefaultCACertificates(oldCAs);
    await cleanup(root, receiver, app, source, tr, http);
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await admissionRegression();
