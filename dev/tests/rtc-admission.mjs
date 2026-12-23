import { runRoot } from './runtime.mjs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
const binary = join(runRoot, 'rtc-admission');
execFileSync(
  process.env.CXX || 'c++',
  [
    '-std=c++17',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-I' + resolve('lib/backends/libtorrent/src/native/include'),
    'dev/tests/rtc-admission.cpp',
    '-o',
    binary,
  ],
  { stdio: 'inherit' },
);
execFileSync(binary, [], { stdio: 'inherit' });

const peers = join(runRoot, 'rtc-peers');
const flags = execFileSync(
  'pkg-config',
  ['--static', '--cflags', '--libs', 'libtorrent-rasterbar'],
  {
    encoding: 'utf8',
    env: { ...process.env, PKG_CONFIG_PATH: resolve('.tools/native/lib/pkgconfig') },
  },
)
  .trim()
  .split(/\s+/);
// The installed .pc omits the static WebRTC dependencies, as in the native bridge.
const index = flags.indexOf('-ltorrent-rasterbar');
if (index < 0) throw Error('Missing libtorrent archive');
flags.splice(index + 1, 0, '-ldatachannel-static', '-ljuice-static', '-lusrsctp');
if (process.platform === 'openbsd') {
  for (const name of ['ssl', 'crypto']) {
    const i = flags.indexOf('-l' + name);
    if (i < 0) throw Error('Missing OpenSSL link flag: ' + name);
    flags[i] = '-l:lib' + name + '.a';
  }
}
execFileSync(
  process.env.CXX || 'c++',
  ['-std=c++17', '-DNDEBUG', 'dev/tests/rtc-peers.cpp', '-o', peers, ...flags],
  { stdio: 'inherit' },
);
execFileSync(peers, [], { stdio: 'inherit' });
