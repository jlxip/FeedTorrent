import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const digest = (value) => createHash('sha256').update(value).digest('hex');
export const fingerprint = (value) => digest(JSON.stringify(value));
export const split = (output) => output.split('\0').filter(Boolean);
const subprocess = { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 };
const statKey = (stat) =>
  [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');

export function stamp(path) {
  try {
    return statKey(lstatSync(path, { bigint: true }));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

const files = new Map();
export function input(path) {
  const identity = stamp(path);
  if (!identity) return [path, null, null];
  const cached = files.get(path);
  if (cached?.[1] === identity) return cached;
  const stat = lstatSync(path);
  const bytes = stat.isSymbolicLink()
    ? readlinkSync(path, { encoding: 'buffer' })
    : readFileSync(path);
  if (stamp(path) !== identity) throw Error(`Input changed while reading ${path}`);
  const mode = stat.isSymbolicLink() ? '120000' : stat.mode & 0o100 ? '100755' : '100644';
  const result = [path, identity, digest(bytes), mode];
  files.set(path, result);
  return result;
}

export function treeFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory() ? treeFiles(path) : [path];
    })
    .sort();
}

export function withoutRepositoryEnvironment(environment) {
  const clean = { ...environment };
  const names = execFileSync('git', ['rev-parse', '--local-env-vars'], {
    ...subprocess,
    env: environment,
  });
  for (const name of names.trim().split('\n')) delete clean[name];
  return clean;
}

export function sources({ staged = false, originalEnv = process.env } = {}) {
  const git = (...args) => execFileSync('git', args, { ...subprocess, env: originalEnv });
  const index = split(git('ls-files', '--stage', '-z')).map((line) => {
    const tab = line.indexOf('\t');
    const [mode, object, stage] = line.slice(0, tab).split(' ');
    return { path: line.slice(tab + 1), mode, object, stage };
  });
  if (index.some((entry) => entry.stage !== '0'))
    throw Error('Resolve unmerged paths before validation.');
  const untracked = split(git('ls-files', '--others', '--exclude-standard', '-z'));
  if (staged) {
    if (split(git('ls-files', '-v', '-z')).some((line) => line[0] !== 'H'))
      throw Error('Commit blocked: the index contains entries hidden from working tree checks.');
    if (git('diff', '--name-only', '--no-ext-diff', '--ignore-submodules=none', '-z'))
      throw Error('Commit blocked: stage or stash unstaged changes before running the checks.');
    if (untracked.length)
      throw Error(
        'Commit blocked: add or remove untracked source files before running the checks.',
      );
  }
  let head;
  try {
    head = git('rev-parse', '--verify', '--quiet', 'HEAD').trim();
  } catch (error) {
    if (error.status !== 1) throw error;
    head = execFileSync('git', ['hash-object', '-t', 'tree', '--stdin'], {
      ...subprocess,
      env: originalEnv,
      input: '',
    }).trim();
  }
  const flags = staged ? ['--cached'] : [];
  const changed = [
    ...new Set([
      ...split(
        git(
          'diff',
          ...flags,
          '--no-renames',
          '--ignore-submodules=none',
          '--name-only',
          '-z',
          head,
        ),
      ),
      ...untracked,
    ]),
  ].sort();
  const ordinary = new Set([
    ...index.filter((entry) => entry.mode !== '160000').map((entry) => entry.path),
    ...untracked,
  ]);
  const gitlinks = index.filter((entry) => entry.mode === '160000');
  const submoduleEnv = gitlinks.length ? withoutRepositoryEnvironment(originalEnv) : null;
  const modulePaths = (...args) =>
    split(git('config', '-z', ...args, '--get-regexp', '^submodule[.].*[.]path$')).map((line) => {
      const separator = line.indexOf('\n');
      return [line.slice(0, separator), line.slice(separator + 1)];
    });
  const modules = gitlinks.length && new Map(modulePaths('--file', '.gitmodules'));
  const submodules = gitlinks.map(({ path, object }) => {
    // Until a move is staged Git lists the old gitlink and an untracked directory.
    // Match the registered name, never treat an arbitrary new repository as its replacement.
    if (!staged && !existsSync(path) && changed.includes('.gitmodules')) {
      const name = modulePaths('--blob', ':.gitmodules').find(([, old]) => old === path)?.[0];
      const moved = modules.get(name);
      if (moved && ordinary.delete(moved + '/')) path = moved;
    }
    if (![...modules.values()].includes(path) || !existsSync(join(path, '.git')))
      throw Error(`Cannot validate an unavailable submodule: ${path}`);
    const submodule = (...args) =>
      execFileSync('git', ['-C', path, ...args], { ...subprocess, env: submoduleEnv });
    const revision = submodule('rev-parse', 'HEAD').trim();
    const status = submodule('submodule', 'status', '--recursive');
    if (/^U/m.test(status)) throw Error(`Unmerged submodule in ${path}`);
    const dirty = submodule(
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignore-submodules=none',
    );
    if (staged && (dirty || revision !== object))
      throw Error(`Commit blocked: submodule has local changes: ${path}`);
    return [path, null, fingerprint([object, revision, status, dirty]), Boolean(dirty)];
  });
  const physical = [...ordinary].map(input);
  if (staged) {
    const format = git('rev-parse', '--show-object-format').trim();
    const stagedFiles = new Map(index.map((entry) => [entry.path, entry]));
    for (const [path, identity, , mode] of physical) {
      const expected = stagedFiles.get(path);
      if (!identity || expected.mode !== mode)
        throw Error(`Commit blocked: staged mode differs for ${path}`);
      const cacheKey = path + '\0' + format;
      const cached = files.get(cacheKey);
      let object = cached?.[1] === identity ? cached[2] : null;
      if (!object) {
        const bytes =
          mode === '120000' ? readlinkSync(path, { encoding: 'buffer' }) : readFileSync(path);
        if (stamp(path) !== identity) throw Error(`Source changed while reading ${path}`);
        object = createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        files.set(cacheKey, [path, identity, object]);
      }
      if (expected.object !== object)
        throw Error(`Commit blocked: staged bytes differ for ${path}`);
    }
  }
  const entries = [...physical.filter(([, identity]) => identity !== null), ...submodules].sort(
    (a, b) => a[0].localeCompare(b[0]),
  );
  const signature = fingerprint([head, staged ? index : null, changed, entries]);
  return {
    head,
    changed,
    entries,
    signature,
    dirtySubmodules: submodules.some((entry) => entry[3]),
  };
}
