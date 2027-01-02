import { once } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { temporary } from './helpers.mjs';

export const storageWorkerURL = /\/browser\/worker\.js(?:\?v=[0-9a-f]{64})?$/;
export const storageWasmURL = /\/browser\/feedtorrent\.wasm(?:\?v=[0-9a-f]{64})?$/;

const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.css': 'text/css',
};

const bridges = await readFile(new URL('../fixtures/web-bridges.js', import.meta.url));
export async function testAsset(file) {
  const bytes = await readFile(file);
  return /\/browser\/(runtime|network)\.js$/.test(file)
    ? Buffer.concat([bytes, Buffer.from('\n'), bridges])
    : bytes;
}

// Each test gets a separate origin and profile directory.
export async function browserSite({ prefix = '/', respond, mockBridges = false } = {}) {
  const root = await temporary();
  const assets = resolve('dist/browser');
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      respond?.(path, res, req);
      // A test can leave the response open to exercise cancellation.
      if (res.headersSent) return;
      if (!path.startsWith(prefix)) throw Error('Invalid prefix');
      const file = resolve(assets, './' + (path.slice(prefix.length) || 'index.html'));
      if (!file.startsWith(assets + sep)) throw Error('Invalid path');
      res.setHeader('Content-Type', types[extname(file)] || 'application/octet-stream');
      res.end(await (mockBridges ? testAsset(file) : readFile(file)));
    } catch {
      res.writeHead(404);
      res.end();
    }
  });

  async function close(context) {
    try {
      await context?.close();
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
      await rm(root, { recursive: true, force: true });
    }
  }

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  } catch (error) {
    await close();
    throw error;
  }
  const base = 'http://127.0.0.1:' + server.address().port;
  function localOnly(context) {
    return context.route('**/*', (route) => {
      const url = route.request().url();
      return url.startsWith(base + '/') || url.startsWith('blob:')
        ? route.continue()
        : route.abort();
    });
  }
  return { base, root, localOnly, close };
}
