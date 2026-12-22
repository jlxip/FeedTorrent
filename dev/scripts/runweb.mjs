import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};
async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      'no-open': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log('make runweb [ARGS="--port 8080 --no-open"]');
    return;
  }
  const port = Number(values.port ?? 8080);
  if (!/^\d+$/.test(values.port ?? '8080') || !Number.isInteger(port) || port < 0 || port > 65535)
    throw Error('Use --port with a number from 0 to 65535');
  const root = await realpath(fileURLToPath(new URL('../../dist/browser/', import.meta.url)));
  await stat(resolve(root, 'index.html'));
  const inside = (path) => path === root || path.startsWith(root + sep);
  const server = createServer(async (req, res) => {
    const fail = (status, message) => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : message + '\n');
    };
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.setHeader('Allow', 'GET, HEAD');
      req.resume();
      fail(405, 'Method not allowed');
      return;
    }
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
      let file = resolve(root, '.' + path);
      if (!inside(file)) {
        fail(403, 'Forbidden');
        return;
      }
      file = await realpath(file);
      if (!inside(file)) {
        fail(403, 'Forbidden');
        return;
      }
      let info = await stat(file);
      if (info.isDirectory()) {
        file = await realpath(resolve(file, 'index.html'));
        if (!inside(file)) {
          fail(403, 'Forbidden');
          return;
        }
        info = await stat(file);
      }
      if (!info.isFile()) {
        fail(404, 'Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': types[extname(file)] || 'application/octet-stream',
        'Content-Length': info.size,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = createReadStream(file);
      stream.on('error', () => res.destroy());
      res.once('close', () => stream.destroy());
      stream.pipe(res);
    } catch (error) {
      fail(
        ['ENOENT', 'ENOTDIR'].includes(error.code)
          ? 404
          : error instanceof URIError || error.code === 'ERR_INVALID_ARG_VALUE'
            ? 400
            : 500,
        'File unavailable',
      );
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  console.log('FeedTorrent Web: ' + url);
  console.log('Press Ctrl+C to stop.');
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, () => {
      server.close();
      server.closeAllConnections();
    });
  if (!values['no-open']) {
    const opener = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], {
      stdio: 'ignore',
      detached: true,
    });
    opener.on('error', () => console.error('Open ' + url + ' in your browser.'));
    opener.unref();
  }
}
main().catch((error) => {
  console.error(
    error.code === 'EADDRINUSE'
      ? 'Port already in use. Choose another with ARGS="--port 8081".'
      : error.message,
  );
  process.exitCode = 1;
});
