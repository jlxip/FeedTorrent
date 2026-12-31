import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { createSocket } from 'node:dgram';
import bencode from 'bencode';
import { readFile, mkdir, cp } from 'node:fs/promises';
import { setDefaultCACertificates, getCACertificates } from 'node:tls';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import {
  temporary,
  startApp,
  seed,
  reference,
  wait,
  exact,
  complete,
  hash,
  cleanup,
  tracker,
} from './helpers.mjs';
import { signaling, probeTcp } from './webtorrent-fixture.mjs';
import { admissionRegression } from './webtorrent-admission.mjs';
import { recoveryRegression, libraryRegression } from './webtorrent-recovery.mjs';
import { evidencePath } from './runtime.mjs';
const root = await temporary();
let tr, ref, app, receiver, http, stun, recoverySeed;
const oldCAs = getCACertificates('default');
const tcpDiagnostics = { interfaces: networkInterfaces(), wires: [] };
let tcpTraceActive = false;
function stopTcpTrace() {
  if (!tcpTraceActive) return;
  try {
    execFileSync('ktrace', ['-c', '-f', tcpDiagnostics.trace.path, '-p', String(app.child.pid)], {
      stdio: 'pipe',
    });
    tcpDiagnostics.trace.stopped = true;
  } catch (error) {
    tcpDiagnostics.trace.stop_error = String(error);
  }
  tcpTraceActive = false;
}
try {
  const address = Object.values(networkInterfaces())
    .flat()
    .find((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))?.address;
  assert(address, 'The same-IP fixture needs a local non-loopback IPv4 address');
  tr = await signaling(join(root, 'tls'), { candidateAddress: address });
  tr.env.FEEDTORRENT_ICE_PORT_RANGE = '50000-50199';
  setDefaultCACertificates([...oldCAs, await readFile(tr.ca, 'utf8')]);
  for (const invalid of [
    '',
    '0-65535',
    '50199-50000',
    '50000',
    '50000-65536',
    ' 50000-50199',
    '50000-50199x',
  ])
    await assert.rejects(
      () =>
        startApp(join(root, 'invalid'), [], {
          env: { ...tr.env, FEEDTORRENT_ICE_PORT_RANGE: invalid },
        }),
      /FEEDTORRENT_ICE_PORT_RANGE/,
    );
  // Production mode must accept RTC after a TCP publisher at the same IP has
  // disconnected. Isolated fixtures allow multiple peers per IP by default.
  ref = await seed(join(root, 'same-ip-source'), [32769], { torrentHost: address });
  assert.equal(
    ref.client.address().address,
    address,
    'TCP publisher must listen on the ICE IPv4 interface',
  );
  console.log('Same-IP TCP publisher', JSON.stringify(ref.client.address()));
  tcpDiagnostics.listener = ref.client.address();
  tcpDiagnostics.probe = await probeTcp({
    host: address,
    port: ref.client.torrentPort,
    localAddress: address,
  });
  console.log('Same-IP TCP probe', JSON.stringify(tcpDiagnostics.probe));
  assert(
    tcpDiagnostics.probe.ok,
    'Same-IP TCP interface is unreachable: ' + JSON.stringify(tcpDiagnostics.probe),
  );
  ref.torrent.on('wire', (wire, endpoint) => {
    const entry = { endpoint, type: wire.type, closed: false };
    tcpDiagnostics.wires.push(entry);
    wire.once('close', () => {
      entry.closed = true;
    });
  });
  app = await startApp(
    join(root, 'same-ip'),
    ['--dht-bootstrap', '127.0.0.1:9', '--http-port', '8792'],
    { env: tr.env, isolated: false },
  );
  await app.command({
    type: 'configure',
    settings: {
      ...(await app.api()).settings,
      webtorrent_trackers: [tr.url],
      webtorrent_stun_server: '',
    },
  });
  if (process.platform === 'openbsd') {
    tcpDiagnostics.trace = { path: evidencePath('same-ip.ktrace') };
    try {
      execFileSync(
        'ktrace',
        ['-t', 'ct', '-f', tcpDiagnostics.trace.path, '-p', String(app.child.pid)],
        { stdio: 'pipe' },
      );
      tcpTraceActive = true;
    } catch (error) {
      tcpDiagnostics.trace.error = String(error);
    }
  }
  // Use the same real interface for TCP and ICE, rather than assuming ICE
  // selects loopback or depending on wildcard/IPv6 tracker route selection.
  await app.command({
    type: 'add_magnet',
    uri: `magnet:?xt=urn:btih:${ref.id}&x.pe=${address}:${ref.client.torrentPort}`,
  });
  await exact(app, ref);
  assert(
    tcpDiagnostics.wires.length > 0 && tcpDiagnostics.wires.every((w) => w.type === 'tcpIncoming'),
    'Same-IP prerequisite must transfer over TCP',
  );
  stopTcpTrace();
  if (tcpDiagnostics.trace)
    console.log('Same-IP OpenBSD syscall trace', JSON.stringify(tcpDiagnostics.trace));
  await ref.stop();
  ref.stop = async () => {};
  await app.command({
    type: 'configure',
    settings: { ...(await app.api()).settings, webtorrent_trackers: [] },
  });
  await wait(
    async () =>
      (await app.command({ type: 'read_peers', id: ref.id })).peers.some(
        (p) => p.address === address && !p.connected,
      ),
    'disconnected TCP publisher retained on the ICE interface',
  );
  const tcpIps = new Set(
    (await app.command({ type: 'read_peers', id: ref.id })).peers.map((p) => p.address),
  );
  await app.command({
    type: 'configure',
    settings: { ...(await app.api()).settings, webtorrent_trackers: [tr.url] },
  });
  receiver = await reference({ tracker: { rtcConfig: { iceServers: [] } } });
  const sameIp = receiver.client.add(`magnet:?xt=urn:btih:${ref.id}`, {
    path: join(root, 'same-ip-receiver'),
    announce: [tr.url],
  });
  const sameIpWires = [];
  sameIp.on('wire', (w, address) =>
    sameIpWires.push({ type: w.type, address: address.split(':')[0] }),
  );
  await wait(() => sameIp.done, 'production WebRTC seed after TCP peer from same IP');
  assert.deepEqual(
    await readFile(join(root, 'same-ip-receiver', 'source', 'file-0.bin')),
    ref.originals[0],
  );
  assert(sameIpWires.length > 0);
  assert(
    sameIpWires.every((w) => w.type === 'webrtc' && tcpIps.has(w.address)),
    JSON.stringify(sameIpWires),
  );
  console.log(
    'PASS production WebRTC serves exact bytes after a TCP publisher at the same IP disconnects',
  );
  await receiver.stop();
  receiver = undefined;
  await app.stop();
  app = await startApp(join(root, 'app'), [], { env: tr.env });
  const configure = async (trackers, stun = '') =>
    app.command({
      type: 'configure',
      settings: {
        ...(await app.api()).settings,
        webtorrent_trackers: trackers,
        webtorrent_stun_server: stun,
      },
    });
  await configure([tr.url, tr.url]);
  assert.deepEqual((await app.api()).settings.webtorrent_trackers, [tr.url]);
  const saved = (await app.api()).settings;
  for (const unsupported of [
    { browser_dht_mode: 'manual' },
    { browser_gateways: ['https://gateway.test'] },
  ]) {
    await assert.rejects(
      () =>
        app.command({
          type: 'configure',
          expected: saved,
          settings: { ...saved, ...unsupported, seed_by_default: !saved.seed_by_default },
        }),
      /Remote DHT gateways/,
    );
    assert.deepEqual((await app.api()).settings, saved);
  }
  for (const invalid of [
    'https://invalid.test',
    'wss://:443',
    'wss://tracker.test:nope',
    'wss://tracker.test:65536',
  ])
    await assert.rejects(() => configure([invalid]), /wss/);
  for (const invalid of ['stun://invalid:3478', ':19302'])
    await assert.rejects(() => configure([tr.url], invalid), /STUN/);
  assert.deepEqual((await app.api()).settings.webtorrent_trackers, [tr.url]);
  ref = await seed(join(root, 'seed'), [32769, 17001, 0], {
    tracker: { rtcConfig: { iceServers: [] } },
    announce: [tr.url],
  });
  const wires = [];
  ref.torrent.on('wire', (w) => wires.push(w.type));
  const closed = createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const port = closed.address().port;
  await new Promise((r) => closed.close(r));
  await configure([`wss://127.0.0.1:${port}/announce`]);
  await app.command({ type: 'add_magnet', uri: `magnet:?xt=urn:btih:${ref.id}` });
  await wait(
    async () => !!(await app.api()).transfers.find((t) => t.id === ref.id)?.warning,
    'unreachable WSS tracker warning',
  );
  await configure([tr.url]);
  await exact(app, ref);
  assert(wires.includes('webrtc'));
  assert(wires.every((t) => t === 'webrtc'));
  console.log(
    'PASS native downloads exact multiple-file payload over WSS/WebRTC using global tracker and magnet metadata',
  );
  await app.command({ type: 'pause', id: ref.id });
  assert.equal((await app.api()).transfers[0].active, false);
  await app.command({ type: 'resume', id: ref.id });
  await complete(app, ref.id);
  await ref.stop();
  ref.stop = async () => {};
  await app.stop();
  app = await startApp(join(root, 'app'), [], { env: tr.env });
  await complete(app, ref.id);
  receiver = await reference({ tracker: { rtcConfig: { iceServers: [] } } });
  const dest = join(root, 'reverse');
  await mkdir(dest);
  const torrent = receiver.client.add(`magnet:?xt=urn:btih:${ref.id}`, {
    path: dest,
    announce: [tr.url],
  });
  const reverseWires = [];
  torrent.on('wire', (w) => reverseWires.push(w.type));
  await wait(() => torrent.done, 'WebRTC reverse download after native restart');
  for (let i = 0; i < ref.originals.length; i++)
    assert.equal(
      hash(await readFile(join(dest, 'source', `file-${i}.bin`))),
      hash(ref.originals[i]),
    );
  assert(reverseWires.includes('webrtc'));
  assert(reverseWires.every((t) => t === 'webrtc'));
  console.log(
    'PASS restarted native seeds exact bytes over WebRTC after original publisher disconnects',
  );
  const ports = tr.announces
    .filter((m) => Buffer.from(m.peer, 'hex').toString().startsWith('-LT'))
    .flatMap((m) => m.icePorts);
  assert(ports.length > 0);
  assert(
    ports.every((port) => port >= 50000 && port <= 50199),
    JSON.stringify(ports),
  );
  console.log(
    'PASS configured ICE range contains every advertised native UDP candidate before and after restart',
  );
  await receiver.stop();
  receiver = undefined;
  const payloadPath = (await app.api()).transfers.find((t) => t.id === ref.id).save_path;
  await app.stop();
  await mkdir(join(root, 'preserve', 'downloads'), { recursive: true });
  await cp(payloadPath, join(root, 'preserve', 'downloads', ref.id), { recursive: true });
  app = await startApp(join(root, 'preserve'), [], { env: tr.env });
  // Source-owned WSS trackers survive adding and removing an identical global URL.
  await app.command({ type: 'add_torrent', data: ref.bytes });
  await complete(app, ref.id);
  await configure([tr.url]);
  await configure([]);
  assert.deepEqual((await app.api()).settings.webtorrent_trackers, []);
  receiver = await reference({ tracker: { rtcConfig: { iceServers: [] } } });
  const preserved = receiver.client.add(ref.magnet, {
    path: join(root, 'preserved'),
    announce: [tr.url],
  });
  const preservedWires = [];
  preserved.on('wire', (w) => preservedWires.push(w.type));
  await wait(() => preserved.done, 'source tracker preserved after global removal');
  assert(preservedWires.includes('webrtc'));
  await app.stop();
  app = await startApp(join(root, 'preserve'), [], { env: tr.env });
  assert.deepEqual((await app.api()).settings.webtorrent_trackers, []);
  assert.equal((await app.api()).settings.webtorrent_stun_server, '');
  console.log(
    'PASS live global tracker removal preserves source trackers and explicit empty settings survive restart',
  );
  await receiver.stop();
  receiver = undefined;
  await app.stop();
  await mkdir(join(root, 'mixed', 'downloads'), { recursive: true });
  await cp(payloadPath, join(root, 'mixed', 'downloads', ref.id), { recursive: true });
  http = await tracker();
  app = await startApp(join(root, 'mixed'), [], { env: tr.env });
  const metadata = bencode.decode(Buffer.from(ref.bytes));
  metadata.announce = Buffer.from(http.http);
  metadata['announce-list'] = [[Buffer.from(http.http)]];
  await configure([]);
  await app.command({ type: 'add_torrent', data: Array.from(bencode.encode(metadata)) });
  await complete(app, ref.id);
  await wait(
    () => new Promise((r) => http.server.getSwarm(ref.id, (_e, s) => r(s?.complete > 0))),
    'existing HTTP tracker working',
  );
  await configure([tr.url]);
  receiver = await reference({ tracker: { rtcConfig: { iceServers: [] } } });
  const mixed = receiver.client.add(`magnet:?xt=urn:btih:${ref.id}`, {
    path: join(root, 'mixed-receiver'),
    announce: [tr.url],
  });
  const mixedWires = [];
  mixed.on('wire', (w) => mixedWires.push(w.type));
  await wait(() => mixed.done, 'WebRTC alongside already working HTTP tracker');
  assert(mixedWires.includes('webrtc'));
  console.log(
    'PASS failed WSS tracker recovers in place; working HTTP tracker does not suppress newly configured WebRTC signaling',
  );
  await receiver.stop();
  receiver = undefined;
  await app.stop();
  await mkdir(join(root, 'source-mixed', 'downloads'), { recursive: true });
  await cp(payloadPath, join(root, 'source-mixed', 'downloads', ref.id), { recursive: true });
  app = await startApp(join(root, 'source-mixed'), [], { env: tr.env });
  await configure([]);
  metadata['announce-list'] = [[Buffer.from(http.http)], [Buffer.from(tr.url)]];
  await app.command({ type: 'add_torrent', data: Array.from(bencode.encode(metadata)) });
  await complete(app, ref.id);
  await wait(
    () => new Promise((r) => http.server.getSwarm(ref.id, (_e, s) => r(s?.complete > 0))),
    'source HTTP tracker working without global trackers',
  );
  receiver = await reference({ tracker: { rtcConfig: { iceServers: [] } } });
  const sourceMixed = receiver.client.add(`magnet:?xt=urn:btih:${ref.id}`, {
    path: join(root, 'source-mixed-receiver'),
    announce: [tr.url],
  });
  const sourceWires = [];
  sourceMixed.on('wire', (w) => sourceWires.push(w.type));
  await wait(
    () => sourceMixed.done,
    'source WSS alongside working HTTP with empty global trackers',
  );
  assert(sourceWires.includes('webrtc'));
  assert(sourceWires.every((t) => t === 'webrtc'));
  console.log(
    'PASS source-owned WSS remains usable alongside working HTTP when global trackers are explicitly empty',
  );
  await receiver.stop();
  receiver = undefined;
  await app.stop();
  app = await startApp(join(root, 'stun'), [], { env: tr.env });
  stun = createSocket('udp4');
  let requests = 0;
  stun.on('message', () => requests++);
  await new Promise((r) => stun.bind(0, '127.0.0.1', r));
  ref = await seed(join(root, 'stun-source'), [19001], {
    tracker: { rtcConfig: { iceServers: [] } },
    announce: [tr.url],
  });
  await configure([tr.url], '127.0.0.1:' + stun.address().port);
  await app.command({ type: 'add_magnet', uri: `magnet:?xt=urn:btih:${ref.id}` });
  await wait(() => requests > 0, 'STUN requests reach controlled nonresponding server');
  assert.equal((await app.api()).transfers.find((t) => t.id === ref.id).verified, 0);
  // Only STUN changes: future PeerConnections must read the new value even
  // though the tracker list is unchanged and earlier negotiations are pending.
  await configure([tr.url], '');
  recoverySeed = await seed(join(root, 'stun-recovery'), [32769], {
    tracker: { rtcConfig: { iceServers: [] } },
    announce: [tr.url],
  });
  const recoveryWires = [];
  recoverySeed.torrent.on('wire', (w) => recoveryWires.push(w.type));
  await app.command({ type: 'add_magnet', uri: `magnet:?xt=urn:btih:${recoverySeed.id}` });
  await exact(app, recoverySeed);
  assert(recoveryWires.includes('webrtc'));
  assert(recoveryWires.every((t) => t === 'webrtc'));
  console.log(
    'PASS unresponsive STUN never fabricates bytes; STUN-only change enables new exact WebRTC transfer without restarting',
  );
} catch (error) {
  stopTcpTrace();
  if (tcpDiagnostics.trace && !tcpDiagnostics.trace.error) {
    try {
      const dump = execFileSync('kdump', ['-f', tcpDiagnostics.trace.path, '-t', 'ct'], {
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      });
      const lines = dump.split('\n');
      tcpDiagnostics.trace.errors = lines
        .flatMap((line, i) => {
          const errno = line.match(/errno (\d+)/)?.[1];
          // EINTR, EAGAIN and EINPROGRESS are ordinary asynchronous I/O.
          if (!errno || ['4', '35', '36'].includes(errno)) return [];
          if (
            !/\bRET\s+(socket|connect|bind|listen|accept|send\w*|recv\w*|getpeername|getsockname|getsockopt|setsockopt|shutdown)\b/.test(
              line,
            )
          )
            return [];
          return lines.slice(Math.max(0, i - 4), i + 1);
        })
        .slice(-200);
    } catch (dumpError) {
      tcpDiagnostics.trace.dump_error = String(dumpError);
    }
  }
  console.error(
    'WebRTC fixture diagnostics',
    JSON.stringify({
      snapshot: app ? await app.api().catch((e) => ({ error: String(e) })) : null,
      peers:
        app && ref
          ? await app
              .command({ type: 'read_peers', id: ref.id })
              .catch((e) => ({ error: String(e) }))
          : null,
      tcp: tcpDiagnostics,
      logs: app?.logs,
      reference_errors: ref?.errors,
      reference_listener: ref?.client.address(),
      announces: tr?.announces.slice(-25),
      tls_errors: tr?.tlsErrors,
    }),
  );
  throw error;
} finally {
  stopTcpTrace();
  setDefaultCACertificates(oldCAs);
  try {
    await cleanup(root, receiver, app, ref, recoverySeed, tr, http);
  } finally {
    if (stun) await new Promise((r) => stun.close(r));
  }
}

await admissionRegression();

await recoveryRegression();
await libraryRegression();
await libraryRegression({ magnets: false });
