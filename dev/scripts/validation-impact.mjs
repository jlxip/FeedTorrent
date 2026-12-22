import { formatInput, formatTooling } from './format-scope.mjs';

export const uiSpec = (path) => /^dev\/tests\/[^/]+\.spec\.ts$/.test(path);
const documentation = (path) => path === 'README.md';

const domains = [
  {
    paths:
      /^(?:keys\/src\/|app\/src\/(?:publishing\/|publishing_keys\.rs$)|core\/src\/(?:publishing|backup|restoration)\.rs$)/,
    native: [
      'posts',
      'publishing',
      'key-vault',
      'retention',
      'storage',
      'creation',
      'first-run',
      'replica-identity',
      'organization',
    ],
  },
  {
    paths: /^(?:app|core)\/src\/organization\.rs$/,
    native: [
      'posts',
      'publishing',
      'organization',
      'retention',
      'storage',
      'creation',
      'first-run',
    ],
  },
];

export function impact(paths, { all = false, dirtySubmodules = false, nativeCatalog = [] } = {}) {
  const blocks = new Set(),
    native = new Set(),
    uiFiles = new Set();
  let uiAll = false;
  const add = (...items) => items.forEach((item) => blocks.add(item));
  const requireFull = (reason) => ({ all: true, reason, blocks, native, uiFiles, uiAll: true });
  if (all) return requireFull('complete validation requested');
  if (dirtySubmodules) return requireFull('submodule has local changes');
  for (const path of paths) {
    if (formatInput(path)) add('check-fmt');
    if (formatTooling.has(path)) continue;
    const suite = nativeCatalog.find((name) => path === `dev/tests/${name}.mjs`);
    if (documentation(path)) {
      add('docs');
    } else if (suite) {
      native.add(suite);
    } else if (uiSpec(path)) {
      uiFiles.add(path);
    } else if (['web/services.ts', 'web/types.ts'].includes(path)) {
      return requireFull(`shared application contract: ${path}`);
    } else if (/^web\/(?:[^/]+\.(?:ts|css|html|js)|vendor\/[^/]+\.(?:css|js))$/.test(path)) {
      add('check-web', 'build', 'browser', 'test-build');
      uiAll = true;
      if (path === 'web/index.html') native.add('dht-gateway');
      if (path === 'web/post-version.ts') native.add('posts');
    } else {
      const domain = domains.find((entry) => entry.paths.test(path));
      if (!domain) return requireFull(`unclassified change: ${path}`);
      add('check-clippy', 'test-unit', 'host-wasm', 'test-build', 'browser');
      for (const suite of domain.native) native.add(suite);
      uiAll = true;
    }
  }
  return { all: false, reason: 'known dependencies', blocks, native, uiFiles, uiAll };
}

export function usesSource(block, source, ownSpec, nativeCatalog) {
  if (block === 'check-fmt') return formatInput(source);
  if (documentation(source)) return block === 'docs';
  if (block === 'docs') return false;
  if (uiSpec(source)) return ownSpec === source || block === 'test-build';
  if (block === 'native' && nativeCatalog.some((name) => source === `dev/tests/${name}.mjs`))
    return ownSpec === source;
  return true;
}
