import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { hostname, release } from 'node:os';
import { performance } from 'node:perf_hooks';
import { assertPortsAvailable, nativePorts } from './test-ports.mjs';
import {
  digest,
  fingerprint,
  input,
  sources,
  split,
  stamp,
  treeFiles,
  withoutRepositoryEnvironment,
} from './validation-inputs.mjs';
import {
  commitUI,
  impact,
  isDocumentation,
  uiSpec,
  usesSource,
  validationTooling,
} from './validation-impact.mjs';
import { formatTooling, webFormatSource } from './format-scope.mjs';
import { previous, readResult, record } from './validation-results.mjs';
import {
  commandOutput,
  resolveExecutable,
  useXcodeBuildDefaults,
  usesBuildEnvironment,
  validationEnvironment,
} from './validation-environment.mjs';

const argv = process.argv.slice(2);
const separator = argv.indexOf('--');
const filters = separator < 0 ? [] : argv.splice(separator).slice(1);
const args = new Set(argv);
const captureUI = args.delete('--capture-ui');
const captureNative = args.delete('--capture-native');
const capture = captureUI || captureNative;
const staged = args.delete('--staged');
const status = args.delete('--status');
const all = args.delete('--all');
const quickCommit = staged && !all;
const focused = [...args].find((arg) => arg.startsWith('--only='));
args.delete(focused);
if (
  args.size ||
  (staged && (focused || capture)) ||
  (capture && (focused || status || all)) ||
  (captureUI && captureNative) ||
  (separator >= 0 && !capture)
)
  throw Error('Usage: validate.mjs [--status] [--staged] [--all] [--only=kind:path]');
const originalEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
const commonOptions = { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 };
const git = (...argv) =>
  execFileSync('git', argv, { ...commonOptions, env: originalEnv }).trimEnd();
const root = git('rev-parse', '--show-toplevel');
process.chdir(root);
// The selected index is retained only for source verification. Test fixtures own their Git context.
const env = withoutRepositoryEnvironment(originalEnv);
delete env.GIT_OPTIONAL_LOCKS;
const requestedMake = env.FEEDTORRENT_VALIDATION_MAKE || 'make';
const defaultMake = resolveExecutable('make', env);
const appleMake =
  process.platform === 'darwin' && defaultMake === '/usr/bin/make'
    ? commandOutput(env, '/usr/bin/xcrun', '--find', 'make')
    : null;
// Match the compiler defaults Apple Git injects, while honoring explicit overrides.
if (appleMake) useXcodeBuildDefaults(env);
const make =
  requestedMake === 'make' || requestedMake === '/usr/bin/make'
    ? appleMake || defaultMake || requestedMake
    : resolveExecutable(requestedMake, env) || requestedMake;
const localJobs = process.platform === 'darwin' ? '3' : '2';
const nativeJobs = env.FEEDTORRENT_VALIDATION_NATIVE_JOBS || localJobs;
const uiJobs = env.FEEDTORRENT_VALIDATION_UI_JOBS || localJobs;
if (
  ![nativeJobs, uiJobs].every(
    (value) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)),
  )
)
  throw Error('Validation worker counts must be positive integers.');
for (const name of Object.keys(env)) {
  if (
    /^(?:FEEDTORRENT_VALIDATION_|FEEDTORRENT_(?:UI_|TEST_|BROWSER_)|MAKEFLAGS$|MAKEOVERRIDES$|MFLAGS$|GNUMAKEFLAGS$|UNIT_ARGS$|UI_ARGS$|NATIVE_SUITES$)/.test(
      name,
    )
  )
    delete env[name];
}
delete env.NODE_OPTIONS;
delete env.FEEDTORRENT_ISOLATED_UI_JOBS;

const base = resolve('.runtime/validation');
const lock = join(base, 'lock');
const start = performance.now();
let directory,
  work,
  interrupted,
  child,
  ownsLock = false;
