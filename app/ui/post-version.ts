import type { Command } from './types.js';
export const routeParts = (href = location.hash) => href.split('?')[0].split('/');
export const routeQuery = (href = location.hash) =>
  new URLSearchParams(href.includes('?') ? href.slice(href.indexOf('?') + 1) : '');
export function withQuery(path: string, query: URLSearchParams) {
  const text = query.toString();
  return path + (text ? '?' + text : '');
}
export function torrentLink(id: string, href = location.hash) {
  return withQuery(href.split('?')[0] + '/torrent/' + id, routeQuery(href));
}
type Context = { post: string; catalog: string; sequence?: string | null };
type Saved = {
  key: string;
  post: string;
  catalog: string;
  selection: string | null;
  sequence: string | null;
};
/** A reading binds to a signed selection, never to subsequent head updates. */
export class ReadingVersion {
  private key = '';
  private context: Context | null = null;
  private selected: string | null = null;
  private sequence: string | null = null;
  private pending = false;
  private resolved = false;
  private request = 0;
  private connected = false;
  constructor(
    private call: (c: Command) => Promise<any>,
    private changed: () => void,
  ) {}
  get text() {
    return this.context ? `Version ${this.sequence ?? 'unknown'}` : '';
  }
  update(context: Context | null, connected: boolean, initial?: string | null) {
    const key = context
      ? JSON.stringify([context.post, context.catalog, context.sequence ?? null])
      : '';
    if (key !== this.key) {
      this.request++;
      this.key = key;
      this.context = context;
      this.sequence = null;
      this.pending = false;
      this.resolved = false;
      const saved: Saved | undefined = history.state?.followedVersion;
      this.selected =
        context?.sequence !== undefined
          ? context.sequence
          : saved?.key === key
            ? saved.selection
            : (initial ?? null);
    }
    const reconnect = connected && !this.connected;
    this.connected = connected;
    if (!context) return;
    if (reconnect && this.sequence === null) this.resolved = false;
    this.persist();
    if (connected && !this.pending && !this.resolved) void this.resolve();
  }
  private persist() {
    if (!this.context) return;
    const value: Saved = {
      key: this.key,
      post: this.context.post,
      catalog: this.context.catalog,
      selection: this.sequence ?? this.selected,
      sequence: this.sequence,
    };
    if (JSON.stringify(history.state?.followedVersion) !== JSON.stringify(value))
      history.replaceState({ ...history.state, followedVersion: value }, '');
  }
  private async resolve() {
    const context = this.context!,
      key = this.key,
      request = ++this.request;
    this.pending = true;
    try {
      const value = await this.call({
        type: 'read_post_version',
        post: context.post,
        catalog: context.catalog,
        sequence: this.selected,
      });
      if (request !== this.request || key !== this.key) return;
      this.sequence =
        typeof value.sequence === 'string' && /^\d+$/.test(value.sequence) ? value.sequence : null;
    } catch {
      if (request !== this.request || key !== this.key) return;
      this.sequence = null;
    } finally {
      if (request === this.request && key === this.key) {
        this.pending = false;
        this.resolved = true;
        this.persist();
        this.changed();
      }
    }
  }
  href(href: string) {
    if (!this.context || this.sequence === null) return href;
    const parts = routeParts(href),
      query = routeQuery(href);
    if (
      parts[1] === 'posts' &&
      parts[2] === this.context.post &&
      parts[3] === this.context.catalog
    ) {
      if (!parts[4] || parts[4] === 'torrent') parts.splice(4, 0, this.sequence);
    } else if (
      parts[1] === 'library' &&
      parts[2] === this.context.catalog &&
      query.get('post') === this.context.post
    )
      query.set('seq', this.sequence);
    return withQuery(parts.join('/'), query);
  }
}
/** Adding the bound sequence to a link must preserve the original Back entry. */
export function sameReadingLocation(a: string, b: string) {
  if (a === b) return true;
  const saved: Saved | undefined = history.state?.followedVersion;
  if (saved?.sequence == null || routeParts(a)[1] !== 'library' || routeParts(b)[1] !== 'library')
    return false;
  const left = routeQuery(a),
    right = routeQuery(b);
  if (left.get('post') !== saved.post || right.get('post') !== saved.post) return false;
  for (const query of [left, right]) {
    const selected = query.get('seq');
    if (selected !== null && selected !== saved.sequence) return false;
    query.delete('seq');
  }
  return withQuery(a.split('?')[0], left) === withQuery(b.split('?')[0], right);
}
