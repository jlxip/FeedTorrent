import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, toNamespacedPath } from 'node:path';
import { sha } from './application-updates-fixture.mjs';
import { startApp, wait } from './helpers.mjs';
import { stopWindows } from './windows-stop.mjs';

const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
const digest = async (path) => sha(await readFile(path));

function listener(url) {
  const address = new URL(url).host;
  for (const line of execFileSync('netstat.exe', ['-ano', '-p', 'tcp'], {
    encoding: 'utf8',
  }).split('\n')) {
    const fields = line.trim().split(/\s+/);
    const [protocol, local, remote] = fields;
    if (protocol === 'TCP' && local === address && remote === '0.0.0.0:0') {
      const pid = Number(fields.at(-1));
      assert(Number.isSafeInteger(pid) && pid > 0);
      return pid;
    }
  }
  throw Error('Missing listener on ' + address);
}

const exited = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    if (e.code === 'ESRCH') return true;
    throw e;
  }
};

async function lockFile(path) {
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:FT_FILE,'Open','Read','Read'); " +
        "try { [Console]::WriteLine('ready'); [Console]::ReadLine() } finally { $f.Dispose() }",
    ],
    { env: { ...process.env, FT_FILE: path }, windowsHide: true },
  );
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (b) => (logs += b));
  const end = once(child, 'exit');
  const release = async () => {
    child.stdin.end('\n');
    const [code] = await end;
    assert.equal(code, 0, logs);
  };
  try {
    await wait(() => {
      if (child.exitCode !== null) throw Error(logs);
      return logs.includes('ready');
    }, 'read handle on executable');
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

async function reconnect(app, operation) {
  return wait(async () => {
    try {
      const root = await fetch(app.url + '/');
      const cookie = root.headers.get('set-cookie').split(';')[0];
      await root.arrayBuffer();
      const response = await fetch(app.url + '/api/updates', { headers: { Cookie: cookie } });
      const view = await response.json();
      return view.completed?.operation === operation && view;
    } catch {
      return false;
    }
  }, 'restarted server for ' + operation);
}

export async function windowsHandoffs({
  root,
  fixture,
  original,
  originalHash,
  pass,
  enabled,
  install,
}) {
  const env = { ...fixture.env, FEEDTORRENT_UPDATE_SENTINEL: 'preserved' };
  const journal = (place) => join(place, 'user', 'updates', 'install.json');
  async function run(place, mode, previous) {
    const binary = join(place, 'feedtorrent.exe');
    const user = join(place, 'user');
    const receipt = join(user, 'fixture-restarted.json');
    if (!previous) {
      await mkdir(place);
      await copyFile(original, binary);
    }
    const { program } = await fixture.packageRelease('v99.0.0', mode);
    const app = await startApp(place, ['--data-dir', user], {
      binary,
      env,
      cwd: root,
      defaultDownloads: true,
    });
    let other, release, pid;
    try {
      await writeFile(join(user, 'fixture-only'), 'isolated profile');
      const before = await app.api('/api/updates');
      if (previous) {
        assert.equal(before.completed?.operation, previous);
        assert.equal(before.completed.status, 'recovered');
        assert.equal(await digest(before.completed.recovery), originalHash);
        assert.equal((await read(journal(place))).backup, before.completed.recovery);
        const local = relative(
          toNamespacedPath(place),
          toNamespacedPath(before.completed.recovery),
        );
        assert(!isAbsolute(local) && !local.startsWith('..'));
      }
      if (mode === 'locked') {
        other = await startApp(join(root, 'second profile'), [], { binary, env });
        release = await lockFile(binary);
      }
      const generation = join(user, 'previous', 'fixture-generation');
      if (mode === 'post-launch-fail') {
        await mkdir(join(user, 'previous'), { recursive: true });
        await writeFile(generation, 'prior format');
      }
      const operation = await install(app);
      await wait(async () => {
        if (app.child.exitCode !== null) return true;
        const current = await app.api('/api/updates').catch(() => null);
        if (current?.phase === 'idle' && current.error) throw Error(current.error);
        return false;
      }, mode + ' original process exit');
      assert.equal(app.child.exitCode, 0, app.logs);
      let view;
      if (mode !== 'post-launch-fail') {
        view = await reconnect(app, operation);
        pid = listener(app.url);
        assert.notEqual(pid, app.child.pid);
        assert.notEqual(view.instance, before.instance);
        assert.equal(await digest(view.completed.recovery), originalHash);
      }
      if (mode === 'locked' || mode === 'exec-fail') {
        assert.equal(view.completed.status, 'recovered');
        assert.equal(view.current, before.current);
        assert.equal(await digest(binary), originalHash);
        // A locked destination prevents the rename. With the execute ACL
        // the rename succeeds, then CreateProcess must fail.
        const { stage } = await read(journal(place));
        const source = join(stage, 'feedtorrent-v99.0.0-' + fixture.target, 'feedtorrent.exe');
        if (mode === 'locked') {
          assert.equal((await other.api()).ready, true);
          assert.equal(await digest(source), sha(program));
        } else await assert.rejects(() => readFile(source), { code: 'ENOENT' });
        return operation;
      }
      const started = await wait(() => read(receipt).catch(() => false), mode + ' receipt');
      if (mode === 'post-launch-fail') {
        await wait(() => exited(started.pid), 'failed candidate exit');
        assert.equal((await read(join(user, 'format.json'))).version, 999);
        assert.equal(await readFile(generation, 'utf8'), 'prior format');
        await assert.rejects(() => fetch(app.url + '/'));
      } else {
        assert.equal(started.pid, pid);
        assert.equal(view.current, 'v99.0.0');
        assert.equal(view.completed.status, 'installed');
      }
      assert.notEqual(started.pid, app.child.pid);
      assert.equal(relative(root, started.cwd), '');
      assert.equal(started.sentinel, 'preserved');
      assert.equal(started.argv.at(-1), '--no-open');
      assert(started.argv.includes('--isolated'));
      assert.equal(started.argv[started.argv.indexOf('--data-dir') + 1], user);
      assert.equal(started.argv[started.argv.indexOf('--http-port') + 1], new URL(app.url).port);
      assert.equal(await digest(binary), sha(program));
      const record = await read(journal(place));
      assert.equal(record.operation, operation);
      assert.equal(record.status, mode === 'post-launch-fail' ? 'restarting' : 'installed');
      assert.equal(await digest(record.backup), originalHash);
    } finally {
      try {
        await release?.();
        if (!pid && app.child.exitCode === 0) {
          const started = await read(receipt).catch(() => null);
          if (started?.sentinel === 'preserved' && started.argv.includes(user)) pid = started.pid;
        }
        if (pid && !exited(pid)) {
          await stopWindows(pid);
          await wait(() => exited(pid), 'updated application shutdown');
        }
      } finally {
        await Promise.all([other?.stop(), app.stop()]);
      }
    }
  }
  if (enabled('instances') || enabled('locked')) {
    await run(join(root, 'locked'), 'locked');
    pass(
      'locked executable relaunches the intact previous version and leaves the other profile live',
    );
  }
  const place = join(root, 'portable');
  if (enabled('recovery') || enabled('move')) {
    const recovered = await run(place, 'exec-fail');
    pass('failed process creation restores the verified executable under a new PID');
    if (enabled('move')) {
      const copy = join(root, 'segunda instalación');
      const hash = await digest(journal(place));
      await cp(place, copy, { recursive: true });
      await run(copy, 'success', recovered);
      assert.equal(await digest(journal(place)), hash);
      assert.equal(await digest((await read(journal(place))).backup), originalHash);
      pass(
        'relocated journal and backup support the next update without modifying the source copy',
      );
    }
  }
  if (enabled('success') && !enabled('move')) await run(join(root, 'success'), 'success');
  if (enabled('success') || enabled('move'))
    pass('new PID, exact port, CWD, environment, arguments, operation, version and backup');
  if (enabled('post-launch')) {
    await run(join(root, 'post-launch'), 'post-launch-fail');
    pass(
      'failure after creating the new process preserves the new format, binary and recovery copy',
    );
  }
}
