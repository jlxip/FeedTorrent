import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, mkdir, cp, rm, writeFile, appendFile, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { constants } from 'node:fs';
import { pathToFileURL } from 'node:url';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const profiles = [
  'debug',
  'release',
  'wasm32-unknown-unknown/debug',
  'wasm32-unknown-unknown/release',
];
export const dependencyFile = (name) => /\.(?:rlib|rmeta|so|dylib|d)$/.test(name);
export function cacheIdentity(inputs) {
  return 'rust-deps-v1-' + sha(JSON.stringify(inputs));
}
const command = (name, args, options = {}) =>
  execFileSync(name, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim();
export async function identity() {
  const target = process.env.NATIVE_CACHE_TARGET,
    role = process.env.RUST_CACHE_ROLE;
  assert(['macos-arm64', 'linux-amd64'].includes(target), 'Invalid Rust cache target');
  assert(['build', 'native', 'ui-build'].includes(role), 'Invalid Rust cache role');
  const native = command(process.execPath, ['dev/ci/native-cache-key.mjs'], {
    env: { ...process.env, GITHUB_OUTPUT: '' },
  });
  const metadata = JSON.parse(
    command('cargo', ['metadata', '--locked', '--offline', '--format-version', '1', '--no-deps']),
  );
  const packages = metadata.packages.filter((p) => metadata.workspace_members.includes(p.id));
  const manifests = [];
  for (const name of [
    ...new Set([
      'Cargo.toml',
      'Cargo.lock',
      'rust-toolchain.toml',
      ...packages.map((p) => p.manifest_path),
    ]),
  ].sort())
    manifests.push([name, sha(await readFile(name))]);
  const config = [];
  for (const path of ['.cargo/config', '.cargo/config.toml'])
    try {
      config.push([path, sha(await readFile(path))]);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  const recipes = await Promise.all(
    [
      'Makefile',
      '.github/workflows/build.yml',
      'dev/ci/run.sh',
      'dev/scripts/unit.mjs',
      'dev/scripts/clippy.sh',
      'dev/scripts/browser.mjs',
    ].map(async (name) => [name, sha(await readFile(name))]),
  );
  const host = {
    platform: process.platform,
    arch: process.arch,
    os:
      process.platform === 'darwin'
        ? command('sw_vers', ['-productVersion'])
        : sha(await readFile('/etc/os-release')),
  };
  const inputs = {
    host,
    recipes,
    policy: sha(await readFile(new URL(import.meta.url))),
    target,
    role,
    native,
    cwd: process.cwd(),
    rustc: command('rustc', ['-vV']),
    cargo: command('cargo', ['--version']),
    manifests,
    config,
    environment: Object.fromEntries(
      [
        'RUSTC',
        'RUSTC_WRAPPER',
        'RUSTC_WORKSPACE_WRAPPER',
        'RUSTFLAGS',
        'CARGO_ENCODED_RUSTFLAGS',
        'RUSTDOCFLAGS',
        'CARGO_BUILD_TARGET',
        'CC',
        'CXX',
        'CFLAGS',
        'CXXFLAGS',
        'LDFLAGS',
        'MACOSX_DEPLOYMENT_TARGET',
        ...Object.keys(process.env).filter((n) => n.startsWith('CARGO_PROFILE_')),
      ]
        .sort()
        .map((n) => [
          n,
          process.env[n] ||
            (n === 'MACOSX_DEPLOYMENT_TARGET' && process.platform === 'darwin' ? '15.0' : ''),
        ]),
    ),
  };
  const prefix = cacheIdentity(inputs);
  return { prefix, key: prefix, packages: packages.map((p) => p.name) };
}
export async function snapshot({
  target,
  cache,
  packages,
  clean = (args) => command('cargo', args),
}) {
  await rm(cache, { recursive: true, force: true });
  await mkdir(join(cache, 'target'), { recursive: true });
  for (const profile of profiles) {
    const src = join(target, profile),
      dest = join(cache, 'target', profile);
    for (const name of ['.fingerprint', 'build', 'deps']) {
      let entries;
      try {
        entries = await readdir(join(src, name), { withFileTypes: true });
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      for (const entry of entries) {
        if (name === 'deps' && (!entry.isFile() || !dependencyFile(entry.name))) continue;
        assert(!entry.isSymbolicLink(), 'Unexpected Rust cache symlink');
        await mkdir(join(dest, name), { recursive: true });
        await cp(join(src, name, entry.name), join(dest, name, entry.name), {
          recursive: true,
          preserveTimestamps: true,
          mode: constants.COPYFILE_FICLONE,
        });
      }
    }
  }
  // Workspace build scripts and fingerprints are never reusable application inputs.
  const args = [
    'clean',
    '--locked',
    '--offline',
    '--target-dir',
    join(cache, 'target'),
    ...packages.flatMap((p) => ['-p', p]),
  ];
  await clean(args);
  await clean([...args, '--target', 'wasm32-unknown-unknown']);
  await rm(join(cache, 'target', '.rustc_info.json'), { force: true });
}
export async function restore({ cache, target, prefix }) {
  let saved;
  try {
    saved = JSON.parse(await readFile(join(cache, 'cache.json'), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
  assert.equal(saved.format, 1, 'Unknown Rust dependency cache');
  assert.equal(saved.prefix, prefix, 'Incompatible Rust cache');
  for (const entry of await readdir(join(cache, 'target'), { withFileTypes: true })) {
    assert(entry.isDirectory() && !entry.isSymbolicLink(), 'Unexpected Rust target entry');
    await cp(join(cache, 'target', entry.name), join(target, entry.name), {
      recursive: true,
      preserveTimestamps: true,
      mode: constants.COPYFILE_FICLONE,
    });
  }
  return true;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mode = process.argv[2];
  assert(['key', 'restore', 'snapshot'].includes(mode), 'Expected key, restore or snapshot');
  const current = await identity(),
    cache = resolve('.tools/rust-cache');
  if (mode === 'key') {
    if (process.env.GITHUB_OUTPUT)
      await appendFile(process.env.GITHUB_OUTPUT, `key=${current.key}\n`);
    console.log(JSON.stringify(current));
  }
  if (mode === 'restore')
    console.log(
      JSON.stringify({
        restored: await restore({ cache, target: resolve('target'), prefix: current.prefix }),
      }),
    );
  if (mode === 'snapshot') {
    const start = performance.now();
    await snapshot({ target: resolve('target'), cache, packages: current.packages });
    await writeFile(
      join(cache, 'cache.json'),
      JSON.stringify({
        format: 1,
        prefix: current.prefix,
        commit: command('git', ['rev-parse', 'HEAD']),
      }) + '\n',
    );
    console.log(JSON.stringify({ cache, seconds: (performance.now() - start) / 1000 }));
  }
}
