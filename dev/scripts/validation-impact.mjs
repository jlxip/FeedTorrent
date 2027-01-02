import { formatInput, formatTooling } from './format-scope.mjs';

export const uiSpec = (path) => /^dev\/tests\/[^/]+\.spec\.ts$/.test(path);
export const isDocumentation = (path) => path === 'README.md' || path.startsWith('docs/');

// These files schedule checks and persist their results. They are exercised by
// test-build, but are not inputs to the application or its test cases.
export const validationTooling = new Set([
  'dev/scripts/validate.mjs',
  'dev/scripts/validation-impact.mjs',
  'dev/scripts/validation-results.mjs',
  'dev/tests/validation.test.mjs',
  'dev/tests/pre-commit.test.mjs',
]);

// Playwright test-list entries without the project prefix. Keep every configured
// browser for each operation and fail collection when a title goes stale.
export const commitUI = new Set([
  'first-run.spec.ts › native first entry opens once; explicit routes and deletion persist',
  'library.spec.ts › Library replaces Transfers, preserves legacy history and opens manual magnets from New posts',
  'post-reading.spec.ts › native temporary reader verifies the catalog, opens pages, keeps manual downloads and reuses the catalog on Follow',
  'reader-touch.spec.ts › reader info, nested pages and file actions work with touch',
  'browser-authorization.spec.ts › Web Open, pending approval, Download once and Follow reuse verified metadata',
  'native.spec.ts › native torrent, exact files, reverse seeding, reload and multi-tab control',
  'webtorrent.spec.ts › native-generated published catalog downloads by magnet over WebRTC',
  'native.spec.ts › Settings autosave, invalid edits, ordered writes, retry and close',
  'creation.spec.ts › direct keyless editor, retained mode fields, native picker, durable imports and conventional torrent',
  'publishing.spec.ts › own publishing editor, durable drafts, safe Markdown, keys and 320px',
  'publication-live.spec.ts › real Publish acceptance opens the same page and confirmed DHT publication updates both tabs',
  'keys.spec.ts › Manage keys exports both ZIP archives and imports the encrypted identity with its password',
]);

const domains = [
  {
    paths:
      /^(?:lib\/keys\/src\/|app\/native\/src\/(?:publishing\/|publishing_keys\.rs$)|lib\/core\/src\/(?:publishing|backup|restoration)\.rs$)/,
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
    paths: /^(?:app\/native|lib\/core)\/src\/organization\.rs$/,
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
  const sources = [];
  for (const path of paths) {
    if (isDocumentation(path)) add('docs');
    else sources.push(path);
  }
  if (all) return requireFull('complete validation requested');
  if (dirtySubmodules) return requireFull('submodule has local changes');
  for (const path of sources) {
    if (formatInput(path)) add('check-fmt');
    if (formatTooling.has(path)) continue;
    const suite = nativeCatalog.find((name) => path === `dev/tests/${name}.mjs`);
    if (validationTooling.has(path)) {
      add('test-build');
    } else if (suite) {
      native.add(suite);
    } else if (uiSpec(path)) {
      uiFiles.add(path);
    } else if (['app/ui/services.ts', 'app/ui/types.ts'].includes(path)) {
      return requireFull(`shared application contract: ${path}`);
    } else if (/^app\/ui\/(?:[^/]+\.(?:ts|css|html|js)|vendor\/[^/]+\.(?:css|js))$/.test(path)) {
      add('check-web', 'build', 'browser', 'test-build');
      uiAll = true;
      if (path === 'app/ui/post-version.ts') native.add('posts');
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

export function usesSource(block, source, ownSpec, nativeCatalog = []) {
  if (isDocumentation(source)) return block === 'docs';
  if (block === 'docs') return false;
  if (block === 'check-fmt') return formatInput(source);
  if (formatTooling.has(source)) return false;
  if (validationTooling.has(source)) return block === 'test-build';
  if (uiSpec(source)) return ownSpec === source;
  if (nativeCatalog.some((name) => source === `dev/tests/${name}.mjs`)) return ownSpec === source;
  if (block === 'native') {
    const plan = impact([source]);
    return plan.all || [...plan.native].some((name) => ownSpec === `dev/tests/${name}.mjs`);
  }
  return true;
}
