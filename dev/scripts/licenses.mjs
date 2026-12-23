import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, copyFile, readdir, writeFile, readFile, access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const output = (command, args) =>
  execFileSync(command, args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
const notices = join(root, 'target/release/licenses');
await mkdir(notices, { recursive: true });
await copyFile(join(root, 'LICENSE'), join(notices, 'FEEDTORRENT-LICENSE'));
await copyFile(join(root, 'lib/bep/LICENSE'), join(notices, 'FEEDTORRENT-BEP-LICENSE'));
for (const name of ['BASECOAT-LICENSE.md', 'LUCIDE-LICENSE'])
  await copyFile(join(root, 'app/ui/vendor', name), join(notices, name));
await copyFile(
  join(root, 'lib/backends/libtorrent/vendor/libtorrent/LICENSE'),
  join(notices, 'LIBTORRENT-LICENSE'),
);
await copyFile(join(root, 'dev/licenses/Boost-LICENSE'), join(notices, 'BOOST-LICENSE'));
await copyFile(
  join(root, 'lib/backends/libtorrent/vendor/libtorrent/deps/try_signal/LICENSE'),
  join(notices, 'TRY-SIGNAL-LICENSE'),
);
// Record the OpenSSL implementation selected by CMake.
const cache = await readFile(join(root, '.tools/libtorrent-build/CMakeCache.txt'), 'utf8');
const include = cache.match(/^OPENSSL_INCLUDE_DIR:[^=]+=(.+)$/m)?.[1];
if (!include) throw Error('CMake did not record the TLS include directory');
const version = await readFile(join(include, 'openssl/opensslv.h'), 'utf8');
if (version.includes('LIBRESSL_VERSION_NUMBER'))
  throw Error('LibreSSL is not supported; rebuild with OpenSSL');
const candidates = process.env.TLS_LICENSE_FILE
  ? [process.env.TLS_LICENSE_FILE]
  : [
      join(include, '../LICENSE.txt'),
      join(include, '../share/doc/openssl/LICENSE.txt'),
      join(include, '../share/doc/openssl/LICENSE'),
      '/usr/share/doc/libssl-dev/copyright',
      join(root, 'dev/licenses/OpenSSL-LICENSE'),
    ];
let tlsLicense;
for (const candidate of candidates) {
  try {
    await access(candidate);
    tlsLicense = candidate;
    break;
  } catch {}
}
if (!tlsLicense)
  throw Error('TLS license not found; set TLS_LICENSE_FILE to its installed license');
await copyFile(tlsLicense, join(notices, 'OPENSSL-LICENSE'));
const metadata = JSON.parse(output('cargo', ['metadata', '--locked', '--format-version', '1']));
const geoip = JSON.parse(
  await readFile(join(root, 'app/native/data/dbip-country-lite.json'), 'utf8'),
);
if (
  createHash('sha256')
    .update(await readFile(join(root, 'app/native/data', geoip.file)))
    .digest('hex') !== geoip.sha256
)
  throw Error('DB-IP database checksum mismatch');
for (const name of ['DB-IP-NOTICE', 'CC-BY-4.0.txt', 'dbip-country-lite.json'])
  await copyFile(join(root, 'app/native/data', name), join(notices, name));
const nativeSources = [
  [
    'libtorrent',
    'lib/backends/libtorrent/vendor/libtorrent',
    'LICENSE',
    'BSD-3-Clause',
    'https://github.com/arvidn/libtorrent',
  ],
  [
    'libdatachannel',
    'lib/backends/libtorrent/vendor/libtorrent/deps/libdatachannel',
    'LICENSE',
    'MPL-2.0',
    'https://github.com/paullouisageneau/libdatachannel',
  ],
  [
    'libjuice',
    'lib/backends/libtorrent/vendor/libtorrent/deps/libdatachannel/deps/libjuice',
    'LICENSE',
    'MPL-2.0',
    'https://github.com/paullouisageneau/libjuice',
  ],
  [
    'usrsctp',
    'lib/backends/libtorrent/vendor/libtorrent/deps/libdatachannel/deps/usrsctp',
    'LICENSE.md',
    'BSD-3-Clause',
    'https://github.com/sctplab/usrsctp',
  ],
  [
    'plog',
    'lib/backends/libtorrent/vendor/libtorrent/deps/libdatachannel/deps/plog',
    'LICENSE',
    'MIT',
    'https://github.com/SergiusTheBest/plog',
  ],
];
const nativePackages = [];
for (const [name, path, notice, license, repository] of nativeSources) {
  await copyFile(join(root, path, notice), join(notices, `${name.toUpperCase()}-LICENSE`));
  const revision = output('git', ['-C', path, 'rev-parse', 'HEAD']);
  nativePackages.push({ name, revision, license, source: `${repository}/tree/${revision}` });
}
const packages = [
  ...nativePackages,
  {
    name: 'OpenSSL',
    version: version.match(/^#\s*define\s+OPENSSL_VERSION_TEXT\s+"([^"]+)"/m)?.[1],
    license: 'Apache-2.0',
    source: 'https://github.com/openssl/openssl',
  },
  {
    name: 'DB-IP Country Lite',
    version: geoip.edition,
    license: geoip.license,
    source: geoip.source,
    sha256: geoip.sha256,
  },
];
for (const p of metadata.packages.sort(
  (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
)) {
  if (metadata.workspace_members.includes(p.id)) continue;
  packages.push({ name: p.name, version: p.version, license: p.license });
  // bendy 0.6.1 omits the repository's LICENSE-BSD3 (P3KI/bendy@aa55b38a).
  if (p.name === 'bendy') {
    const file = `bendy-${p.version}-LICENSE`;
    await copyFile(join(root, 'dev/licenses', file), join(notices, file));
  }
  for (const item of await readdir(dirname(p.manifest_path), {
    withFileTypes: true,
  })) {
    if (!item.isFile() || !/^(license|licence|copying|notice)/i.test(item.name)) continue;
    const target = join(notices, `${p.name}-${p.version}`);
    await mkdir(target, { recursive: true });
    await copyFile(join(dirname(p.manifest_path), item.name), join(target, item.name));
  }
}
await writeFile(
  join(root, 'target/release/THIRD_PARTY.json'),
  JSON.stringify(packages, null, 2) + '\n',
);
