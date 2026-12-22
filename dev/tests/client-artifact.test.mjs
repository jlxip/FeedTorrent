import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  manifest = { format: 1, ...source, sha256: files };
test('client consumers require the exact source, complete files and bytes', () => {
  assert(verifyClient(manifest, files, source));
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
