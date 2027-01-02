import { createHash } from 'node:crypto';
import { webLicenses } from './web-licenses.mjs';
import { workspaceVersion } from './version.mjs';
import { build } from 'esbuild';
import { readFile, mkdir, cp, writeFile, rm, rename } from 'node:fs/promises';
import { buildWebTorrent } from './webtorrent.mjs';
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
  '--config',
  'app/browser/wasm/host.toml',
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
  // A cached worker and its WASM must speak the same protocol as this runtime.
  const browser = resolve(temp, 'browser');
  for (const name of [
    'dht-bridge.js',
    'dht-discovery.js',
    'dht-control.torrent',
    'dht-access.js',
    'webtorrent-options.js',
  ]) {
    await cp(resolve(root, 'lib/client', name), resolve(browser, name));
  }
  const wasm = await readFile(resolve(browser, 'feedtorrent.wasm'));
  for (const { module, name } of WebAssembly.Module.imports(await WebAssembly.compile(wasm))) {
    if (module !== 'host' || !['read_source', 'stage_metainfo', 'random'].includes(name))
      throw Error(`Unsupported WebAssembly import: ${module}.${name}`);
  }
  const revision = createHash('sha256')
    .update(await readFile(resolve(browser, 'worker.js')))
    .update(wasm)
    .digest('hex');
  await build({
    ...modules,
    entryPoints: ['runtime', 'rpc', 'network', 'transfers', 'source-preview', 'post-read'].map(
      (name) => resolve(root, 'app/browser', name + '.js'),
    ),
    external: ['./webtorrent.js'],
    define: { 'import.meta.storageWorker': JSON.stringify('./worker.js?v=' + revision) },
    outdir: browser,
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
  const { manifest, inputs } = await buildWebTorrent(root, resolve(temp, 'browser'), {
    name: 'browser',
    entry:
      "import WebTorrent from 'webtorrent';export default WebTorrent;export {prepareOffers} from 'bittorrent-tracker/websocket-tracker';export {default as parseTorrent} from 'parse-torrent';export {Buffer} from 'buffer';export {default as bencode} from 'bencode';",
    store: 'opfs-store',
    storeError: 'FeedTorrent requires its OPFS store',
  });
  if (Object.keys(inputs).some((path) => path.includes('/fsa-chunk-store/')))
    throw Error('Unexpected default filesystem store in browser bundle');
  await rm(resolve(temp, 'browser/vendor'), { recursive: true });
  await webLicenses(temp, 'feedtorrent-browser', inputs, manifest);
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const dirty = !!execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  await writeFile(
    resolve(temp, 'browser-build.json'),
    JSON.stringify(
      {
        version: await workspaceVersion(root),
        license: 'GPL-3.0-only',
        mit: ['feedtorrent-bep', 'feedtorrent-client', 'WebTorrent modifications'],
        commit,
        dirty,
        inputs,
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
