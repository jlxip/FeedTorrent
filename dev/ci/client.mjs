import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { workspaceVersion } from '../scripts/version.mjs';
import { fileTree } from './prebuilt.mjs';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export async function clientSources(root = process.cwd()) {
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const names = execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { cwd: root, encoding: 'utf8' },
    )
      .split('\0')
      .filter(Boolean)
      .sort(),
    sources = [];
  for (const name of names)
    try {
      sources.push([name, sha(await readFile(join(root, name)))]);
    } catch (e) {
      if (!['ENOENT', 'EISDIR'].includes(e.code)) throw e;
    }
  return {
    version: await workspaceVersion(root),
    commit: git(['rev-parse', 'HEAD']),
    dirty: !!git(['status', '--porcelain']),
    source_sha256: sha(JSON.stringify(sources)),
  };
}
export function verifyClient(manifest, files, expected) {
  assert.equal(manifest.format, 1, 'Unknown client manifest');
  for (const key of ['version', 'commit', 'dirty', 'source_sha256'])
    assert.equal(manifest[key], expected[key], 'Client source mismatch: ' + key);
  assert.equal(manifest.license, 'MIT', 'Wrong client license');
  const actual = { ...files };
  delete actual['client-build.json'];
  assert.deepEqual(manifest.sha256, actual, 'Client artifact bytes differ');
  for (const file of [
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
  ])
    assert(actual[file], 'Incomplete client artifact: ' + file);
  return true;
}
export async function verifyClientTree(root = process.cwd()) {
  const manifest = JSON.parse(await readFile(join(root, 'dist/client/client-build.json'), 'utf8')),
    expected = await clientSources(root);
  if (process.env.GITHUB_ACTIONS === 'true')
    assert(!expected.dirty, 'Client source tree must be clean');
  const files = await fileTree(join(root, 'dist/client'));
  verifyClient(manifest, files, expected);
  assert.equal(
    files.LICENSE,
    sha(await readFile(join(root, 'lib/client/LICENSE'))),
    'Wrong client license text',
  );
  return manifest;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  assert.equal(process.argv[2], 'verify');
  const result = await verifyClientTree();
  console.log('PASS client artifact ' + result.commit + ' ' + result.source_sha256);
}
