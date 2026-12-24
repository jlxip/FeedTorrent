import { webLicenses } from './web-licenses.mjs';
import { build } from 'esbuild';
import { readFile, mkdir, cp, writeFile, rm, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, dirname, basename } from 'node:path';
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
    filter: (path) => basename(path) !== 'wasm',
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
    absWorkingDir: root,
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
  await webLicenses(temp, 'feedtorrent-browser', result.metafile.inputs, manifest);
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
        license: 'GPL-3.0-only',
        mit: ['feedtorrent-bep', 'WebTorrent modifications'],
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
