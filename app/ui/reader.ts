import {
  openPublisher,
  publisherPresentation,
  setPublisherView,
  type Publisher,
} from './publisher.js';
import { sameReadingLocation } from './post-version.js';
import { action as setAction, icon } from './actions.js';
import type { Command, Post, Snapshot } from './types.js';
import { markdown, relativePath, type MarkdownNode, type LibraryTarget } from './markdown.js';
import { ImagePanel, type ImageContext } from './images.js';
export const resolvingPost = 'Resolving post…';
// A Markdown link names a member, unlike a row action with an exact index.
export function uniqueLink<T>(
  entries: readonly T[],
  matches: (entry: T) => boolean,
  found?: T,
): T | undefined {
  for (const entry of entries) {
    if (!matches(entry)) continue;
    if (found !== undefined) throw Error('Ambiguous catalog link');
    found = entry;
  }
  return found;
}

export function postTitle(post: Post) {
  if (post.local_name || post.name !== post.id.slice(0, 12) + '…') return post.name;
  return post.catalogs.find((c) => c.id === post.head && c.name === post.name)?.name;
}
export interface ReaderDates {
  created_at?: number | null;
  updated_at?: number | null;
  last_published?: boolean;
}
export type Crumb = { name: string; href: string };
export interface ReaderEntry {
  key: string;
  name: string;
  kind: string;
  size?: number | null;
  href?: string;
  libraryTarget?: LibraryTarget;
  sourceDigest?: string;
  prepare?: () => void;
  action?: () => void;
  label?: string;
  disabled?: boolean;
  actionDisabled?: boolean;
  error?: string;
}
const node = (tag: string, value = '', cls = '') => {
  const e = document.createElement(tag);
  e.textContent = value;
  e.className = cls;
  return e;
};
export const size = (n: number | null | undefined) => {
  if (n === null || n === undefined) return '—';
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (n >= 1024 && i < 4) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
};
export const plainClick = (e: MouseEvent) =>
  e.button === 0 && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
