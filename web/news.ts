import { action, icon } from './actions.js';
import type { MarkdownNode } from './markdown.js';
import { publisher } from './publisher.js';
import { canRestoreFocus } from './reader.js';
import type { Command, NewsEntry, NewsPage, Snapshot } from './types.js';
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
const node = (tag: string, value = '', cls = '') => {
  const e = document.createElement(tag);
  e.textContent = value;
  e.className = cls;
  return e;
};
const shortTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const shortDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
type Position = {
  offset: number;
  anchor: string | null;
  scroll: number;
  focus: string | null;
  row?: number;
};

function excerpt(tree: MarkdownNode | null): string {
  const pending = tree ? [tree] : [];
  let text = '';
  while (pending.length && text.length < 220) {
    const node = pending.pop()!;
    if (node.kind === 'image') continue;
    if (!['text', 'em', 'strong', 'link', 'code', 'span'].includes(node.kind)) text += ' ';
    if (node.text) text += node.text.replace(/\s+/gu, ' ').slice(0, 221);
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
  }
  text = text.replace(/\s+/gu, ' ').trim();
  return text.length > 220 || pending.length ? text.slice(0, 219).trimEnd() + '…' : text;
}

function detectedDate(entry: NewsEntry): Date | null {
  if (entry.detected_ms === null) return null;
  const date = new Date(entry.detected_ms);
  return Number.isNaN(date.getTime()) ? null : date;
}
export class NewsUI {
  private state: Snapshot | null = null;
  private connected = false;
  private active = false;
  private page: NewsPage | null = null;
  private offset = 0;
  private anchor: string | null = null;
  private signature = '';
  private request = 0;
  private busy = false;
  private rows = new Map<string, HTMLElement>();
  private groups = new Map<string, HTMLElement>();
  private excerpts = new Map<string, { text: string }>();
  private readingExcerpt = false;
  private hideRead = localStorage.getItem('newsHideRead') === 'true';
  constructor(private call: (c: Command, refresh?: boolean) => Promise<any>) {
    $('news-all').onclick = () => this.filter(false);
    $('news-unread').onclick = () => this.filter(true);
    action($('news-refresh'), 'refresh-cw', 'Refresh');
    $('news-refresh').onclick = () => this.first();
    $('news-previous').onclick = () => {
      this.offset = Math.max(0, this.offset - 100);
      if (!this.offset) this.anchor = null;
      void this.load(true);
    };
    $('news-next').onclick = () => {
      this.offset += 100;
      void this.load(true);
    };
    $('new-nav').addEventListener('click', () => {
      this.offset = 0;
      this.anchor = null;
      this.page = null;
      this.signature = '';
      if (this.active) void this.load(true);
    });
    document.addEventListener(
      'click',
      (e) => {
        const link = (e.target as Element).closest<HTMLAnchorElement>('a[href]');
        // WebKit mouse clicks need not focus an anchor. Preserve the chosen link explicitly.
        if (this.active && link) this.save(link.id || undefined);
      },
      true,
    );
  }
  private filter(hideRead: boolean) {
    if (hideRead === this.hideRead) return;
    this.hideRead = hideRead;
    localStorage.setItem('newsHideRead', String(hideRead));
    this.first(false);
  }
  private save(chosen?: string) {
    if (!this.active) return;
    const focus = chosen || (document.activeElement as HTMLElement | null)?.id || null;
    const row = Array.from($('news-list').querySelectorAll('.news-open')).findIndex(
      (link) => link.id === focus,
    );
    history.replaceState(
      {
        ...history.state,
        news: { offset: this.offset, anchor: this.anchor, scroll: scrollY, focus, row },
      },
      '',
    );
  }
  private first(focusHeading = true) {
    this.offset = 0;
    this.anchor = null;
    this.excerpts.clear();
    void this.load(focusHeading);
  }
  private error(message: string) {
    $('news-error').hidden = !message;
    $('news-error').firstElementChild!.textContent = message;
  }
  render(state: Snapshot | null, connected: boolean) {
    this.state = state;
    this.connected = connected;
    const active = location.hash.split('/')[1] === 'new';
    const entering = active && !this.active;
    if (!active && this.active) {
      this.request++;
      this.busy = false;
    }
    this.active = active;
    $('news-view').hidden = !active;
    $('news-post-error').hidden = !state?.post_error;
    $('news-post-error').firstElementChild!.textContent = state?.post_error || '';
    $('new-nav').setAttribute('aria-current', active ? 'page' : 'false');
    const unread = state?.news_unread || 0;
    for (const id of ['new-count', 'news-unread-count']) {
      const count = $(id);
      count.textContent = String(unread);
      count.hidden = !unread;
      count.setAttribute('aria-label', `${unread} unread posts`);
    }
    if (!active) return;
    if (entering) {
      const saved: Position | undefined = history.state?.news;
      this.offset = saved?.offset || 0;
      this.anchor = saved?.anchor ?? null;
      this.signature = '';
    }
    $('news-refresh').toggleAttribute('disabled', !connected || !state?.ready || this.busy);
    $('news-status').textContent = !connected
      ? 'Server disconnected'
      : !state?.ready
        ? 'Starting…'
        : this.busy && !this.page
          ? 'Loading…'
          : '';
    const signature = JSON.stringify([
      state?.news_revision,
      state?.posts.map((f) => [f.id, f.name]),
    ]);
    if (connected && state?.ready && !this.busy && signature !== this.signature) {
      this.signature = signature;
      void this.load(false, entering ? history.state?.news : undefined);
    }
    this.draw();
  }
  private async load(top = false, restore?: Position) {
    if (!this.connected || !this.state?.ready || !this.active) return;
    const request = ++this.request,
      previousFocus = document.activeElement;
    this.busy = true;
    this.error('');
    this.draw();
    try {
      const page = (await this.call(
        { type: 'news_page', offset: this.offset, anchor: this.anchor, hide_read: this.hideRead },
        false,
      )) as NewsPage;
      if (request !== this.request || !this.active) return;
      if (page.offset > 0 && page.offset >= page.total) {
        this.offset = page.total ? Math.floor((page.total - 1) / 100) * 100 : 0;
        this.anchor = page.anchor;
        void this.load(top, restore);
        return;
      }
      this.page = page;
      this.offset = page.offset;
      this.anchor = page.anchor;
      this.draw();
      if (top && canRestoreFocus(previousFocus)) {
        scrollTo({ top: 0, behavior: 'instant' });
        $('news-heading').focus({ preventScroll: true });
      }
      if (restore)
        requestAnimationFrame(() => {
          if (this.active && request === this.request && canRestoreFocus(previousFocus)) {
            scrollTo({ top: restore.scroll, behavior: 'instant' });
            if (restore.focus) this.restoreFocus(restore.focus, restore.row);
            this.save();
          }
        });
      if (!restore) this.save();
    } catch (e) {
      if (request === this.request) this.error(String(e));
    } finally {
      if (request === this.request) {
        this.busy = false;
        this.draw();
      }
    }
  }
  private restoreFocus(id: string, row = -1) {
    const links = $('news-list').querySelectorAll<HTMLElement>('.news-open');
    const destination =
      document.getElementById(id) ||
      (row >= 0 ? links[Math.min(row, links.length - 1)] : null) ||
      $('news-heading');
    destination.focus({ preventScroll: true });
  }

