import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, createConnection, BlockList, isIP } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import bencode from 'bencode';
import { temporary, startApp, seed, wait, cleanup } from './helpers.mjs';
import { evidencePath } from './runtime.mjs';
import { signaling } from './webtorrent-fixture.mjs';

// Exercise the production policy against real sockets and persisted hints.
{
  const root = await temporary(),
    sockets = new Set();
  let app, source, tr, local, control, ws;
  const address = Object.values(networkInterfaces())
    .flat()
    .find((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))?.address;
  assert(address, 'Loopback policy fixture needs a non-loopback IPv4 positive control');
  const listen = (server, host) =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, host, resolve);
    });
  const close = (server) =>
    server?.listening
      ? new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        )
      : undefined;
  const compact4 = (ip, port) => {
    const b = Buffer.from([...ip.split('.').map(Number), 0, 0]);
    b.writeUInt16BE(port, 4);
    return b;
  };
  const compact6 = (hex, port) => {
    const b = Buffer.alloc(18);
    Buffer.from(hex, 'hex').copy(b);
    b.writeUInt16BE(port, 16);
    return b;
  };
  const loopback = new BlockList();
  loopback.addSubnet('127.0.0.0', 8);
  loopback.addAddress('::1', 'ipv6');
  loopback.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');
  const noLoopback = (peers, message) =>
    assert(
      peers.every((p) => !loopback.check(p.address, isIP(p.address) === 6 ? 'ipv6' : 'ipv4')),
      message,
    );
  let localContacts = 0,
    controlContacts = 0,
    announces = 0;
  const accept = (counter) => (socket) => {
    counter();
    sockets.add(socket);
    socket.resume();
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  };
  try {
    local = createServer(accept(() => localContacts++));
    await listen(local, '127.0.0.1');
    control = createServer(accept(() => controlContacts++));
    await listen(control, address);
    const port = local.address().port;
    const loop4 = Buffer.concat(
      ['127.0.0.1', '127.1.2.3', '127.255.255.254'].map((ip) => compact4(ip, port)),
    );
    const loop6 = Buffer.concat([
      compact6('00000000000000000000000000000001', port),
      compact6('00000000000000000000ffff7f000001', port),
    ]);
    const publicPeer = compact4(address, control.address().port);
    tr = httpServer((_request, response) => {
      announces++;
      response.end(
        bencode.encode({ interval: 1, peers: Buffer.concat([loop4, publicPeer]), peers6: loop6 }),
      );
    });
    await listen(tr, '127.0.0.1');
    source = await seed(join(root, 'seed'), [8193], {
      announce: [`http://127.0.0.1:${tr.address().port}/announce`],
    });
    await source.stop();
    source.stop = async () => {};
    const reservation = createServer();
    await listen(reservation, '::');
    const peerPort = reservation.address().port;
    await close(reservation);
    ws = await signaling(join(root, 'tls'));
    const appRoot = join(root, 'app');
    const production = () =>
      startApp(
        appRoot,
        ['--peer-port', String(peerPort), '--http-port', '8792', '--dht-bootstrap', '127.0.0.1:9'],
        { isolated: false, env: ws.env },
      );
    app = await production();
    // Production WebTorrent keeps distinct ports at the shared local IP.
    // Disabling it lets libtorrent merge our own LSD port into the control peer.
    await app.command({
      type: 'configure',
      settings: {
        ...(await app.api()).settings,
        webtorrent_trackers: [ws.url],
        webtorrent_stun_server: '',
      },
    });
    await app.command({ type: 'add_torrent', data: source.bytes });
    const peers = () => app.command({ type: 'read_peers', id: source.id });
    const allowedPeers = async (message) => {
      const known = (await peers()).peers;
      assert(
        known.some((p) => p.address === address && p.port === control.address().port),
        'known non-loopback control lost',
      );
      noLoopback(known, message);
    };
    await wait(
      () => announces > 0 && controlContacts > 0,
      'production HTTP tracker and non-loopback connection positive control',
    );
    assert.equal(localContacts, 0, 'production dialed a tracker-advertised loopback peer');
    await allowedPeers('loopback tracker candidates entered the registry');
    // Magnet hints take a separate admission path from tracker responses.
    for (const [index, ip] of ['127.0.0.1', '127.1.2.3', '[::1]', '[::ffff:127.0.0.1]'].entries()) {
      const id = (index + 1).toString().padStart(40, '0');
      await app.command({
        type: 'add_magnet',
        uri: `magnet:?xt=urn:btih:${id}&x.pe=${ip}:${port}`,
      });
      noLoopback(
        (await app.command({ type: 'read_peers', id })).peers,
        'loopback magnet hint entered the registry',
      );
    }
    // TCP accepts are rejected before the native BitTorrent handshake.
    const nativePort = (await app.api()).listen_port;
    for (const host of ['127.0.0.1', '::1'])
      await new Promise((resolve, reject) => {
        const socket = createConnection({ host, port: nativePort });
        let received = 0;
        const timeout = setTimeout(() => {
          socket.destroy();
          reject(Error('Loopback inbound connection was not rejected'));
        }, 5000);
        socket.on('connect', () =>
          socket.write(
            Buffer.concat([
              Buffer.from([19]),
              Buffer.from('BitTorrent protocol'),
              Buffer.alloc(8),
              Buffer.from(source.id, 'hex'),
              Buffer.alloc(20, 65),
            ]),
          ),
        );
        socket.on('data', (b) => (received += b.length));
        socket.on('error', (error) => {
          if (error.code !== 'ECONNRESET') reject(error);
        });
        socket.on('close', () => {
          clearTimeout(timeout);
          try {
            assert.equal(received, 0, 'production answered a loopback peer handshake');
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
    await app.command({ type: 'pause', id: source.id });
    await app.stop();
    const resumePath = join(appRoot, 'downloads', source.id + '.resume');
    const resume = bencode.decode(await readFile(resumePath));
    resume.peers = Buffer.concat([loop4, publicPeer]);
    resume.peers6 = loop6;
    await writeFile(resumePath, bencode.encode(resume));
    app = await production();
    await allowedPeers('restoration retained loopback hints');
    assert.equal(localContacts, 0, 'production dialed a restored loopback peer');
    await app.stop();
    // The existing explicit isolated mode remains the local test exception.
    await writeFile(resumePath, bencode.encode(resume));
    app = await startApp(appRoot, [], { env: ws.env });
    const restored = (await peers()).peers;
    for (const ip of ['127.0.0.1', '127.1.2.3', '127.255.255.254', '::1'])
      assert(
        restored.some((p) => p.address === ip),
        `isolated restoration lost ${ip}`,
      );
    await app.command({ type: 'resume', id: source.id });
    await wait(() => localContacts > 0, 'isolated loopback connection positive control');
    console.log(
      'PASS production blocks loopback tracker/magnet/resume and incoming peers; non-loopback and isolated peers remain usable',
    );
  } catch (error) {
    const detail = {
      address,
      interfaces: networkInterfaces(),
      announces,
      localContacts,
      controlContacts,
      error: String(error),
      control: control?.address(),
      local: local?.address(),
      logs: app?.logs,
    };
    if (app) {
      try {
        detail.snapshot = await app.api();
      } catch (e) {
        detail.snapshotError = String(e);
      }
      if (source)
        try {
          detail.peers = await app.command({ type: 'read_peers', id: source.id });
        } catch (e) {
          detail.peerError = String(e);
        }
    }
    await writeFile(evidencePath('loopback-policy.json'), JSON.stringify(detail, null, 2));
    throw error;
  } finally {
    try {
      await cleanup(root, app, source, ws);
    } finally {
      for (const socket of sockets) socket.destroy();
      await close(tr);
      await close(local);
      await close(control);
    }
  }
}
