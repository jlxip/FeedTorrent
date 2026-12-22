// Private WSS tracker and browser harness; no public infrastructure is used.
// Select WebTorrent's built-in memory store on every browser: transport tests
// do not exercise OPFS (WebKit rejects that store on the private-CA origin).
// Override the StorageManager prototype so fresh wrappers keep that choice.
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import Tracker from 'bittorrent-tracker/server';
import { isIP, connect } from 'node:net';
import { randomBytes } from 'node:crypto';

// Test the selected interface before waiting for a BitTorrent handshake.
export function probeTcp({ host, port, localAddress, timeout = 3000 }) {
  return new Promise((resolve) => {
    const started = Date.now(),
      socket = connect({ host, port, localAddress });
    const finish = (error) => {
      const result = {
        host,
        port,
        localAddress,
        ok: !error,
        milliseconds: Date.now() - started,
        local: socket.localAddress,
        remote: socket.remoteAddress,
        code: error?.code,
        error: error?.message,
      };
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => finish());
    socket.once('error', finish);
    socket.setTimeout(timeout, () =>
      finish({ code: 'ETIMEDOUT', message: 'TCP fixture probe timed out' }),
    );
  });
}

export function ipv4Candidates(sdp, address) {
  return sdp
    .split('\r\n')
    .filter((line) => {
      if (!line.startsWith('a=candidate:')) return true;
      const host = line.split(/\s+/)[4];
      return !host.includes(':') && (address === undefined || host === address);
    })
    .join('\r\n');
}

// node-datachannel reports gatheringState=complete but omits the final null
// candidate. Bridge that real event to simple-peer; never guess a gather time.
export function completeNodeIce(peer) {
  let finished = false;
  const stop = () => peer.off('iceStateChange', complete);
  const complete = (_connection, gathering) => {
    if (finished || peer.destroyed || gathering !== 'complete') return;
    finished = true;
    stop();
    peer._pc.onicecandidate?.({ candidate: null });
  };
  peer.on('iceStateChange', complete);
  peer.once('close', stop);
  complete(peer._pc.iceConnectionState, peer._pc.iceGatheringState);
  return peer;
}

