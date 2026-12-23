const empty = !location.hash || location.hash === '#' || location.hash === '#/';
let navigated = false;
window.addEventListener('hashchange', () => {
  navigated = true;
});
document.addEventListener(
  'click',
  (event) => {
    if ((event.target as Element)?.closest?.('a[href^="#"]')) navigated = true;
  },
  true,
);
export function initialPostRoute(id: string): boolean {
  if (!empty || navigated || location.hash !== '#/new' || document.querySelector('dialog[open]'))
    return false;
  history.replaceState(history.state, '', `#/posts/${id}`);
  return true;
}
