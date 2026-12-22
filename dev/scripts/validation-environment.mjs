import { execFileSync } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { stamp } from './validation-inputs.mjs';

const tools = [
  'ar',
  'as',
  'awk',
  'bash',
  'basename',
  'cargo',
  'cat',
  'cc',
  'ccache',
  'chown',
  'clang',
  'clang++',
  'cmake',
  'cmp',
  'cp',
  'curl',
  'cut',
  'c++',
  'diff',
  'dirname',
  'dsymutil',
  'env',
  'file',
  'find',
  'fstat',
  'git',
  'grep',
  'gzip',
  'id',
  'install',
  'kdump',
  'ktrace',
  'ld',
  'ldd',
  'ln',
  'lsof',
  'make',
  'mkdir',
  'mktemp',
  'mv',
  'ninja',
  'node',
  'npm',
  'otool',
  'openssl',
  'patch',
  'pkg-config',
  'ps',
  'python3',
  'readlink',
  'rm',
  'rustc',
  'rustdoc',
  'rustup',
  'sed',
  'sh',
  'sort',
  'stat',
  'strip',
  'su',
  'sudo',
  'tar',
  'tee',
  'touch',
  'uname',
  'wc',
  'which',
  'xargs',
  'xcrun',
  'zip',
];
const appleShims = new Set([
  'ar',
  'as',
  'cc',
  'clang',
  'clang++',
  'c++',
  'dsymutil',
  'git',
  'ld',
  'make',
  'otool',
  'strip',
]);
const relevant =
  /^(?:(?:RUST|CARGO|NATIVE|CC|CXX|CFLAGS|CPPFLAGS|LDFLAGS|LD$|AR$|CPATH$|C_INCLUDE_PATH$|CPLUS_INCLUDE_PATH$|(?:DYLD_|LD_)?LIBRARY_PATH$|CMAKE|PKG_CONFIG|NPM_CONFIG_|npm_config_|NODE_ENV$|HOME$|DEVELOPER_DIR|MACOSX_DEPLOYMENT_TARGET|PLAYWRIGHT|FEEDTORRENT|CI$|GITHUB_ACTIONS|SSL_CERT))/;

const buildSetting =
  /^(?:RUSTFLAGS$|CARGO|NATIVE|CC|CXX|CFLAGS|CPPFLAGS|LDFLAGS|LD$|AR$|CPATH$|C_INCLUDE_PATH$|CPLUS_INCLUDE_PATH$|LIBRARY_PATH$|CMAKE|PKG_CONFIG|DEVELOPER_DIR$|MACOSX_DEPLOYMENT_TARGET$)/;
const buildGroups = new Set([
  'build',
  'check-clippy',
  'host-wasm',
  'test-unit',
  'test-build',
  'test-platform',
]);

export function usesBuildEnvironment(group, id) {
  return buildGroups.has(group) || ['native:open-cwd', 'native:application-updates'].includes(id);
}

export function resolveExecutable(program, env) {
  const candidates = program.includes('/')
    ? [resolve(program)]
    : (env.PATH || '').split(':').map((dir) => resolve(dir || '.', program));
  return candidates.find((file) => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

export function commandOutput(env, program, ...flags) {
  try {
    return execFileSync(program, flags, {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

export function useXcodeBuildDefaults(env) {
  const names = ['SDKROOT', 'CPATH', 'LIBRARY_PATH'];
  if (names.every((name) => Object.hasOwn(env, name))) return;
  const output = commandOutput(
    env,
    '/usr/bin/xcrun',
    '/bin/sh',
    '-c',
    'printf "%s\n" "$SDKROOT" "$CPATH" "$LIBRARY_PATH"',
  );
  if (output === null) return;
  const values = output.split('\n');
  for (const [index, name] of names.entries()) {
    if (!Object.hasOwn(env, name) && values[index]) env[name] = values[index];
  }
}

function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function validationEnvironment(env, make, platform = process.platform) {
  const sdk =
    env.SDKROOT ||
    (platform === 'darwin' ? commandOutput(env, '/usr/bin/xcrun', '--show-sdk-path') : null);
  const compilerPrograms = [
    'CC',
    'CXX',
    'RUSTC',
    'RUSTDOC',
    'RUSTC_WRAPPER',
    'RUSTC_WORKSPACE_WRAPPER',
    'LD',
    'AR',
  ].flatMap((name) => (env[name] || '').trim().split(/\s+/).filter(Boolean).slice(0, 1));
  const fingerprints = [...new Set([...tools, make, ...compilerPrograms])].map((program) => {
    let path = resolveExecutable(program, env);
    if (path === '/usr/bin/' + program && platform === 'darwin' && appleShims.has(program))
      path = commandOutput(env, '/usr/bin/xcrun', '--find', program) || path;
    if (!path) return [program, null];
    const actual = canonicalPath(path);
    return [program, actual, stamp(actual)];
  });
  const settings = Object.entries(env)
    .filter(([key]) => relevant.test(key) && key !== 'RUST_LOG')
    .sort(([a], [b]) => a.localeCompare(b));
  return {
    runtime: [settings.filter(([key]) => !buildSetting.test(key)), fingerprints],
    build: [settings.filter(([key]) => buildSetting.test(key)), sdk && canonicalPath(sdk)],
  };
}
