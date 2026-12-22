import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cacheIdentity, dependencyFile, snapshot, restore } from '../ci/rust-cache.mjs';
test('cache identities separate toolchain, SDK, platform, profiles/flags, manifests, paths, recipes and roles', () => {
  const inputs = {
    target: 'macos-arm64',
    role: 'build',
    host: 'runtime1',
    native: 'sdk1',
    cwd: '/checkout',
    rustc: '1',
    cargo: '1',
    manifests: [['Cargo.lock', 'one']],
    recipes: [['Makefile', 'one']],
    config: [],
    environment: { RUSTFLAGS: '' },
  };
  const key = cacheIdentity(inputs);
  for (const name of Object.keys(inputs))
    assert.notEqual(cacheIdentity({ ...inputs, [name]: 'different' }), key);
  for (const name of ['libdep-a.rlib', 'libdep-a.rmeta', 'libmacro.dylib', 'dep.d', 'libmacro.so'])
    assert(dependencyFile(name));
  for (const name of ['feedtorrent', 'native-test-123', 'incremental', 'foo.exe', 'libdep.a'])
    assert(!dependencyFile(name));
});
test('snapshots exclude executable and incremental outputs and clean workspace artifacts in the copy only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'feedtorrent-rust-cache-')),
    target = join(root, 'target'),
    cache = join(root, 'cache');
  try {
    for (const name of [
      'release/deps/libthird.rlib',
      'release/deps/own-test',
      'release/feedtorrent',
      'release/incremental/file',
      'release/build/third/out',
      'release/.fingerprint/third/lib.json',
      'wasm32-unknown-unknown/release/deps/libthird.rlib',
    ]) {
      await mkdir(join(target, name, '..'), { recursive: true });
      await writeFile(join(target, name), 'retained source');
    }
    const calls = [];
    await snapshot({
      target,
      cache,
      packages: ['workspace-one', 'workspace-two'],
      clean: async (args) => {
        calls.push(args);
        await writeFile(join(cache, 'target/.rustc_info.json'), 'Cargo clean generated metadata');
      },
    });
    await assert.rejects(access(join(cache, 'target/.rustc_info.json')));
    assert.equal(calls.length, 2);
    for (const args of calls) {
      assert(args.includes(join(cache, 'target')));
      assert(args.includes('workspace-one'));
      assert(args.includes('workspace-two'));
    }
    assert(calls[1].includes('wasm32-unknown-unknown'));
    await access(join(cache, 'target/release/deps/libthird.rlib'));
    for (const name of [
      'release/feedtorrent',
      'release/incremental/file',
      'release/deps/own-test',
    ]) {
      await assert.rejects(access(join(cache, 'target', name)));
      assert.equal(await readFile(join(target, name), 'utf8'), 'retained source');
    }
    await writeFile(join(cache, 'cache.json'), JSON.stringify({ format: 1, prefix: 'trusted' }));
    assert.equal(await restore({ cache, target: join(root, 'fresh'), prefix: 'trusted' }), true);
    assert.equal(
      await readFile(join(root, 'fresh/release/deps/libthird.rlib'), 'utf8'),
      'retained source',
    );
    await assert.rejects(
      restore({ cache, target: join(root, 'bad'), prefix: 'other' }),
      /Incompatible/,
    );
    assert.equal(
      await restore({
        cache: join(root, 'missing'),
        target: join(root, 'fresh'),
        prefix: 'trusted',
      }),
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
