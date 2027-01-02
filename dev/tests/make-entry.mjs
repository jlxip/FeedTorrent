import { sourceHash } from './runtime.mjs';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  copyFile,
  writeFile,
  readFile,
  rm,
  stat,
  readdir,
  rename,
  utimes,
} from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';

const repo = resolve('.');
await mkdir('.runtime', { recursive: true });
const root = await mkdtemp(resolve('.runtime/make-entry-'));
const env = { ...process.env };
for (const key of ['MAKEFLAGS', 'MAKELEVEL', 'MFLAGS']) delete env[key];
try {
  const project = join(root, 'project'),
    elsewhere = join(root, 'elsewhere'),
    bin = join(root, 'bin');
  for (const dir of [
    'dev/scripts',
    'dev/tests',
    'dev/cmake',
    'lib/backends/libtorrent/src/native/include/libtorrent/aux_',
    'dev/node_modules/typescript/bin',
    'app/native',
    'app/ui/vendor',
    '.runtime',
  ])
    await mkdir(join(project, dir), { recursive: true });
  await mkdir(elsewhere);
  await mkdir(bin);
  await mkdir(join(project, 'dev/ci'));
  await writeFile(
    join(project, 'dev/ci/prebuilt.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"prebuilt:"+process.argv[2]+"\\n");\n',
  );
  await copyFile('Makefile', join(project, 'Makefile'));
  await copyFile('dev/scripts/web.sh', join(project, 'dev/scripts/web.sh'));
  // Real Make graph and TypeScript emitter, with expensive native tools replaced
  // at their process boundaries. No shared caches or application data are used.
  await writeFile(
    join(project, 'dev/node_modules/typescript/bin/tsc'),
    `import ${JSON.stringify(join(repo, 'dev/node_modules/typescript/bin/tsc'))};\n`,
  );
  for (const file of [
    'Cargo.toml',
    'app/native/Cargo.toml',
    '.gitmodules',
    'dev/cmake/native.cmake',
    'dev/cmake/webtorrent-admission.cmake',
    'lib/backends/libtorrent/src/native/websocket_tracker_connection.cpp',
    'lib/backends/libtorrent/src/native/include/libtorrent/aux_/websocket_tracker_connection.hpp',
    'lib/backends/libtorrent/src/native/include/libtorrent/aux_/rtc_offer_admission.hpp',
    'lib/backends/libtorrent/src/native/ice_ports.h',
    'lib/backends/libtorrent/src/native/ice_budget.h',
    'lib/backends/libtorrent/src/native/metadata_gate.h',
    'dev/cmake/openbsd.cmake',
    'dev/cmake/openbsd-multicast.h',
    'dev/cmake/openbsd-webrtc.cmake',
    'dev/cmake/openbsd-ice.h',
    'dev/package.json',
    'dev/package-lock.json',
  ])
    await writeFile(join(project, file), '{}\n');
  await writeFile(join(project, 'app/native/Cargo.toml'), '[package]\nname = "feedtorrent"\n');
  await writeFile(
    join(project, 'app/ui/tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ES2022', strict: true },
      include: ['*.ts'],
    }),
  );
  await writeFile(join(project, 'app/ui/main.ts'), 'export const value = 1;\n');
  for (const file of ['index.html', 'app.css', 'theme.js'])
    await writeFile(join(project, 'app/ui', file), file);
  for (const file of [
    'basecoat-vega-1.0.2.min.css',
    'lucide-0.468.0.min.js',
    'basecoat-runtime-1.0.2.min.js',
    'basecoat-tabs-1.0.2.min.js',
    'basecoat-sidebar-1.0.2.min.js',
    'basecoat-dropdown-menu-1.0.2.min.js',
  ])
    await writeFile(join(project, 'app/ui/vendor', file), file);
  for (const suite of ['rtc-admission', 'peer-history'])
    await writeFile(
      join(project, `dev/tests/${suite}.mjs`),
      '// Native policy is covered by its own suite.\n',
    );
  await copyFile('dev/scripts/unit.mjs', join(project, 'dev/scripts/unit.mjs'));
  await copyFile('dev/scripts/native.mjs', join(project, 'dev/scripts/native.mjs'));
  await copyFile('dev/scripts/clippy.sh', join(project, 'dev/scripts/clippy.sh'));
  await writeFile(
    join(project, 'dev/scripts/format-web.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"format:"+process.argv[2]+"\\n");if(process.env.FORMAT_RESULT)process.exit(1);\n',
  );
  await copyFile('dev/scripts/test-ports.mjs', join(project, 'dev/scripts/test-ports-real.mjs'));
  await writeFile(
    join(project, 'dev/scripts/test-ports.mjs'),
    `import{appendFileSync}from"node:fs";import{needsPorts}from"./test-ports-real.mjs";export{nativePorts}from"./test-ports-real.mjs";const a=process.argv.slice(2),words=f=>(a[a.indexOf(f)+1]||'').trim().split(/\\s+/);if(needsPorts(words('--goals'),words('--native-suites'))){appendFileSync(process.env.BUILD_LOG,"port-check\\n");if(process.env.PORT_CHECK_RESULT){console.error("Close any open FeedTorrent instances");process.exit(1)}}\n`,
  );
  await copyFile('dev/tests/runtime.mjs', join(project, 'dev/tests/runtime.mjs'));
  await writeFile(
    join(project, 'dev/scripts/ui.mjs'),
    'import{appendFileSync,existsSync}from"node:fs";if(!existsSync("dist/browser/index.html"))throw Error("Static browser client missing before UI tests");appendFileSync(process.env.BUILD_LOG,"ui:"+process.argv.slice(2).join(" ")+"\\n");\n',
  );
  await writeFile(
    join(project, 'dev/scripts/test-deps.sh'),
    '#!/bin/sh\nprintf "test-deps\\n" >> "$BUILD_LOG"\n',
  );
  const suiteList = (await readFile(join(project, 'Makefile'), 'utf8')).match(
    /^ALL_NATIVE_SUITES[ \t]*=[ \t]*(.+)$/m,
  );
  assert(suiteList, 'Makefile must define ALL_NATIVE_SUITES');
  const suites = suiteList[1].trim().split(/\s+/);
  for (const name of [
    ...suites,
    'make-entry',
    'desktop',
    'bep-consumer',
    'posts-consumer',
    'core-conformance',
    'browser',
  ])
    await writeFile(
      join(project, 'dev/tests', name + '.mjs'),
      'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"suite:' +
        name +
        '\\n");\n',
    );
  for (const name of ['native-runner', 'prebuilt', 'rust-cache', 'post-fixtures', 'validation'])
    await writeFile(join(project, 'dev/tests', name + '.test.mjs'), '// Checked independently.\n');
  await writeFile(join(project, 'dev/tests/validation-env.py'), 'print("validation fixture")\n');
  await writeFile(join(project, 'dev/tests/promote.py'), 'print("promotion fixture")\n');
  await writeFile(
    join(project, 'dev/tests/package.test.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"suite:package\\n");\n',
  );
  await writeFile(
    join(project, 'dev/tests/release.test.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"suite:release\\n");\n',
  );
  await writeFile(
    join(project, 'dev/tests/pre-commit.test.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"suite:pre-commit\\n");\n',
  );
  await writeFile(
    join(project, 'dev/tests/test-deps.test.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"suite:test-deps\\n");\n',
  );
  await writeFile(
    join(project, 'dev/tests/disk-image.test.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"suite:disk-image\\n");\n',
  );
  await writeFile(
    join(project, 'dev/tests/test-ports.test.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"suite:test-ports\\n");\n',
  );
  await writeFile(
    join(project, 'dev/tests/program-version.test.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"suite:program-version\\n");\n',
  );
  await writeFile(
    join(project, 'dev/tests/webtorrent-fixture.test.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"suite:webtorrent-fixture\\n");\n',
  );
  for (const name of ['client', 'client-artifact', 'client-replicas', 'client-seeds'])
    await writeFile(
      join(project, 'dev/tests/' + name + '.test.mjs'),
      'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"suite:' +
        name +
        '\\n");\n',
    );
  const log = join(root, 'calls');
  env.BUILD_LOG = log;
  env.PATH = bin + ':' + env.PATH;
  await writeFile(join(bin, 'npm'), '#!/bin/sh\nprintf "npm\\n" >> "$BUILD_LOG"\n', {
    mode: 0o755,
  });
  await writeFile(
    join(project, 'dev/scripts/native-deps.sh'),
    '#!/bin/sh\nif [ "${1:-}" = --verify-source ] || [ "${1:-}" = --ensure ]; then printf "verify\\n" >> "$BUILD_LOG"; else mkdir -p .tools/native; touch .tools/native/.ready; printf "native:%s\\n" "$NATIVE_JOBS" >> "$BUILD_LOG"; fi\n',
  );
  await writeFile(
    join(project, 'dev/scripts/licenses.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"licenses\\n");\n',
  );
  await writeFile(
    join(bin, 'cargo'),
    `#!/bin/sh
printf 'cargo:%s\n' "$*" >> "$BUILD_LOG"
if [ -f .runtime/fail-cargo ]; then exit 17; fi
if [ "$1" = test ]; then
  if [ -f .runtime/empty-tests ]; then printf 'test result: ok. 0 passed; 0 failed;\n'; else printf 'test result: ok. 1 passed; 0 failed;\n'; fi
fi
if [ "$1" = build ]; then
  mkdir -p target/release
  printf '#!/bin/sh\nprintf "APP:<%%s>\\n" "$PWD" "$@"\n' > target/release/feedtorrent
  chmod +x target/release/feedtorrent
fi
`,
    { mode: 0o755 },
  );
  await writeFile(
    join(project, 'dev/scripts/browser.mjs'),
    'import{appendFileSync,mkdirSync,writeFileSync,existsSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"web-build\\n");if(existsSync(".runtime/fail-web"))process.exit(19);mkdirSync("dist/browser",{recursive:true});writeFileSync("dist/browser/index.html","web");\n',
  );
  await writeFile(
    join(project, 'dev/scripts/client.mjs'),
    'import{appendFileSync,mkdirSync,writeFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"client-build\\n");mkdirSync("dist/client",{recursive:true});writeFileSync("dist/client/index.js","client");\n',
  );
  await writeFile(
    join(project, 'dev/scripts/runweb.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"runweb:"+process.argv.slice(2).join(" ")+"\\n");\n',
  );
  await writeFile(
    join(project, 'dev/tests/runweb.test.mjs'),
    'import{appendFileSync}from"node:fs";appendFileSync(process.env.BUILD_LOG,"suite:runweb\\n");\n',
  );
  const make = (args, cwd = project) =>
    execFileSync('make', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n');
  const count = async (prefix) => (await calls()).filter((x) => x.startsWith(prefix)).length;
  const age = (file) => utimes(join(project, file), new Date(0), new Date(0));
  const stamp = async (file) => (await stat(join(project, file), { bigint: true })).mtimeNs;
  env.PORT_CHECK_RESULT = '1';
  for (const goals of [['check', 'test'], ['check-native', 'test-native'], ['test-integration']]) {
    await writeFile(log, '');
    assert.throws(
      () => make(['-j4', ...goals]),
      (error) => {
        assert.match(error.stderr.toString(), /Close any open FeedTorrent instances/);
        return true;
      },
    );
    assert.deepEqual(
      await calls(),
      ['port-check'],
      'occupied ports must stop preparation, checks and tests, even in parallel',
    );
  }
  // Focused integration without http-ports must still run with the app open.
  await writeFile(log, '');
  make(['test-integration', 'NATIVE_SUITES=publishing']);
  assert.equal(await count('port-check'), 0);
  delete env.PORT_CHECK_RESULT;
  // Restore a fresh preparation state for the existing incremental-build checks.
  await rm(join(project, '.tools'), { recursive: true, force: true });
  await rm(join(project, 'dev/node_modules/.feedtorrent-ready'), { force: true });
  await rm(join(project, 'app/ui/dist'), { recursive: true, force: true });
  await writeFile(log, '');
  make(['NATIVE_JOBS=2']);
  assert.equal(await count('npm'), 1);
  assert.equal(await count('native:2'), 1);
  const original = await readFile(join(project, 'app/ui/dist/main.js')),
    emitted = await stamp('app/ui/dist/main.js'),
    web = await stamp('app/ui/dist/.ready');
  make(['build']);
  assert.equal(await count('npm'), 1);
  assert.equal(await count('native:'), 1);
  assert.equal(await stamp('app/ui/dist/.ready'), web);
  await writeFile(
    join(project, 'Makefile'),
    (await readFile(join(project, 'Makefile'), 'utf8')) + '\n# test recipe edit\n',
  );
  make(['build']);
  assert.equal(await stamp('app/ui/dist/.ready'), web);
  assert.equal(await count('native:'), 1);
  // GNU Make 3.81 can compare timestamps at second resolution. Make the
  // intended invalidations explicit rather than relying on how fast this runs.
  await age('dev/node_modules/.feedtorrent-ready');
  await age('app/ui/dist/.ready');
  await writeFile(join(project, 'dev/package.json'), '{}\n\n');
  make(['build']);
  assert.equal(await count('npm'), 2);
  assert.equal(await stamp('app/ui/dist/main.js'), emitted);
  await writeFile(log, '');
  const output = make([
    '-j2',
    'build',
    'check-native',
    'run',
    "ARGS='two words' plain",
    'NATIVE_JOBS=2',
  ]);
  assert.equal(await count('cargo:build --locked --release'), 1);
  assert.equal(await count('licenses'), 1);
  assert.equal(await count('cargo:fmt --all -- --check'), 1);
  assert.equal(await count('format:--check'), 1);
  assert(
    (await calls()).indexOf('format:--check') <
      (await calls()).findIndex((line) => line.startsWith('cargo:clippy --locked')),
  );
  assert(output.includes(`APP:<${project}>\nAPP:<two words>\nAPP:<plain>`));
  await writeFile(log, '');
  env.FORMAT_RESULT = '1';
  assert.throws(() => make(['-j4', 'check-native', 'test-native']));
  assert.equal(await count('cargo:clippy'), 0);
  assert.equal(await count('cargo:test'), 0);
  delete env.FORMAT_RESULT;
  await age('app/ui/dist/.ready');
  const oldModule = join(project, 'app/ui/retired.ts'),
    oldOutput = join(project, 'app/ui/dist/retired.js');
  await writeFile(oldModule, 'export const marker = 1;');
  make(['web-assets']);
  // A rename or edit can share the timestamp of the last successful build.
  const currentModule = join(project, 'app/ui/current.ts'),
    currentOutput = join(project, 'app/ui/dist/current.js');
  const sameTime = async () => {
    const time = new Date();
    for (const file of [
      currentModule,
      join(project, 'app/ui'),
      join(project, 'app/ui/dist/.ready'),
    ])
      await utimes(file, time, time);
  };
  const renamed = join(project, 'app/ui/Retired.ts');
  await rename(oldModule, oldModule + '.tmp');
  await rename(oldModule + '.tmp', renamed);
  await age('app/ui/dist/.ready');
  make(['web-assets']);
  const emittedNames = await readdir(join(project, 'app/ui/dist'));
  assert(emittedNames.includes('Retired.js') && !emittedNames.includes('retired.js'));
  await rename(renamed, currentModule);
  await sameTime();
  make(['web-assets']);
  await assert.rejects(stat(oldOutput), { code: 'ENOENT' });
  await assert.rejects(stat(join(project, 'app/ui/dist/Retired.js')), { code: 'ENOENT' });
  assert.match(await readFile(currentOutput, 'utf8'), /marker = 1/);
  await writeFile(currentModule, 'export const marker = 2;');
  await sameTime();
  make(['web-assets']);
  const oldBytes = await readFile(currentOutput);
  assert.match(oldBytes.toString(), /marker = 2/);
  await rm(currentOutput);
  make(['web-assets']);
  assert.deepEqual(await readFile(currentOutput), oldBytes);
  await rm(currentModule);
  await age('app/ui/dist/.ready');
  const ready = await stamp('app/ui/dist/.ready');
  await writeFile(join(project, 'app/ui/main.ts'), 'not valid TypeScript ???');
  assert.throws(() => make(['web-assets']));
  assert.deepEqual(await readFile(join(project, 'app/ui/dist/main.js')), original);
  assert.equal(await stamp('app/ui/dist/.ready'), ready);
  assert.deepEqual(await readFile(currentOutput), oldBytes);
  assert(!(await readdir(join(project, '.tools'))).some((x) => x.startsWith('web.')));
  await writeFile(join(project, 'app/ui/main.ts'), 'export const value = 2;\n');
  make(['web-assets']);
  assert.notDeepEqual(await readFile(join(project, 'app/ui/dist/main.js')), original);
  await assert.rejects(stat(currentOutput), { code: 'ENOENT' });
  await writeFile(join(project, '.runtime/fail-cargo'), '');
  const licenses = await count('licenses');
  assert.throws(() => make(['run']));
  assert.equal(await count('licenses'), licenses);
  await rm(join(project, '.runtime/fail-cargo'));
  await writeFile(log, '');
  make(['test-native-prebuilt', 'NATIVE_SUITES=publishing key-vault']);
  assert.equal(await count('prebuilt:verify'), 2);
  assert.equal(
    await count('cargo:build --locked --release'),
    1,
    'prebuilt validation builds only examples',
  );
  assert.equal(await count('licenses'), 0);
  assert(
    (await calls()).includes(
      'cargo:build --locked --release -p feedtorrent-libtorrent -p feedtorrent-pubsub-udp --examples',
    ),
  );
  // Removing an input must invalidate the web stage even though it no longer
  // appears in Make's wildcard list. Keep other prerequisites older than ready.
  for (const dir of ['app/ui', 'app/ui/vendor']) {
    for (const name of await readdir(join(project, dir))) {
      const file = join(dir, name);
      if ((await stat(join(project, file))).isFile())
        await utimes(join(project, file), new Date(1000000), new Date(1000000));
    }
    await utimes(join(project, dir), new Date(1000000), new Date(1000000));
  }
  for (const file of [
    'dev/scripts/web.sh',
    'dev/package.json',
    'dev/package-lock.json',
    'dev/node_modules/.feedtorrent-ready',
  ])
    await utimes(join(project, file), new Date(1000000), new Date(1000000));
  await utimes(join(project, 'app/ui/dist/.ready'), new Date(2000000), new Date(2000000));
  const missingReady = await stamp('app/ui/dist/.ready'),
    current = await readFile(join(project, 'app/ui/dist/main.js'));
  await rm(join(project, 'app/ui/vendor/lucide-0.468.0.min.js'));
  assert.throws(() => make(['web-assets']));
  assert.equal(await stamp('app/ui/dist/.ready'), missingReady);
  assert.deepEqual(await readFile(join(project, 'app/ui/dist/main.js')), current);
  await writeFile(join(project, 'app/ui/vendor/lucide-0.468.0.min.js'), 'lucide-0.468.0.min.js');
  for (const path of ['downloads', 'torrents', 'user', 'dist/pkg', '.runtime/state']) {
    await mkdir(join(project, path), { recursive: true });
    await writeFile(join(project, path, 'keep'), 'keep');
  }
  make(['-n', 'clean']);
  assert((await stat(join(project, 'app/ui/dist'))).isDirectory());
  await mkdir(join(elsewhere, 'target'));
  await writeFile(join(elsewhere, 'target/keep'), 'keep');
  // A different Rust/web project must not satisfy the root guard either.
  await mkdir(join(elsewhere, 'app/native'), { recursive: true });
  await mkdir(join(elsewhere, 'app/ui'));
  await writeFile(join(elsewhere, 'Makefile'), '# unrelated project\n');
  await writeFile(join(elsewhere, 'Cargo.toml'), '[workspace]\n');
  await writeFile(join(elsewhere, 'app/native/Cargo.toml'), '[package]\nname = "unrelated"\n');
  await writeFile(join(elsewhere, 'app/ui/tsconfig.json'), '{}\n');
  assert.throws(() => make(['-f', join(project, 'Makefile'), 'clean'], elsewhere));
  assert.equal(await readFile(join(elsewhere, 'target/keep'), 'utf8'), 'keep');
  make(['clean']);
  for (const path of ['target', 'app/ui/dist'])
    await assert.rejects(stat(join(project, path)), { code: 'ENOENT' });
  for (const path of ['downloads', 'torrents', 'user', 'dist/pkg', '.runtime/state'])
    assert.equal(await readFile(join(project, path, 'keep'), 'utf8'), 'keep');
  assert((await stat(join(project, '.tools/native'))).isDirectory());
  assert((await stat(join(project, 'dev/node_modules'))).isDirectory());
  make(['build']);
  assert.deepEqual(
    await readFile(join(project, 'app/ui/dist/main.js')),
    Buffer.from('export const value = 2;\n'),
  );
  // Focused entries keep Cargo filters, never hide an empty selection, and
  // do not pull unrelated layers into a test invocation.
  await writeFile(log, '');
  make(['test-unit', 'UNIT_ARGS=-p feedtorrent exact_filter']);
  assert((await calls()).includes('cargo:test --locked -p feedtorrent exact_filter'));
  assert.equal(await count('cargo:build'), 0);
  assert.equal(await count('ui:'), 0);
  await writeFile(join(project, '.runtime/empty-tests'), '');
  assert.throws(() => make(['test-unit']));
  await rm(join(project, '.runtime/empty-tests'));
  await writeFile(log, '');
  // Independent suites can log in either order. Still require each exactly once.
  make(['test-integration', 'NATIVE_TEST_JOBS=2', 'NATIVE_SUITES=publishing key-vault']);
  assert.deepEqual((await calls()).filter((x) => x.startsWith('suite:')).sort(), [
    'suite:key-vault',
    'suite:publishing',
  ]);
  assert.equal(await count('cargo:test'), 0);
  assert.throws(() => make(['test-integration', 'NATIVE_SUITES=']));
  assert.throws(() => make(['test-integration', 'NATIVE_SUITES=bep46']));
  await rm(join(project, 'dist/browser'), { recursive: true, force: true });
  await writeFile(log, '');
  make(['test-ui', 'UI_ARGS=version.spec.ts --project=chrome']);
  assert((await calls()).includes('ui:version.spec.ts --project=chrome'));
  assert.equal(await count('cargo:test'), 0);
  assert.equal(
    await count('web-build'),
    1,
    'a fresh UI invocation prepares its static browser client',
  );
  assert(
    (await calls()).indexOf('web-build') <
      (await calls()).indexOf('ui:version.spec.ts --project=chrome'),
  );
  await rm(join(project, 'dist/browser'), { recursive: true, force: true });
  await writeFile(log, '');
  make(['host-ui', 'UI_ARGS=first-run.spec.ts --project=webkit']);
  assert.equal(
    await count('web-build'),
    process.platform === 'openbsd' ? 0 : 1,
    'default UI entry prepares browser assets only on browser-capable hosts',
  );
  await writeFile(join(bin, 'uname'), '#!/bin/sh\nprintf "OpenBSD\\n"\n', { mode: 0o755 });
  await rm(join(project, 'dist/browser'), { recursive: true, force: true });
  await writeFile(log, '');
  make(['host-ui']);
  assert.equal(
    await count('web-build'),
    0,
    'OpenBSD keeps native validation without requiring WASM',
  );
  assert.equal(await count('ui:'), 0);
  await rm(join(bin, 'uname'));
  await writeFile(join(project, '.runtime/fail-web'), '');
  await writeFile(log, '');
  assert.throws(() => make(['test-ui']));
  assert.equal(await count('ui:'), 0, 'a failed browser build cannot run UI tests');
  await rm(join(project, '.runtime/fail-web'));
  await writeFile(log, '');
  make(['test']);
  assert.equal((await calls())[0], 'port-check');
  assert.equal(await count('port-check'), 1);
  assert((await calls()).includes('cargo:test --locked --workspace'));
  assert.equal(await count('cargo:build --locked --release'), 2); // app and independent examples
  assert.equal(await count('test-deps'), 1);
  for (const name of suites) assert((await calls()).includes('suite:' + name));
  assert((await calls()).includes('suite:make-entry'));
  assert.equal((await calls()).includes('ui:'), process.platform !== 'openbsd');
  assert.equal(
    (await calls()).some((x) => x.includes('--target wasm32-unknown-unknown')),
    process.platform !== 'openbsd',
  );
  assert.equal((await calls()).includes('suite:desktop'), process.platform === 'openbsd');
  assert.equal(
    await count('web-build'),
    process.platform === 'openbsd' ? 0 : 1,
    'UI and browser journeys share their Web build',
  );
  const vendor = join(project, 'lib/backends/libtorrent/vendor/libtorrent');
  await mkdir(vendor, { recursive: true });
  const beforeSource = sourceHash(project);
  await writeFile(join(vendor, 'not-a-source.cpp'), 'ignored');
  await writeFile(join(project, 'app/ui/dist/not-a-source.js'), 'ignored');
  await writeFile(join(project, 'downloads/not-a-source.bin'), Buffer.alloc(4096));
  assert.equal(
    sourceHash(project),
    beforeSource,
    'ignored application data must not enter source identity',
  );
  await writeFile(join(project, 'app/ui/main.ts'), 'export const value = 3;\n');
  assert.notEqual(sourceHash(project), beforeSource, 'real source edits must change identity');
  for (const dir of ['app/native', 'app/browser', 'lib/core', 'lib/client', 'lib/backends']) {
    await mkdir(join(project, dir), { recursive: true });
    const before = sourceHash(project);
    await writeFile(join(project, dir, 'source.txt'), dir);
    assert.notEqual(sourceHash(project), before, dir);
  }
  const managed = join(root, 'managed'),
    mirror = join(managed, 'workspace');
  await mkdir(mirror, { recursive: true });
  await writeFile(join(managed, 'OWNER'), 'FeedTorrent reusable validation environment v1\n');
  await writeFile(
    join(managed, 'sources.json'),
    JSON.stringify({ 'source.txt': 'validated-by-sync' }),
  );
  await writeFile(join(mirror, 'source.txt'), 'one');
  const managedHash = sourceHash(mirror);
  await writeFile(join(mirror, 'not-a-source.bin'), Buffer.alloc(4096));
  assert.equal(sourceHash(mirror), managedHash);
  await writeFile(join(mirror, 'source.txt'), 'two');
  assert.notEqual(sourceHash(mirror), managedHash);
  await writeFile(log, '');
  make(['-j2', 'web', 'browser', 'runweb', 'ARGS=--no-open --port 8081']);
  assert.deepEqual(
    await calls(),
    ['web-build', 'client-build', 'runweb:--no-open --port 8081'],
    'web targets build both distributions once without native compilation',
  );
  assert.equal(await readFile(join(project, 'dist/browser/index.html'), 'utf8'), 'web');
  await writeFile(log, '');
  await writeFile(join(project, '.runtime/fail-web'), '');
  assert.throws(() => make(['runweb']));
  assert.deepEqual(
    await calls(),
    ['web-build'],
    'a failed browser build must not launch its server',
  );
  await rm(join(project, '.runtime/fail-web'));
  assert.throws(() => make(['-f', join(project, 'Makefile'), 'web'], elsewhere));
  console.log(
    'PASS web make: browser build and compatibility alias, shared parallel preparation, runweb ARGS, no native dependency and failure propagation',
  );
  console.log('PASS source identity: real edits, ignored data and managed non-Git mirror');
  console.log(
    'PASS focused make: default/full suites, filters, empty/unknown selection, shared preparation and failure propagation',
  );
  console.log(
    'PASS native make: default, incremental invalidation, unchanged output dates, parallel shared goals, ARGS/jobs, failure propagation, clean/rebuild and wrong-CWD safety',
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
