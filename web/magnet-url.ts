export const isMagnetURL = () => /^#\/open(?:\?|$)/.test(location.hash);
export function magnetFromURL(): string {
  const values = new URLSearchParams(location.hash.slice(location.hash.indexOf('?') + 1)).getAll(
    'magnet',
  );
  if (values.length !== 1 || !values[0].trim() || !values[0].startsWith('magnet:'))
    throw Error('Invalid magnet URL');
  return values[0];
}
export function navigateFromMagnet(route: string, replace = false) {
  if (!replace && !isMagnetURL()) {
    location.hash = route;
    return;
  }
  const oldURL = location.href;
  history.replaceState(history.state, '', route);
  window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: location.href }));
}
export function dismissMagnetURL() {
  if (isMagnetURL() && !document.querySelector('dialog[open]')) navigateFromMagnet('#/new');
}
