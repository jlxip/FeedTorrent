// Package only audited executables. No compiler or source tree is needed to run them.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtemp,
  mkdir,
  copyFile,
  cp,
  readFile,
  writeFile,
  rm,
  chmod,
  readdir,
  realpath,
  stat,
} from 'node:fs/promises';
import { release as osRelease, tmpdir } from 'node:os';
import { join, resolve, basename, dirname, toNamespacedPath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { workspaceVersion } from '../scripts/version.mjs';
import { nativePlatform, sourceHash } from './prebuilt.mjs';

const windows = process.platform === 'win32';
// Reject third-party and redistributable DLLs even if the build machine has them installed.
const systemDlls = new Set(
  [
    'advapi32 bcrypt bcryptprimitives cfgmgr32 combase comctl32 comdlg32 crypt32 cryptbase dbghelp',
    'dnsapi gdi32 iphlpapi kernel32 kernelbase mswsock ncrypt netapi32 ntdll ole32 oleaut32',
    'powrprof psapi rpcrt4 secur32 setupapi shell32 shcore shlwapi user32 userenv',
    'version winmm ws2_32',
  ]
    .join(' ')
    .split(' ')
    .map((name) => name + '.dll'),
);

const command = (name, args = [], options = {}) =>
  execFileSync(name, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim();
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function auditMacTarget(commands) {
  // A build command also lists linker tool versions; those are not OS versions.
  const minimums = [
    ...commands.matchAll(/cmd LC_BUILD_VERSION[\s\S]*?\n\s+minos (\d+\.\d+(?:\.\d+)?)/g),
    ...commands.matchAll(/cmd LC_VERSION_MIN_MACOSX[\s\S]*?\n\s+version (\d+\.\d+(?:\.\d+)?)/g),
  ].map((m) => m[1]);
  assert(
    minimums.length &&
      minimums.every((v) => {
        const [major, ...rest] = v.split('.').map(Number);
        return major < 15 || (major === 15 && rest.every((n) => n === 0));
      }),
    'Executable requires macOS newer than 15; rebuild with MACOSX_DEPLOYMENT_TARGET=15.0',
  );
}
export function auditDependencies(platform, output) {
  assert(!/not found/.test(output), 'Unresolved runtime library');
  const dependencies = [];
  for (const line of output.split('\n')) {
    let path;
    if (platform === 'darwin') {
      if (!/^\s/.test(line)) continue;
      path = line.trim().split(/\s/)[0];
      assert(
        path.startsWith('/usr/lib/') || path.startsWith('/System/Library/Frameworks/'),
        `External macOS library: ${path}`,
      );
    } else if (platform === 'linux') {
      if (/linux-vdso/.test(line)) continue;
      path = line.includes('=>')
        ? line.split('=>')[1].trim().split(/\s/)[0]
        : line.trim().split(/\s/)[0];
      assert(/^\/(?:usr\/)?lib(?:64)?\//.test(path), `External Linux library: ${path}`);
      assert(
        /^(?:lib(?:c|m|pthread|dl|rt|stdc\+\+|gcc_s|atomic)\.so(?:\.|$)|ld-linux[^/]*\.so)/.test(
          basename(path),
        ),
        `Unexpected Linux library: ${path}`,
      );
    } else if (platform === 'win32') {
      if (!/\.dll$/i.test(line.trim())) continue;
      path = line.trim().toLowerCase();
      assert(
        systemDlls.has(path) || /^api-ms-win-core-[a-z0-9-]+\.dll$/.test(path),
        'Unexpected Windows library: ' + path,
      );
    } else if (platform === 'openbsd') {
      const fields = line.trim().split(/\s+/);
      if (!['rlib', 'ld.so'].includes(fields[2])) continue;
      path = fields.at(-1);
      assert(
        /^\/usr\/lib\/lib(?:c\+\+|c\+\+abi|pthread|c|m)\.so\./.test(path) ||
          path === '/usr/libexec/ld.so',
        `External OpenBSD library: ${path}`,
      );
    } else throw Error(`Unsupported platform: ${platform}`);
    dependencies.push(path);
  }
  assert(dependencies.length, 'No runtime dependencies inspected');
  return platform === 'win32' ? [...new Set(dependencies)] : dependencies;
}

export async function verifyVersion(binary, version, tag = null) {
  const expected = `v${version}`;
  if (tag !== null) assert.equal(tag, expected, 'Release tag differs from workspace version');
  const root = await mkdtemp(join(tmpdir(), 'feedtorrent-version-'));
  try {
    const output = execFileSync(binary, ['--version'], {
      cwd: root,
      encoding: 'utf8',
      env: windows ? { SystemRoot: process.env.SystemRoot, PATH: '' } : { PATH: '', HOME: root },
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(output, `feedtorrent ${expected}\n`, 'Executable differs from workspace version');
    assert.deepEqual(await readdir(root), [], '--version created application data');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  return expected;
}

export async function smoke(binary, version) {
  const reported = await verifyVersion(binary, version);
  const root = await mkdtemp(join(tmpdir(), 'feedtorrent-smoke-'));
  let child, exit;
  try {
    // Windows TEMP can use an 8.3 alias for the profile directory.
    const base = windows ? await realpath(dirname(binary)) : root;
    if (windows) {
      for (const name of ['user', 'torrents'])
        await assert.rejects(stat(join(base, name)), { code: 'ENOENT' });
    }
    await mkdir(join(root, 'home'));
    child = spawn(binary, ['--no-open', '--isolated', '--peer-port', '0', '--http-port', '0'], {
      cwd: root,
      env: windows
        ? { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root, PATH: '' }
        : { ...process.env, HOME: join(root, 'home'), PATH: '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout.on('data', (b) => {
      logs += b;
    });
    child.stderr.on('data', (b) => {
      logs += b;
    });
    exit = once(child, 'exit');
    const deadline = Date.now() + 30000;
    let url;
    while (!(url = logs.match(/FeedTorrent (http:\/\/127\.0\.0\.1:\d+)/)?.[1])) {
      assert(child.exitCode === null, `Packaged executable failed: ${logs}`);
      assert(Date.now() < deadline, `Packaged executable startup timed out: ${logs}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    const response = await fetch(url + '/', { headers: { Connection: 'close' } });
    assert.equal(response.status, 200);
    const html = await response.text(),
      cookie = response.headers.get('set-cookie')?.split(';')[0];
    assert(cookie, 'Missing application session');
    const assets = [...html.matchAll(/(?:src|href)="([^"#]+)"/g)]
      .map((m) => new URL(m[1], url + '/'))
      .filter((asset) => /\.(?:css|js)$/.test(asset.pathname));
    assert(assets.length, 'No embedded assets found');
    // Drain every body; abandoned fetch streams can keep Axum's graceful
    // shutdown waiting on an unfinished response, notably with BSD buffers.
    for (const asset of assets) {
      assert.equal(asset.origin, url, 'External interface asset');
      const resource = await fetch(asset, { headers: { Connection: 'close' } });
      assert.equal(resource.status, 200, String(asset));
      assert(
        resource.headers
          .get('content-type')
          ?.startsWith(asset.pathname.endsWith('.css') ? 'text/css' : 'text/javascript'),
      );
      assert((await resource.arrayBuffer()).byteLength > 0, 'Empty embedded asset');
    }
    const snapshot = await fetch(url + '/api/snapshot', {
      headers: { Cookie: cookie, Origin: url, Connection: 'close' },
    });
    assert.equal(snapshot.status, 200);
    assert.equal(typeof (await snapshot.json()), 'object');
    // Match the service/native-suite shutdown in non-interactive CI sessions.
    if (windows) {
      const { stopWindows } = await import('../tests/windows-stop.mjs');
      await stopWindows(child.pid);
    } else child.kill('SIGTERM');
    const [code] = await Promise.race([
      exit,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(Error('Packaged executable did not stop')), 15000);
        timer.unref();
      }),
    ]);
    assert.equal(code, 0, 'Packaged executable shutdown failed');
    const profile = join(base, 'user');
    const torrents = join(base, 'torrents');
    const registry = JSON.parse(await readFile(join(profile, 'transfers.json'), 'utf8'));
    assert.equal(JSON.parse(await readFile(join(profile, 'format.json'), 'utf8')).version, 1);
    if (windows) {
      const canonical = (path) => toNamespacedPath(path).toLowerCase();
      assert.equal(canonical(registry.settings.download_dir), canonical(torrents));
      assert.equal(canonical(registry.layout.current), canonical(torrents));
      for (const name of ['user', 'torrents'])
        await assert.rejects(stat(join(root, name)), { code: 'ENOENT' });
    } else assert.equal(registry.settings.download_dir, 'torrents');
    assert((await stat(torrents)).isDirectory());
    for (const old of ['downloads', 'published'])
      await assert.rejects(stat(join(profile, old)), { code: 'ENOENT' });
    assert.deepEqual(await readdir(join(root, 'home')), [], 'Packaged executable wrote under HOME');
    return { version: reported, http: 200, api: 200, assets: assets.length, shutdown: code };
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exit.catch(() => {});
    }
    await rm(root, { recursive: true, force: true });
  }
}

export async function packageRelease() {
  const platform = process.platform;
  const { executable, target } = nativePlatform();
  const release = windows ? osRelease() : command('uname', ['-r']);
  if (platform === 'openbsd') assert.equal(release, '8.0');
  const root = resolve('.'),
    output = resolve('dist');
  await mkdir(output, { recursive: true });
  const revision = command('git', ['rev-parse', 'HEAD']);
  const tag = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : null;
  const declared = await workspaceVersion(root);
  const version = tag || revision.slice(0, 12);
  assert(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(version));
  const name = `feedtorrent-${version}-${target}`,
    binary = resolve('target/release', executable);
  const reported = await verifyVersion(binary, declared, tag);
  const linkage = windows
    ? command('dumpbin', ['/nologo', '/dependents', binary])
    : command(
        platform === 'darwin' ? 'otool' : 'ldd',
        platform === 'darwin' ? ['-L', binary] : [binary],
      );
  const dependencies = auditDependencies(platform, linkage);
  if (platform === 'darwin') {
    auditMacTarget(command('otool', ['-l', binary]));
  }
  const cache = await readFile('.tools/libtorrent-build/CMakeCache.txt', 'utf8');
  const include = cache.match(/^OPENSSL_INCLUDE_DIR:[^=]+=(.+)$/m)?.[1];
  assert(include, 'Missing native TLS headers');
  const tlsHeaders = await readFile(join(include, 'openssl/opensslv.h'), 'utf8');
  const native = {
    libtorrent: cache.match(/^CMAKE_PROJECT_VERSION:STATIC=(.+)$/m)?.[1],
    libtorrent_commit: command('git', [
      '-C',
      'lib/backends/libtorrent/vendor/libtorrent',
      'rev-parse',
      'HEAD',
    ]),
    tls: tlsHeaders.match(
      /^#\s*define\s+(?:LIBRESSL_VERSION_TEXT|OPENSSL_VERSION_TEXT)\s+"([^"]+)"/m,
    )?.[1],
  };
  assert.equal(native.libtorrent, '2.1.3', 'Unexpected libtorrent version');
  assert(/^webtorrent:BOOL=ON$/m.test(cache), 'Native package lacks WebRTC support');
  native.webtorrent = true;
  native.libdatachannel_commit = command('git', [
    '-C',
    'lib/backends/libtorrent/vendor/libtorrent/deps/libdatachannel',
    'rev-parse',
    'HEAD',
  ]);
  const boost = cache.match(/^Boost_INCLUDE_DIR:[^=]+=(.+)$/m)?.[1];
  if (boost)
    native.boost = (await readFile(join(boost, 'boost/version.hpp'), 'utf8')).match(
      /^#define BOOST_LIB_VERSION "([^"]+)"/m,
    )?.[1];
  const temp = await mkdtemp(join(output, '.package-'));
  try {
    const stage = join(temp, name);
    await mkdir(stage);
    await copyFile(binary, join(stage, executable));
    if (!windows) await chmod(join(stage, executable), 0o755);
    await cp('target/release/licenses', join(stage, 'licenses'), { recursive: true });
    await copyFile('target/release/THIRD_PARTY.json', join(stage, 'THIRD_PARTY.json'));
    const info = {
      version: reported,
      license: 'GPL-3.0-only',
      commit: revision,
      tag,
      dirty: !!command('git', ['status', '--porcelain']),
      target,
      host_release: release,
      compatibility:
        platform === 'darwin'
          ? 'macOS >=15'
          : platform === 'linux'
            ? 'Ubuntu 24.04 x86_64'
            : windows
              ? 'Windows 11 x64'
              : 'OpenBSD 8.0 amd64',
      source_sha256: await sourceHash(root),
      binary_sha256: sha(await readFile(binary)),
      tools: {
        rustc: command('rustc', ['--version']),
        cargo: command('cargo', ['--version']),
        node: process.version,
        cxx: windows
          ? command('powershell.exe', [
              '-NoProfile',
              '-Command',
              '(Get-Item (Get-Command cl.exe).Source).VersionInfo.FileVersion',
            ])
          : command('c++', ['--version']).split('\n')[0],
        cmake: command('cmake', ['--version']).split('\n')[0],
      },
      native,
      dependencies,
      linkage,
    };
    await writeFile(join(stage, 'BUILD-INFO.json'), JSON.stringify(info, null, 2) + '\n');
    const archive = join(output, name + (windows ? '.zip' : '.tar.gz'));
    if (windows) command('python', ['dev/ci/promote.py', 'pack-windows', stage, archive]);
    else
      command('tar', ['-czf', archive, '-C', temp, name], {
        env: { ...process.env, COPYFILE_DISABLE: '1' },
      });
    // Exercise the actual extracted payload, outside both the source and build trees.
    const extracted = await mkdtemp(join(tmpdir(), 'feedtorrent-package-'));
    try {
      if (windows) command('python', ['-m', 'zipfile', '-e', archive, extracted]);
      else command('tar', ['-xzf', archive, '-C', extracted]);
      const packaged = join(extracted, name, executable);
      assert.equal(
        sha(await readFile(packaged)),
        info.binary_sha256,
        'Packaged executable changed',
      );
      console.log(
        JSON.stringify(
          {
            package: basename(archive),
            smoke: await smoke(packaged, declared),
            dependencies,
          },
          null,
          2,
        ),
      );
    } finally {
      await rm(extracted, { recursive: true, force: true });
    }
    await writeFile(archive + '.sha256', `${sha(await readFile(archive))}  ${basename(archive)}\n`);
    return archive;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await packageRelease();