const totals = { reused: 0, ran: 0 };
let nativeCatalog = [];
let browserPaths;
let buildEnvironment;
let formatEnvironment;
const settings = { staged, originalEnv };
const block = (id, command = ['make', id]) => ({ id, command });
const node = (script, ...flags) => [process.execPath, script, ...flags];
const isBSD = process.platform === 'openbsd';
const nativeBinary = 'target/release/feedtorrent';

function stop(signal) {
  interrupted ??= signal;
  if (child?.pid) {
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}

function run(argv, additional = {}) {
  if (interrupted) throw Error(`Validation interrupted by ${interrupted}`);
  const [command, ...parameters] = argv;
  return new Promise((resolve, reject) => {
    child = spawn(command === 'make' ? make : command, parameters, {
      env: { ...env, ...additional },
      stdio: 'inherit',
      detached: true,
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      child = null;
      if (code === 0 && !interrupted) resolve();
      else reject(Error(`${argv.join(' ')} failed (${signal ?? interrupted ?? code})`));
    });
  });
}

function acquire() {
  mkdirSync(base, { recursive: true });
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let pid;
    try {
      pid = Number(readFileSync(join(lock, 'pid'), 'utf8'));
    } catch {}
    throw Error(
      `Validation is locked${pid ? ` by PID ${pid}` : ''}. Check that the run ended before removing ${lock}.`,
    );
  }
  ownsLock = true;
  writeFileSync(join(lock, 'pid'), String(process.pid));
  work = mkdtempSync(join(base, 'run-'));
}

function artifacts(group) {
  if (group === 'build') return [nativeBinary];
  if (group === 'native')
    return [
      nativeBinary,
      ...treeFiles('target/release/examples').filter((path) => !path.endsWith('.d')),
    ];
  if (group === 'test-platform') return [nativeBinary];
  if (group === 'ui' || group === 'browser')
    return [
      nativeBinary,
      'dist/browser/index.html',
      'dist/client/index.js',
      // Release manifests describe provenance. These scenarios exercise the bundles.
      ...treeFiles('dist/browser').filter((path) => path !== 'dist/browser/browser-build.json'),
      ...treeFiles('dist/client').filter((path) => path !== 'dist/client/client-build.json'),
    ];
  return [];
}

// Older results included the validator itself. Reconstruct the exact old key
// from this HEAD's tooling and the current application, suite and artifacts.
// Never rewrite the journal or promote a failed result during the transition.
const originalSources = new Map();
function legacySources(snapshot, group) {
  const unrelated = new Set([...validationTooling, ...formatTooling]);
  if (group !== 'native') {
    for (const suite of nativeCatalog) unrelated.add(`dev/tests/${suite}.mjs`);
  }
  const restore = snapshot.changed.filter((path) => unrelated.has(path));
  const missing = restore.filter((path) => !originalSources.has(path));
  if (missing.length) {
    for (const path of missing) originalSources.set(path, null);
    for (const line of git('ls-tree', snapshot.head, '--', ...missing).split('\n')) {
      if (!line) continue;
      const [meta, path] = line.split('\t');
      const [mode, type, object] = meta.split(' ');
      if (type !== 'blob') continue;
      const bytes = execFileSync('git', ['cat-file', 'blob', object], { env: originalEnv });
      originalSources.set(path, [path, '::' + parseInt(mode, 8), digest(bytes)]);
    }
  }
  return snapshot.entries
    .filter(
      ([path]) =>
        !restore.includes(path) &&
        !isDocumentation(path) &&
        !uiSpec(path) &&
        !(group === 'native' && nativeCatalog.some((name) => path === `dev/tests/${name}.mjs`)),
    )
    .concat(restore.map((path) => originalSources.get(path)).filter(Boolean))
    .sort(([a], [b]) => a.localeCompare(b));
}

