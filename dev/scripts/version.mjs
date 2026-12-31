import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const semantic =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)((?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
// Mask comments and multiline metadata without shifting offsets. A quoted
// example can contain both a table header and a plausible version assignment.
const stringsAndComments =
  /#[^\r\n]*|"{3}(?:\\[\s\S]|[^\\])*?"{3,5}|'{3}[\s\S]*?'{3,5}|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'/g;
function declaration(text) {
  const source = text.replace(stringsAndComments, (s) => {
    // TOML trims an initial newline after triple quotes. Pad on the
    // left so a following version still starts at its original offset.
    const token = s.replace(/^("""|'{3})\r?\n/, '$1').padStart(s.length);
    return token.startsWith('#') || token.includes('\n') ? ' '.repeat(s.length) : token;
  });
  let shared = false;
  for (const line of source.matchAll(/^[^\r\n]+/gm)) {
    const row = line[0].trim().replace(/(["'])(\w+)\1(?=\s*[.\]=])/g, '$2');
    if (row.startsWith('[')) shared = /^\[\s*workspace\s*\.\s*package\s*\]$/.test(row);
    if (!shared) continue;
    const match = /^version\s*=\s*("""|'{3}|["'])([^"']+)\1$/.exec(row);
    if (!match) continue;
    const version = match[2];
    assert(semantic.test(version), 'Missing or invalid workspace package version');
    return { version, offset: line.index + line[0].indexOf(version) };
  }
  assert.fail('Missing or invalid workspace package version');
}
export async function workspaceVersion(root = '.') {
  return declaration(await readFile(join(root, 'Cargo.toml'), 'utf8')).version;
}

// Explicit task-start operation only. Builds, hooks and application startup never call it.
export async function bumpVersion(root = '.') {
  const git = (args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  assert.equal(
    resolve(git(['rev-parse', '--show-toplevel'])),
    resolve(root),
    'Run from the repository root',
  );
  const manifestPath = join(root, 'Cargo.toml'),
    lockPath = join(root, 'Cargo.lock');
  const manifest = await readFile(manifestPath, 'utf8'),
    { version: current, offset } = declaration(manifest);
  if (git(['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']))
    return { version: current, changed: false, reason: 'dirty' };
  let version = current;
  for (;;) {
    const tag = spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/tags/v${version}`], {
      cwd: root,
    });
    if (tag.error) throw tag.error;
    if (tag.status === 1) break;
    assert.equal(tag.status, 0, 'Cannot inspect local version tag');
    const [, major, minor, patch, suffix] = version.match(semantic);
    version = `${major}.${minor}.${BigInt(patch) + 1n}${suffix}`;
  }
  if (version === current) return { version, changed: false, reason: 'untagged' };
  const lock = await readFile(lockPath, 'utf8');
  let packages = 0;
  const updated = lock.replace(
    /(^\[\[package\]\]\n[\s\S]*?)(?=^\[\[package\]\]|$(?![\s\S]))/gm,
    (block) => {
      if (!/^name = "feedtorrent(?:-[a-z0-9-]+)?"$/m.test(block) || /^source = /m.test(block))
        return block;
      assert(block.includes(`\nversion = "${current}"\n`), 'Workspace lockfile version mismatch');
      packages++;
      return block.replace(`\nversion = "${current}"\n`, `\nversion = "${version}"\n`);
    },
  );
  assert(packages > 0, 'Missing workspace packages in Cargo.lock');
  await writeFile(lockPath, updated);
  try {
    await writeFile(
      manifestPath,
      manifest.slice(0, offset) + version + manifest.slice(offset + current.length),
    );
  } catch (error) {
    await writeFile(lockPath, lock);
    throw error;
  }
  return { version, previous: current, changed: true };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.deepEqual(process.argv.slice(2), ['--bump'], 'Usage: node dev/scripts/version.mjs --bump');
  console.log(JSON.stringify(await bumpVersion()));
}