  private createRow(post: string) {
    const row = node('li', '', 'news-row');
    row.dataset.post = post;
    const link = document.createElement('a');
    link.className = 'news-open';
    link.id = `news-open-${post}`;
    const badge = node('span', '', 'news-read');
    badge.append(icon('check'));
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', 'Read');
    const dot = node('span', '', 'news-dot');
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', 'Unread');
    const copy = node('span', '', 'news-copy');
    const detail = node('span', '', 'news-meta muted');
    detail.append(
      node('span', '', 'news-author'),
      node('span', '', 'news-excerpt'),
      node('span', '', 'news-availability'),
    );
    copy.append(node('span', '', 'news-title'), detail);
    const date = document.createElement('time');
    date.className = 'news-date muted';
    const description = node('span', '', 'sr-only');
    description.id = `news-version-${post}`;
    link.setAttribute('aria-describedby', description.id);
    date.setAttribute('aria-hidden', 'true');
    link.append(badge, dot, copy, date);
    row.append(link, description);
    return row;
  }

  private async readExcerpt(entry: NewsEntry) {
    const result = { text: '' };
    this.excerpts.set(entry.catalog, result);
    this.readingExcerpt = true;
    try {
      // Uses the same local-only, verified body read as the reader.
      const reply = (await this.call(
        { type: 'read_catalog_body', post: entry.post, catalog: entry.catalog },
        false,
      )) as { body: MarkdownNode | null };
      result.text = excerpt(reply.body);
    } catch {
      // A preview is optional. Refresh permits another attempt.
    } finally {
      this.readingExcerpt = false;
      this.draw();
    }
  }

