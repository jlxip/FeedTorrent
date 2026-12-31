import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runNative, selection, resources, privilegedGroupSignal } from '../scripts/native.mjs';
async function fixture(suites, content) {
  const root = await mkdtemp(join(tmpdir(), 'feedtorrent-native-runner-'));
  await mkdir(join(root, 'dev/tests'), { recursive: true });
  for (const suite of suites)
    await writeFile(join(root, 'dev/tests', suite + '.mjs'), content(suite));
  return { root, directory: join(root, 'reports'), all: suites, suites, output: false };
}
const script = (suite, delay = 70) =>
  `import{appendFileSync,writeFileSync}from'node:fs';import{join}from'node:path';const log=join(process.cwd(),'events');const event=type=>appendFileSync(log,JSON.stringify({suite:${JSON.stringify(suite)},type,at:Date.now(),directory:process.env.FEEDTORRENT_TEST_RUN_DIR})+'\\n');event('start');console.log('out '+${JSON.stringify(suite)});console.error('err '+${JSON.stringify(suite)});await new Promise(r=>setTimeout(r,${delay}));writeFileSync(join(process.env.FEEDTORRENT_TEST_RUN_DIR,'shared-name.json'),${JSON.stringify(suite)});event('end');`;
async function events(f) {
  return (await readFile(join(f.root, 'events'), 'utf8'))
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s));
}
test('a linked run directory gives native fixtures a physical source path', async () => {
  const { root, directory } = await fixture([], script);
  try {
    await mkdir(directory);
    const alias = join(root, 'alias');
    await symlink(directory, alias, 'junction');
    const helpers = new URL('./helpers.mjs', import.meta.url);
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        'import { temporary } from ' +
          JSON.stringify(helpers.href) +
          '; console.log(await temporary());',
      ],
      {
        env: { ...process.env, FEEDTORRENT_TEST_RUN_DIR: alias },
        encoding: 'utf8',
      },
    );
    assert.equal(child.status, 0, child.stderr);
    const path = child.stdout.trim();
    assert.equal(path, await realpath(path));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test('catalog and filters fail before execution; new unaudited suites require exclusivity', () => {
  for (const [all, suites, jobs] of [
    [['bep44'], [], 1],
    [['bep44'], ['unknown'], 1],
    [['bep44'], ['bep44', 'bep44'], 1],
    [['bep44'], ['bep44'], 0],
    [['bep44'], ['bep44'], 1.5],
    [['bad/path'], ['bad/path'], 1],
  ])
    assert.throws(() => selection(all, suites, jobs));
  assert.deepEqual(resources('new-suite'), ['*']);
});
test('two workers run every selected suite once, isolate reports and honor ports and whole-host exclusion', async () => {
  const f = await fixture(['bep44', 'private', 'peers', 'bep50', 'network', 'publishing'], (s) =>
    script(s),
  );
  try {
    const result = await runNative({ ...f, jobs: 2 });
    assert(result.ok);
    assert.equal(result.results.length, f.suites.length);
    const trace = await events(f),
      active = new Set();
    let max = 0;
    for (const e of trace) {
      if (e.type === 'start') {
        for (const other of active) {
          assert(!resources(e.suite).includes('*'));
          assert(!resources(other).includes('*'));
          assert(!resources(e.suite).some((r) => resources(other).includes(r)));
        }
        active.add(e.suite);
        max = Math.max(max, active.size);
      } else assert(active.delete(e.suite));
    }
    assert.equal(max, 2);
    assert.equal(active.size, 0);
    for (const suite of f.suites) {
      const dir = join(f.directory, 'native', suite);
      assert.equal(await readFile(join(dir, 'shared-name.json'), 'utf8'), suite);
      assert.match(await readFile(join(dir, 'stdout.log'), 'utf8'), new RegExp('out ' + suite));
      assert.match(await readFile(join(dir, 'stderr.log'), 'utf8'), new RegExp('err ' + suite));
    }
    assert.equal(
      new Set(trace.filter((e) => e.type === 'start').map((e) => e.directory)).size,
      f.suites.length,
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
test('one worker preserves requested order', async () => {
  const f = await fixture(['publishing', 'network', 'private'], (s) => script(s, 1));
  try {
    assert((await runNative({ ...f, jobs: 1 })).ok);
    assert.deepEqual(
      (await events(f)).map((e) => e.suite),
      f.suites.flatMap((s) => [s, s]),
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
test('a failing child stops dispatch, drains running work and records all unfinished suites', async () => {
  const f = await fixture(['bep44', 'bep50', 'publishing'], (s) =>
    s === 'bep44' ? 'await new Promise(r=>setTimeout(r,30));process.exit(17);' : script(s, 100),
  );
  try {
    const result = await runNative({ ...f, jobs: 2 });
    assert(!result.ok);
    assert.deepEqual(result.pending, ['publishing']);
    assert.equal(result.results.find((r) => r.suite === 'bep44').code, 17);
    assert.equal(result.results.find((r) => r.suite === 'bep50').code, 0);
    const summary = JSON.parse(await readFile(join(f.directory, 'native-summary.json'), 'utf8'));
    assert.deepEqual(summary.pending, ['publishing']);
    assert.deepEqual(summary.running, []);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
test('cancellation reaches child process groups, including a grandchild, and returns failure', async () => {
  const f = await fixture(
    ['bep44'],
    () =>
      `import{spawn}from'node:child_process';import{writeFileSync}from'node:fs';const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});writeFileSync('pid',String(child.pid));setInterval(()=>{},1000);`,
  );
  const controller = new AbortController();
  let pid;
  try {
    const work = runNative({ ...f, jobs: 1, signal: controller.signal });
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        pid = Number(await readFile(join(f.root, 'pid'), 'utf8'));
        break;
      } catch {
        assert(Date.now() < deadline);
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    controller.abort();
    const result = await work;
    assert(!result.ok);
    assert(result.canceled);
    assert.equal(result.results[0].signal, 'SIGTERM');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    if (pid)
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    await rm(f.root, { recursive: true, force: true });
  }
});

test('a log write failure becomes a failed suite and stops dispatch without orphaning it', async () => {
  const f = await fixture(
    ['bep44', 'bep50'],
    () => "console.log('data');setInterval(()=>{},1000);",
  );
  try {
    await mkdir(join(f.directory, 'native/bep44/stdout.log'), { recursive: true });
    const result = await runNative({ ...f, jobs: 1 });
    assert(!result.ok);
    assert.match(result.results[0].error, /directory|EISDIR/i);
    assert.deepEqual(result.pending, ['bep50']);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test('privileged cleanup is restricted to the existing macOS Actions private fixture', () => {
  const env = { GITHUB_ACTIONS: 'true', FEEDTORRENT_CI_MACOS_MULTICAST: 'sudo' };
  assert.deepEqual(privilegedGroupSignal('private', 1234, 'SIGTERM', 'darwin', env), [
    '-n',
    '--',
    '/bin/kill',
    '-TERM',
    '--',
    '-1234',
  ]);
  for (const [suite, platform, e] of [
    ['peers', 'darwin', env],
    ['private', 'openbsd', env],
    ['private', 'darwin', {}],
    ['private', 'darwin', { ...env, GITHUB_ACTIONS: 'false' }],
  ])
    assert.equal(privilegedGroupSignal(suite, 1234, 'SIGKILL', platform, e), null);
});

test('CLI validation mode cannot be injected through a suite filter to produce a false pass', async () => {
  const f = await fixture(['bep44'], (s) => script(s, 1)),
    runner = resolve('dev/scripts/native.mjs'),
    base = [runner, '--all', 'bep44', '--jobs', '1'];
  try {
    for (const filter of [
      ['bep44', '--validate'],
      ['--', 'bep44', '--validate'],
      ['--validate', '--', 'bep44', '--validate'],
    ]) {
      const r = spawnSync(process.execPath, [...base, ...filter], {
        cwd: f.root,
        encoding: 'utf8',
      });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /Unknown native suite/);
      await assert.rejects(readFile(join(f.root, 'events')));
    }
    const dry = spawnSync(process.execPath, [...base, '--validate', '--', 'bep44'], {
      cwd: f.root,
      encoding: 'utf8',
    });
    assert.equal(dry.status, 0, dry.stderr);
    await assert.rejects(readFile(join(f.root, 'events')));
    const actual = spawnSync(process.execPath, [...base, '--', 'bep44'], {
      cwd: f.root,
      env: { ...process.env, FEEDTORRENT_TEST_RUN_DIR: f.directory },
      encoding: 'utf8',
    });
    assert.equal(actual.status, 0, actual.stderr);
    assert.deepEqual(
      (await events(f)).map((e) => e.type),
      ['start', 'end'],
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test('an abruptly failed suite cannot retain a grandchild that keeps its output pipe open', async () => {
  const childCode =
    "const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync('ready',String(process.pid));setInterval(()=>{},1000);";
  const f = await fixture(
    ['bep44'],
    () =>
      `import{spawn}from'node:child_process';import{existsSync}from'node:fs';spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:'inherit'});while(!existsSync('ready'))await new Promise(r=>setTimeout(r,5));process.exit(17);`,
  );
  const controller = new AbortController(),
    timer = setTimeout(() => controller.abort(), 3000);
  try {
    const result = await runNative({ ...f, jobs: 1, signal: controller.signal });
    assert(!result.ok);
    assert(!result.canceled, 'failed child leaked an output pipe until cancellation');
    assert.equal(result.results[0].code, 17);
    const pid = Number(await readFile(join(f.root, 'ready'), 'utf8')),
      deadline = Date.now() + 1000;
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch (e) {
        assert.equal(e.code, 'ESRCH');
        break;
      }
      assert(Date.now() < deadline, 'failed suite left its grandchild alive');
      await new Promise((r) => setTimeout(r, 5));
    }
  } finally {
    clearTimeout(timer);
    await rm(f.root, { recursive: true, force: true });
  }
});
