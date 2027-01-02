import { runRoot } from './runtime.mjs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const binary = join(runRoot, 'peer-history');
execFileSync(
  process.env.CXX || 'c++',
  [
    '-std=c++17',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-I' + resolve('lib/backends/libtorrent/src/native'),
    'dev/tests/peer-history.cpp',
    '-o',
    binary,
  ],
  { stdio: 'inherit' },
);
execFileSync(binary, [], { stdio: 'inherit' });
