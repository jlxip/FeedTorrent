import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'feedtorrent-test-deps-'));
  try {
    for (const dir of [
      'dev/scripts',
      'dev/node_modules/node-datachannel',
      'dev/node_modules/.bin',
      'bin',
    ])
      await mkdir(join(root, dir), { recursive: true });
    await copyFile('dev/scripts/test-deps.sh', join(root, 'dev/scripts/test-deps.sh'));
    const attempts = join(root, 'attempts'),
      pauses = join(root, 'pauses');
    await writeFile(join(root, 'bin/uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
    await writeFile(join(root, 'bin/sleep'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PAUSES"\n', {
      mode: 0o755,
    });
    await writeFile(
      join(root, 'dev/node_modules/.bin/prebuild-install'),
      `#!/bin/sh
set -eu
test "$*" = '-r napi --verbose'
count=0
if [ -f "$ATTEMPTS" ]; then count=$(cat "$ATTEMPTS"); fi
count=$((count + 1)); printf '%s\\n' "$count" > "$ATTEMPTS"
if [ "$count" -lt "$SUCCESS_AT" ]; then echo 'Request timed out' >&2; exit 17; fi
mkdir -p build/Release
printf binary > build/Release/node_datachannel.node
`,
      { mode: 0o755 },
    );
    const invoke = (successAt = 1) =>
      spawnSync('sh', ['dev/scripts/test-deps.sh'], {
        cwd: root,
        env: {
          ...process.env,
          PATH: join(root, 'bin') + ':' + process.env.PATH,
          ATTEMPTS: attempts,
          PAUSES: pauses,
          SUCCESS_AT: String(successAt),
        },
        encoding: 'utf8',
        timeout: 5000,
      });
    const count = async () => Number(await readFile(attempts, 'utf8').catch(() => 0));
    const sleeps = async () =>
      (await readFile(pauses, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
    await run({ root, invoke, count, sleeps });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
test('a restored native stamp cannot mask a relocated CMake source', async () => {
  await fixture(async ({ root }) => {
    const build = join(root, '.tools/libtorrent-build'),
      ready = join(root, '.tools/native/.ready'),
      cache = join(build, 'CMakeCache.txt'),
      stale = join(build, 'build.ninja');
    await mkdir(build, { recursive: true });
    await mkdir(join(root, '.tools/native'));
    await copyFile('dev/scripts/native-deps.sh', join(root, 'dev/scripts/native-deps.sh'));
    await writeFile(cache, 'CMAKE_HOME_DIRECTORY:INTERNAL=/other/checkout\n');
    await writeFile(stale, 'old');
    await writeFile(ready, 'old');
    await writeFile(
      join(root, 'bin/git'),
      '#!/bin/sh\nif [ "$3" = rev-parse ]; then echo 6da363d2994f17c0b3c0450d124cf73a31a73847; fi\n',
      { mode: 0o755 },
    );
    await writeFile(
      join(root, 'bin/cmake'),
      `#!/bin/sh
set -eu
test ! -e .tools/native/.ready
case "$1" in
  -S)
    test ! -e .tools/libtorrent-build/build.ninja
    test "$2" = "$PWD/lib/backends/libtorrent/vendor/libtorrent"
    mkdir -p "$4"
    echo "CMAKE_HOME_DIRECTORY:INTERNAL=$2" > "$4/CMakeCache.txt"
    ;;
  --install) test "$FAIL_INSTALL" = 0 ;;
esac
`,
      { mode: 0o755 },
    );
    const run = (flag, fail) =>
      spawnSync('sh', ['dev/scripts/native-deps.sh', flag], {
        cwd: root,
        env: {
          ...process.env,
          PATH: join(root, 'bin') + ':' + process.env.PATH,
          FAIL_INSTALL: fail,
          OPENSSL_ROOT_DIR: '',
        },
        encoding: 'utf8',
      });
    assert.equal(run('--verify-source', '1').status, 0);
    assert.equal(await readFile(stale, 'utf8'), 'old');
    assert.notEqual(run('--ensure', '1').status, 0);
    await assert.rejects(readFile(ready), { code: 'ENOENT' });
    await assert.rejects(readFile(stale), { code: 'ENOENT' });
    const rebuilt = run('--ensure', '0');
    assert.equal(rebuilt.status, 0, rebuilt.stderr);
    assert.equal(await readFile(ready, 'utf8'), '');
    assert.equal(run('--ensure', '1').status, 0);
  });
});
for (const host of ['Linux', 'Darwin', 'OpenBSD', 'MINGW64_NT']) {
  test(`an explicit OpenSSL prefix selects and invalidates native inputs on ${host}`, async () => {
    await fixture(async ({ root }) => {
      await copyFile('dev/scripts/native-deps.sh', join(root, 'dev/scripts/native-deps.sh'));
      await mkdir(join(root, '.tools/native'), { recursive: true });
      const windows = host.startsWith('MINGW');
      const include = host === 'OpenBSD' ? 'include/eopenssl35' : 'include';
      const lib = host === 'OpenBSD' ? 'lib/eopenssl35' : host === 'Linux' ? 'lib64' : 'lib';
      const extension = windows ? 'lib' : 'a';
      const prefixes = [];
      for (const name of ['selected tls A', 'selected tls B']) {
        const prefix = join(root, name);
        for (const directory of [include + '/openssl', lib, 'boost'])
          await mkdir(join(prefix, directory), { recursive: true });
        for (const file of [
          include + '/openssl/opensslv.h',
          `${lib}/libssl.${extension}`,
          `${lib}/libcrypto.${extension}`,
          'boost/version.hpp',
        ])
          await writeFile(join(prefix, file), 'fixture input');
        prefixes.push(await realpath(prefix));
      }
      await writeFile(join(root, 'bin/uname'), '#!/bin/sh\nprintf "%s\\n" "$FIXTURE_OS"\n', {
        mode: 0o755,
      });
      await writeFile(join(root, 'bin/cygpath'), '#!/bin/sh\nprintf "%s\\n" "$2"\n', {
        mode: 0o755,
      });
      await writeFile(join(root, 'bin/cc'), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
      await writeFile(join(root, 'bin/brew'), '#!/bin/sh\nexit 77\n', { mode: 0o755 });
      await writeFile(
        join(root, 'bin/git'),
        '#!/bin/sh\nif [ "$3" = rev-parse ]; then echo 6da363d2994f17c0b3c0450d124cf73a31a73847; fi\n',
        { mode: 0o755 },
      );
      const log = join(root, 'cmake.jsonl');
      await writeFile(
        join(root, 'bin/cmake'),
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CMAKE_LOG, JSON.stringify(args) + '\\n');
if (args[0] === '-S') {
  const build = args[args.indexOf('-B') + 1];
  fs.mkdirSync(build, { recursive: true });
  const tls = args.filter(a => /^-DOPENSSL_(INCLUDE_DIR|SSL_LIBRARY|CRYPTO_LIBRARY)=/.test(a))
    .map(a => a.slice(2).replace('=', ':PATH='));
  if (tls.length !== 3) throw Error('Explicit TLS inputs missing');
  fs.writeFileSync(build + '/CMakeCache.txt', 'CMAKE_HOME_DIRECTORY:INTERNAL=' + args[1] + '\\n' + tls.join('\\n') + '\\n');
}
`,
        { mode: 0o755 },
      );
      const run = (prefix) =>
        spawnSync('sh', ['dev/scripts/native-deps.sh', '--ensure'], {
          cwd: root,
          env: {
            ...process.env,
            PATH: join(root, 'bin') + ':' + process.env.PATH,
            FIXTURE_OS: host,
            CMAKE_LOG: log,
            OPENSSL_ROOT_DIR: prefix,
            BOOST_ROOT: prefix,
          },
          encoding: 'utf8',
        });
      const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
      for (const [index, prefix] of prefixes.entries()) {
        const built = run(prefix);
        assert.equal(built.status, 0, built.stderr);
        const invocations = await calls();
        assert.equal(invocations.length, (index + 1) * 3);
        assert(invocations.at(-3).includes(`-DOPENSSL_INCLUDE_DIR=${prefix}/${include}`));
        assert(
          invocations.at(-3).includes(`-DOPENSSL_SSL_LIBRARY=${prefix}/${lib}/libssl.${extension}`),
        );
        assert(
          invocations
            .at(-3)
            .includes(`-DOPENSSL_CRYPTO_LIBRARY=${prefix}/${lib}/libcrypto.${extension}`),
        );
        const reused = run(prefix);
        assert.equal(reused.status, 0, reused.stderr);
        assert.equal((await calls()).length, invocations.length);
      }
      await rm(join(prefixes[1], lib, `libcrypto.${extension}`));
      const missing = run(prefixes[1]);
      assert.notEqual(missing.status, 0);
      assert.match(missing.stderr, /Missing selected OpenSSL input/);
      assert.equal((await calls()).length, 6);
    });
  });
}
test('OpenBSD validation selects the verified OpenSSL maintenance package from stable', () => {
  const result = spawnSync(
    'python3',
    [
      '-c',
      `import json,runpy
m=runpy.run_path('dev/scripts/openbsd-validation.py')
print(json.dumps({name:[digest,m['package_base'](name)] for name,digest in m['PACKAGES'].items()}))`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  const packages = JSON.parse(result.stdout);
  assert.deepEqual(packages['openssl-3.5.10v0.tgz'], [
    'fa9a137f17f931a8c9cef575aec0ce4ebd9eaa8123e96ccea3b9af47239bf650',
    'https://cdn.openbsd.org/pub/OpenBSD/8.0/packages-stable/amd64/',
  ]);
  assert(!Object.hasOwn(packages, 'openssl-3.5.9v0.tgz'));
  for (const [name, [, base]] of Object.entries(packages))
    if (!name.startsWith('openssl-'))
      assert.equal(base, 'https://cdn.openbsd.org/pub/OpenBSD/8.0/packages/amd64/');
});
test('a transient prebuild timeout recovers without repeating successful preparation', async () => {
  await fixture(async ({ invoke, count, sleeps }) => {
    const result = invoke(2);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Request timed out/);
    assert.equal(await count(), 2);
    assert.deepEqual(await sleeps(), ['5']);
    assert.equal(invoke(99).status, 0);
    assert.equal(await count(), 2);
    assert.deepEqual(await sleeps(), ['5']);
  });
});
test('a permanent prebuild failure stops after three attempts and remains an error', async () => {
  await fixture(async ({ invoke, count, sleeps }) => {
    const result = invoke(99);
    assert.equal(result.status, 17, result.stderr);
    assert.equal(await count(), 3);
    assert.deepEqual(await sleeps(), ['5', '5']);
    assert.match(result.stderr, /failed after 3 attempts/);
  });
});
test('an existing prebuild skips all download attempts and waits', async () => {
  await fixture(async ({ root, invoke, count, sleeps }) => {
    const build = join(root, 'dev/node_modules/node-datachannel/build/Release');
    await mkdir(build, { recursive: true });
    await writeFile(join(build, 'node_datachannel.node'), 'cached');
    assert.equal(invoke(99).status, 0);
    assert.equal(await count(), 0);
    assert.deepEqual(await sleeps(), []);
  });
});
