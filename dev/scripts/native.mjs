import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Unknown suites require an empty host until their transitive fixtures are audited.
const isolated = new Set([
  'bep44',
  'bep50',
  'tls',
  'edge-cases',
  'open-cwd',
  'posts',
  'publishing',
  'key-vault',
  'retention',
  'organization',
  'storage',
  'creation',
  'images',
  'startup',
  'first-run',
  'replica-identity',
  'source-preview',
  'dht-gateway',
  'dht-gateway-write',
  'dht-gateway-notify',
  'program-version',
  'application-updates',
]);
const ports = new Set(['private', 'peers', 'webtorrent', 'http-ports']);
export const resources = (suite) =>
  ports.has(suite) ? ['default-http-ports'] : isolated.has(suite) ? [] : ['*'];
export function selection(all, suites, jobs = 1) {
  if (!Number.isSafeInteger(jobs) || jobs < 1)
    throw Error('NATIVE_TEST_JOBS must be a positive integer');
  if (!all.length || new Set(all).size !== all.length || all.some((s) => !/^[-a-z0-9]+$/.test(s)))
    throw Error('Invalid native suite catalog');
  if (!suites.length) throw Error('No native suites selected.');
  if (new Set(suites).size !== suites.length) throw Error('Duplicate native suites selected.');
  for (const suite of suites)
    if (!all.includes(suite)) throw Error('Unknown native suite: ' + suite);
  return suites;
}
export function privilegedGroupSignal(
  suite,
  pid,
  signal,
  platform = process.platform,
  env = process.env,
) {
  return suite === 'private' &&
    platform === 'darwin' &&
    env.GITHUB_ACTIONS === 'true' &&
    env.FEEDTORRENT_CI_MACOS_MULTICAST === 'sudo'
    ? ['-n', '--', '/bin/kill', '-' + signal.slice(3), '--', String(-pid)]
    : null;
}
function signalGroup({ suite, child }, signal) {
  const elevated = privilegedGroupSignal(suite, child.pid, signal);
  if (elevated) {
    const result = spawnSync('sudo', elevated, { stdio: 'pipe' });
    if (result.status === 0) return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (e) {
    if (e.code !== 'ESRCH') console.error('Cannot stop suite process group:', e.message);
  }
}
export async function runNative({
  all,
  suites,
  jobs = 1,
  root = process.cwd(),
  directory,
  signal,
  output = true,
  onStart = () => {},
  onResult = () => {},
}) {
  selection(all, suites, jobs);
  await mkdir(directory, { recursive: true });
  const started = performance.now(),
    pending = [...suites],
    active = new Map(),
    results = [];
  let failed = false,
    canceled = false,
    termination;
  const persist = async () => {
    const temp = join(directory, 'native-summary.tmp');
    await writeFile(
      temp,
      JSON.stringify(
        {
          jobs,
          selected: suites,
          seconds: (performance.now() - started) / 1000,
          canceled,
          results,
          pending: [...pending],
          running: [...active.keys()],
        },
        null,
        2,
      ) + '\n',
    );
    await rename(temp, join(directory, 'native-summary.json'));
  };
  const compatible = (suite) => {
    const requested = resources(suite);
    return [...active.keys()].every((other) => {
      const held = resources(other);
      return (
        !held.includes('*') && !requested.includes('*') && !held.some((r) => requested.includes(r))
      );
    });
  };
  const stop = () => {
    canceled = failed = true;
    for (const value of active.values()) signalGroup(value, 'SIGTERM');
    termination = setTimeout(() => {
      for (const value of active.values()) signalGroup(value, 'SIGKILL');
    }, 5000);
  };
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try {
    while (pending.length || active.size) {
      while (!failed && active.size < jobs) {
        const index = pending.findIndex(compatible);
        if (index < 0) break;
        const suite = pending.splice(index, 1)[0],
          dir = join(directory, 'native', suite);
        await mkdir(dir, { recursive: true });
        const stdout = createWriteStream(join(dir, 'stdout.log')),
          stderr = createWriteStream(join(dir, 'stderr.log'));
        const child = spawn(process.execPath, [join(root, 'dev/tests', suite + '.mjs')], {
          cwd: root,
          env: { ...process.env, FEEDTORRENT_TEST_RUN_DIR: dir },
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const drained = Promise.all([finished(stdout), finished(stderr)]);
        drained.catch(() => {
          failed = true;
          signalGroup({ suite, child }, 'SIGTERM');
        });
        child.stdout.pipe(stdout);
        child.stderr.pipe(stderr);
        if (output)
          for (const stream of [child.stdout, child.stderr])
            createInterface({ input: stream }).on('line', (line) =>
              console.log(`[${suite}] ${line}`),
            );
        child.once('exit', (code, signal) => {
          if (code !== 0 || signal) {
            failed = true;
            signalGroup({ suite, child }, 'SIGKILL');
          }
        });
        const start = performance.now();
        const done = new Promise((resolve) => {
          let error;
          child.once('error', (e) => (error = e.message));
          child.once('close', async (code, signal) => {
            try {
              await drained;
            } catch (e) {
              error = e.message;
            }
            resolve({
              suite,
              code,
              signal,
              error,
              resources: resources(suite),
              seconds: (performance.now() - start) / 1000,
            });
          });
        });
        active.set(suite, { suite, child, done });
        onStart(suite);
      }
      await persist();
      if (!active.size) break;
      const result = await Promise.race([...active.values()].map((v) => v.done));
      active.delete(result.suite);
      results.push(result);
      if (result.code !== 0 || result.signal || result.error) failed = true;
      onResult(result, canceled);
      await persist();
    }
    await persist();
    return { ok: !failed && results.length === suites.length, results, pending, canceled };
  } catch (error) {
    stop();
    await Promise.allSettled([...active.values()].map((v) => v.done));
    throw error;
  } finally {
    clearTimeout(termination);
    signal?.removeEventListener('abort', stop);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2),
      read = (name) => {
        const index = args.indexOf(name);
        if (index < 0) throw Error('Missing ' + name);
        const value = args[index + 1];
        args.splice(index, 2);
        return value;
      };
    const all = read('--all').trim().split(/\s+/).filter(Boolean),
      jobs = Number(read('--jobs'));
    let validate = false;
    const separator = args.indexOf('--');
    if (separator >= 0) {
      const options = args.splice(0, separator + 1);
      validate = options.length === 2 && options[0] === '--validate';
      if (!validate && (options.length !== 1 || options[0] !== '--'))
        throw Error('Unknown native runner option');
    }
    selection(all, args, jobs);
    if (!validate) {
      const { runRoot } = await import('../tests/runtime.mjs'),
        controller = new AbortController();
      let interrupted;
      const cancel = (signal) => {
        interrupted = signal;
        controller.abort();
      };
      const int = () => cancel('SIGINT'),
        term = () => cancel('SIGTERM');
      process.on('SIGINT', int);
      process.on('SIGTERM', term);
      try {
        const recordTest = process.env.FEEDTORRENT_VALIDATION_JOURNAL
          ? (await import('./validation-results.mjs')).recordTest
          : () => {};
        const result = await runNative({
          all,
          suites: args,
          jobs,
          directory: runRoot,
          signal: controller.signal,
          onStart: (suite) => recordTest('native:' + suite, false, 0),
          onResult: (result, canceled) => {
            recordTest(
              'native:' + result.suite,
              !canceled && result.code === 0 && !result.signal && !result.error,
              result.seconds,
            );
          },
        });
        process.exitCode = interrupted ? (interrupted === 'SIGINT' ? 130 : 143) : result.ok ? 0 : 1;
      } finally {
        process.off('SIGINT', int);
        process.off('SIGTERM', term);
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
