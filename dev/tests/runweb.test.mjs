import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, copyFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

async function start(script, args) {
  const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '',
    errors = '';
  child.stderr.on('data', (bytes) => (errors += bytes));
  const done = new Promise((resolve) =>
    child.once('exit', (code, signal) => resolve({ code, signal, errors })),
  );
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (bytes) => {
      output += bytes;
      const match = output.match(/FeedTorrent Web: (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) resolve(match[1]);
    });
    child.once('error', reject);
    child.once('exit', () => reject(Error(errors || 'Server exited before listening')));
  });
  ready.catch(() => {});
  return { child, done, ready };
}

test(
  'runweb serves the static app on loopback, preserves bytes and blocks access outside the output',
  { timeout: 15000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedtorrent-runweb-'));
    let running;
    try {
      const scripts = join(root, 'dev/scripts'),
        web = join(root, 'dist/browser');
      await mkdir(scripts, { recursive: true });
      await mkdir(web, { recursive: true });
      const script = join(scripts, 'runweb.mjs');
      await copyFile(resolve('dev/scripts/runweb.mjs'), script);
      const html = '<title>FeedTorrent</title>',
        wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
      await writeFile(join(web, 'index.html'), html);
      await writeFile(join(web, 'main.js'), 'export const ready=true;');
      await writeFile(join(web, 'app.wasm'), wasm);
      await writeFile(join(web, 'space name.txt'), 'spaces');
      await writeFile(join(root, 'secret.txt'), 'outside');
      await symlink(join(root, 'secret.txt'), join(web, 'escape.txt'));
      await symlink(root, join(web, 'escape-dir'));
      running = await start(script, ['--no-open', '--port', '0']);
      const url = await running.ready;
      const page = await fetch(url);
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-type'), /^text\/html/);
      assert.equal(await page.text(), html);
      assert.equal(page.headers.get('cache-control'), 'no-store');
      const js = await fetch(url + '/main.js');
      assert.match(js.headers.get('content-type'), /^text\/javascript/);
      assert.equal(await js.text(), 'export const ready=true;');
      const module = await fetch(url + '/app.wasm');
      assert.equal(module.headers.get('content-type'), 'application/wasm');
      assert.deepEqual(Buffer.from(await module.arrayBuffer()), wasm);
      const head = await fetch(url + '/app.wasm', { method: 'HEAD' });
      assert.equal(head.headers.get('content-length'), String(wasm.length));
      assert.equal((await head.arrayBuffer()).byteLength, 0);
      assert.equal(await (await fetch(url + '/space%20name.txt')).text(), 'spaces');
      assert.equal((await fetch(url + '/missing')).status, 404);
      assert.equal((await fetch(url + '/escape.txt')).status, 403);
      assert.equal((await fetch(url + '/escape-dir/secret.txt')).status, 403);
      assert.equal((await fetch(url + '/%2f..%2f..%2fsecret.txt')).status, 403);
      assert.equal((await fetch(url + '/%FF')).status, 400);
      assert.equal((await fetch(url, { method: 'POST', body: 'ignored' })).status, 405);
      const occupied = await start(script, ['--no-open', '--port', new URL(url).port]);
      assert.equal((await occupied.done).code, 1);
      assert.match((await occupied.done).errors, /Port already in use/);
      occupied.ready.catch(() => {});
      running.child.kill('SIGINT');
      assert.equal((await running.done).code, 0);
      await assert.rejects(fetch(url));
      running = null;
      const invalid = await start(script, ['--no-open', '--port', '65536']);
      invalid.ready.catch(() => {});
      assert.equal((await invalid.done).code, 1);
      assert.match((await invalid.done).errors, /--port/);
    } finally {
      if (running) {
        running.child.kill('SIGTERM');
        await running.done;
      }
      await rm(root, { recursive: true, force: true });
    }
  },
);
