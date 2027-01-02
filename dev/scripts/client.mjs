import { webLicenses } from './web-licenses.mjs';
import { clientSources } from '../ci/client.mjs';
import { buildWebTorrent } from './webtorrent.mjs';
import { readFile, mkdir, cp, rm, rename, writeFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, dirname, basename } from 'node:path';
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
    filter: (path) => basename(path) !== 'wasm',
  });
  await cp(
    resolve(root, 'target/wasm32-unknown-unknown/release/feedtorrent_client.wasm'),
    resolve(temp, 'protocol.wasm'),
  );
  // The JS emitted for the client (platform, entry and store) is MIT under lib/client/LICENSE.
  const { manifest, inputs } = await buildWebTorrent(root, temp, {
    name: 'client',
    entry:
      "import WebTorrent from 'webtorrent';export default WebTorrent;export {prepareOffers} from 'bittorrent-tracker/websocket-tracker';export {default as bencode} from 'bencode';",
    store: 'external-store',
    storeError: 'FeedTorrent requires an explicit piece store',
  });
  await webLicenses(temp, 'feedtorrent-client', inputs, manifest);
  const files = await readdir(temp);
  const hashes = {};
  for (const file of files)
    hashes[file] = createHash('sha256')
      .update(await readFile(resolve(temp, file)))
      .digest('hex');
  await writeFile(
    resolve(temp, 'client-build.json'),
    JSON.stringify(
      { format: 1, license: 'MIT', ...(await clientSources(root)), sha256: hashes },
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
