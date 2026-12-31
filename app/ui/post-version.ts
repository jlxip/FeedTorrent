import type { Command, HistoryPointer } from './types.js';
export const routeParts = (href = location.hash) => href.split('?')[0].split('/');
export const routeQuery = (href = location.hash) =>
  new URLSearchParams(href.includes('?') ? href.slice(href.indexOf('?') + 1) : '');
export function withQuery(path: string, query: URLSearchParams) {
  const text = query.toString();
  return path + (text ? '?' + text : '');
}
const torrentId = /^[0-9a-f]{40}$/;
const torrentSegments = ['torrent', 'entry', 'pointer'];
function isHistoryPointer(value: string | null): value is HistoryPointer {
  return value === 'previous' || value === 'archive';
}
export function postRoot(href = location.hash) {
  const parts = href.split('/');
  const end = parts.findIndex(
    (part, i) => i > 0 && i < parts.length - 1 && torrentSegments.includes(part),
  );
  return end < 0 ? href : parts.slice(0, end).join('/');
}
export function torrentLink(id: string, href = location.hash, source?: number | HistoryPointer) {
  const entry =
    typeof source === 'number' ? '/entry/' + source : source ? '/pointer/' + source : '';
  return withQuery(href.split('?')[0] + entry + '/torrent/' + id, routeQuery(href));
}
export const torrentRoute = (href = location.hash) => {
  const parts = routeParts(href),
    at = parts.lastIndexOf('torrent'),
    id = parts[parts.length - 1];
  if (at < 0 || at + 2 !== parts.length || !torrentId.test(id)) return null;
  const marker = parts[at - 2],
    value = parts[at - 1];
  let pointer: HistoryPointer | undefined;
  let index: number | undefined;
  if (marker === 'pointer') {
    if (!isHistoryPointer(value)) return null;
    pointer = value;
  } else if (marker === 'entry') {
    if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) return null;
    index = Number(value);
  }
  const base = parts.slice(0, index !== undefined || pointer ? at - 2 : at);
  return {
    id,
    index,
    pointer,
    parent: base
      .slice()
      .reverse()
      .find((p) => torrentId.test(p)),
    base: base.join('/'),
  };
};
// A followed history entry resolves the destination's signed version, not
// the enclosing one. Keep the referring catalog only to disambiguate its links.
export function historyVersionLink(
  post: string,
  id: string,
  parent: string,
  pointer?: HistoryPointer,
) {
  const query = new URLSearchParams({ post });
  if (pointer) {
    query.set('parent', parent);
    query.set('pointer', pointer);
  }
  return withQuery('#/library/' + id, query);
}
export function historyVersionSource(query: URLSearchParams) {
  const parent = query.get('parent'),
    pointer = query.get('pointer');
  if (!parent || !torrentId.test(parent) || !isHistoryPointer(pointer)) return;
  return { parent, pointer } as const;
}
type Context = { post: string; catalog: string; sequence?: string | null; through?: string | null };
type Saved = {
  key: string;
  post: string;
  catalog: string;
  selection: string | null;
  sequence: string | null;
  through?: string | null;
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
  get through() {
    return this.context?.through;
  }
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
      if (context && saved?.key === key && saved.through != null)
        this.context = { ...context, through: saved.through };
      this.selected =
        context?.sequence !== undefined
          ? context.sequence
          : saved?.key === key
            ? saved.selection
            : (initial ?? null);
    }
    // A direct link can open before the first signed head is available.
    if (this.context && this.through == null && context?.through != null)
      this.context = { ...this.context, through: context.through };
    const reconnect = connected && !this.connected;
    this.connected = connected;
    if (!context) return null;
    if (reconnect && this.sequence === null) this.resolved = false;
    this.persist();
    if (connected && !this.pending && !this.resolved) void this.resolve();
    // Read receipts must use the same selection as the version lookup,
    // including the one restored by Back on an unversioned route.
    return this.sequence ?? this.selected;
  }
  private persist() {
    if (!this.context) return;
    const value: Saved = {
      key: this.key,
      post: this.context.post,
      catalog: this.context.catalog,
      selection: this.sequence ?? this.selected,
      sequence: this.sequence,
      through: this.through,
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
        typeof value.sequence === 'string' &&
        /^\d+$/.test(value.sequence) &&
        (this.selected !== null ||
          this.through == null ||
          BigInt(value.sequence) <= BigInt(this.through))
          ? value.sequence
          : null;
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
      if (!parts[4] || torrentSegments.includes(parts[4])) parts.splice(4, 0, this.sequence);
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
