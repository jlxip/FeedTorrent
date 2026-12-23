import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// Independent trackers and WebTorrent peers exercise the native private policy.
import assert from 'node:assert/strict';
import { evidencePath } from './runtime.mjs';
import { createServer, request } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { createServer as tcpServer } from 'node:net';
import { createSocket } from 'node:dgram';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import bencode from 'bencode';
import {
  temporary,
  tracker,
  seed,
  startApp,
  exact,
  reverse,
  reference,
  cleanup,
  wait,
  dhtNetwork,
} from './helpers.mjs';
import { signaling } from './webtorrent-fixture.mjs';
import { assertPortsAvailable } from '../scripts/test-ports.mjs';
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const bytes = (m) => Array.from(bencode.encode(m));
function metainfo(ref, urls) {
  const m = bencode.decode(Buffer.from(ref.bytes));
  m.announce = Buffer.from(urls[0] || '');
  m['announce-list'] = urls.map((u) => [Buffer.from(u)]);
  return m;
}
const compact = (port) => Buffer.from([127, 0, 0, 1, port >> 8, port & 255]);
async function localTracker(reply) {
  const requests = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://fixture');
    requests.push({ at: Date.now(), url: req.url, event: u.searchParams.get('event') || 'none' });
    res.end(bencode.encode(reply(u, requests)));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}/announce?passkey=a%2Fb%2Bc&token=one&token=two`,
    stop: () =>
      new Promise((r) => {
        server.close(r);
        server.closeAllConnections();
      }),
  };
}
async function protocols() {
  const root = await temporary();
  let app, tr, ref, tls, proxy;
  try {
    tr = await tracker();
    tls = await signaling(join(root, 'tls'));
    const udpPackets = [];
    tr.server.udp.on('message', (b) => udpPackets.push(Buffer.from(b)));
    const requests = [];
    tr.server.http.prependListener('request', (req) => requests.push(req.url));
    const httpsRequests = [];
    const server = httpsServer(
      {
        key: await readFile(join(root, 'tls/server.key')),
        cert: await readFile(join(root, 'tls/server.pem')),
      },
      (req, res) => {
        httpsRequests.push(req.url);
        const f = request(new URL(req.url, tr.http), (r) => {
          res.writeHead(r.statusCode, r.headers);
          r.pipe(res);
        });
        f.on('error', (e) => res.destroy(e));
        req.pipe(f);
      },
    );
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    proxy = {
      stop: () =>
        new Promise((r) => {
          server.close(r);
          server.closeAllConnections();
        }),
    };
    for (const protocol of ['http', 'udp', 'https']) {
      ref = await seed(join(root, protocol), [32769, 17001, 0], {
        private: true,
        tracker: true,
        announce: [tr.http],
      });
      const url =
        protocol === 'https'
          ? `https://127.0.0.1:${server.address().port}/announce?passkey=fixture%2Bsecret`
          : tr[protocol] +
            (protocol === 'http'
              ? '?passkey=fixture%2Bsecret'
              : '/announce?passkey=fixture%2Bsecret');
      app = await startApp(join(root, 'app-' + protocol), [], { env: tls.env });
      await app.command({ type: 'add_torrent', data: bytes(metainfo(ref, [url])) });
      const t = await exact(app, ref);
      assert.equal(t.is_private, true);
      assert.equal(t.pinned, true);
      assert.equal(
        (await app.command({ type: 'read_content', id: ref.id, offset: 0 })).is_private,
        true,
      );
      await reverse(app, ref, join(root, protocol));
      await app.command({ type: 'pause', id: ref.id });
      assert.equal((await app.api()).transfers[0].active, false);
      await app.stop();
      app = undefined;
      const announces = protocol === 'https' ? httpsRequests : requests;
      if (protocol === 'udp') {
        const own = udpPackets.filter(
          (b) =>
            b.length >= 98 &&
            b.readUInt32BE(8) === 1 &&
            b.subarray(16, 36).toString('hex') === ref.id &&
            b.subarray(36, 39).toString() === '-LT',
        );
        assert(
          own.every((b) => b.includes(Buffer.from('/announce?passkey=fixture%2Bsecret'))),
          'UDP URL data retains authentication',
        );
        for (const event of [1, 2, 3])
          assert(
            own.some((b) => b.readUInt32BE(80) === event),
            'UDP completed/started/stopped announce',
          );
      } else {
        const own = announces.filter((u) => u.includes('passkey=fixture%2Bsecret'));
        assert(own.some((u) => u.includes('event=started')));
        assert(own.some((u) => u.includes('event=completed')));
        assert(own.some((u) => u.includes('event=stopped')));
      }
      await ref.stop();
      ref = undefined;
      console.log(
        `PASS private ${protocol}: exact download/upload, authenticated announce, pause and private metadata`,
      );
    }
  } finally {
    await cleanup(root, tr, tls, proxy, ref, app);
  }
}
async function failover() {
  const root = await temporary();
  let app, ref, first, second, bait;
  try {
    let fail = false,
      peers = Buffer.alloc(0);
    first = await localTracker(() =>
      fail
        ? { 'failure reason': 'temporary private tracker outage' }
        : { interval: 1, 'min interval': 1, peers },
    );
    second = await localTracker(() => ({ interval: 1, 'min interval': 1, peers: Buffer.alloc(0) }));
    ref = await seed(join(root, 'seed'), [1024 * 1024], { private: true, uploadLimit: 16384 });
    const oldWires = [];
    ref.torrent.on('wire', (w) => oldWires.push(w));
    app = await startApp(root);
    const tiers = Array.from({ length: 257 }, (_, i) => `ftp://unsupported.invalid/${i}`);
    tiers[1] = first.url;
    tiers[256] = second.url;
    await app.command({ type: 'add_torrent', data: bytes(metainfo(ref, tiers)) });
    await wait(() => first.requests.length > 0, 'first tracker selected');
    await delay(1500);
    assert.equal(second.requests.length, 0, 'valid empty response must not fail over');
    peers = compact(ref.client.torrentPort);
    await wait(() => oldWires.some((w) => !w.destroyed), 'peer from first tracker connected');
    // A successful peer does not cause the fallback tracker to be contacted.
    assert.equal(second.requests.length, 0);
    fail = true;
    await wait(() => second.requests.length > 0, 'second tracker after first fails');
    await wait(
      () => oldWires.every((w) => w.destroyed),
      'all old peers disconnected before fallback peers',
    );
    const oldConnections = oldWires.length;
    await delay(1800);
    assert.equal(oldWires.length, oldConnections, 'no reconnect from stale peer list');
    assert(
      second.requests.every((r) => r.url.includes('passkey=a%2Fb%2Bc&token=one&token=two')),
      'auth query preserved verbatim',
    );
    await app.command({ type: 'pause', id: ref.id });
    await delay(200);
    const n = second.requests.length;
    await delay(1300);
    assert.equal(second.requests.length, n, 'paused torrent stays paused through failover');
    await app.stop();
    app = undefined;
    console.log(
      'PASS private failover: original tier order beyond 255; empty success stays selected; errors switch; old peers cleared; auth and pause preserved',
    );

    // Both failing trackers must retain native backoff despite replace_trackers.
    await first.stop();
    first = await localTracker(() => ({
      'failure reason': 'unavailable',
      interval: 1,
      'min interval': 1,
    }));
    await second.stop();
    second = await localTracker(() => ({
      'failure reason': 'unavailable',
      interval: 1,
      'min interval': 1,
    }));
    app = await startApp(join(root, 'backoff'));
    await app.command({ type: 'add_torrent', data: bytes(metainfo(ref, [first.url, second.url])) });
    await wait(() => first.requests.length && second.requests.length, 'both candidates attempted');
    const count = first.requests.length + second.requests.length;
    await delay(3500);
    assert.equal(
      first.requests.length + second.requests.length,
      count,
      'native retry deadlines prevent a hot failover loop',
    );
    await wait(
      () => first.requests.length + second.requests.length > count,
      'native backoff permits another attempt',
      25000,
    );
    await wait(
      () => first.requests.length + second.requests.length >= count * 2,
      'both candidates retried',
      5000,
    );
    const repeated = first.requests.length + second.requests.length;
    await delay(20000);
    assert.equal(
      first.requests.length + second.requests.length,
      repeated,
      'repeated failures retain growing native backoff',
    );
    console.log(
      'PASS private all-trackers failure retains native backoff and its growth across repeated failovers',
    );
  } finally {
    await cleanup(root, first, second, ref, bait, app);
  }
}
async function recovery() {
  const root = await temporary();
  let app, ref, tr, bait;
  try {
    tr = await tracker();
    ref = await seed(join(root, 'seed'), [65537], {
      private: true,
      tracker: true,
      announce: [tr.http],
    });
    const original = join(root, 'original');
    app = await startApp(original);
    const data = bytes(metainfo(ref, [tr.http + '?passkey=recovery', tr.udp]));
    await app.command({ type: 'add_torrent', data });
    await exact(app, ref);
    await app.command({ type: 'pause', id: ref.id });
    await app.stop();
    app = undefined;
    let contacts = 0;
    const server = tcpServer((s) => {
      contacts++;
      s.destroy();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    bait = { stop: () => new Promise((r) => server.close(r)) };
    const path = join(original, 'downloads', ref.id + '.resume');
    const resume = bencode.decode(await readFile(path));
    resume.peers = compact(server.address().port);
    await writeFile(path, bencode.encode(resume));
    app = await startApp(original);
    const paused = await wait(async () => {
      const t = (await app.api()).transfers[0];
      return t.files.length > 0 && t;
    }, 'paused restart metadata');
    assert.equal(paused.active, false);
    assert.equal(paused.is_private, true);
    assert.equal(paused.pinned, true);
    assert.deepEqual(
      await readFile(join(original, 'downloads', ref.id + '.source')),
      Buffer.from(data),
    );
    await app.command({ type: 'resume', id: ref.id });
    await exact(app, ref);
    await delay(1200);
    assert.equal(contacts, 0, 'private resume peers discarded');
    await app.stop();
    app = undefined;
    const backup = join(root, 'backup');
    await mkdir(backup);
    await cp(join(original, 'downloads'), join(backup, 'downloads'), { recursive: true });
    app = await startApp(backup);
    assert.deepEqual((await app.api()).transfers, []);
    const { orphans } = await app.command({ type: 'storage_list' });
    assert.deepEqual(
      orphans.map((t) => t.id),
      [ref.id],
    );
    assert.equal(orphans[0].can_recover, true);
    await app.command({ type: 'storage_recover', id: ref.id });
    const restored = await exact(app, ref);
    assert.equal(restored.is_private, true);
    assert.equal(restored.pinned, true);
    assert.deepEqual(
      await readFile(join(backup, 'downloads', ref.id + '.source')),
      Buffer.from(data),
    );
    await reverse(app, ref, join(root, 'backup-upload'));
    const bad = metainfo(ref, []);
    await assert.rejects(
      () => app.command({ type: 'add_torrent', data: bytes(bad) }),
      /Private torrent requires a supported tracker/,
    );
    console.log(
      'PASS private restart and explicit root recovery preserve metainfo, complete trackers, Pin, pause, exact bytes and sharing; poisoned resume peers ignored; trackerless private rejected',
    );
  } finally {
    await cleanup(root, tr, ref, bait, app);
  }
}
async function isolation() {
  // Hosted macOS runners cannot send multicast from the runner's ordinary
  // process context (actions/runner-images#10924). Elevate this one fixture;
  // permission/error tests and every other native suite remain unprivileged.
  if (process.env.FEEDTORRENT_CI_MACOS_MULTICAST === 'sudo' && process.getuid() !== 0) {
    assert.equal(process.platform, 'darwin');
    assert.equal(process.env.GITHUB_ACTIONS, 'true');
    const result = spawnSync(
      'sudo',
      [
        '-n',
        '--',
        '/usr/bin/env',
        `PATH=${process.env.PATH}`,
        `FEEDTORRENT_TEST_RUN_DIR=${process.env.FEEDTORRENT_TEST_RUN_DIR}`,
        process.execPath,
        fileURLToPath(import.meta.url),
        'isolation',
      ],
      { stdio: 'inherit' },
    );
    if (result.error) throw result.error;
    assert.equal(
      result.status,
      0,
      `Privileged multicast fixture failed (${result.signal || result.status})`,
    );
    return;
  }
  await assertPortsAvailable([8792]);
  const root = await temporary();
  let app, ref, pub, tr, ws, dht, lsd, bait;
  const diagnostics = {};
  try {
    const interfaces = networkInterfaces(),
      addresses = [
        ...new Set(
          Object.values(interfaces)
            .flat()
            .filter((n) => n.family === 'IPv4' && !n.internal && !n.address.startsWith('169.254.'))
            .map((n) => n.address),
        ),
      ],
      address = addresses[0];
    diagnostics.interfaces = interfaces;
    diagnostics.observed_addresses = addresses;
    assert(address, 'Production discovery fixture needs a local non-loopback IPv4 address');
    // Wildcard production listeners route DHT through real interfaces on Linux;
    // loopback bootstrap nodes cannot provide its positive control there.
    tr = await tracker({ host: address });
    ws = await signaling(join(root, 'tls'));
    dht = await dhtNetwork({ host: address });
    const queries = [];
    for (const n of dht.nodes)
      n._rpc.on('query', (m) => {
        if (m.a?.info_hash)
          queries.push({ q: String(m.q), id: Buffer.from(m.a.info_hash).toString('hex') });
      });
    // Native wildcard listeners announce on multiple interfaces. The first
    // enumerated address need not carry the multicast traffic we receive.
    const messages = [];
    const udp = createSocket({ type: 'udp4', reuseAddr: true });
    const probe = `FeedTorrent multicast probe ${randomUUID()}`;
    const multicastProbe = { sent: [], received: [], errors: [] };
    diagnostics.multicast_probe = multicastProbe;
    diagnostics.launcher = {
      bundle: process.env.__CFBundleIdentifier || null,
      terminal: process.env.TERM_PROGRAM || null,
      parent_pid: process.ppid,
    };
    lsd = { stop: () => new Promise((r) => udp.close(r)) };
    udp.on('message', (b, p) => {
      if (b.toString() === probe) multicastProbe.received.push(p.address);
      else messages.push({ body: b.toString(), source: p.address });
    });
    await new Promise((resolve, reject) => {
      udp.once('error', reject);
      udp.bind(6771, '239.192.152.143', () => {
        udp.off('error', reject);
        resolve();
      });
    });
    for (const ip of addresses) udp.addMembership('239.192.152.143', ip);
    // A separate sender checks this process's multicast access. Its random
    // payload cannot satisfy the native LSD control or expose a torrent hash.
    // This is diagnostic only: native announcements remain the acceptance gate.
    for (const ip of addresses) {
      const sender = createSocket('udp4');
      try {
        await new Promise((resolve, reject) => {
          sender.once('error', reject);
          sender.bind(0, ip, resolve);
        });
        sender.setMulticastInterface(ip);
        sender.setMulticastLoopback(true);
        await new Promise((resolve, reject) =>
          sender.send(probe, 6771, '239.192.152.143', (error) =>
            error ? reject(error) : resolve(),
          ),
        );
        multicastProbe.sent.push(ip);
      } catch (error) {
        multicastProbe.errors.push({
          address: ip,
          code: error.code || null,
          message: error.message,
        });
      } finally {
        await new Promise((resolve) => sender.close(resolve));
      }
    }
    diagnostics.queries = queries;
    diagnostics.messages = messages;
    let contacts = 0;
    const server = tcpServer((s) => {
      contacts++;
      s.destroy();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    bait = { stop: () => new Promise((r) => server.close(r)) };
    ref = await seed(join(root, 'private'), [65537], {
      private: true,
      tracker: true,
      announce: [tr.http],
    });
    const handshakes = [];
    ref.torrent.on('wire', (w) => {
      w.on('extended', (id) => {
        if (id === 'handshake') handshakes.push(w.peerExtendedHandshake);
      });
    });
    pub = await seed(join(root, 'public'), [32769], { tracker: true, announce: [tr.http] });
    app = await startApp(
      root,
      [
        '--http-port',
        '8792',
        '--dht-bootstrap',
        dht.bootstrap.map((n) => `${n.host}:${n.port}`).join(','),
      ],
      { env: ws.env, isolated: false },
    );
    await app.command({
      type: 'configure',
      settings: {
        ...(await app.api()).settings,
        webtorrent_trackers: [ws.url],
        webtorrent_stun_server: '',
      },
    });
    const metadata = metainfo(ref, [tr.http]);
    metadata.nodes = dht.bootstrap.map((n) => [Buffer.from(n.host), n.port]);
    metadata['url-list'] = Buffer.from(`http://127.0.0.1:${server.address().port}/webseed`);
    await app.command({ type: 'add_torrent', data: bytes(metadata) });
    await exact(app, ref);
    await app.command({ type: 'add_torrent', data: pub.bytes });
    await exact(app, pub);
    await wait(
      () => ws.announces.some((a) => a.hash === pub.id),
      'public infohash reaches global WSS',
    );
    await wait(() => queries.some((q) => q.id === pub.id), 'public DHT positive control');
    const nativePort = (await app.api()).listen_port;
    diagnostics.public_id = pub.id;
    diagnostics.private_id = ref.id;
    diagnostics.native_port = nativePort;
    const nativeAnnouncement = new RegExp(`^Port: ${nativePort}\\r?$`, 'im');
    try {
      await wait(
        () =>
          messages.some(
            (m) => m.body.toLowerCase().includes(pub.id) && nativeAnnouncement.test(m.body),
          ),
        'public LSD positive control',
        45000,
      );
    } catch (error) {
      const detail = multicastProbe.received.length
        ? 'The independent Node multicast probe was received; no matching native LSD announcement was observed.'
        : 'The independent Node multicast probe also received no loopback. Check host multicast access' +
          (process.platform === 'darwin'
            ? '; in System Settings > Privacy & Security > Local Network, check the app launching this test (for a Git hook, the Git app).'
            : '.');
      throw new Error(`${error.message}. ${detail}`, { cause: error });
    }
    assert(handshakes.length > 0);
    assert(
      handshakes.every((h) => !h.m?.ut_pex),
      'private peer never advertises PEX',
    );
    assert.equal(
      ws.announces.some((a) => a.hash === ref.id),
      false,
    );
    assert.equal(
      queries.some((q) => q.id === ref.id),
      false,
    );
    assert.equal(
      messages.some((m) => m.body.toLowerCase().includes(ref.id)),
      false,
    );
    assert.equal(contacts, 0, 'webseed suppressed');
    await app.command({
      type: 'configure',
      settings: { ...(await app.api()).settings, webtorrent_trackers: [] },
    });
    await app.command({
      type: 'configure',
      settings: { ...(await app.api()).settings, webtorrent_trackers: [ws.url] },
    });
    await delay(1000);
    assert.equal(
      ws.announces.some((a) => a.hash === ref.id),
      false,
    );
    console.log(
      'PASS private isolation alongside public HTTP/WSS: DHT and LSD positive controls, no private discovery, no PEX or webseed, global reconfiguration stays isolated',
    );
  } catch (error) {
    diagnostics.error = error.stack;
    diagnostics.public_id = pub?.id;
    diagnostics.private_id = ref?.id;
    diagnostics.messages = diagnostics.messages
      ?.filter((m) => [pub?.id, ref?.id].some((id) => id && m.body.toLowerCase().includes(id)))
      .slice(-100);
    diagnostics.snapshot = app ? await app.api().catch((e) => ({ error: e.message })) : null;
    diagnostics.logs = app?.logs;
    const path = evidencePath('private-discovery-failure.json');
    await writeFile(path, JSON.stringify(diagnostics, null, 2));
    console.error('Private discovery diagnostics:', path);
    throw error;
  } finally {
    await cleanup(root, tr, ws, dht, lsd, bait, ref, pub, app);
  }
}
async function policy() {
  const root = await temporary();
  let app, tr, ref, reader;
  try {
    tr = await tracker();
    ref = await seed(join(root, 'seed'), [65537], {
      private: true,
      tracker: true,
      announce: [tr.http],
    });
    app = await startApp(root);
    await app.command({
      type: 'configure',
      settings: { ...(await app.api()).settings, seed_by_default: false },
    });
    await app.command({ type: 'add_torrent', data: ref.bytes });
    await wait(async () => {
      const t = (await app.api()).transfers[0];
      return t.progress === 1 && t.state === 'Completed' && t.is_private;
    }, 'private completion with seed disabled');
    reader = await reference();
    const t = reader.client.add(Buffer.from(ref.bytes), {
      path: join(root, 'reader'),
      announce: [],
    });
    await new Promise((r) => t.once('infoHash', r));
    t.addPeer('127.0.0.1:' + (await app.api()).listen_port);
    await delay(1500);
    assert.equal(t.downloaded, 0);
    await app.command({ type: 'pause', id: ref.id });
    await app.stop();
    app = await startApp(root);
    assert.equal((await app.api()).transfers[0].active, false);
    await app.command({ type: 'resume', id: ref.id });
    await wait(
      async () => (await app.api()).transfers[0].state === 'Completed',
      'private no-seed policy restored',
    );
    console.log(
      'PASS private seed_by_default=false remains Completed without upload and preserves pause/policy across restart',
    );
  } finally {
    await cleanup(root, tr, ref, reader, app);
  }
}
const selected = process.argv.slice(2);
for (const run of [protocols, failover, recovery, isolation, policy])
  if (!selected.length || selected.includes(run.name)) await run();
