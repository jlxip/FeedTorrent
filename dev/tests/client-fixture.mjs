import { createServer, request } from 'node:http';
import { createSocket } from 'node:dgram';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { localIceAddress } from './ice-address.mjs';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import bencode from 'bencode';
export const secret = createPrivateKey({
  key: Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.alloc(32, 61),
  ]),
  format: 'der',
  type: 'pkcs8',
});
export const identity = {
  key: createPublicKey(secret)
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('hex'),
  salt: '00ff037f',
};
export const now = 1700000000000;
export function signedRecord(hash, sequence, salt = identity.salt, extensions = {}) {
  const value = Buffer.from(bencode.encode({ ...extensions, ih: Buffer.from(hash, 'hex') })),
    s = Buffer.from(salt, 'hex');
  const payload = Buffer.concat([
    ...(s.length ? [Buffer.from('4:salt' + s.length + ':'), s] : []),
    Buffer.from('3:seqi' + sequence + 'e1:v'),
    value,
  ]);
  return {
    key: identity.key,
    salt,
    sequence: String(sequence),
    signature: sign(null, payload, secret).toString('hex'),
    value: value.toString('hex'),
    infoHash: hash,
  };
}
export async function clientServer(gateway) {
  const assets = resolve('dist/client'),
    fixtures = resolve('dev/fixtures'),
    puts = [],
    events = [],
    sockets = new Set();
  let uncertain = false;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/dht/') && gateway) {
        const chunks = [];
        for await (const b of req) chunks.push(b);
        const body = Buffer.concat(chunks);
        if (req.method === 'PUT') puts.push(JSON.parse(body));
        const upstream = await new Promise((yes, no) => {
          const q = request(
            new URL(req.url, gateway),
            {
              method: req.method,
              headers: {
                ...(req.headers.accept ? { accept: req.headers.accept } : {}),
                ...(req.headers['content-type']
                  ? { 'content-type': req.headers['content-type'] }
                  : {}),
              },
            },
            yes,
          );
          q.once('error', no);
          q.end(body);
        });
        const event = { method: req.method, status: upstream.statusCode, url: req.url, body: '' };
        events.push(event);
        upstream.on('data', (bytes) => {
          event.body += bytes.toString();
        });
        if (uncertain && req.method === 'PUT' && upstream.statusCode === 200) {
          uncertain = false;
          upstream.resume();
          res
            .writeHead(503, { 'Content-Type': 'application/json' })
            .end('{"error":"ACK lost after acceptance"}');
          return;
        }
        res.writeHead(upstream.statusCode, upstream.headers);
        upstream.pipe(res);
        return;
      }
      if (url.pathname === '/') {
        res
          .writeHead(200, { 'Content-Type': 'text/html' })
          .end(
            '<!doctype html><title>Independent SDK consumer</title><script type="module" src="/fixture/client-consumer.js"></script>',
          );
        return;
      }
      const isClient = url.pathname.startsWith('/client/'),
        base = isClient ? assets : fixtures,
        prefix = isClient ? '/client/' : '/fixture/';
      if (!url.pathname.startsWith(prefix)) {
        res.writeHead(404).end();
        return;
      }
      const file = resolve(base, decodeURIComponent(url.pathname.slice(prefix.length)));
      if (!file.startsWith(base + sep)) {
        res.writeHead(403).end();
        return;
      }
      const bytes = await readFile(file);
      res
        .writeHead(200, {
          'Content-Type':
            extname(file) === '.js'
              ? 'text/javascript'
              : extname(file) === '.wasm'
                ? 'application/wasm'
                : 'text/plain',
        })
        .end(bytes);
    } catch (error) {
      res.writeHead(500).end(String(error.stack || error));
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    puts,
    events,
    uncertain: () => {
      uncertain = true;
    },
    stop: () =>
      new Promise((r) => {
        server.close(r);
        for (const socket of sockets) socket.destroy();
      }),
  };
}
export async function stunServer() {
  const host = await localIceAddress();
  const socket = createSocket('udp4');
  let requests = 0;
  socket.on('message', (message, peer) => {
    if (message.length < 20 || message.readUInt16BE(0) !== 1) return;
    requests++;
    const reply = Buffer.alloc(32);
    reply.writeUInt16BE(0x0101, 0);
    reply.writeUInt16BE(12, 2);
    message.copy(reply, 4, 4, 20);
    reply.writeUInt16BE(0x0020, 20);
    reply.writeUInt16BE(8, 22);
    reply[25] = 1;
    reply.writeUInt16BE(peer.port ^ 0x2112, 26);
    const ip = peer.address.split('.').map(Number);
    for (let i = 0; i < 4; i++) reply[28 + i] = ip[i] ^ message[4 + i];
    socket.send(reply, peer.port, peer.address);
  });
  await new Promise((r) => socket.bind(0, host, r));
  return {
    url: 'stun:' + host + ':' + socket.address().port,
    address: host + ':' + socket.address().port,
    get requests() {
      return requests;
    },
    stop: () => new Promise((r) => socket.close(r)),
  };
}
