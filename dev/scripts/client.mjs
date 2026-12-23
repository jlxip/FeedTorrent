import { clientSources } from '../ci/client.mjs';
import { build } from 'esbuild';
import { readFile, mkdir, cp, rm, rename, writeFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
const root = fileURLToPath(new URL('../../', import.meta.url));
execFileSync(
  'cargo',
  [
    'build',
    '--locked',
    '--offline',
    '--release',
    '-p',
    'feedtorrent-client',
    '--target',
    'wasm32-unknown-unknown',
  ],
  { cwd: root, stdio: 'inherit' },
);
const out = resolve(root, 'dist/client'),
  temp = resolve(root, '.tools/client-build-' + process.pid);
await mkdir(temp, { recursive: true });
try {
  await cp(resolve(root, 'lib/client'), temp, {
    recursive: true,
    filter: (path) => !path.includes('/wasm'),
  });
  await cp(
    resolve(root, 'target/wasm32-unknown-unknown/release/feedtorrent_client.wasm'),
    resolve(temp, 'protocol.wasm'),
  );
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
  const injection = resolve(temp, 'platform.js');
  await writeFile(
    injection,
    "export {default as process} from 'process/browser.js';export {Buffer} from 'buffer';\n",
  );
  const result = await build({
    stdin: {
      contents: "import WebTorrent from 'webtorrent';export default WebTorrent;",
      resolveDir: resolve(root, 'dev'),
      sourcefile: 'feedtorrent-client.js',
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
    outfile: resolve(temp, 'webtorrent.js'),
    plugins: [
      {
        name: 'reviewed-client-sources',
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
            path: 'external-store',
            namespace: 'feedtorrent',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'feedtorrent' }, () => ({
            contents:
              'export default class Store {constructor(){throw Error("FeedTorrent requires an explicit piece store")}}',
          }));
        },
      },
    ],
  });
  await rm(injection);
  const licenses = [];
  const visited = new Set();
  for (const path of Object.keys(result.metafile.inputs)) {
    const parts = path.split('node_modules/');
    if (parts.length < 2) continue;
    const sub = parts.at(-1).split('/'),
      name = sub[0].startsWith('@') ? sub.slice(0, 2).join('/') : sub[0];
    if (visited.has(name)) continue;
    visited.add(name);
    const dir = resolve(root, 'dev/node_modules', name),
      info = JSON.parse(await readFile(resolve(dir, 'package.json'), 'utf8'));
    let text;
    for (const file of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'COPYING'])
      try {
        text = await readFile(resolve(dir, file), 'utf8');
        break;
      } catch {}
    if (!text && !info.license) throw Error('Missing license for ' + name);
    licenses.push(`${name}@${info.version}\nLicense: ${info.license}\n${text || ''}`);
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
  visit(cargo.packages.find((p) => p.name === 'feedtorrent-client').id);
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
  await cp(resolve(root, 'LICENSE'), resolve(temp, 'LICENSE'));
  await writeFile(resolve(temp, 'THIRD-PARTY-LICENSES.txt'), licenses.join('\n\n'));
  const files = await readdir(temp);
  const hashes = {};
  for (const file of files)
    hashes[file] = createHash('sha256')
      .update(await readFile(resolve(temp, file)))
      .digest('hex');
  await writeFile(
    resolve(temp, 'client-build.json'),
    JSON.stringify({ format: 1, ...(await clientSources(root)), sha256: hashes }, null, 2) + '\n',
  );
  await mkdir(dirname(out), { recursive: true });
  await rm(out, { recursive: true, force: true });
  await rename(temp, out);
  console.log(out);
} finally {
  await rm(temp, { recursive: true, force: true });
}
