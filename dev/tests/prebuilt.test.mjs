import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyPrebuilt, fileTree, nativePlatform } from '../ci/prebuilt.mjs';
test('Windows consumers select the exact x64 executable and target', () => {
  assert.deepEqual(nativePlatform('win32', 'x64'), {
    executable: 'feedtorrent.exe',
    target: 'windows-amd64',
  });
  assert.throws(() => nativePlatform('win32', 'arm64'));
  assert.throws(() => nativePlatform('win32', 'ia32'));
  assert.throws(() => nativePlatform('unknown', 'x64'));
});
const expected = {
  format: 2,
  commit: 'a'.repeat(40),
  version: 'v0.0.10-alpha',
  source_sha256: 'b'.repeat(64),
  binary_sha256: 'c'.repeat(64),
  target: 'macos-arm64',
  dirty: false,
  client: {
    'index.js': '1',
    'worker.js': '2',
    'protocol.wasm': '3',
    'webtorrent.js': '4',
    'index.d.ts': '5',
    'dht-control.torrent': '6',
    'dht-transport.js': '7',
  },
  web: {
    'index.html': '1',
    'browser/entry.js': '2',
    'browser/feedtorrent.wasm': '3',
    'browser/dht-control.torrent': '6',
  },
};
test('prebuilt consumers accept only the exact executable, source and complete Web distribution', () => {
  assert(verifyPrebuilt(structuredClone(expected), expected));
  for (const file of Object.keys(expected.client)) {
    const bad = structuredClone(expected);
    delete bad.client[file];
    assert.throws(() => verifyPrebuilt(bad, expected));
    assert.throws(() => verifyPrebuilt(bad, bad), /Incomplete prebuilt client/);
  }
  for (const name of [
    'commit',
    'version',
    'source_sha256',
    'binary_sha256',
    'target',
    'format',
    'dirty',
  ])
    assert.throws(() => verifyPrebuilt({ ...expected, [name]: 'wrong' }, expected));
  for (const change of [
    (web) => delete web['browser/feedtorrent.wasm'],
    (web) => (web['extra.js'] = '4'),
    (web) => (web['browser/entry.js'] = 'bad'),
  ]) {
    const other = structuredClone(expected);
    change(other.web);
    assert.throws(() => verifyPrebuilt(other, expected));
  }
});
test('the client and browser must ship identical DHT control metainfo', () => {
  const other = structuredClone(expected);
  other.web['browser/dht-control.torrent'] = 'another swarm';
  assert.throws(() => verifyPrebuilt(other, other), /DHT control/);
  delete other.web['browser/dht-control.torrent'];
  assert.throws(() => verifyPrebuilt(other, other), /DHT control/);
});
test('Web manifests include nested files and detect bytes, missing files, additions and symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'feedtorrent-prebuilt-'));
  try {
    await mkdir(join(root, 'browser'));
    await writeFile(join(root, 'index.html'), 'html');
    await writeFile(join(root, 'browser/entry.js'), 'one');
    const first = await fileTree(root);
    assert.equal(Object.keys(first).length, 2);
    await writeFile(join(root, 'browser/entry.js'), 'two');
    assert.notDeepEqual(await fileTree(root), first);
    if (process.platform === 'win32')
      await symlink(join(root, 'browser'), join(root, 'link'), 'junction');
    else await symlink('entry.js', join(root, 'browser/link.js'));
    await assert.rejects(fileTree(root), /symlink/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