function estimates(snapshot, group, items, platform, { report = true } = {}) {
  const built = [...new Set(artifacts(group))].sort().map(input);
  const canReuse = built.every(([, stamp]) => stamp !== null) && !snapshot.dirtySubmodules;
  const keys = new Map(),
    pending = [],
    reasons = new Map();
  const common = [],
    nativeInputs = [];
  for (const entry of snapshot.entries) {
    if (usesSource(group, entry[0], undefined, nativeCatalog)) common.push(entry);
    else if (group === 'native') nativeInputs.push(entry);
  }
  const dependencies = dependencyStamps(group);
  const ownStamps = new Map();
  let legacy;
  for (const item of items) {
    const own = item.spec ? snapshot.entries.find(([path]) => item.spec === path) : undefined;
    const spec = own ? [own] : [];
    const scoped =
      group === 'native'
        ? nativeInputs.filter(([path]) => usesSource(group, path, item.spec, nativeCatalog))
        : spec;
    ownStamps.set(
      item.id,
      scoped.map(([path, value]) => [path, value]),
    );
    const makeKey = (version, sources, specific) =>
      fingerprint([
        version,
        item.id,
        platform,
        (group === 'check-fmt' ? formatEnvironment : null) ??
          (usesBuildEnvironment(group, item.id) ? buildEnvironment : null),
        dependencies,
        [...sources, ...specific].map(([path, stat, hash]) => [path, stat?.split(':')[2], hash]),
        built.map(([path, stat, hash]) => [path, stat?.split(':')[2], hash]),
      ]);
    const key = '4:' + makeKey(4, common, scoped);
    keys.set(item.id, key);
    const result = readResult(directory, item.id);
    let reason;
    if (capture) reason = 'explicit run';
    else if (!canReuse) reason = 'missing artifacts or local submodule changes';
    else if (!result) reason = 'no valid result in this HEAD cycle';
    else if (!result.passed) reason = 'last attempt did not pass';
    else if (
      result.key !== key &&
      (result.key.startsWith('4:') ||
        ['check-fmt', 'test-build', 'docs'].includes(group) ||
        result.key !== makeKey(3, (legacy ??= legacySources(snapshot, group)), spec))
    )
      reason = 'inputs changed';
    if (reason) {
      pending.push(item);
      reasons.set(item.id, reason);
    }
  }
  const reused = items.length - pending.length;
  if (report) {
    console.log(`${group}: ${reused} current, ${pending.length} pending`);
    if (status) for (const item of pending) console.log(`  ${item.id} (${reasons.get(item.id)})`);
    totals.reused += reused;
  }
  const stamps = [...common, ...built, ...dependencies]
    .filter(([, identity]) => identity !== null)
    .map(([path, identity]) => [path, identity]);
  return { keys, pending, stamps, ownStamps };
}

function dependencyStamps(group) {
  const paths =
    group === 'docs'
      ? []
      : ['dev/node_modules/.feedtorrent-ready', 'dev/node_modules/.package-lock.json'];
  if (group === 'check-fmt') paths.push('dev/node_modules/prettier/package.json');
  if (['build', 'native', 'test-unit', 'check-clippy', 'test-platform'].includes(group))
    paths.push('.tools/native/.ready');
  if (group === 'ui' || group === 'browser') {
    if (!browserPaths) {
      const require = createRequire(resolve('dev/package.json'));
      const { firefox, webkit } = require('playwright');
      const chrome =
        process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : '/opt/google/chrome/chrome';
      browserPaths = [chrome, firefox.executablePath(), webkit.executablePath()];
    }
    return [
      ...paths.map((path) => [path, stamp(path)]),
      ...browserPaths.map((path) => [path, stamp(path)]),
    ];
  }
  return paths.map((path) => [path, stamp(path)]);
}

function catalog() {
  const line = readFileSync('Makefile', 'utf8').match(/^ALL_NATIVE_SUITES\s*=\s*(.+)$/m);
  if (!line) throw Error('Cannot read native test catalog');
  return line[1].trim().split(/\s+/);
}

