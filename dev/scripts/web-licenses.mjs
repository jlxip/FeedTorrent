import { execFileSync } from 'node:child_process';
import { readFile, readdir, writeFile, copyFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const vendor = resolve(root, 'app/browser/vendor');
const read = (...path) => readFile(resolve(root, ...path), 'utf8');

export async function transportNotices(inputs) {
  const licenses = [];
  const visited = new Set();
  for (const path of Object.keys(inputs)) {
    // Resolve the actual installation, including nested versions of the same package.
    const dir = path
      .replace(/^\(disabled\):/, '')
      .match(/^(.+node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1];
    if (!dir || visited.has(dir)) continue;
    visited.add(dir);
    const info = JSON.parse(await read(dir, 'package.json'));
    const license = info.license ?? info.licenses?.map((item) => item.type).join(' OR ');
    const source =
      typeof info.repository === 'string'
        ? info.repository
        : info.repository?.url || info.homepage || '';
    const notices = (await readdir(resolve(root, dir))).filter((name) =>
      /^(licen[cs]e|copying|notice)(\.|$)/i.test(name),
    );
    const text = await Promise.all(notices.map((name) => read(dir, name)));
    if (!text.length && license === 'MIT' && info.author) {
      // Some npm tarballs ship only the SPDX identifier and author metadata.
      const author = Array.isArray(info.author) ? info.author.join(', ') : info.author;
      const terms = (await read('lib/client/LICENSE')).match(
        /Permission is hereby granted[\s\S]+$/,
      );
      if (!terms) throw Error('Missing MIT terms');
      text.push(`Author: ${author}\n${terms[0]}`);
    }
    if (!text.length) throw Error('Missing license for ' + info.name);
    licenses.push(
      `${info.name}@${info.version}\nLicense: ${license || 'see notice'}\nSource: ${source}\n${text.join('\n')}`,
    );
  }
  return licenses;
}

export async function webLicenses(temp, crate, inputs, manifest) {
  const client = crate === 'feedtorrent-client';
  const licenses = await transportNotices(inputs);
  const mit = await read('lib/bep/LICENSE');
  for (const path of [
    'lib/client/LICENSE',
    'lib/client/wasm/LICENSE',
    resolve(vendor, manifest.modifications.licenseFile),
  ])
    if ((await read(path)) !== mit)
      throw Error('Distinct MIT notices must be packaged separately: ' + path);
  for (const entry of manifest.sources) {
    if (entry.license !== 'MIT' || manifest.modifications.license !== 'MIT')
      throw Error('Review transport license for ' + entry.package);
    licenses.push(
      `${entry.package}@${entry.version} (reviewed source)\nLicense: ${entry.license}\n${await read(vendor, entry.local.replace('.js', '-LICENSE.txt'))}`,
    );
  }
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
  visit(cargo.packages.find((p) => p.name === crate).id);
  for (const pkg of cargo.packages.filter((p) => used.has(p.id))) {
    if (cargo.workspace_members.includes(pkg.id)) {
      if (client && pkg.license !== 'MIT') throw Error('Unexpected client dependency: ' + pkg.name);
      continue;
    }
    const dir = dirname(pkg.manifest_path);
    const text = [
      `${pkg.name}@${pkg.version}\nLicense: ${pkg.license}\nSource: ${pkg.source || pkg.repository || ''}`,
    ];
    for (const file of await readdir(dir, { withFileTypes: true }))
      if (file.isFile() && /^(license|licence|copying|notice)/i.test(file.name))
        text.push(await read(dir, file.name));
    if (pkg.name === 'bendy') text.push(await read(`dev/licenses/bendy-${pkg.version}-LICENSE`));
    licenses.push(text.join('\n'));
  }
  if (!client) {
    for (const file of ['BASECOAT-LICENSE.md', 'LUCIDE-LICENSE'])
      licenses.push(file + '\n' + (await read('app/ui/vendor', file)));
    await copyFile(resolve(root, 'LICENSE'), resolve(temp, 'LICENSE'));
    await writeFile(resolve(temp, 'LICENSE-MIT'), mit);
  }
  await writeFile(resolve(temp, 'THIRD-PARTY-LICENSES.txt'), licenses.join('\n\n'));
}
