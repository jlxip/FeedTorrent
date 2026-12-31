import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Exercise the real Unix linker declarations with tiny independent archives.
// This keeps CXX/SDK compilation out of the incremental dependency regression.
test(
  'Unix Cargo links every updated static archive and keeps an unchanged build fresh',
  {
    skip: process.platform === 'win32',
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedtorrent-native-link-'));
    try {
      const source = await readFile('lib/backends/libtorrent/build.rs', 'utf8');
      const start = source.indexOf('fn unix('),
        end = source.indexOf('fn msvc(');
      assert(start >= 0 && end > start);
      const crate = join(root, 'lib/backends/libtorrent');
      const lib = join(root, '.tools/native/lib');
      await mkdir(join(crate, 'src'), { recursive: true });
      await mkdir(join(lib, 'pkgconfig'), { recursive: true });
      const lock = await readFile('Cargo.lock', 'utf8');
      const version = /name = "pkg-config"\nversion = "([^"]+)"/.exec(lock)?.[1];
      assert(version);
      await writeFile(
        join(crate, 'Cargo.toml'),
        `[package]\nname="native-link-regression"\nversion="0.0.0"\nedition="2021"\n[workspace]\n[build-dependencies]\npkg-config="=${version}"\n`,
      );
      await writeFile(
        join(crate, 'build.rs'),
        'use std::path::Path;\n' +
          source.slice(start, end) +
          'fn main(){unix(Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()));}\n',
      );
      const names = [
        'torrent-rasterbar',
        'datachannel-static',
        'juice-static',
        'usrsctp',
        'ssl',
        'crypto',
      ];
      await writeFile(
        join(crate, 'src/main.rs'),
        'unsafe extern "C" {' +
          names.map((_, i) => `fn value${i}()->i32;`).join('') +
          '} fn main(){println!("{:?}", unsafe{[' +
          names.map((_, i) => `value${i}()`).join(',') +
          ']});}\n',
      );
      await writeFile(
        join(lib, 'pkgconfig/libtorrent-rasterbar.pc'),
        `prefix=${join(root, '.tools/native')}\nlibdir=${lib}\nName: libtorrent-rasterbar\nDescription: isolated static link regression\nVersion: 2.1.2\nLibs: -L${lib} -ltorrent-rasterbar -lssl -lcrypto\n`,
      );
      const env = {
        ...process.env,
        CARGO_TARGET_DIR: join(root, 'target'),
        PKG_CONFIG_PATH: join(lib, 'pkgconfig'),
      };
      function run(command, args) {
        const result = spawnSync(command, args, { cwd: crate, env, encoding: 'utf8' });
        assert.equal(result.status, 0, `${command}: ${result.stderr}`);
        return result.stdout.trim();
      }
      async function archive(i, value) {
        const c = join(root, `${i}.c`),
          object = join(root, `${i}.o`),
          file = join(lib, `lib${names[i]}.a`);
        await writeFile(c, `int value${i}(void){return ${value};}\n`);
        run('cc', ['-c', c, '-o', object]);
        await rm(file, { force: true });
        run('ar', ['rcs', file, object]);
      }
      for (let i = 0; i < names.length; i++) await archive(i, 1);
      const values = names.map(() => 1);
      const execute = () => run('cargo', ['run', '--offline', '--quiet']);
      const expected = () => '[' + values.join(', ') + ']';
      assert.equal(execute(), expected());
      const binary = join(root, 'target/debug/native-link-regression');
      const unchanged = (await stat(binary)).mtimeMs;
      assert.equal(execute(), expected());
      assert.equal(
        (await stat(binary)).mtimeMs,
        unchanged,
        'unchanged inputs must keep the executable fresh',
      );
      for (let i = 0; i < names.length; i++) {
        await archive(i, 2);
        values[i] = 2;
        assert.equal(execute(), expected(), `updated ${names[i]} must reach the executable`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
