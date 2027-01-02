import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, mkdir, writeFile, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { workspaceVersion } from '../scripts/version.mjs';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export async function fileTree(root, prefix = '') {
  const result = {};
  for (const entry of (await readdir(join(root, prefix), { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const name = prefix ? prefix + '/' + entry.name : entry.name;
    assert(!entry.isSymbolicLink(), 'Unexpected symlink in prebuilt Web');
    if (entry.isDirectory()) Object.assign(result, await fileTree(root, name));
    else {
      assert(entry.isFile(), 'Unexpected Web entry');
      result[name] = sha(await readFile(join(root, name)));
    }
  }
  return result;
}
export function verifyPrebuilt(manifest, expected) {
  assert.equal(manifest.format, 2, 'Unknown prebuilt manifest');
  for (const name of ['commit', 'version', 'source_sha256', 'binary_sha256', 'target'])
    assert.equal(manifest[name], expected[name], 'Prebuilt mismatch: ' + name);
  assert.deepEqual(manifest.web, expected.web, 'Prebuilt Web files differ');
  assert.deepEqual(manifest.client, expected.client, 'Prebuilt client files differ');
  for (const file of [
    'index.js',
    'worker.js',
    'protocol.wasm',
    'webtorrent.js',
    'index.d.ts',
    'dht-control.torrent',
    'dht-transport.js',
  ])
    assert(manifest.client?.[file], 'Incomplete prebuilt client');
  assert(
    manifest.web['index.html'] &&
      manifest.web['browser/entry.js'] &&
      manifest.web['browser/feedtorrent.wasm'],
    'Incomplete prebuilt Web',
  );
  assert.equal(
    manifest.web['browser/dht-control.torrent'],
    manifest.client['dht-control.torrent'],
    'DHT control swarm differs between Web and client',
  );
  assert.equal(manifest.dirty, expected.dirty, 'Prebuilt source status differs');
  return true;
}
export function nativePlatform(platform = process.platform, arch = process.arch) {
  const targets = {
    darwin: 'macos-arm64',
    linux: 'linux-amd64',
    openbsd: 'openbsd-8.0-amd64',
    win32: 'windows-amd64',
  };
  assert(Object.hasOwn(targets, platform), 'Unsupported package platform');
  assert.equal(arch, platform === 'darwin' ? 'arm64' : 'x64', 'Unsupported package architecture');
  return {
    target: targets[platform],
    executable: platform === 'win32' ? 'feedtorrent.exe' : 'feedtorrent',
  };
}
export async function sourceHash(root) {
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
      // Git lists the submodule directory. Node on Windows can report EPERM for it.
      if (e.code === 'EPERM' && (await stat(join(root, name))).isDirectory()) continue;
      if (!['ENOENT', 'EISDIR'].includes(e.code)) throw e;
    }
  return sha(JSON.stringify(sources));
}
export async function describe(root = process.cwd()) {
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const { executable, target } = nativePlatform();
  return {
    format: 2,
    commit: git(['rev-parse', 'HEAD']),
    version: 'v' + (await workspaceVersion(root)),
    source_sha256: await sourceHash(root),
    binary_sha256: sha(await readFile(join(root, 'target/release', executable))),
    target,
    dirty: !!git(['status', '--porcelain']),
    web: await fileTree(join(root, 'dist/browser')),
    client: await fileTree(join(root, 'dist/client')),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mode = process.argv[2];
  assert(['create', 'verify'].includes(mode), 'Expected create or verify');
  const current = await describe();
  if (process.env.GITHUB_ACTIONS === 'true')
    assert(!current.dirty, 'Prebuilt inputs must be clean');
  const path = '.runtime/ci/prebuilt.json';
  if (mode === 'create') {
    await mkdir('.runtime/ci', { recursive: true });
    await writeFile(path, JSON.stringify(current, null, 2) + '\n');
  } else verifyPrebuilt(JSON.parse(await readFile(path, 'utf8')), current);
  console.log(`${mode} prebuilt ${current.commit} ${current.binary_sha256}`);
}