export type ReadingPosition = {
  route: string;
  catalog?: string;
  nestedThrough?: string;
  entryKind?: string;
  offset?: number;
  trail?: Crumb[];
  scroll?: number;
  focus?: string | null;
};
// Delayed history restoration must yield to a newer focus choice, including
// menus/dialogs already opened while asynchronous content was loading.
export function canRestoreFocus(previous: Element | null) {
  const current = document.activeElement;
  if (current?.closest('dialog[open],.dropdown-menu:has(>button[aria-expanded="true"])'))
    return false;
  return (
    !current ||
    current === previous ||
    current === document.body ||
    current === document.documentElement
  );
}
// One entry per browser history position, never another persisted content inventory.
export class ReaderHistory {
  private route = '';
  private pending = false;
  private data: ReadingPosition = { route: '' };
  private entryFocus: Element | null = null;
  private origin: { target: string; from: string; entryKind?: string } | null = null;
  constructor(
    private root: HTMLElement,
    private key: string,
    private heading: HTMLElement,
  ) {
    let queued: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      clearTimeout(queued);
      queued = setTimeout(() => this.save(), 350);
    };
    window.addEventListener('scroll', later, { passive: true });
    document.addEventListener('focusin', later);
    document.addEventListener(
      'click',
      (e) => {
        if (this.active()) {
          const a = (e.target as Element).closest<HTMLElement>('a[href],button,summary');
          if (a) this.save(a.id);
          if (
            a instanceof HTMLAnchorElement &&
            plainClick(e) &&
            !a.target &&
            a.getAttribute('aria-disabled') !== 'true' &&
            this.root.contains(a) &&
            new URL(a.href).origin === location.origin
          )
            this.follow(new URL(a.href).hash);
        }
      },
      true,
    );
  }
  follow(href: string, entryKind?: string) {
    if (href.includes('/torrent/')) this.origin = { target: href, from: location.hash, entryKind };
  }
  leave() {
    this.origin = null;
    this.route = '';
    this.pending = false;
  }
  saved(): ReadingPosition | undefined {
    const p = history.state?.[this.key];
    return p?.route === location.hash ? p : undefined;
  }
  enter() {
    if (this.route === location.hash) return;
    const saved = this.saved(),
      origin = this.origin?.target === location.hash ? this.origin : undefined;
    // Going back via a breadcrumb must keep the original parent of the entry.
    if (!saved) {
      const state = { ...history.state };
      if (origin) state[this.key + 'From'] = origin.from;
      else delete state[this.key + 'From'];
      history.replaceState(state, '');
    }
    this.origin = null;
    this.route = location.hash;
    this.pending = true;
    this.entryFocus = document.activeElement;
    this.data = saved ? { ...saved } : { route: this.route, entryKind: origin?.entryKind };
  }
  back(href: string) {
    const from = history.state?.[this.key + 'From'];
    if (typeof from === 'string' && sameReadingLocation(from, href)) {
      history.back();
      return true;
    }
    return false;
  }
  patch(p: Partial<ReadingPosition>) {
    this.data = { ...this.data, ...p, route: this.route };
    this.store();
  }
  private active() {
    return this.route === location.hash && !!this.root.getClientRects().length;
  }
  private store() {
    if (
      this.route === location.hash &&
      JSON.stringify(history.state?.[this.key]) !== JSON.stringify(this.data)
    )
      history.replaceState({ ...history.state, [this.key]: this.data }, '');
  }
  save(chosen?: string) {
    if (!this.active() || this.pending) return;
    this.data = {
      ...this.data,
      scroll: scrollY,
      focus: chosen || (document.activeElement as HTMLElement | null)?.id || null,
    };
    this.store();
  }
  restore() {
    if (!this.pending || !this.active()) return;
    this.pending = false;
    const route = this.route,
      data = { ...this.data },
      previousFocus = this.entryFocus;
    requestAnimationFrame(() => {
      if (location.hash !== route || !this.active() || !canRestoreFocus(previousFocus)) return;
      // Preserve the native Sidebar focus return on mobile navigation.
      if (!(
        matchMedia('(max-width:767px)').matches && document.activeElement?.id === 'sections-button'
      ))
        (data.focus ? document.getElementById(data.focus) : null)?.focus({ preventScroll: true });
      if (!data.focus && !matchMedia('(max-width:767px)').matches) {
        this.heading.tabIndex = -1;
        this.heading.focus({ preventScroll: true });
      }
      scrollTo({ top: data.scroll || 0, behavior: 'instant' });
      this.save(data.focus || undefined);
    });
  }
}
type LinkTargets = Record<string, LibraryTarget>;
interface ReaderLinks {
  state: Snapshot | null;
  relative?: (path: string) => LibraryTarget | undefined;
  catalog?: {
    id: string;
    post?: string;
    revision: string;
    read: (command: Command, refresh: false) => Promise<LinkTargets>;
  };
}

export class Reader {
  readonly body = node('div', '', 'reader-body');
  private dateRow = node('div', '', 'reader-dates');
  private publisherRow = node('span', 'By ', 'reader-publisher');
  private publisherLabel = document.createElement('button');
  private publisherToggle = document.createElement('button');
  readonly crumbs = node('nav', '', 'breadcrumb reader-breadcrumb');
  private contents = node('section', '', 'reader-contents');
  private list = node('div', '', 'reader-entries');
  private empty = node('div', '', 'empty');
  private rows = new Map<string, { row: HTMLElement; target?: string }>();
  private bodySignature = '';
  private hasBody = false;
  private images: ImagePanel | null = null;
  private librarySnapshot: Snapshot | null = null;
  private libraryIds: Record<LibraryTarget['kind'], Set<string>> = {
    post: new Set(),
    torrent: new Set(),
  };
  private bodyLinks = new WeakMap<HTMLAnchorElement, MarkdownNode>();
  private links: ReaderLinks | undefined;
  private relativeTargets = new Map<string, LibraryTarget>();
  private relativeSignature = '';
  private relativeRequest = 0;
  private relativePaths: string[] = [];

