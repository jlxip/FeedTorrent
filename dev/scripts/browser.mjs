import { build } from 'esbuild';
import { readFile, readdir, mkdir, cp, writeFile, rm, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
const root = fileURLToPath(new URL('../../', import.meta.url));
const run = (program, args) => execFileSync(program, args, { cwd: root, stdio: 'inherit' });
if (process.argv[2] === '--assets-prepared') await readFile(resolve(root, 'app/ui/dist/.ready'));
else run('sh', ['dev/scripts/web.sh']);
run('cargo', [
  'build',
  '--locked',
  '--offline',
  '--release',
  '-p',
  'feedtorrent-browser',
  '--target',
  'wasm32-unknown-unknown',
]);
const out = resolve(root, 'dist/browser'),
  temp = resolve(root, '.tools/browser-build-' + process.pid);
await mkdir(temp, { recursive: true });
try {
  await cp(resolve(root, 'app/ui/dist'), temp, { recursive: true });
  await rm(resolve(temp, '.ready'), { force: true });
  await cp(resolve(root, 'app/browser'), resolve(temp, 'browser'), {
    recursive: true,
    filter: (path) => !path.includes('/wasm'),
  });
  await cp(
    resolve(root, 'target/wasm32-unknown-unknown/release/feedtorrent_browser.wasm'),
    resolve(temp, 'browser/feedtorrent.wasm'),
  );
  const source = await readFile(resolve(root, 'app/ui/index.html'), 'utf8');
  // Keep the early navigation listener and the reviewed transport as singletons.
  // The UI can be fetched while the Worker restores state, then evaluated on demand.
  const modules = { bundle: true, format: 'esm', platform: 'browser', target: 'es2022' };
  await build({
    ...modules,
    entryPoints: [resolve(root, 'app/ui/dist/main.js')],
    external: ['./initial-post.js'],
    outfile: resolve(temp, 'main.js'),
  });
  await build({
    ...modules,
    entryPoints: [resolve(root, 'app/browser/runtime.js')],
    external: ['./webtorrent.js'],
    outfile: resolve(temp, 'browser/runtime.js'),
  });
  const preload = ['browser/runtime', 'browser/webtorrent', 'main']
    .map((name) => `<link rel="modulepreload" href="./${name}.js" />`)
    .join('\n    ');
  const html = source
    .replace('<title>FeedTorrent</title>', '$&\n    ' + preload)
    .replace(/<script src="\.\/basecoat-[^"]+\.js"/g, '$& defer')
    .replace('src="./main.js"', 'src="./browser/entry.js"')
    .replace("script-src 'self';", "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self';")
    .replace(
      "connect-src 'self';",
      "connect-src 'self' https: wss: http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:* http://[::1]:* ws://[::1]:*;",
    );
  await writeFile(resolve(temp, 'index.html'), html);
  const manifest = JSON.parse(
      await readFile(resolve(root, 'app/browser/vendor/source.json'), 'utf8'),
    ),
    sources = new Map();
  for (const entry of manifest.sources) {
    const path = resolve(root, 'dev/node_modules', entry.package, entry.module),
      bytes = await readFile(path),
      info = JSON.parse(
        await readFile(resolve(root, 'dev/node_modules', entry.package, 'package.json'), 'utf8'),
      );
    if (
      info.version !== entry.version ||
      createHash('sha256').update(bytes).digest('hex') !== entry.upstream_sha256
    )
      throw Error('Review browser transport sources before upgrading ' + entry.package);
    sources.set(path, resolve(root, 'app/browser/vendor', entry.local));
  }
  const injection = resolve(temp, 'browser/platform.js');
  await writeFile(
    injection,
    "export {default as process} from 'process/browser.js';export {Buffer} from 'buffer';\n",
  );
  const result = await build({
    stdin: {
      contents:
        "import WebTorrent from 'webtorrent';export default WebTorrent;export {prepareOffers} from 'bittorrent-tracker/websocket-tracker';export {default as parseTorrent} from 'parse-torrent';export {Buffer} from 'buffer';export {default as bencode} from 'bencode';",
      resolveDir: resolve(root, 'dev'),
      sourcefile: 'feedtorrent-browser.js',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    alias: { path: 'path-browserify', events: 'events/' },
    inject: [injection],
    nodePaths: [resolve(root, 'dev/node_modules')],
    define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"' },
    legalComments: 'linked',
    metafile: true,
    outfile: resolve(temp, 'browser/webtorrent.js'),
    plugins: [
      {
        name: 'reviewed-browser-sources',
        setup(builder) {
          builder.onLoad({ filter: /\.js$/ }, async ({ path }) =>
            sources.has(path)
              ? {
                  contents: await readFile(sources.get(path), 'utf8'),
                  resolveDir: dirname(path),
                  loader: 'js',
                }
              : undefined,
          );
          builder.onResolve({ filter: /^(fs-chunk-store|fsa-chunk-store)$/ }, () => ({
            path: 'opfs-store',
            namespace: 'feedtorrent',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'feedtorrent' }, () => ({
            contents:
              'export default class Store {constructor(){throw Error("FeedTorrent requires its OPFS store")}}',
          }));
        },
      },
    ],
  });
  if (Object.keys(result.metafile.inputs).some((path) => path.includes('/fsa-chunk-store/')))
    throw Error('Unexpected default filesystem store in browser bundle');
  await rm(injection);
  await rm(resolve(temp, 'browser/vendor'), { recursive: true });
  const licenses = [];
  const visited = new Set();
  for (const path of Object.keys(result.metafile.inputs)) {
    const parts = path.split('node_modules/');
    if (parts.length < 2) continue;
    const sub = parts.at(-1).split('/'),
      name = sub[0].startsWith('@') ? sub.slice(0, 2).join('/') : sub[0];
    if (visited.has(name)) continue;
    visited.add(name);
    const dir = resolve(root, 'dev/node_modules', name);
    try {
      const info = JSON.parse(await readFile(resolve(dir, 'package.json'), 'utf8'));
      let text;
      for (const file of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'COPYING'])
        try {
          text = await readFile(resolve(dir, file), 'utf8');
          break;
        } catch {}
      if (!text && !info.license) throw Error('Missing license for ' + name);
      licenses.push(
        `${name}@${info.version}\nLicense: ${info.license}\nSource: ${typeof info.repository === 'string' ? info.repository : info.repository?.url || info.homepage || ''}\n${text || ''}`,
      );
    } catch (error) {
      throw Error('Cannot collect browser license: ' + name, { cause: error });
    }
  }
  for (const entry of manifest.sources)
    licenses.push(
      `${entry.package}@${entry.version} (reviewed source)\n${await readFile(resolve(root, 'app/browser/vendor', entry.local.replace('.js', '-LICENSE.txt')), 'utf8')}`,
    );
  const cargo = JSON.parse(
    execFileSync(
      'cargo',
      [
        'metadata',
        '--locked',
        '--offline',
        '--format-version',
        '1',
        '--filter-platform',
        'wasm32-unknown-unknown',
      ],
      { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    ),
  );
  const nodes = new Map(cargo.resolve.nodes.map((node) => [node.id, node])),
    used = new Set();
  const visit = (id) => {
    if (used.has(id)) return;
    used.add(id);
    for (const dep of nodes.get(id)?.dependencies || []) visit(dep);
  };
  visit(cargo.packages.find((p) => p.name === 'feedtorrent-browser').id);
  for (const pkg of cargo.packages.filter(
    (p) => used.has(p.id) && !cargo.workspace_members.includes(p.id),
  )) {
    let text = `${pkg.name}@${pkg.version}\nLicense: ${pkg.license}\nSource: ${pkg.source || pkg.repository || ''}`;
    for (const name of await readdir(dirname(pkg.manifest_path)))
      if (/^(license|licence|copying|notice)/i.test(name))
        try {
          text += '\n' + (await readFile(resolve(dirname(pkg.manifest_path), name), 'utf8'));
        } catch {}
    licenses.push(text);
  }
  for (const file of ['BASECOAT-LICENSE.md', 'LUCIDE-LICENSE'])
    licenses.push(file + '\n' + (await readFile(resolve(root, 'app/ui/vendor', file), 'utf8')));
  await writeFile(resolve(temp, 'THIRD-PARTY-LICENSES.txt'), licenses.join('\n\n'));
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const dirty = !!execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  await writeFile(
    resolve(temp, 'browser-build.json'),
    JSON.stringify(
      {
        version: (await readFile(resolve(root, 'Cargo.toml'), 'utf8')).match(
          /^version = "([^"]+)"/m,
        )[1],
        commit,
        dirty,
        inputs: result.metafile.inputs,
      },
      null,
      2,
    ) + '\n',
  );
  await mkdir(dirname(out), { recursive: true });
  await rm(out, { recursive: true, force: true });
  await rename(temp, out);
  console.log(out);
} finally {
  await rm(temp, { recursive: true, force: true });
}
