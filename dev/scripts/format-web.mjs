import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { prettierConfig, webFormatRoots, webFormatSource } from './format-scope.mjs';

const [mode, ...extra] = process.argv.slice(2);
if (extra.length || !['--check', '--write'].includes(mode)) {
  throw Error('Usage: format-web.mjs --check | --write');
}

async function sourcePaths() {
  const manifest = process.env.FEEDTORRENT_FORMAT_FILES;
  if (manifest) return JSON.parse(await readFile(manifest, 'utf8'));
  if (!existsSync('.git') && existsSync('../OWNER')) {
    const owner = await readFile('../OWNER', 'utf8');
    if (owner.trim() === 'FeedTorrent reusable validation environment v1') {
      return Object.keys(JSON.parse(await readFile('../sources.json', 'utf8')));
    }
  }
  return execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...webFormatRoots],
    { encoding: 'utf8' },
  ).split('\0');
}

const sources = [];
for (const path of [...new Set((await sourcePaths()).filter(webFormatSource))].sort()) {
  const stat = await lstat(path).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (stat?.isFile()) sources.push(path);
}

if (sources.length) {
  const result = spawnSync(
    process.execPath,
    [
      'dev/node_modules/prettier/bin/prettier.cjs',
      mode,
      '--config',
      prettierConfig,
      '--no-editorconfig',
      '--ignore-path',
      devNull,
      '--',
      ...sources,
    ],
    { stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (mode === '--check') console.error('Run make fmt to apply formatting.');
    process.exitCode = 1;
  }
}