function collectUI() {
  const list = execFileSync(
    process.execPath,
    ['dev/scripts/ui.mjs', ...(captureUI ? filters : []), '--list'],
    {
      ...commonOptions,
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  const result = list
    .trim()
    .split('\n')
    .map((line) => {
      const match = line.match(/^\[[^\]]+\] › ((.+\.spec\.ts) › .+)$/);
      if (!match) throw Error(`Cannot identify UI test: ${line}`);
      return { id: 'ui:' + line, spec: 'dev/tests/' + match[2], name: match[1] };
    });
  if (new Set(result.map((test) => test.id)).size !== result.length)
    throw Error('Duplicate UI test identity');
  if (quickCommit) {
    const names = new Set(result.map((test) => test.name));
    for (const name of commitUI)
      if (!names.has(name)) throw Error(`Missing pre-commit UI test: ${name}`);
  }
  return result;
}

function uiDependenciesReady() {
  return [
    'dev/node_modules/playwright/cli.js',
    'dev/node_modules/node-datachannel/build/Release/node_datachannel.node',
  ].every((path) => existsSync(path));
}

function browserCases() {
  const modes = quickCommit ? ['cross'] : ['extended', 'cross'];
  return modes.flatMap((mode) =>
    ['chromium', 'firefox', 'webkit'].map((engine) => ({
      ...block(`browser:${mode}:${engine}`, node('dev/tests/browser.mjs')),
      env: {
        FEEDTORRENT_BROWSER_ENGINES: engine,
        ...(mode === 'extended'
          ? { FEEDTORRENT_BROWSER_EXTENDED: '1', FEEDTORRENT_BROWSER_NATIVE: '1' }
          : { FEEDTORRENT_BROWSER_CROSS: '1' }),
      },
    })),
  );
}

function select(snapshot, allNative) {
  if (focused === '--only=hook') {
    const groups = new Map([...impact(validationTooling).blocks].map((id) => [id, [block(id)]]));
    return { groups, ui: null, reason: 'validation tooling' };
  }
  const plan = impact(snapshot.changed, {
    all,
    dirtySubmodules: snapshot.dirtySubmodules,
    nativeCatalog: allNative,
  });
  if (focused && !/^(?:ui:[^/]+\.spec\.ts|native:[\w-]+)$/.test(focused.slice(7)))
    throw Error('Use --only=hook, --only=ui:file.spec.ts or --only=native:suite');
  const set = (name) => plan.all || plan.blocks.has(name);
  const groups = new Map();
  for (const id of [
    'check-fmt',
    'check-clippy',
    'check-web',
    'host-wasm',
    'test-unit',
    'test-build',
    'test-platform',
    'build',
    'docs',
  ]) {
    if (
      id === 'docs'
        ? plan.blocks.has(id)
        : set(id) && (id !== 'test-platform' || isBSD) && (id !== 'host-wasm' || !isBSD)
    )
      groups.set(id, [block(id, id === 'docs' ? null : undefined)]);
  }
  const native = allNative.filter((name) => plan.all || plan.native.has(name));
  if (native.length)
    groups.set(
      'native',
      native.map((name) => ({ id: 'native:' + name, spec: `dev/tests/${name}.mjs` })),
    );
  if (!isBSD && set('browser')) groups.set('browser', browserCases());
  let ui = !isBSD && (plan.uiAll || plan.uiFiles.size > 0) ? plan : null;
  if (focused) {
    groups.clear();
    const [kind, name] = focused.slice(7).split(':');
    if (kind === 'native') {
      if (!allNative.includes(name)) throw Error(`Unknown native suite: ${name}`);
      groups.set('native', [{ id: 'native:' + name, spec: `dev/tests/${name}.mjs` }]);
      ui = null;
    } else {
      if (isBSD) throw Error('Playwright UI tests are unavailable on OpenBSD.');
      ui = { uiAll: false, uiFiles: new Set(['dev/tests/' + name]) };
    }
  }
  if (capture) {
    groups.clear();
    ui = captureUI ? { uiAll: true, uiFiles: new Set() } : null;
    if (captureNative) {
      if (
        !filters.length ||
        new Set(filters).size !== filters.length ||
        filters.some((name) => !allNative.includes(name))
      )
        throw Error('Invalid or empty native suite selection');
      groups.set(
        'native',
        filters.map((name) => ({ id: 'native:' + name, spec: `dev/tests/${name}.mjs` })),
      );
    }
  }
  return {
    groups,
    ui,
    reason: focused || capture ? 'explicit development selection' : plan.reason,
  };
}

function verify(snapshot) {
  if (sources(settings).signature !== snapshot.signature)
    throw Error('Validation inputs changed during execution. Run validation again.');
}

function checkDocumentation(snapshot) {
  const options = { env: originalEnv, stdio: 'inherit' };
  const flags = staged ? ['--cached'] : [];
  const paths = snapshot.changed.filter(isDocumentation);
  execFileSync(
    'git',
    ['--literal-pathspecs', 'diff', '--check', ...flags, snapshot.head, '--', ...paths],
    options,
  );
  if (staged) return;

  const untracked = split(git('ls-files', '--others', '--exclude-standard', '-z'));
  for (const path of untracked.filter(isDocumentation)) {
    const diff = spawnSync(
      'git',
      ['diff', '--no-index', '--check', '--', '/dev/null', path],
      options,
    );
    if (diff.error) throw diff.error;
    if (diff.status !== 0 && diff.status !== 1) throw Error(`Documentation check failed: ${path}`);
  }
}

async function execute(snapshot, group, items, platform, allNative) {
  const { pending, keys, stamps, ownStamps } = estimates(snapshot, group, items, platform);
  if (status || !pending.length) return;
  if (group === 'native' || group === 'ui') {
    const tests = Object.fromEntries(
      pending.map(({ id }) => [id, { key: keys.get(id), stamps: ownStamps.get(id) }]),
    );
    const journal = join(work, 'journal.json');
    writeFileSync(journal, JSON.stringify({ directory, attempt: work, items: tests, stamps }));
    const argv =
      group === 'ui'
        ? node('dev/scripts/ui.mjs', ...(captureUI ? filters : []))
        : node(
            'dev/scripts/native.mjs',
            '--all',
            allNative.join(' '),
            '--jobs',
            nativeJobs,
            '--',
            ...pending.map(({ id }) => id.slice(7)),
          );
    if (group === 'native')
      await assertPortsAvailable(nativePorts(pending.map(({ id }) => id.slice(7))));
    await run(argv, {
      FEEDTORRENT_VALIDATION_JOURNAL: journal,
      FEEDTORRENT_ISOLATED_UI_JOBS: uiJobs,
    });
    verify(snapshot);
    for (const { id } of pending) {
      if (!previous(directory, id, keys.get(id), work))
        throw Error(`Missing stable passing result for ${id}`);
    }
    totals.ran += pending.length;
    return;
  }

  for (const item of pending) {
    const started = performance.now();
    let key = keys.get(item.id);
    console.log(item.id);
    try {
      if (group === 'check-fmt') {
        // Use the verified snapshot even when the hook was given an alternate index.
        const files = join(work, 'format-files.json');
        const paths = snapshot.entries
          .filter(
            ([path, , , mode]) => webFormatSource(path) && ['100644', '100755'].includes(mode),
          )
          .map(([path]) => path);
        writeFileSync(files, JSON.stringify(paths));
        await run(item.command, { FEEDTORRENT_FORMAT_FILES: files });
      } else if (item.command) await run(item.command, item.env);
      else checkDocumentation(snapshot);
      if (
        snapshot.entries.some(
          ([path, value]) =>
            value !== null &&
            usesSource(group, path, undefined, nativeCatalog) &&
            stamp(path) !== value,
        )
      )
        throw Error(`Validation inputs changed while running ${item.id}`);
      if (
        artifacts(group).some(
          (path) => !stamps.some(([f, original]) => f === path && stamp(path) === original),
        )
      )
        throw Error(`Artifacts changed while running ${item.id}`);
      // A Make target can install its locked tools before running the actual check.
      key = estimates(snapshot, group, [item], platform, { report: false }).keys.get(item.id);
      record(directory, item.id, key, true, (performance.now() - started) / 1000);
      totals.ran++;
    } catch (error) {
      record(directory, item.id, key, false, (performance.now() - started) / 1000);
      throw error;
    }
    verify(snapshot);
  }
}

async function main() {
  if (captureUI && filters.includes('--list')) {
    if (!uiDependenciesReady()) await run(['make', 'test-deps']);
    await run(node('dev/scripts/ui.mjs', ...filters));
    return;
  }
  const snapshot = sources(settings);
  const allNative = (nativeCatalog = catalog());
  const { groups, ui, reason } = select(snapshot, allNative);
  directory = join(base, snapshot.head);
  console.log(
    `FeedTorrent validation: ${staged ? 'index' : 'working tree'}, ${snapshot.head.slice(0, 7)} (${reason})`,
  );
  if (!status) acquire();

  const toolEnvironment = validationEnvironment(env, make);
  const platform = fingerprint([
    hostname(),
    process.platform,
    process.arch,
    release(),
    process.version,
    toolEnvironment.runtime,
  ]);
  buildEnvironment = fingerprint([
    toolEnvironment.build,
    commandOutput(env, 'rustc', '-Vv'),
    commandOutput(env, 'cargo', '--version'),
  ]);
  if (groups.has('check-fmt')) {
    formatEnvironment = fingerprint([buildEnvironment, commandOutput(env, 'rustfmt', '--version')]);
    await execute(snapshot, 'check-fmt', groups.get('check-fmt'), platform, allNative);
  }
  if (ui) {
    if (!uiDependenciesReady()) {
      if (status) throw Error('Install test dependencies to enumerate Playwright cases.');
      await run(['make', 'test-deps']);
    }
    const removed = [...ui.uiFiles].some((file) => !existsSync(file));
    const collected = collectUI();
    // A deleted spec has no current case. Any changed spec still present must collect.
    for (const file of ui.uiFiles) {
      if (existsSync(file) && !collected.some((entry) => entry.spec === file))
        throw Error(`No UI tests collected for ${file}`);
    }
    const items = collected.filter(
      (item) =>
        (ui.uiAll || removed || ui.uiFiles.has(item.spec)) &&
        (!quickCommit || commitUI.has(item.name)),
    );
    if (items.length) groups.set('ui', items);
  }

  // Checks and contracts run before integrations. All integrations share one build.
  for (const [group, items] of groups) {
    if (!['check-fmt', 'native', 'test-platform', 'ui', 'browser', 'build'].includes(group))
      await execute(snapshot, group, items, platform, allNative);
  }
  if (!status) {
    const needs = (group) =>
      groups.has(group) &&
      estimates(snapshot, group, groups.get(group), platform, { report: false }).pending.length > 0;
    const native = needs('native'),
      browser = needs('ui') || needs('browser'),
      desktop = needs('test-platform');
    if (native || browser || desktop || needs('build')) {
      const goals = ['make', 'build', 'test-deps'];
      if (native) goals.push('validation-examples');
      if (browser) goals.push('web');
      await run(goals);
      verify(snapshot);
      if (groups.has('build')) {
        const { keys, pending } = estimates(snapshot, 'build', groups.get('build'), platform);
        for (const { id } of pending) record(directory, id, keys.get(id), true, 0);
        totals.ran += pending.length;
      }
    }
  } else if (groups.has('build')) {
    estimates(snapshot, 'build', groups.get('build'), platform);
  }
  for (const group of ['native', 'test-platform', 'ui', 'browser']) {
    if (groups.has(group)) await execute(snapshot, group, groups.get(group), platform, allNative);
  }
  verify(snapshot);
  console.log(
    `Validation: ${totals.reused} reused, ${totals.ran} passed, ${((performance.now() - start) / 1000).toFixed(1)} s`,
  );
}

const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
for (const signal of signals) process.on(signal, () => stop(signal));
try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = interrupted === 'SIGINT' ? 130 : interrupted === 'SIGTERM' ? 143 : 1;
} finally {
  if (work) rmSync(work, { recursive: true, force: true });
  if (ownsLock) rmSync(lock, { recursive: true, force: true });
}