export async function signaling(
  root,
  { ipv4Only = false, candidateAddress, appOrigin = false } = {},
) {
  if (candidateAddress !== undefined && isIP(candidateAddress) !== 4)
    throw Error('Candidate address must be IPv4');
  await mkdir(root, { recursive: true });
  const ca = join(root, 'ca.pem'),
    key = join(root, 'server.key'),
    cert = join(root, 'server.pem');
  const openssl = (args) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  // Concurrent private CAs must have distinct issuer names on every TLS backend.
  const caName = 'WebRTC test CA ' + randomBytes(16).toString('hex');
  await writeFile(
    join(root, 'ca.conf'),
    '[req]\ndistinguished_name=dn\nx509_extensions=ca\nprompt=no\n[dn]\nCN=' +
      caName +
      '\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n',
  );
  openssl([
    'req',
    '-x509',
    '-sha256',
    '-config',
    join(root, 'ca.conf'),
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-keyout',
    join(root, 'ca.key'),
    '-out',
    ca,
  ]);
  openssl([
    'req',
    '-new',
    '-sha256',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=localhost',
    '-keyout',
    key,
    '-out',
    join(root, 'server.csr'),
  ]);
  await writeFile(
    join(root, 'extensions'),
    'basicConstraints=CA:FALSE\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n',
  );
  openssl([
    'x509',
    '-req',
    '-sha256',
    '-in',
    join(root, 'server.csr'),
    '-CA',
    ca,
    '-CAkey',
    join(root, 'ca.key'),
    '-CAserial',
    join(root, 'ca.srl'),
    '-CAcreateserial',
    '-days',
    '1',
    '-extfile',
    join(root, 'extensions'),
    '-out',
    cert,
  ]);
  const bundle = await readFile('dev/node_modules/webtorrent/dist/webtorrent.min.js');
  const server = createServer(
    { key: await readFile(key), cert: await readFile(cert) },
    (req, res) => {
      res.setHeader('Content-Type', req.url === '/webtorrent.js' ? 'text/javascript' : 'text/html');
      res.end(
        req.url === '/webtorrent.js'
          ? bundle
          : appOrigin
            ? '<!doctype html>'
            : '<!doctype html><title>WebRTC interoperability fixture</title><script>Object.defineProperty(Object.getPrototypeOf(navigator.storage),"getDirectory",{value:undefined});</script><script type="module">import WebTorrent from "/webtorrent.js";window.WebTorrent=WebTorrent;</script>',
      );
    },
  );
  const sockets = new Set(),
    announces = [],
    deliveries = [],
    tlsErrors = [];
  server.on('tlsClientError', (error) => tlsErrors.push(error.message));
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const tracker = new Tracker({
    http: false,
    udp: false,
    ws: { noServer: true },
    stats: false,
    interval: 2000,
  });
  tracker.on('warning', () => {});
  tracker.on('error', () => {});
  // Restrict offer routing to exercise both DTLS roles without changing SDP.
  let offerer;
  const request = tracker._onWebSocketRequest.bind(tracker);
  tracker._onWebSocketRequest = (socket, options, data) => {
    if (offerer || ipv4Only || candidateAddress) {
      const message = JSON.parse(data.toString());
      const native = message.peer_id?.startsWith('-LT');
      if (offerer && message.offers && native !== (offerer === 'native')) {
        message.offers = [];
        message.numwant = 0;
        data = Buffer.from(JSON.stringify(message));
      }
      // A controlled IPv4-only exchange can reproduce peers sharing one IP
      // even on dual-stack hosts where ICE would otherwise choose IPv6.
      if (ipv4Only || candidateAddress) {
        for (const description of [
          ...(message.offers || []).map((o) => o.offer),
          message.offer,
          message.answer,
        ])
          if (description?.sdp) description.sdp = ipv4Candidates(description.sdp, candidateAddress);
        data = Buffer.from(JSON.stringify(message));
      }
    }
    return request(socket, options, data);
  };
  server.on('upgrade', (req, socket, head) =>
    tracker.ws.handleUpgrade(req, socket, head, (ws) => {
      let peer;
      const send = ws.send.bind(ws);
      ws.send = (data, ...args) => {
        try {
          const m = JSON.parse(data);
          deliveries.push({
            peer,
            hash: Buffer.from(m.info_hash || '', 'binary').toString('hex'),
            offer: !!m.offer,
            answer: !!m.answer,
            complete: m.complete,
            incomplete: m.incomplete,
          });
        } catch {}
        return send(data, ...args);
      };
      ws.once('close', () => deliveries.push({ peer, closed: true }));
      ws.on('message', (b) => {
        try {
          const m = JSON.parse(b);
          peer = Buffer.from(m.peer_id || '', 'binary').toString('hex');
          announces.push({
            action: m.action,
            event: m.event,
            hash: Buffer.from(m.info_hash || '', 'binary').toString('hex'),
            peer: Buffer.from(m.peer_id || '', 'binary').toString('hex'),
            offers: m.offers?.length,
            offer: !!m.offer,
            answer: !!m.answer,
            icePorts: [
              ...(m.offers || []).map((o) => o.offer?.sdp),
              m.offer?.sdp,
              m.answer?.sdp,
            ].flatMap((sdp) =>
              [...(sdp || '').matchAll(/^a=candidate:\S+ \d+ udp \d+ \S+ (\d+) /gim)].map((match) =>
                Number(match[1]),
              ),
            ),
          });
        } catch {}
      });
      tracker.ws.emit('connection', ws, req);
    }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const env = { ...process.env, SSL_CERT_FILE: ca };

  return {
    setOfferer: (value) => {
      if (!['native', 'browser'].includes(value)) throw Error('Invalid offerer');
      offerer = value;
    },
    url: `wss://127.0.0.1:${port}/announce`,
    page: `https://127.0.0.1:${port}`,
    ca,
    env,
    announces,
    deliveries,
    tracker,
    tlsErrors,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((r) => tracker.close(r));
      await new Promise((r) => server.close(r));
    },
  };
}
