import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyPrebuilt, fileTree } from '../ci/prebuilt.mjs';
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
  },
  web: { 'index.html': '1', 'browser/entry.js': '2', 'browser/feedtorrent.wasm': '3' },
};
test('prebuilt consumers accept only the exact executable, source and complete Web distribution', () => {
  assert(verifyPrebuilt(structuredClone(expected), expected));
  for (const file of Object.keys(expected.client)) {
    const bad = structuredClone(expected);
    delete bad.client[file];
    assert.throws(() => verifyPrebuilt(bad, expected));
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
    await symlink('entry.js', join(root, 'browser/link.js'));
    await assert.rejects(fileTree(root), /symlink/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
