export const webFormatRoots = ['app/ui', 'app/browser', 'lib/client', 'dev'];
export const prettierConfig = '.prettierrc.json';
export const formatTooling = new Set([
  prettierConfig,
  'dev/scripts/format-scope.mjs',
  'dev/scripts/format-web.mjs',
]);

const excludedDirectory =
  /(?:^|\/)(?:vendor|node_modules|dist|build|target|tmp|temp|test-results|playwright-report|\.tools|\.runtime)(?:\/|$)/;

export function webFormatSource(path) {
  return (
    webFormatRoots.some((root) => path.startsWith(root + '/')) &&
    !path.split('/').includes('..') &&
    /\.(?:js|mjs|ts|html|css)$/.test(path) &&
    !excludedDirectory.test(path)
  );
}

export function formatInput(path) {
  return (
    webFormatSource(path) ||
    (!excludedDirectory.test(path) && /\.rs$/.test(path)) ||
    /(?:^|\/)(?:Cargo\.toml|\.?rustfmt\.toml|\.gitignore)$/.test(path) ||
    formatTooling.has(path) ||
    ['dev/package.json', 'dev/package-lock.json', 'Makefile', 'rust-toolchain.toml'].includes(path)
  );
}
