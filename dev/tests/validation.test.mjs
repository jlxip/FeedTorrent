import {
  useXcodeBuildDefaults,
  usesBuildEnvironment,
  validationEnvironment,
} from '../scripts/validation-environment.mjs';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { impact, usesSource } from '../scripts/validation-impact.mjs';
import { previous, record, resultPath } from '../scripts/validation-results.mjs';

test('UI collection delivers long test lists and failure details through pipes', () => {
  const root = mkdtempSync(join(tmpdir(), 'feedtorrent-ui-list-'));
  try {
    const cli = join(root, 'dev/node_modules/playwright');
    mkdirSync(cli, { recursive: true });
    writeFileSync(
      join(cli, 'cli.js'),
      `
      const title = 'x'.repeat(128);
      if (process.argv.includes('--project=broken')) {
        process.stderr.write('E'.repeat(512 * 1024));
        process.exitCode = 7;
      } else {
        const file = 'fixture.spec.ts';
        const specs = Array.from({length:4096}, (_, i) => ({
          title: i + title, tests:[{projectName:'chrome'}],
        }));
        process.stdout.write(JSON.stringify({suites:[{file,title:file,specs}]}));
      }
    `,
    );
    const run = (...args) =>
      spawnSync(process.execPath, [join(process.cwd(), 'dev/scripts/ui.mjs'), '--list', ...args], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, FEEDTORRENT_TEST_RUN_DIR: root, FEEDTORRENT_VALIDATION_JOURNAL: '' },
      });
    const list = run();
    assert.equal(list.status, 0, list.stderr);
    const lines = list.stdout.trimEnd().split('\n');
    assert.equal(lines.length, 4096);
    assert.equal(lines.at(-1), '[chrome] › fixture.spec.ts › 4095' + 'x'.repeat(128));
    const failed = run('--project=broken');
    assert.equal(failed.status, 7);
    assert.equal(failed.stderr.length, 512 * 1024);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('known impacts are combined and unknown shared changes require full coverage', () => {
  const ui = 'dev/tests/content.spec.ts';
  const options = { nativeCatalog: ['posts', 'organization'] };
  const spec = impact([ui, 'dev/tests/posts.mjs'], options);
  assert.deepEqual([...spec.uiFiles], [ui]);
  assert.deepEqual([...spec.native], ['posts']);
  assert.deepEqual([...spec.blocks], ['check-fmt']);
  assert.equal(spec.uiAll, false);
  assert.equal(impact(['app/ui/app.css']).uiAll, true);
  assert(impact(['app/ui/app.css']).blocks.has('browser'));
  for (const path of [
    'app/ui/index.html',
    'app/ui/app.css',
    'app/ui/theme.js',
    '.prettierrc.json',
  ]) {
    assert(impact([path]).blocks.has('check-fmt'));
  }
  const tooling = impact([
    '.prettierrc.json',
    'dev/scripts/format-web.mjs',
    'dev/scripts/format-scope.mjs',
  ]);
  assert.equal(tooling.all, false);
  assert.deepEqual([...tooling.blocks], ['check-fmt']);
  for (const path of [
    ui,
    'dev/tests/posts.mjs',
    'app/ui/main.ts',
    'app/browser/runtime.js',
    'lib/client/index.d.ts',
    'dev/package-lock.json',
    'dev/scripts/format-scope.mjs',
  ]) {
    assert(usesSource('check-fmt', path));
  }
  for (const path of [
    'app/ui/vendor/third-party.js',
    'app/browser/dist/output.js',
    'app/ui/dist/main.js',
    'app/browser/vendor/peer.js',
    'lib/client/target/output.js',
    'lib/backends/libtorrent/vendor/libtorrent/example.rs',
    'dev/node_modules/pkg/index.js',
    'dev/README.md',
  ]) {
    assert(!usesSource('check-fmt', path));
  }
  for (const path of [
    'lib/keys/src/lib.rs',
    'lib/core/src/publishing.rs',
    'app/native/src/publishing/queue.rs',
  ]) {
    const plan = impact([path]);
    assert(!plan.all, path);
    assert(plan.native.has('key-vault'), path);
    assert(!plan.native.has('network'), path);
  }
  assert(impact(['lib/core/src/organization.rs']).native.has('organization'));
  assert(impact(['app/ui/index.html']).native.has('dht-gateway'));
  assert(impact([], { dirtySubmodules: true }).all);
  for (const changed of [
    'lib/backends/libtorrent/src/lib.rs',
    'lib/backends/libtorrent/vendor/libtorrent',
    'app/native/src/platform_fs.rs',
    'app/ui/services.ts',
    'dev/tests/helpers.mjs',
    'Cargo.lock',
    'app/ui/types.ts',
    'new/module.ts',
  ])
    assert.equal(impact([ui, changed], options).all, true, changed);
  for (const path of [
    'dev/scripts/validate.mjs',
    'dev/scripts/validation-results.mjs',
    'dev/scripts/validation-impact.mjs',
    'dev/tests/pre-commit.test.mjs',
    'dev/tests/validation.test.mjs',
  ]) {
    const plan = impact([path]);
    assert.equal(plan.all, false);
    assert.deepEqual([...plan.blocks], ['check-fmt', 'test-build']);
    assert(usesSource('test-build', path, undefined, options.nativeCatalog));
    for (const group of ['ui', 'native', 'browser', 'test-unit', 'build']) {
      assert(!usesSource(group, path, undefined, options.nativeCatalog));
    }
  }
  assert(!usesSource('ui', 'dev/tests/posts.mjs', ui, options.nativeCatalog));
  assert(
    usesSource('native', 'app/ui/post-version.ts', 'dev/tests/posts.mjs', options.nativeCatalog),
  );
  assert(
    !usesSource(
      'native',
      'app/ui/post-version.ts',
      'dev/tests/organization.mjs',
      options.nativeCatalog,
    ),
  );
  assert(usesSource('native', 'app/ui/services.ts', undefined, options.nativeCatalog));
  assert(
    usesSource(
      'native',
      'app/native/src/organization.rs',
      'dev/tests/posts.mjs',
      options.nativeCatalog,
    ),
  );
  assert(
    !usesSource(
      'native',
      'app/native/src/organization.rs',
      'dev/tests/network.mjs',
      options.nativeCatalog,
    ),
  );
  assert(usesSource('native', 'dev/tests/posts.mjs', 'dev/tests/posts.mjs', options.nativeCatalog));
  assert.equal(
    usesSource(
      'native',
      'dev/tests/posts.mjs',
      'dev/tests/organization.mjs',
      options.nativeCatalog,
    ),
    false,
  );
  assert.equal(usesSource('ui', ui, 'dev/tests/reader.spec.ts', options.nativeCatalog), false);
  assert.equal(usesSource('ui', 'dev/tests/helpers.mjs', ui, options.nativeCatalog), true);
});

test('documentation has its own check and never expands the scope of source changes', () => {
  const docs = ['README.md', 'docs/why.md', 'docs/img/Feed view.png', 'docs/examples/main.rs'];
  const plan = impact(docs);
  assert(!plan.all && !plan.uiAll && !plan.uiFiles.size && !plan.native.size);
  assert.deepEqual([...plan.blocks], ['docs']);
  for (const path of docs) {
    assert(usesSource('docs', path), path);
    for (const group of [
      'check-fmt',
      'ui',
      'native',
      'browser',
      'test-unit',
      'build',
      'test-build',
    ])
      assert(!usesSource(group, path), path);
  }

  const ui = 'dev/tests/content.spec.ts';
  const mixed = impact([ui, ...docs]);
  assert(!mixed.all && !mixed.uiAll);
  assert.deepEqual(mixed.uiFiles, new Set([ui]));
  assert.deepEqual(mixed.blocks, new Set(['check-fmt', 'docs']));
  for (const path of ['docs-extra/why.md', 'dev/docs/why.md', 'Cargo.toml', 'app/ui/services.ts']) {
    assert(!usesSource('docs', path));
    for (const paths of [
      [path, ...docs],
      [...docs, path],
    ]) {
      const full = impact(paths);
      assert(full.all && full.blocks.has('docs'), path);
    }
  }
});

test('results are individual, input-specific and ignored after failure or corruption', () => {
  const directory = mkdtempSync(join(tmpdir(), 'feedtorrent-results-'));
  try {
    assert.equal(previous(directory, 'native:posts', 'previous inputs'), null);
    record(directory, 'native:posts', 'previous inputs', true, 0.1);
    record(directory, 'native:organization', 'previous inputs', false, 0.2);
    assert.equal(previous(directory, 'native:posts', 'previous inputs').seconds, 0.1);
    assert.equal(previous(directory, 'native:posts', 'new inputs'), null);
    assert.equal(previous(directory, 'native:organization', 'previous inputs'), null);
    writeFileSync(resultPath(directory, 'native:posts'), '{');
    assert.equal(previous(directory, 'native:posts', 'previous inputs'), null);
    record(directory, 'native:posts', 'previous inputs', true, 0.2, 'run-one');
    assert(previous(directory, 'native:posts', 'previous inputs', 'run-one'));
    assert.equal(previous(directory, 'native:posts', 'previous inputs', 'run-two'), null);
    record(directory, 'native:posts', 'previous inputs', false, 0.3);
    assert.equal(previous(directory, 'native:posts', 'previous inputs'), null);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('validation recognizes equivalent launchers and detects a different tool or SDK', () => {
  const root = mkdtempSync(join(tmpdir(), 'feedtorrent-validation-env-'));
  try {
    const buildTool = join(root, 'cc');
    writeFileSync(buildTool, '#!/bin/sh\n', { mode: 0o755 });
    const a = {
      PATH: process.env.PATH,
      SDKROOT: root,
      TERM_PROGRAM: 'terminal',
      RUST_LOG: 'debug',
    };
    const b = {
      ...a,
      PATH: join(root, 'unused') + ':' + a.PATH,
      TERM_PROGRAM: 'other',
      RUST_LOG: 'info',
    };
    const identity = (env) => validationEnvironment(env, 'make', 'linux');
    assert.deepEqual(identity(a), identity(b));
    assert.notDeepEqual(identity(a), identity({ ...b, PATH: root + ':' + a.PATH }));
    assert.notDeepEqual(identity(a), identity({ ...b, SDKROOT: join(root, 'different-sdk') }));
    const differentBuild = identity({ ...b, RUSTFLAGS: '-C debuginfo=1', CPATH: root });
    assert.deepEqual(identity(a).runtime, differentBuild.runtime);
    assert.notDeepEqual(identity(a).build, differentBuild.build);
    assert.equal(usesBuildEnvironment('build', 'build'), true);
    assert.equal(usesBuildEnvironment('ui', 'ui:case'), false);
    const merge = { ...b, __CFBundleIdentifier: 'com.sublimemerge' };
    assert.deepEqual(identity(a), identity(merge));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  'Apple Git defaults fill missing compiler settings and preserve explicit overrides',
  { skip: process.platform !== 'darwin' },
  () => {
    const env = { ...process.env, CPATH: '/explicit/include' };
    delete env.SDKROOT;
    useXcodeBuildDefaults(env);
    assert.equal(env.CPATH, '/explicit/include');
    assert.match(env.SDKROOT, /[.]sdk$/);
  },
);
