import { assetURL } from './services.js';
import { catalogPublisher } from './publisher.js';
import {
  ReadingVersion,
  routeParts,
  routeQuery,
  withQuery,
  historyVersionSource,
  torrentRoute,
} from './post-version.js';
import type { Command, Snapshot, Transfer, LibraryPost } from './types.js';
import { ContentReader, ContentPage, type ContentHost } from './content.js';
import { ReaderHistory, canRestoreFocus } from './reader.js';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
function node(tag: string, value = '', cls = '') {
  const e = document.createElement(tag);
  e.textContent = value;
  e.className = cls;
  return e;
}
function bytes(n: number) {
  if (n < 1024) return `${n} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < 3);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}
// Lucide shapes from the locally vendored icon set; no remote assets or content.
function icon(name: 'info' | 'file' | 'folder' | 'rss') {
  const paths = {
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4m0-4h.01"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
    folder:
      '<path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2Z"/>',
    rss: '<path d="M4 11a9 9 0 0 1 9 9M4 4a16 16 0 0 1 16 16"/><circle cx="5" cy="19" r="1"/>',
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  }))
    svg.setAttribute(k, v);
  svg.innerHTML = paths[name];
  return svg;
}
function progress(t: Transfer, e: HTMLElement) {
  const value = Math.max(0, Math.min(1, t.progress));
  e.setAttribute('aria-valuenow', String(value));
  e.setAttribute('aria-label', `${t.name} download progress`);
  (e.firstElementChild as HTMLElement).style.width = `${value * 100}%`;
}
const percent = (t: Transfer) => `${Math.floor(Math.max(0, Math.min(1, t.progress)) * 100)}%`;
const total = (t: Transfer) => (t.files.length ? bytes(t.approval_size ?? t.total) : '—');
const amount = (t: Transfer) =>
  `${bytes(t.verified)} / ${total(t)}${t.approval_size !== null && t.approval_size !== t.total ? ' incl. padding' : ''}`;
type Item = { key: string; name: string; href: string; post?: LibraryPost; transfer?: Transfer };
type Position = { scroll: number; focus: string | null; token: string };
interface Host extends ContentHost {
  action: (c: Command) => void;
}

export class LibraryUI {
  private state: Snapshot | null = null;
  private connected = false;
  private route = '';
  private sharing?: { id: string; loading: boolean; error?: string };
  private awaitingRemoval: string | null = null;
  private restoring = '';
  private pendingOrigin: string | null = null;
  private sidebarRoute = '';
  private restoringSidebar = false;
  private cards = new Map<string, HTMLElement>();
  private items: Item[] = [];
  private reader = new ContentReader($('library-reader'), 'library-reader', undefined, 'torrent');
  private position = new ReaderHistory($('library-detail'), 'torrentReader', $('torrent-heading'));
  private content: ContentPage;
  private version: ReadingVersion;
  private tooltipId: string | null = null;
  private tooltipTrigger: HTMLButtonElement | null = null;
  private leaving: ReturnType<typeof setTimeout> | undefined;
  constructor(private host: Host) {
    this.content = new ContentPage(this.reader, host);
    this.reader.toolbar.prepend($('creation-share'));
    $('creation-copy-magnet').onclick = () => void this.copyMagnet();
    $<HTMLAnchorElement>('creation-download').download = 'torrent.torrent';
    this.version = new ReadingVersion(
      (c) => this.host.call(c, false),
      () => this.drawDetail(),
    );
    $('library-back').onclick = (e) => {
      if (
        e.button === 0 &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        !e.altKey &&
        history.state?.libraryFrom
      ) {
        e.preventDefault();
        history.back();
      }
    };
    let saving: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      clearTimeout(saving);
      saving = setTimeout(() => this.save(), 350);
    };
    window.addEventListener(
      'scroll',
      () => {
        later();
        this.positionTooltip();
      },
      { passive: true },
    );
    window.addEventListener('resize', () => this.positionTooltip());
    document.addEventListener('focusin', later);
    document.addEventListener(
      'click',
      (e) => {
        const link = (e.target as Element).closest<HTMLAnchorElement>('a[href]');
        this.sidebarRoute =
          link?.closest('#sidebar') && matchMedia('(max-width:767px)').matches
            ? new URL(link.href).hash
            : '';
        if (this.route === '#/library' && location.hash === '#/library' && link) {
          this.save(link.id || undefined);
          if (
            link.classList.contains('transfer-name') &&
            e.button === 0 &&
            !e.metaKey &&
            !e.ctrlKey &&
            !e.shiftKey &&
            !e.altKey
          )
            this.pendingOrigin = history.state?.library?.token || null;
        }
      },
      true,
    );
    const list = $('transfers'),
      tip = $('library-tooltip');
    const trigger = (target: EventTarget | null) =>
      target instanceof Element ? target.closest<HTMLButtonElement>('[data-library-info]') : null;
    list.addEventListener('pointerover', (e) => {
      const b = trigger(e.target);
      if (b) this.showTooltip(b);
    });
    list.addEventListener('pointerout', (e) => {
      if (trigger(e.target)) this.leaveTooltip();
    });
    list.addEventListener('focusin', (e) => {
      const b = trigger(e.target);
      if (b) this.showTooltip(b);
    });
    list.addEventListener('focusout', (e) => {
      if (trigger(e.target)) this.hideTooltip();
    });
    list.addEventListener('click', (e) => {
      const b = trigger(e.target);
      if (b) this.showTooltip(b);
    });
    tip.addEventListener('pointerenter', () => clearTimeout(this.leaving));
    tip.addEventListener('pointerleave', () => this.leaveTooltip());
    document.addEventListener('pointerdown', (e) => {
      if (!this.tooltipTrigger?.contains(e.target as Node) && !tip.contains(e.target as Node))
        this.hideTooltip();
    });
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape' && this.tooltipId) {
          e.preventDefault();
          e.stopImmediatePropagation();
          this.hideTooltip();
        }
      },
      true,
    );
  }
  open(id?: string) {
    this.save();
    location.hash = id ? `#/library/${encodeURIComponent(id)}` : '#/library';
  }
  removed(id: string) {
    if (this.currentId() === id) {
      this.awaitingRemoval = id;
      this.render(this.state, this.connected);
    }
  }
  private currentId() {
    const parts = routeParts();
    return parts[1] === 'library' ? torrentRoute()?.id || parts[2] || '' : '';
  }
  private async copyMagnet() {
    const share = this.sharing;
    if (!share) return;
    try {
      if (!navigator.clipboard?.writeText) throw Error('Clipboard is not available');
      await navigator.clipboard.writeText('magnet:?xt=urn:btih:' + share.id);
      share.error = undefined;
    } catch (error) {
      share.error = 'Could not copy magnet: ' + error;
    }
    if (this.sharing === share) this.drawDetail();
  }
  private async updateSharing(id?: string) {
    const link = $<HTMLAnchorElement>('creation-download');
    if (this.sharing?.id !== id) {
      if (link.href.startsWith('blob:')) URL.revokeObjectURL(link.href);
      link.removeAttribute('href');
      $('creation-share').hidden = !id;
      this.sharing = id ? { id, loading: false } : undefined;
    }
    const share = this.sharing;
    if (!share || share.loading || link.hasAttribute('href')) return;
    share.loading = true;
    try {
      const url = await assetURL({ kind: 'torrent', id: share.id });
      if (this.sharing === share) {
        link.href = url;
        link.removeAttribute('aria-disabled');
      } else if (url.startsWith('blob:')) URL.revokeObjectURL(url);
    } catch {
      // A magnet can appear in Library before its metadata. Retry on the next snapshot.
      if (this.sharing === share) link.setAttribute('aria-disabled', 'true');
    } finally {
      share.loading = false;
    }
  }
  private save(chosen?: string) {
    if (this.route !== '#/library' || location.hash !== '#/library' || this.restoring) return;
    const old: Position | undefined = history.state?.library;
    const focus = chosen || (document.activeElement as HTMLElement | null)?.id || null;
    if (old?.token && old.scroll === scrollY && old.focus === focus) return;
    history.replaceState(
      {
        ...history.state,
        library: { scroll: scrollY, focus, token: old?.token || crypto.randomUUID() },
      },
      '',
    );
  }
  render(state: Snapshot | null, connected: boolean) {
    this.state = state;
    this.connected = connected;
    if (this.awaitingRemoval && this.currentId() !== this.awaitingRemoval)
      this.awaitingRemoval = null;
    // A command can finish before the cached snapshot reflects its deletion.
    if (
      this.awaitingRemoval &&
      connected &&
      state?.ready &&
      !state.transfers.some((t) => t.id === this.awaitingRemoval)
    ) {
      this.awaitingRemoval = null;
      history.replaceState(history.state, '', '#/library');
    }
    const route = location.hash,
      active = route.split('/')[1] === 'library',
      catalog = route === '#/library';
    if (route !== this.route) {
      this.hideTooltip();
      this.route = route;
      this.restoring = active ? route : '';
      this.restoringSidebar = this.sidebarRoute === route;
      this.sidebarRoute = '';
      if (active && !catalog && this.pendingOrigin)
        history.replaceState({ ...history.state, libraryFrom: this.pendingOrigin }, '');
      this.pendingOrigin = null;
    }
    $('library-catalog').hidden = !catalog;
    $('library-detail').hidden = !active || catalog;
    const id = this.currentId();
    void this.updateSharing(id && state?.transfers.some((t) => t.id === id) ? id : undefined);
    if (!active) {
      this.version.update(null, connected);
      this.content.leave();
      this.position.leave();
      return;
    }
    const transfers = state?.transfers || [];
    const groups = state?.library_posts || [],
      emitted = new Set<string>(),
      items: Item[] = [];
    for (const t of transfers) {
      const owners = groups.filter((p) => p.catalog_ids.includes(t.id));
      if (!owners.length)
        items.push({ key: t.id, name: t.name, href: `#/library/${t.id}`, transfer: t });
      for (const p of owners) {
        const key = `post-${p.post_kind}-${p.id}`;
        if (emitted.has(key)) continue;
        emitted.add(key);
        items.push({
          key,
          name: p.name,
          href: p.post_kind === 'own' ? `#/own/${p.id}/read` : `#/posts/${p.id}`,
          post: p,
          transfer: transfers.find((t) => t.id === p.representative),
        });
      }
    }
    const order = new Map(this.items.map((item, index) => [item.key, index]));
    this.items = items.sort(
      (a, b) => (order.get(a.key) ?? Infinity) - (order.get(b.key) ?? Infinity),
    );
    $('count').textContent = `${items.length} item${items.length === 1 ? '' : 's'}`;
    $('empty').hidden = !!items.length || !state?.ready;
    this.drawCards();
    if (!catalog) {
      this.position.enter();
      this.drawDetail();
    } else {
      this.version.update(null, connected);
      this.content.leave();
      this.position.leave();
    }
    this.drawTooltip();
    if (this.restoring && state) {
      this.restoring = '';
      if (!catalog) return;
      const saved: Position | undefined = catalog ? history.state?.library : undefined;
      const fromSidebar = this.restoringSidebar,
        previousFocus = document.activeElement;
      requestAnimationFrame(() => {
        if (location.hash !== route || !canRestoreFocus(previousFocus)) return;
        const focus = saved?.focus ? document.getElementById(saved.focus) : null;
        // The mobile Sidebar owns focus when closing after its own navigation.
        if (!fromSidebar)
          (focus || $(catalog ? 'library-heading' : 'torrent-heading')).focus({
            preventScroll: true,
          });
        scrollTo({ top: saved?.scroll || 0, behavior: 'instant' });
        this.save(saved?.focus || undefined);
      });
    }
  }
  private drawCards() {
    const list = $('transfers');
    for (const [id, card] of this.cards)
      if (!this.items.some((item) => item.key === id)) {
        if (id === this.tooltipId) this.hideTooltip();
        card.remove();
        this.cards.delete(id);
      }
    let position = 0;
    for (const item of this.items) {
      const t = item.transfer,
        id = item.key;
      let card = this.cards.get(id);
      if (!card) {
        card = node('article', '', 'card transfer');
        card.dataset.size = 'sm';
        card.dataset.id = id;
        const header = node('header'),
          title = node('h3'),
          link = document.createElement('a');
        link.className = 'transfer-name';
        link.id = `library-open-${id}`;
        link.href = item.href;
        title.append(link);
        const info = document.createElement('button');
        info.type = 'button';
        info.className = 'btn card-action library-info';
        info.dataset.variant = 'ghost';
        info.dataset.size = 'icon-sm';
        info.dataset.libraryInfo = id;
        info.append(icon('info'));
        header.append(title, info);
        const summary = node('section', '', 'library-card-summary');
        summary.append(icon('file'), node('span', '', 'muted library-size'));
        const footer = node('footer'),
          status = node('div', '', 'library-card-status'),
          badge = node('span', '', 'badge state');
        badge.dataset.variant = 'secondary';
        status.append(badge, node('span', '', 'muted library-percent'));
        const bar = node('div', '', 'progress');
        bar.setAttribute('role', 'progressbar');
        bar.setAttribute('aria-valuemin', '0');
        bar.setAttribute('aria-valuemax', '1');
        bar.append(node('span'));
        footer.append(status, bar);
        card.append(header, summary, footer);
        this.cards.set(id, card);
        list.append(card);
      }
      const at = list.children.item(position++);
      if (at !== card) list.insertBefore(card, at);
      const link = card.querySelector<HTMLAnchorElement>('.transfer-name')!;
      link.textContent = item.name;
      link.href = item.href;
      card.querySelector('.library-info')!.setAttribute('aria-label', `Status of ${item.name}`);
      const kind =
        item.post || t?.kind === 'catalog' || t?.kind === 'owned_catalog'
          ? 'rss'
          : t && t.files.length > 1
            ? 'folder'
            : 'file';
      const summary = card.querySelector<HTMLElement>('.library-card-summary')!;
      if (summary.dataset.icon !== kind) {
        summary.firstElementChild!.replaceWith(icon(kind));
        summary.dataset.icon = kind;
      }
      card.querySelector('.library-size')!.textContent = t ? total(t) : '—';
      const badge = card.querySelector<HTMLElement>('.state')!;
      badge.textContent = t?.state || item.post?.state || '';
      badge.dataset.variant = t?.error || item.post?.error ? 'destructive' : 'secondary';
      card.querySelector('.library-percent')!.textContent = t ? percent(t) : '';
      const bar = card.querySelector<HTMLElement>('.progress')!;
      bar.hidden = !t;
      if (t) {
        progress(t, bar);
        bar.classList.toggle('complete', t.progress >= 1);
        bar.setAttribute('aria-hidden', String(t.progress >= 1));
      }
    }
  }
  private drawDetail() {
    const parts = routeParts(),
      query = routeQuery(),
      post = query.get('post');
    this.version.update(
      post
        ? {
            post,
            catalog: parts[2] || '',
            sequence: query.has('seq') ? query.get('seq') : undefined,
          }
        : null,
      this.connected,
    );
    const nested = torrentRoute(),
      id = this.currentId(),
      crumbs = [];
    let source = post && !nested ? historyVersionSource(query) : undefined;
    // A saved followed version can outlive the referring catalog. In that case
    // show its local transfer directly, without inferring any download URI.
    const transfers = this.state?.transfers;
    if (
      source &&
      transfers?.some((t) => t.id === id) &&
      !transfers.some((t) => t.id === source?.parent && t.files.length)
    )
      source = undefined;
    $('library-back').hidden = !!nested;
    if (nested) {
      crumbs.push({ name: 'Library', href: '#/library' });
      for (let i = 2; i < parts.length - 1; i++)
        if (/^[0-9a-f]{40}$/.test(parts[i]))
          crumbs.push({
            name: this.state?.transfers.find((t) => t.id === parts[i])?.name || 'Catalog',
            href: this.version.href(withQuery(parts.slice(0, i + 1).join('/'), query)),
          });
    }
    this.content.render({
      id,
      parent: nested?.parent ?? source?.parent,
      pointer: source?.pointer,
      state: this.state,
      publisher: () => catalogPublisher(this.state, post, id),
      connected: this.connected,
      crumbs,
      position: this.position,
      source: 'Library',
      error: this.sharing?.error,
      info: this.version.text,
      link: (href) => this.version.href(href),
      historyPost: post || undefined,
    });
  }
  private showTooltip(trigger: HTMLButtonElement) {
    clearTimeout(this.leaving);
    if (this.tooltipTrigger !== trigger) this.hideTooltip();
    this.tooltipTrigger = trigger;
    this.tooltipId = trigger.dataset.libraryInfo!;
    trigger.setAttribute('aria-describedby', 'library-tooltip');
    this.drawTooltip();
  }
  private hideTooltip() {
    clearTimeout(this.leaving);
    $('library-tooltip').hidden = true;
    this.tooltipTrigger?.removeAttribute('aria-describedby');
    this.tooltipId = null;
    this.tooltipTrigger = null;
  }
  private leaveTooltip() {
    clearTimeout(this.leaving);
    this.leaving = setTimeout(() => {
      if (document.activeElement !== this.tooltipTrigger && !$('library-tooltip').matches(':hover'))
        this.hideTooltip();
    }, 100);
  }
  private drawTooltip() {
    if (!this.tooltipId) return;
    const item = this.items.find((item) => item.key === this.tooltipId);
    if (!item) {
      this.hideTooltip();
      return;
    }
    const t = item.transfer;
    const tip = $('library-tooltip');
    tip.hidden = false;
    tip.querySelector('.tooltip-state')!.textContent = t?.state || item.post?.state || '';
    tip.querySelector('.tooltip-percent')!.textContent = t ? percent(t) : '';
    tip.querySelector('.tooltip-amount')!.textContent = t ? amount(t) : '—';
    tip.querySelector('.tooltip-down')!.textContent =
      this.connected && t ? `↓ ${bytes(t.down)}/s` : '↓ —';
    tip.querySelector('.tooltip-up')!.textContent =
      this.connected && t ? `↑ ${bytes(t.up)}/s` : '↑ —';
    tip.querySelector('.tooltip-peers')!.textContent =
      this.connected && t ? `${t.peers} peers` : '— peers';
    const message = [
      t?.error || item.post?.error,
      t?.warning ||
        (t?.state === 'Awaiting approval' && t.files.length ? 'Download approval required.' : ''),
    ]
      .filter(Boolean)
      .join('\n');
    const warning = tip.querySelector<HTMLElement>('.tooltip-message')!;
    warning.textContent = message;
    warning.hidden = !message;
    tip.querySelector<HTMLElement>('.tooltip-offline')!.hidden = this.connected;
    this.positionTooltip();
  }
  private positionTooltip() {
    if (!this.tooltipTrigger || $('library-tooltip').hidden) return;
    const trigger = this.tooltipTrigger.getBoundingClientRect(),
      tip = $('library-tooltip');
    if (trigger.bottom < 0 || trigger.top > innerHeight) {
      this.hideTooltip();
      return;
    }
    const rect = tip.getBoundingClientRect();
    tip.style.left = `${Math.max(8, Math.min(trigger.right - rect.width, innerWidth - rect.width - 8))}px`;
    tip.style.top = `${Math.max(8, Math.min(trigger.bottom + 8 + rect.height <= innerHeight - 8 ? trigger.bottom + 8 : trigger.top - rect.height - 8, innerHeight - rect.height - 8))}px`;
  }
}