  constructor(
    readonly root: HTMLElement,
    private prefix: string,
  ) {
    this.publisherLabel.type = 'button';
    this.publisherLabel.dir = 'auto';
    this.publisherLabel.className = 'publisher-label';
    this.publisherLabel.id = prefix + '-publisher-label';
    this.publisherToggle.type = 'button';
    this.publisherToggle.className = 'btn publisher-toggle';
    this.publisherToggle.dataset.variant = 'ghost';
    this.publisherToggle.id = prefix + '-publisher-toggle';
    this.publisherRow.dataset.actionHold = '';
    this.publisherRow.append(this.publisherLabel, this.publisherToggle);
    this.crumbs.setAttribute('aria-label', 'Page');
    this.contents.append(node('h3', 'Contents'), this.list);
    const header = node('header');
    header.append(node('h3', 'No items'));
    this.empty.append(header);
    this.empty.setAttribute('role', 'status');
    root.classList.add('reader');
    root.append(this.crumbs, this.dateRow, this.body, this.contents, this.empty);
    this.dateRow.hidden = true;
    for (const [status, description] of [
      ['present', 'In Library'],
      ['absent', 'Not in Library'],
    ]) {
      const label = node('span', description);
      label.id = `${prefix}-library-${status}`;
      label.hidden = true;
      root.append(label);
    }
  }
  breadcrumbs(crumbs: Crumb[], prepare?: (href: string) => boolean | void) {
    const signature = JSON.stringify(crumbs);
    if (this.crumbs.dataset.signature === signature) return;
    this.crumbs.dataset.signature = signature;
    this.crumbs.hidden = crumbs.length < 2;
    this.crumbs.replaceChildren();
    const ol = node('ol');
    crumbs.forEach((c, i) => {
      if (i) {
        const sep = node('li', '/');
        sep.setAttribute('aria-hidden', 'true');
        ol.append(sep);
      }
      const li = node('li');
      if (i === crumbs.length - 1) {
        const s = node('span', c.name);
        s.setAttribute('aria-current', 'page');
        li.append(s);
      } else {
        const a = document.createElement('a');
        a.id = `${this.prefix}-crumb-${i}`;
        a.href = c.href;
        a.textContent = c.name;
        a.onclick = (e) => {
          if (plainClick(e) && prepare?.(c.href) === true) e.preventDefault();
        };
        li.append(a);
      }
      ol.append(li);
    });
    this.crumbs.append(ol);
  }
  private drawPublisher(publisher: Publisher | null) {
    if (!publisher) {
      this.publisherRow.remove();
      return;
    }
    if (this.publisherRow.parentNode !== this.dateRow) this.dateRow.prepend(this.publisherRow);
    const presentation = publisherPresentation(publisher);
    if (this.publisherLabel.textContent !== presentation.text)
      this.publisherLabel.textContent = presentation.text;
    this.publisherLabel.onclick = () => openPublisher(publisher);
    setAction(this.publisherToggle, presentation.icon, presentation.label);
    this.publisherToggle.onclick = () => {
      setPublisherView(publisher.key, presentation.next);
      this.drawPublisher(publisher);
    };
  }
  dates(value: ReaderDates | null | undefined, publisher: Publisher | null = null) {
    // These are author-declared dates; formatting always uses the reader's local zone.
    const valid = (n: number | null | undefined) =>
      typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 253402300799;
    const created = valid(value?.created_at) ? value!.created_at! : null,
      updated = valid(value?.updated_at) ? value!.updated_at! : null;
    const formatter = new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
    const signature = JSON.stringify([
      created,
      updated,
      !!value?.last_published,
      !!publisher,
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    ]);
    if (this.dateRow.nextSibling !== this.body) this.root.insertBefore(this.dateRow, this.body);
    this.drawPublisher(publisher);
    if (this.dateRow.dataset.signature === signature) return;
    this.dateRow.dataset.signature = signature;
    const hasDates = created !== null || updated !== null || !!value?.last_published;
    while (this.dateRow.lastChild && this.dateRow.lastChild !== this.publisherRow)
      this.dateRow.lastChild.remove();
    this.dateRow.hidden = !hasDates && !publisher;
    const separator = () => {
      const dot = node('span', '·');
      dot.setAttribute('aria-hidden', 'true');
      this.dateRow.append(dot);
    };
    if (publisher && hasDates) separator();
    const field = (label: string, seconds: number | null) => {
      const group = node('span');
      group.append(node('span', label + ' '));
      if (seconds === null) group.append(node('span', 'unknown'));
      else {
        const time = document.createElement('time');
        time.dateTime = new Date(seconds * 1000).toISOString();
        time.textContent = formatter.format(new Date(seconds * 1000));
        group.append(time);
      }
      this.dateRow.append(group);
    };
    if (hasDates) {
      field('Created', created);
      if (
        (updated !== null || value?.last_published) &&
        (created === null || updated !== created)
      ) {
        separator();
        field('Updated', updated);
      }
      if (value?.last_published) {
        const badge = node('span', 'Last published version', 'badge');
        badge.dataset.variant = 'secondary';
        this.dateRow.append(badge);
      }
    }
  }
  private paintLink(anchor: HTMLAnchorElement, target?: LibraryTarget) {
    const status =
      target && this.librarySnapshot
        ? this.libraryIds[target.kind].has(target.id)
          ? 'present'
          : 'absent'
        : undefined;
    const previous = anchor.dataset.libraryStatus;
    if (previous === status) return;
    if (status) anchor.dataset.libraryStatus = status;
    else delete anchor.dataset.libraryStatus;

    const prefix = `${this.prefix}-library-`;
    const ids = (anchor.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .filter((id) => id && id !== prefix + previous);
    if (status) ids.push(prefix + status);
    if (ids.length) anchor.setAttribute('aria-describedby', ids.join(' '));
    else anchor.removeAttribute('aria-describedby');
  }

  private paintBodyLink(anchor: HTMLAnchorElement, link: MarkdownNode) {
    const path = relativePath(link.target);
    const target =
      link.library_target ??
      (path ? (this.links?.relative?.(path) ?? this.relativeTargets.get(path)) : undefined);
    this.paintLink(anchor, target);
  }

  private paintBodyLinks() {
    this.body.querySelectorAll('a').forEach((anchor) => {
      const link = this.bodyLinks.get(anchor);
      if (link) this.paintBodyLink(anchor, link);
    });
  }

  private loadRelativeTargets() {
    const catalog = this.links?.catalog;
    if (!catalog || !this.relativePaths.length) return;
    const { id, post, revision, read } = catalog;
    const signature = JSON.stringify([id, post, revision]);
    if (signature === this.relativeSignature) return;
    this.relativeSignature = signature;
    const request = ++this.relativeRequest;
    const route = location.hash;
    void read({ type: 'read_link_targets', id, post, paths: this.relativePaths }, false)
      .then((targets) => {
        if (request !== this.relativeRequest || route !== location.hash) return;
        this.relativeTargets = new Map(Object.entries(targets));
        this.paintBodyLinks();
      })
      .catch(() => {
        // The next reader update can retry an unavailable local lookup.
        if (request === this.relativeRequest) this.relativeSignature = '';
      });
  }

  content(
    key: string,
    tree: MarkdownNode | null,
    relative?: (target: string) => (() => void) | null,
    images?: ImageContext,
    links?: ReaderLinks,
  ) {
    this.links = links;
    const state = links?.state;
    if (state?.ready && state !== this.librarySnapshot) {
      this.librarySnapshot = state;
      this.libraryIds = {
        post: new Set(state.library_posts.map((post) => post.id)),
        torrent: new Set(state.transfers.map((transfer) => transfer.id)),
      };
    }
    const signature = JSON.stringify([key, tree, images?.page]);
    if (signature === this.bodySignature && !this.images?.disposed) {
      if (images) this.images?.update(images);
      this.paintBodyLinks();
      this.loadRelativeTargets();
      return;
    }
    this.relativeRequest++;
    this.relativeSignature = '';
    this.relativeTargets.clear();
    const paths = new Set<string>();
    const collect = (node: MarkdownNode) => {
      const path = node.kind === 'link' && relativePath(node.target);
      if (path) paths.add(path);
      node.children.forEach(collect);
    };
    if (tree) collect(tree);
    this.relativePaths = [...paths];
    this.images?.dispose();
    this.images = images && tree ? new ImagePanel(images) : null;
    this.bodySignature = signature;
    this.body.replaceChildren();
    this.hasBody = !!tree?.children?.length;
    if (tree)
      this.body.append(
        markdown(tree, relative, this.images || undefined, (anchor, link) => {
          this.bodyLinks.set(anchor, link);
          this.paintBodyLink(anchor, link);
        }),
      );
    if (this.images) {
      this.images.refresh();
    }
    this.body.querySelectorAll('a').forEach((a, index) => (a.id = `${this.prefix}-body-${index}`));
    this.body.hidden = !this.hasBody;
    this.loadRelativeTargets();
  }
  entries(entries: ReaderEntry[], ready: boolean) {
    const keys = new Set(entries.map((e) => e.key));
    for (const [key, { row }] of this.rows)
      if (!keys.has(key)) {
        row.remove();
        this.rows.delete(key);
      }
    let index = 0;
    for (const e of entries) {
      const previous = this.rows.get(e.key);
      let row = previous?.row;
      if (!row) {
        row = node('article', '', 'reader-row catalog-row');
        row.dataset.entry = e.key;
        row.append(
          node('span', '', 'reader-icon'),
          node('div', '', 'reader-name'),
          node('span', '', 'reader-size muted'),
          node('div', '', 'reader-action'),
          node('p', '', 'reader-error transfer-error'),
        );
        this.list.append(row);
      }
      // A reorder can retarget a pressed control. A resolved version only changes its URL.
      const target = e.sourceDigest ?? e.libraryTarget?.id ?? e.href;
      const changed = previous?.target !== target;
      if (!previous || changed) this.rows.set(e.key, { row, target });
      const at = this.list.children.item(index++);
      if (at !== row) this.list.insertBefore(row, at);
      const glyph = row.querySelector<HTMLElement>('.reader-icon')!;
      if (glyph.dataset.kind !== e.kind) {
        glyph.dataset.kind = e.kind;
        if (e.kind === 'torrent' || e.kind === 'catalog' || e.kind === 'page') {
          const help = node('button', '', 'btn');
          help.setAttribute('type', 'button');
          help.id = `${this.prefix}-linked-${e.key}`;
          help.dataset.variant = 'ghost';
          help.dataset.size = 'icon-sm';
          help.dataset.tooltipTap = '';
          setAction(help, 'link-2', 'Linked torrent');
          glyph.replaceChildren(help);
        } else glyph.replaceChildren(icon(e.kind === 'external_post' ? 'rss' : 'file'));
      }
      const name = row.querySelector<HTMLElement>('.reader-name')!;
      let title = name.firstElementChild as HTMLElement | null;
      if (changed || !title || (e.href ? title.tagName !== 'A' : title.tagName !== 'SPAN')) {
        title = node(e.href ? 'a' : 'span', '', 'entry-name');
        title.id = `${this.prefix}-entry-${e.key}`;
        name.replaceChildren(title);
      }
      if (title.textContent !== e.name) title.textContent = e.name;
      if (title instanceof HTMLAnchorElement) {
        this.paintLink(title, e.libraryTarget);
        title.href = e.href!;
        title.setAttribute('aria-disabled', String(!!e.disabled));
        title.onclick = (ev) => {
          if (e.disabled) {
            ev.preventDefault();
            return;
          }
          if (plainClick(ev)) e.prepare?.();
        };
      }
      row.querySelector('.reader-size')!.textContent =
        e.kind === 'page' || e.kind === 'external_post' ? '' : size(e.size);
      const action = row.querySelector<HTMLElement>('.reader-action')!;
      if (e.label) {
        let b = action.firstElementChild as HTMLButtonElement | null;
        if (changed || !b) {
          b = document.createElement('button');
          b.type = 'button';
          b.className = 'btn';
          action.replaceChildren(b);
        }
        b.id = `${this.prefix}-action-${e.key}`;
        b.setAttribute('aria-label', e.label);
        b.dataset.label = e.label;
        const glyph =
          e.label === 'Download'
            ? 'arrow-down'
            : e.label === 'Follow post'
              ? 'bookmark-plus'
              : e.label === 'Show in Folder'
                ? 'folder-open'
                : null;
        setAction(b, glyph, e.label, e.label !== 'Download' && e.label !== 'Show in Folder');
        b.disabled = !!(e.actionDisabled ?? e.disabled);
        b.dataset.variant = e.label === 'Download' ? 'default' : 'outline';
        b.onclick = () => e.action?.();
      } else action.replaceChildren();
      const error = row.querySelector<HTMLElement>('.reader-error')!;
      error.textContent = e.error || '';
      error.hidden = !e.error;
    }
    this.contents.hidden = !entries.length;
    this.empty.hidden = !ready || !!entries.length || this.hasBody;
  }
}
