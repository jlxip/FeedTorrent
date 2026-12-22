import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const helper = new URL('./disk-image.mjs', import.meta.url).href;

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'feedtorrent-disk-image-'));
  try {
    const bin = join(root, 'bin'),
      calls = join(root, 'calls');
    const mount = join(root, 'volume with spaces'),
      image = join(root, 'quota.dmg');
    const device = '/dev/disk123';
    await mkdir(bin);
    await mkdir(mount);
    await writeFile(
      join(bin, 'hdiutil'),
      `#!/bin/sh
set -eu
if [ "$1" = attach ]; then
  test "$#" = 5 && test "$2" = -nobrowse && test "$3" = -mountpoint
  test "$4" = "$TEST_MOUNT" && test "$5" = "$TEST_IMAGE"
  printf '%s\\tGUID_partition_scheme\\n%s1\\tApple_APFS\\n/dev/disk124\\tAPFS container\\n/dev/disk124s1\\tAPFS\\t%s\\n' "$TEST_DEVICE" "$TEST_DEVICE" "$TEST_MOUNT"
  exit 0
fi
test "$#" = 2 && test "$1" = detach && test "$2" = "$TEST_DEVICE"
count=0
if [ -f "$TEST_CALLS" ]; then count=$(cat "$TEST_CALLS"); fi
count=$((count + 1)); printf '%s\\n' "$count" > "$TEST_CALLS"
if [ "$count" -lt "$SUCCESS_AT" ]; then rmdir "$TEST_MOUNT" 2>/dev/null || true; echo 'fixture detach failure' >&2; exit "$FAIL_CODE"; fi
`,
      { mode: 0o755 },
    );
    const invoke = (successAt, code = 16) =>
      exec(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import {attachImage, detachImage} from ${JSON.stringify(helper)}; const device = await attachImage(process.env.TEST_IMAGE, process.env.TEST_MOUNT); await detachImage(device);`,
        ],
        {
          cwd: resolve('.'),
          env: {
            ...process.env,
            PATH: bin + ':' + process.env.PATH,
            TEST_CALLS: calls,
            TEST_MOUNT: mount,
            TEST_IMAGE: image,
            TEST_DEVICE: device,
            SUCCESS_AT: String(successAt),
            FAIL_CODE: String(code),
          },
          timeout: 15000,
        },
      );
    await run({ invoke, count: async () => Number((await readFile(calls, 'utf8')).trim()) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('a busy image detaches by its original device after losing its mountpoint', async () => {
  await fixture(async ({ invoke, count }) => {
    const result = await invoke(2);
    assert.equal(await count(), 2);
    assert.match(result.stderr, /busy/);
  });
});
test('persistent EBUSY fails cleanup after the bounded wait', async () => {
  await fixture(async ({ invoke, count }) => {
    await assert.rejects(invoke(99), (error) => {
      assert.match(error.stderr, /code: 16/);
      assert.match(error.stderr, /fixture detach failure/);
      return true;
    });
    assert.equal(await count(), 5);
  });
});
test('other detach errors fail immediately with their diagnostic', async () => {
  await fixture(async ({ invoke, count }) => {
    await assert.rejects(invoke(99, 5), (error) => {
      assert.match(error.stderr, /code: 5/);
      assert.match(error.stderr, /fixture detach failure/);
      return true;
    });
    assert.equal(await count(), 1);
  });
});

if (process.platform === 'darwin')
  test('an APFS image detaches by its backing device after the volume is unmounted', async () => {
    const { attachImage, detachImage } = await import('./disk-image.mjs');
    const root = await mkdtemp(join(tmpdir(), 'feedtorrent-disk-image-real-'));
    const image = join(root, 'quota.dmg'),
      mount = join(root, 'volume with spaces');
    let device;
    try {
      await mkdir(mount);
      await exec('hdiutil', [
        'create',
        '-size',
        '128m',
        '-fs',
        'APFS',
        '-volname',
        'FeedTorrentQuota',
        '-quiet',
        image,
      ]);
      device = await attachImage(image, mount);
      assert.match(device, /^\/dev\/disk[0-9]+$/);
      await exec('diskutil', ['unmount', mount]);
      await assert.rejects(exec('hdiutil', ['detach', mount]));
      assert((await exec('hdiutil', ['info', '-plist'])).stdout.includes(image));
      await detachImage(device);
      device = undefined;
      assert(!(await exec('hdiutil', ['info', '-plist'])).stdout.includes(image));
    } finally {
      if (device) await detachImage(device);
      await rm(root, { recursive: true, force: true });
    }
  });