  private draw() {
    if (!this.active) return;
    for (const [id, pressed] of [
      ['news-all', !this.hideRead],
      ['news-unread', this.hideRead],
    ] as const) {
      $(id).setAttribute('aria-pressed', String(pressed));
      $(id).dataset.variant = pressed ? 'secondary' : 'outline';
    }
    $('news-refresh').toggleAttribute(
      'disabled',
      !this.connected || this.busy || !this.state?.ready,
    );
    $('news-previous').toggleAttribute('disabled', !this.connected || this.busy || !this.offset);
    $('news-next').toggleAttribute(
      'disabled',
      !this.connected ||
        this.busy ||
        !this.page ||
        this.offset + this.page.entries.length >= this.page.total,
    );
    $('news-pages').hidden = !this.page?.total;
    $('news-empty').hidden = !this.page || !!this.page.entries.length;
    if (this.page)
      $('news-range').textContent = this.page.total
        ? `${this.offset + 1}–${this.offset + this.page.entries.length} / ${this.page.total}`
        : '';
    $('news-status').textContent = !this.connected
      ? 'Server disconnected'
      : !this.state?.ready
        ? 'Starting…'
        : this.busy && !this.page
          ? 'Loading…'
          : '';
    $('news-list').setAttribute('aria-busy', String(this.busy));
    const entries = this.page?.entries || [];
    const list = $('news-list');
    const activeLink = document.activeElement?.closest<HTMLAnchorElement>('.news-open');
    const previousIndex = activeLink
      ? Array.from(list.querySelectorAll('.news-open')).indexOf(activeLink)
      : -1;
    const visible = new Set(entries.map((entry) => entry.post));
    const catalogs = new Set(entries.map((entry) => entry.catalog));
    for (const [key, row] of this.rows)
      if (!visible.has(key)) {
        row.remove();
        this.rows.delete(key);
      }
    for (const catalog of this.excerpts.keys())
      if (!catalogs.has(catalog)) this.excerpts.delete(catalog);
    const today = new Date(),
      yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    const groups = new Map<string, HTMLElement>();
    let day = '',
      group: HTMLElement | null = null,
      position = 0;
    let nextExcerpt: NewsEntry | undefined;
    for (const entry of entries) {
      const date = detectedDate(entry);
      const detectedDay = date?.toDateString() || '';
      if (group === null || day !== detectedDay) {
        day = detectedDay;
        const key = `${day}:${groups.size}`;
        const label = !date
          ? 'Date unavailable'
          : day === today.toDateString()
            ? 'Today'
            : day === yesterday.toDateString()
              ? 'Yesterday'
              : shortDate.format(date);
        group = this.groups.get(key) || node('section', '', 'news-group');
        if (!group.firstElementChild) {
          const items = node('ul');
          items.setAttribute('role', 'list');
          group.append(node('h3', '', 'news-day'), items);
        }
        if (group.firstElementChild!.textContent !== label)
          group.firstElementChild!.textContent = label;
        const at = list.children.item(groups.size);
        if (at !== group) list.insertBefore(group, at);
        groups.set(key, group);
        position = 0;
      }
      let row = this.rows.get(entry.post);
      if (!row) {
        row = this.createRow(entry.post);
        this.rows.set(entry.post, row);
      }
      const dayList = group.lastElementChild!;
      const at = dayList.children.item(position++);
      if (at !== row) dayList.insertBefore(row, at);
      const f = this.state?.posts.find((f) => f.id === entry.post);
      const c = f?.catalogs.find((c) => c.id === entry.catalog);
      const title = c?.name || entry.name;
      const author = publisher(this.state, f?.magnet)?.name || '';
      const status =
        c?.error || entry.error || ((c?.ready ?? entry.ready) ? '' : c?.state || entry.state);
      const link = row.querySelector('a')!;
      const href = `#/posts/${entry.post}/${entry.catalog}/${entry.sequence}`;
      if (link.getAttribute('href') !== href) link.href = href;
      row.querySelector('.news-title')!.textContent = title;
      row.querySelector('.news-author')!.textContent = author === title ? '' : author;
      const ready = c?.ready ?? entry.ready;
      row.querySelector('.news-excerpt')!.textContent = ready
        ? this.excerpts.get(entry.catalog)?.text || ''
        : '';
      row.querySelector('.news-availability')!.textContent = status;
      row.dataset.read = String(entry.read);
      const time = row.querySelector('time')!;
      const description = `Version ${entry.sequence} · ${date ? 'Detected ' + date.toLocaleString() : 'Detection time unavailable'}`;
      if (date) time.dateTime = date.toISOString();
      else time.removeAttribute('datetime');
      time.textContent = date ? shortTime.format(date) : '';
      row.lastElementChild!.textContent = description;
      (row.querySelector('.news-read') as HTMLElement).hidden = !entry.read;
      (row.querySelector('.news-dot') as HTMLElement).hidden = entry.read;
      if (ready && !status && !this.excerpts.has(entry.catalog)) nextExcerpt ??= entry;
    }
    for (const [key, section] of this.groups) if (!groups.has(key)) section.remove();
    this.groups = groups;
    if (activeLink && document.activeElement === document.body)
      this.restoreFocus(activeLink.id, previousIndex);
    if (nextExcerpt && this.connected && !this.busy && !this.readingExcerpt) {
      void this.readExcerpt(nextExcerpt);
    }
  }
}
