import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transportNotices } from '../scripts/web-licenses.mjs';
import { verifyClient } from '../ci/client.mjs';
const files = Object.fromEntries(
  [
    'index.js',
    'index.d.ts',
    'window.js',
    'window.d.ts',
    'worker.js',
    'worker.d.ts',
    'protocol.wasm',
    'webtorrent.js',
    'dht-bridge.js',
    'dht-discovery.js',
    'dht-control.torrent',
    'dht-transport.js',
    'dht-access.js',
    'webtorrent-options.js',
    'wait.js',
    'port.js',
    'records.js',
    'sources.js',
    'publisher.js',
    'protocol.js',
    'protocol-loader.js',
    'replicas.js',
    'storage.js',
    'transport.js',
    'lifecycle.js',
    'LICENSE',
    'THIRD-PARTY-LICENSES.txt',
  ].map((name, i) => [name, String(i)]),
);
const source = {
    commit: 'a'.repeat(40),
    version: '0.0.10-alpha',
    source_sha256: 'b'.repeat(64),
    dirty: false,
  },
  manifest = { format: 1, license: 'MIT', ...source, sha256: files };
test('client consumers require the exact source, complete files and bytes', () => {
  assert(verifyClient(manifest, files, source));
  assert.throws(() => verifyClient({ ...manifest, license: 'GPL-3.0-only' }, files, source));
  for (const key of ['commit', 'version', 'source_sha256', 'dirty'])
    assert.throws(() => verifyClient({ ...manifest, [key]: 'wrong' }, files, source));
  for (const file of Object.keys(files)) {
    const missing = { ...files };
    delete missing[file];
    assert.throws(() => verifyClient(manifest, missing, source));
  }
  assert.throws(() => verifyClient(manifest, { ...files, 'extra.js': 'new' }, source));
  assert.throws(() => verifyClient(manifest, { ...files, 'protocol.wasm': 'bad' }, source));
  assert.throws(() => verifyClient({ ...manifest, format: 2 }, files, source));
});

test('transport notices preserve nested packages and legacy MIT metadata', async () => {
  const notices = await transportNotices({
    'dev/node_modules/streamx/index.js': {},
    'dev/node_modules/webtorrent/node_modules/streamx/index.js': {},
    'dev/node_modules/limiter/index.js': {},
    'dev/node_modules/uint8-util/dist/src/browser.js': {},
  });
  assert.equal(notices.length, 4);
  assert.notEqual(notices[0].split('\n')[0], notices[1].split('\n')[0]);
  assert.match(notices[2], /License: MIT[\s\S]*John Hurliman/);
  assert.match(notices[3], /Author: ThaUnknown[\s\S]*Permission is hereby granted/);
});
