import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  chmodSync,
  cpSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const script = resolve('dev/ci/openbsd-result.sh');
function fixture(fn) {
  const cwd = mkdtempSync(join(tmpdir(), 'feedtorrent-openbsd-result-'));
  try {
    fn(cwd, (...args) => spawnSync('sh', [script, ...args], { cwd, encoding: 'utf8' }));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
test('a failed guest returns diagnostics before the host reports its original failure', () =>
  fixture((cwd, run) => {
    const captured = run(
      'capture',
      'sh',
      '-c',
      'printf diagnostic > .runtime/tests/failure.log; exit 7',
    );
    assert.equal(captured.status, 0, captured.stderr);
    assert.equal(readFileSync(join(cwd, '.runtime/tests/failure.log'), 'utf8'), 'diagnostic');
    assert.equal(readFileSync(join(cwd, '.runtime/tests/openbsd-validation.exit'), 'utf8'), '7\n');
    assert.equal(run('check').status, 7);
    assert.equal(run('capture', 'sh', '-c', 'exit 0').status, 0);
    assert.equal(run('check').status, 0);
  }));
test('missing and malformed results cannot promote an OpenBSD package', () =>
  fixture((cwd, run) => {
    assert.notEqual(run('check').status, 0);
    mkdirSync(join(cwd, '.runtime/tests'), { recursive: true });
    for (const value of ['', 'success', '-1', '256', '0\n7']) {
      writeFileSync(join(cwd, '.runtime/tests/openbsd-validation.exit'), value);
      assert.notEqual(run('check').status, 0, value);
    }
    assert.notEqual(run('capture').status, 0);
  }));

test(
  'the OpenBSD workflow captures diagnostics as the unprivileged test owner',
  {
    skip: process.getuid?.() !== 0 || spawnSync('id', ['ci']).status !== 0,
  },
  () =>
    fixture((cwd, run) => {
      const workflow = readFileSync('.github/workflows/build.yml', 'utf8');
      const commands = workflow
        .split('\n')
        .filter((line) => line.includes('openbsd-result.sh capture'));
      assert.equal(commands.length, 1);
      mkdirSync(join(cwd, 'dev/ci'), { recursive: true });
      cpSync(script, join(cwd, 'dev/ci/openbsd-result.sh'));
      writeFileSync(
        join(cwd, 'dev/ci/run.sh'),
        `set -eu
[ "$(id -un)" = ci ]
mkdir .runtime/tests/run-ci
printf diagnostic > .runtime/tests/run-ci/failure.log
exit 7
`,
      );
      chmodSync(cwd, 0o755);
      assert.equal(spawnSync('chown', ['-R', 'ci:ci', cwd]).status, 0);
      const captured = spawnSync('sh', ['-c', commands[0].trim()], { cwd, encoding: 'utf8' });
      assert.equal(captured.status, 0, captured.stderr);
      assert.equal(
        readFileSync(join(cwd, '.runtime/tests/run-ci/failure.log'), 'utf8'),
        'diagnostic',
      );
      assert.equal(run('check').status, 7);
      const writable = spawnSync('su', ['-m', 'ci', '-c', 'mkdir .runtime/tests/run-next'], {
        cwd,
        encoding: 'utf8',
      });
      assert.equal(writable.status, 0, writable.stderr);
    }),
);
