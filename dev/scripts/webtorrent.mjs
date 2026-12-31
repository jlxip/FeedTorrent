import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';

async function reviewedSources(root) {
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
  return { manifest, sources };
}

export async function buildWebTorrent(root, directory, { name, entry, store, storeError }) {
  const { manifest, sources } = await reviewedSources(root);
  const injection = resolve(directory, 'platform.js');
  await writeFile(
    injection,
    "export {default as process} from 'process/browser.js';export {Buffer} from 'buffer';\n",
  );
  const result = await build({
    absWorkingDir: root,
    stdin: {
      contents: entry,
      resolveDir: resolve(root, 'dev'),
      sourcefile: `feedtorrent-${name}.js`,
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
    outfile: resolve(directory, 'webtorrent.js'),
    plugins: [
      {
        name: `reviewed-${name}-sources`,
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
            path: store,
            namespace: 'feedtorrent',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'feedtorrent' }, () => ({
            contents: `export default class Store {constructor(){throw Error(${JSON.stringify(storeError)})}}`,
          }));
        },
      },
    ],
  });
  await rm(injection);
  return { manifest, inputs: result.metafile.inputs };
}
