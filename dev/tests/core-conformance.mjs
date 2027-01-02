import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, writeFile, rm, copyFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { evidencePath } from './runtime.mjs';
const repo = resolve('.'),
  dir = await mkdtemp(resolve('.runtime/core-conformance-'));
const report = { status: 'running', checks: [] };
try {
  await mkdir(join(dir, 'src'));
  await writeFile(
    join(dir, 'src/lib.rs'),
    '#![cfg(target_arch="wasm32")]\n' + (await readFile('dev/tests/core-trace.rs', 'utf8')),
  );
  await copyFile('dev/tests/core-trace.rs', join(dir, 'src/main.rs'));
  await writeFile(
    join(dir, 'Cargo.toml'),
    `[package]\nname="core-conformance"\nversion="0.0.0"\nedition="2021"\n[workspace]\n[lib]\ncrate-type=["cdylib"]\n[dependencies]\nfeedtorrent-core={path=${JSON.stringify(join(repo, 'lib/core'))}}\nfeedtorrent-bep={path=${JSON.stringify(join(repo, 'lib/bep'))}}\nfeedtorrent-posts={path=${JSON.stringify(join(repo, 'lib/posts'))}}\nserde_json="1"\n`,
  );
  await copyFile(join(repo, 'Cargo.lock'), join(dir, 'Cargo.lock'));
  const options = {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, CARGO_TARGET_DIR: join(repo, 'target/core-conformance') },
  };
  const native = execFileSync('cargo', ['run', '--offline', '--quiet'], options).trim();
  execFileSync(
    'cargo',
    [
      'build',
      '--locked',
      '--offline',
      '--release',
      '--lib',
      '--target',
      'wasm32-unknown-unknown',
      '--config',
      join(repo, 'app/browser/wasm/host.toml'),
    ],
    { ...options, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let entropy = 0;
  const module = await WebAssembly.compile(
    await readFile(
      join(repo, 'target/core-conformance/wasm32-unknown-unknown/release/core_conformance.wasm'),
    ),
  );
  const instance = await WebAssembly.instantiate(module, {
    host: {
      random() {
        entropy++;
        throw Error('Pure core requested host entropy');
      },
    },
  });
  const ptr = instance.exports.trace(),
    length = instance.exports.trace_len(),
    wasm = new TextDecoder().decode(new Uint8Array(instance.exports.memory.buffer, ptr, length));
  assert.equal(wasm, native);
  assert.equal(entropy, 0);
  const result = JSON.parse(wasm);
  assert(result.trace.length > 15);
  assert(result.final.includes('9007199254740993'));
  report.status = 'pass';
  report.checks = [
    'same common trace under native/web capabilities',
    'native and wasm32 byte-identical checkpoints, replies, errors and effects',
    'branch archive/restore and promotion on deletion',
    'draft revisions, interruption and validation',
    'signed recovery, stale completion, zero acknowledgement and exact i64 sequence',
    'durable removal rescued by new references',
    'real v1 view/draft migration',
    'no implicit entropy inside core transitions',
  ];
  console.log('PASS core conformance', report.checks.length, 'checks');
} catch (error) {
  report.status = 'fail';
  report.error = String(error.stack || error);
  throw error;
} finally {
  await mkdir(evidencePath(), { recursive: true });
  await writeFile(evidencePath('core-conformance.json'), JSON.stringify(report, null, 2) + '\n');
  await rm(dir, { recursive: true, force: true });
}
