import type { Publisher } from './publisher.js';
import { capabilities } from './services.js';
import { torrentRoute, withQuery, torrentLink, historyVersionLink } from './post-version.js';
import { action, bindAction } from './actions.js';
import { PeerList } from './peers.js';
import { torrentImages } from './images.js';
import { Reader, ReaderHistory, size, uniqueLink, type Crumb, type ReaderEntry } from './reader.js';
import { settingsButton } from './reader-settings.js';
import type {
  CatalogPage,
  Command,
  ContentData,
  HistoryPointer,
  Snapshot,
  Transfer,
  PostEntry,
  PostHistoryData,
} from './types.js';

const node = (tag: string, text = '', cls = '') => {
  const e = document.createElement(tag);
  e.textContent = text;
  e.className = cls;
  return e;
};
const button = (label: string) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn';
  b.textContent = label;
  return b;
};
export interface ContentHost {
  openMagnet: (uri: string) => Promise<void>;
  call: (command: Command, refresh?: boolean) => Promise<any>;
  remove: (id: string) => void;
  download?: (id: string, command: Command) => Promise<unknown>;
  pin?: (id: string, pinned: boolean, current: () => boolean) => Promise<unknown> | void;
}
export interface Summary {
  is_private?: boolean;
  title: string;
  resolving?: boolean;
  id?: string;
  t?: Transfer;
  connected: boolean;
  total?: number | null;
  error?: string;
  warning?: string;
  info?: string;
  source?: string;
  sourceDigest?: string;
  download?: () => Promise<unknown>;
  action?: (c: Command) => Promise<unknown>;
  remove?: () => void;
  noTorrent?: boolean;
  busy?: boolean;
  downloadPending?: boolean;
  pin?: ContentHost['pin'];
  protectedNames?: string[];
  status?: string;
  otherApproval?: string;
}
export class ContentHeader {
  readonly peerList = new PeerList();
  readonly root = node('header', '', 'content-heading');
  readonly identity = node('div', '', 'content-identity');
  private defaultIdentity = node('div', '', 'field-label reader-title');
  private title = node('h2');
  private gear: HTMLButtonElement;
  private info = button('ⓘ');
  private help = node('span', '', 'field-tooltip');
  private sharing = node('section', '', 'content-sharing');
  private controls = node('div', '', 'content-controls');
  private meter = node('div', '', 'content-meter');
  private totals = node('div', '', 'content-totals');
  private status = node('span', '', 'state');
  private percent = node('span');
  private amount = node('span', '', 'muted');
  private bar = node('div', '', 'progress');
  private fill = node('span');
  private toggle = button('');
  private folder = button('');
  private pin = button('');
  private remove = button('');
  private down = node('span');
  private up = node('span');
  private peers = node('span');
  private error = node('div', '', 'alert');
  readonly warning = node('div', '', 'alert');
  private approve = button('Download once');
  private approveOther = button('Download new version once');
  private value: Summary = { title: '', connected: false, noTorrent: true };
  private failure = '';
  private route = '';
  private pending = false;
  private generation = 0;
  private pinRevision = 0;
  constructor(
    prefix: string,
    private toolbar: HTMLElement,
    identity?: HTMLElement,
  ) {
    this.peerList.setCounter(this.peers);
    action(this.approve, 'arrow-down', 'Download once', true);
    this.gear = settingsButton(prefix);
    this.title.id = prefix + '-heading';
    this.title.tabIndex = -1;
    this.info.id = prefix + '-info';
    this.info.className = 'btn help-control';
    this.info.dataset.variant = 'ghost';
    this.info.dataset.size = 'icon-sm';
    this.help.id = prefix + '-help';
    this.help.hidden = true;
    this.help.setAttribute('role', 'tooltip');
    this.info.dataset.help = this.help.id;
    this.info.setAttribute('aria-describedby', this.help.id);
    this.defaultIdentity.append(this.title, this.info, this.gear, this.help);
    this.identity.append(this.defaultIdentity);
    this.sharing.setAttribute('aria-label', 'Torrent activity');
    this.status.setAttribute('role', 'status');
    this.totals.append(this.status, this.percent, this.amount);
    this.bar.setAttribute('role', 'progressbar');
    this.bar.setAttribute('aria-valuemin', '0');
    this.bar.setAttribute('aria-valuemax', '1');
    this.bar.append(this.fill);
    this.meter.append(this.totals, this.bar);
    this.toggle.id = prefix + '-toggle';
    this.toggle.dataset.size = 'icon-sm';
    this.toggle.classList.add('content-toggle');
    for (const [control, id] of [
      [this.folder, 'folder'],
      [this.pin, 'pin'],
      [this.remove, 'remove'],
    ] as const) {
      control.id = prefix + '-' + id;
      control.dataset.variant = 'ghost';
      control.hidden = true;
    }
    this.pin.classList.add('reader-pin');
    this.remove.classList.add('reader-remove');
    action(this.folder, 'folder-open', 'Show in Folder');
    action(this.remove, 'trash-2', 'Remove');
    this.toolbar.append(this.folder, this.pin, this.remove);
    this.controls.append(this.meter, this.toggle);
    const rates = node('div', '', 'content-rates muted');
    rates.append(this.down, this.up, this.peers);
    this.error.id = prefix + '-error';
    this.error.dataset.variant = 'destructive';
    this.error.setAttribute('role', 'alert');
    this.error.append(node('section'));
    this.warning.setAttribute('role', 'status');
    this.warning.append(node('section'));
    this.approve.id = prefix + '-approve';
    this.approveOther.id = prefix + '-approve-other';
    action(this.approveOther, 'arrow-down', 'Download new version once', true);
    this.sharing.append(
      this.controls,
      rates,
      this.peerList.root,
      this.error,
      this.warning,
      this.approve,
      this.approveOther,
    );
    this.root.append(this.identity, this.sharing);
    const current = () => this.generation + '/' + this.value.t?.id;
    bindAction(
      this.toggle,
      () => current() + '/' + this.toggle.dataset.label,
      () => {
        const m = this.value;
        if (m.t)
          void this.run(() => m.action?.({ type: m.t!.active ? 'pause' : 'resume', id: m.t!.id }));
        else if (m.download && !m.downloadPending) void this.run(m.download);
      },
    );
    bindAction(this.folder, current, () => {
      const value = this.value;
      if (value.t)
        void this.run(() => value.action?.({ type: 'reveal', id: value.t!.id, file: null }));
    });
    const pinIntent = () => current() + '/' + this.pinRevision;
    bindAction(this.pin, pinIntent, () => {
      const { t, pin } = this.value;
      if (!t || !pin) return;
      const intent = pinIntent();
      void this.run(() =>
        pin(t.id, !t.pinned, () => this.route === location.hash && pinIntent() === intent),
      );
    });
    bindAction(this.remove, current, () => this.value.remove?.());
    bindAction(this.approve, current, () => this.approveTransfer(this.value.t?.id));
    bindAction(
      this.approveOther,
      () => this.generation + '/' + this.value.otherApproval,
      () => this.approveTransfer(this.value.otherApproval),
    );
    if (identity) this.adopt(identity);
  }
  mountBodyStatus(element: HTMLElement) {
    this.sharing.append(element);
  }
  private approveTransfer(id: string | undefined) {
    if (id) void this.run(() => this.value.action?.({ type: 'approve_transfer', id }));
  }
  adopt(identity: HTMLElement) {
    if (this.identity.firstElementChild === identity) return;
    this.identity.replaceChildren(identity);
    if (!identity.querySelector('.help-control')) identity.append(this.info, this.help);
    if (!identity.querySelector('.reader-settings'))
      identity.querySelector('.help-control')!.after(this.gear);
  }
  restoreIdentity() {
    this.defaultIdentity.append(this.info, this.gear, this.help);
    this.identity.replaceChildren(this.defaultIdentity);
  }
  private async run(fn: () => Promise<unknown> | unknown) {
    if (!this.value.connected || this.value.busy || this.pending) return;
    const generation = this.generation,
      focused =
        this.root.contains(document.activeElement) || this.toolbar.contains(document.activeElement)
          ? (document.activeElement as HTMLElement)
          : null;
    this.failure = '';
    this.pending = true;
    this.draw();
    try {
      await fn();
    } catch (e) {
      if (generation === this.generation) this.failure = String(e);
    } finally {
      if (generation === this.generation) {
        this.pending = false;
        this.draw();
        if (
          focused &&
          (document.activeElement === document.body || document.activeElement === focused)
        )
          focused.focus({ preventScroll: true });
      }
    }
  }
  leave() {
    // A draft reload temporarily hides the reader without ending the visit.
    if (this.route && this.route !== location.hash) this.reset('');
  }
  reset(route = '') {
    this.route = route;
    this.generation++;
    this.pending = false;
    this.failure = '';
    for (const tip of this.identity.querySelectorAll<HTMLElement>('[role=tooltip]'))
      tip.hidden = true;
  }
  update(value: Summary) {
    // Removing and re-adding the same pinned torrent need not change the route.
    if (this.value.connected !== value.connected || this.value.t?.pinned !== value.t?.pinned)
      this.pinRevision++;
    if (
      this.route !== location.hash ||
      this.value.id !== value.id ||
      this.value.sourceDigest !== value.sourceDigest
    )
      this.reset(location.hash);
    this.value = value;
    this.draw();
  }
  private draw() {
    const m = this.value,
      t = m.t,
      enabled = m.connected && !m.busy && !this.pending;
    this.root.hidden = false;
    const heading = this.identity.querySelector('h2');
    if (heading) {
      if (heading.textContent !== m.title) heading.textContent = m.title;
      heading.classList.toggle('resolving-post', !!m.resolving);
    }
    const info = this.identity.querySelector<HTMLButtonElement>('.help-control') || this.info,
      help =
        this.identity.querySelector<HTMLElement>('.field-tooltip:not(.publication-tooltip)') ||
        this.help;
    info.setAttribute('aria-label', `About ${m.title}`);
    help.textContent = [
      m.id,
      t?.save_path,
      m.source,
      m.info,
      t?.is_private || m.is_private ? 'Private torrent' : '',
    ]
      .filter(Boolean)
      .join('\n');
    info.hidden = !help.textContent;
    this.sharing.hidden = !!m.noTorrent;
    this.peerList.update(m.noTorrent ? null : t?.id || null, m.connected);
    const total = t?.files.length ? (t.approval_size ?? t.total) : m.total;
    const status = !m.connected ? 'Server disconnected' : t?.state || m.status || '';
    if (this.status.textContent !== status) this.status.textContent = status;
    this.status.hidden = !status;
    this.percent.textContent = t
      ? `${Math.floor(Math.max(0, Math.min(1, t.progress)) * 100)}%`
      : total !== undefined && total !== null
        ? '0%'
        : '';
    this.amount.textContent = `${size(t?.verified || 0)} / ${size(total)}`;
    this.bar.hidden =
      !t || t.progress >= 1 || !t.active || !m.connected || t.held || t.state !== 'Downloading';
    this.bar.setAttribute('aria-label', `${m.title} download progress`);
    this.bar.setAttribute('aria-valuenow', String(t?.progress || 0));
    this.fill.style.width = `${Math.max(0, Math.min(1, t?.progress || 0)) * 100}%`;
    const label = t ? (t.active ? 'Pause' : 'Resume') : 'Download';
    this.toggle.dataset.label = label;
    action(this.toggle, t ? (t.active ? 'pause' : 'play') : 'arrow-down', label);
    this.toggle.hidden = !t && !m.download;
    const needsApproval = t?.held && !t.active && !t.can_resume;
    this.toggle.disabled =
      !enabled || (!t && (!m.download || !!m.downloadPending)) || !!needsApproval;
    this.folder.hidden =
      !t || !!m.noTorrent || !m.action || capabilities()?.file_action === 'download';
    this.pin.hidden = !t || !!m.noTorrent || !m.pin;
    this.remove.hidden = !t || !!m.noTorrent || !m.remove;
    this.folder.disabled = !enabled;
    this.pin.disabled = !enabled;
    this.remove.disabled = !enabled || !!t?.protected_by?.length;
    this.pin.setAttribute('aria-pressed', String(!!t?.pinned));
    const inherited = !t?.pinned && !!t?.protected_by?.length;
    const pinHelp =
      'Keep in Library even if the original post is deleted.' +
      (inherited
        ? ' Protected by Pin on ' +
          (m.protectedNames || ['another catalog']).join(', ') +
          '. Unpin that catalog first.'
        : '');
    action(this.pin, 'pin', 'Pin', false, pinHelp);
    this.remove.setAttribute(
      'aria-description',
      t?.protected_by?.length ? 'Protected by Pin. Unpin its source before deleting.' : '',
    );
    this.down.textContent = `↓ ${m.connected ? size(t?.down || 0) + '/s' : '—'}`;
    this.up.textContent = `↑ ${m.connected ? size(t?.up || 0) + '/s' : '—'}`;
    const error = [...new Set([m.error, t?.error, this.failure].filter(Boolean))].join('\n');
    const warning = [
      m.warning,
      t?.warning,
      m.otherApproval ? 'Download approval required for the new version.' : '',
    ]
      .filter(Boolean)
      .join('\n');
    if (this.error.firstElementChild!.textContent !== error)
      this.error.firstElementChild!.textContent = error;
    if (this.warning.firstElementChild!.textContent !== warning)
      this.warning.firstElementChild!.textContent = warning;
    // A failed post action can have an alert before any torrent exists.
    if (m.noTorrent && error) {
      if (this.root.nextElementSibling !== this.error) this.root.after(this.error);
    } else if (this.error.parentElement !== this.sharing) this.peerList.root.after(this.error);
    this.error.hidden = !error;
    this.warning.hidden = !warning;
    this.approve.hidden = !(
      t?.files.length &&
      (t.state === 'Awaiting approval' || (t.state === 'Paused' && needsApproval))
    );
    this.approve.disabled = !enabled;
    this.approveOther.hidden = !m.otherApproval;
    this.approveOther.disabled = !enabled;
  }
}

export class ContentReader extends Reader {
  readonly header: ContentHeader;
  readonly actions = node('div', '', 'reader-actions');
  readonly toolbar = node('div', '', 'reader-action-icons');
  constructor(root: HTMLElement, prefix: string, identity?: HTMLElement, headerPrefix = prefix) {
    super(root, prefix);
    this.toolbar.dataset.actionHold = '';
    this.actions.append(this.toolbar);
    root.prepend(this.actions);
    this.header = new ContentHeader(headerPrefix, this.toolbar, identity);
    root.insertBefore(this.header.root, this.body);
  }
}
/** Local published roots, fetched only while the post's History is open. */
export class PostHistory {
  readonly root: HTMLDetailsElement;
  private list = node('div');
  private key = '';
  private route = '';
  private signature = '';
  private request = 0;
  private kind: 'own' | 'followed' = 'own';
  private id = '';
  private connected = false;
  constructor(
    private call: (c: Command, refresh?: boolean) => Promise<any>,
    root?: HTMLDetailsElement,
  ) {
    this.root = root || document.createElement('details');
    this.root.classList.add('reader-history', 'post-version-history');
    this.root.hidden = true;
    const summary = node('summary', '', 'btn');
    summary.dataset.variant = 'ghost';
    action(summary, 'history', 'History');
    this.root.replaceChildren(summary, this.list);
    this.root.addEventListener('toggle', () => {
      if (this.root.open) void this.load();
      else this.request++;
    });
    document.addEventListener('pointerdown', (e) => {
      if (!this.root.contains(e.target as Node)) this.root.open = false;
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.root.open = false;
    });
    window.addEventListener('hashchange', () => {
      this.request++;
      this.root.open = false;
    });
  }
  update(kind: 'own' | 'followed', id: string | null, state: Snapshot | null, connected: boolean) {
    const group = id
      ? state?.library_posts?.find((p) => p.post_kind === kind && p.id === id)
      : undefined;
    const route = location.hash,
      key = group ? `${kind}/${id}` : '';
    if (key !== this.key || route !== this.route) {
      this.request++;
      this.root.open = false;
      this.list.replaceChildren();
      this.signature = '';
    }
    this.key = key;
    this.route = route;
    this.kind = kind;
    this.id = id || '';
    this.root.hidden = !group;
    this.connected = connected;
    const signature = JSON.stringify([
      group,
      group?.catalog_ids.map((id) => {
        const t = state?.transfers.find((t) => t.id === id);
        return t && [t.id, t.state, t.progress, t.total, t.pinned, t.error];
      }),
      connected,
    ]);
    if (this.signature !== signature) {
      this.signature = signature;
      if (this.root.open) void this.load();
    }
  }
  private async load() {
    const request = ++this.request,
      key = this.key,
      route = this.route;
    this.list.replaceChildren(
      node('p', this.connected ? 'Loading…' : 'Server disconnected', 'muted'),
    );
    if (!key || !this.connected) return;
    try {
      const data = (await this.call(
        { type: 'read_post_history', post_kind: this.kind, id: this.id },
        false,
      )) as PostHistoryData;
      if (
        request !== this.request ||
        key !== this.key ||
        route !== location.hash ||
        !this.root.open
      )
        return;
      if (data.id !== this.id || data.post_kind !== this.kind || !Array.isArray(data.versions))
        throw Error('History unavailable');
      const rows = data.versions.map((v) => {
        const link = node('a', '', 'btn') as HTMLAnchorElement;
        link.dataset.variant = 'ghost';
        link.href = `#/library/${v.id}`;
        if (this.kind === 'followed') {
          const query = new URLSearchParams({ post: this.id }),
            saved = history.state?.followedVersion;
          if (
            saved?.post === this.id &&
            saved.catalog === v.id &&
            typeof saved.sequence === 'string'
          )
            query.set('seq', saved.sequence);
          link.href = withQuery(`#/library/${v.id}`, query);
        }
        const stamp = v.updated_at ?? v.created_at,
          valid =
            typeof stamp === 'number' &&
            Number.isSafeInteger(stamp) &&
            stamp >= 0 &&
            stamp <= 253402300799;
        link.append(
          node(
            'span',
            valid
              ? new Intl.DateTimeFormat(undefined, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                }).format(new Date(stamp * 1000))
              : 'Unknown date',
          ),
          node('span', v.total === 0 && !v.ready ? '—' : size(v.total)),
        );
        if (v.pinned) link.append(node('span', 'Pin', 'badge'));
        if (v.error || !v.ready) link.append(node('span', v.error || v.state, 'muted'));
        return link;
      });
      this.list.replaceChildren(...rows);
      if (!rows.length) this.list.append(node('p', 'No local published versions', 'muted'));
    } catch {
      if (request === this.request && route === location.hash && this.root.open)
        this.list.replaceChildren(node('p', 'History unavailable', 'muted'));
    }
  }
}

// The same info hash can occur in two files with different metadata, or
// in a history pointer. Only a complete, unambiguous page can use the
// short URL and cache a single file index for that hash.
type EntrySource = ContentData | CatalogPage;
export function needsIndex(entry: PostEntry, source: EntrySource) {
  const { entries } = source,
    catalog = 'catalog' in source ? source.catalog : source;
  const id = entry.infohash;
  return (
    id === catalog.previous ||
    id === catalog.archive ||
    catalog.count !== entries.length ||
    ('catalog' in source && source.total > entries.length) ||
    entries.some(
      (other) => other.index !== entry.index && (other.infohash === id || other.kind === 'pending'),
    )
  );
}
export function entryTorrentLink(entry: PostEntry, source: EntrySource, base = location.hash) {
  const id = entry.infohash!;
  return torrentLink(id, base, needsIndex(entry, source) ? entry.index : undefined);
}
export interface PageOptions {
  publisher?: (data: ContentData | null) => Publisher | null;
  id: string;
  parent?: string;
  post?: string;
  state: Snapshot | null;
  connected: boolean;
  crumbs: Crumb[];
  position?: ReaderHistory;
  info?: string;
  catalogState?: string;
  otherApproval?: string;
  error?: string;
  link?: (href: string) => string;
  historyPost?: string;
  pointer?: HistoryPointer;
  load?: (offset: number) => Promise<ContentData>;
  download?: (data: ContentData) => Promise<unknown>;
  signature?: string;
  source?: string;
  sourceDigest?: string;
  shown?: (data: ContentData) => void;
  entryDownload?: (entry: PostEntry) => Promise<unknown>;
  entryPending?: (catalog: string, index: number) => boolean;
  actionError?: () => string;
}
export class ContentPage {
  private indices = new Map<string, number>();
  private options: PageOptions | null = null;
  private data: ContentData | null = null;
  // A new visit can have the same URL. Ordinary snapshots keep the visit.
  private visit = { hash: '' };
  private request?: { signature: string };
  private loading = false;
  private error = '';
  private offset = 0;
  private adding = new Set<string>();
  private bodyStatus = node('p', '', 'content-status muted');
  private pager = node('nav', '', 'catalog-pages');
  private previous = button('Previous');
  private next = button('Next');
  private range = node('span', '', 'muted');
  private history = node('details', '', 'reader-history') as HTMLDetailsElement;
  private historyLinks = node('div');
  constructor(
    private reader: ContentReader,
    private host: ContentHost,
  ) {
    reader.header.peerList.setReader((id) => host.call({ type: 'read_peers', id }, false));
    action(this.previous, 'chevron-left', 'Previous');
    action(this.next, 'chevron-right', 'Next');
    this.previous.dataset.variant = this.next.dataset.variant = 'ghost';
    reader.header.mountBodyStatus(this.bodyStatus);
    this.bodyStatus.setAttribute('role', 'status');
    this.pager.setAttribute('aria-label', 'Contents pages');
    this.pager.append(this.previous, this.range, this.next);
    reader.root.append(this.pager);
    this.previous.onclick = () => this.move(-100);
    this.next.onclick = () => this.move(100);
    const summary = node('summary', '', 'btn');
    summary.dataset.variant = 'ghost';
    action(summary, 'history', 'History');
    this.history.append(summary, this.historyLinks);
    this.historyLinks.setAttribute('aria-label', 'Catalog history');
    reader.toolbar.prepend(this.history);
    document.addEventListener('pointerdown', (e) => {
      if (!this.history.contains(e.target as Node)) this.history.open = false;
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.history.open = false;
    });
  }
  private current(visit: { hash: string }) {
    return this.visit === visit && location.hash === visit.hash;
  }
  leave() {
    this.reader.header.leave();
    this.visit = { hash: '' };
    this.request = undefined;
    this.options = null;
    this.loading = false;
    this.pager.hidden = true;
    this.bodyStatus.hidden = true;
    this.history.hidden = true;
    this.history.open = false;
  }
  crumbs(): Crumb[] {
    return this.options
      ? [
          ...this.options.crumbs,
          {
            name:
              this.data?.name ||
              this.options.state?.transfers.find((t) => t.id === this.options!.id)?.name ||
              'Torrent',
            href: this.visit.hash,
          },
        ]
      : [];
  }
  render(o: PageOptions) {
    const key = location.hash;
    // An unqualified link can select different bytes after a draft edit.
    if (
      this.visit.hash !== key ||
      this.options?.id !== o.id ||
      this.options.sourceDigest !== o.sourceDigest
    ) {
      this.visit = { hash: key };
      this.data = null;
      this.history.open = false;
      this.error = '';
      this.request = undefined;
      this.loading = false;
      this.offset = o.position?.saved()?.offset || 0;
    }
    const reconnected = o.connected && !this.options?.connected;
    this.options = o;
    const t = o.state?.transfers.find((t) => t.id === o.id),
      parent = o.state?.transfers.find((t) => t.id === o.parent);
    const signature = JSON.stringify([
      o.id,
      o.parent,
      this.offset,
      o.signature,
      t?.state,
      t?.error,
      t?.files.map((f) => [f.name, f.ready]),
      parent?.state,
      parent?.files.map((f) => [f.name, f.ready]),
    ]);
    const refresh = reconnected || signature !== this.request?.signature;
    // Invalidate a pending magnet when its source disappears. A paused
    // catalog with an empty file list may still validate it on the next read.
    if (refresh && !t && o.parent && !parent?.files.length && this.data?.source_uri)
      this.data = null;
    this.draw();
    if (refresh) {
      this.request = { signature };
      if (o.connected && !this.loading) void this.load();
    }
  }
  private async load() {
    const o = this.options,
      request = this.request,
      visit = this.visit;
    if (!o || !request) return;
    this.loading = true;
    this.draw();
    try {
      const route = torrentRoute(visit.hash),
        pointer = route?.pointer ?? o.pointer;
      const data = o.load
        ? await o.load(this.offset)
        : ((await this.host.call(
            {
              type: 'read_content',
              id: o.id,
              parent: o.parent,
              pointer,
              index: pointer
                ? undefined
                : (route?.index ?? this.indices.get(o.parent + '/' + o.id)),
              offset: this.offset,
            },
            false,
          )) as ContentData);
      if (!this.current(visit) || request !== this.request) return;
      if (data.id !== o.id) throw Error('Content identity mismatch');
      for (const entry of data.entries || [])
        if (entry.infohash && !needsIndex(entry, data))
          this.indices.set(o.id + '/' + entry.infohash, entry.index);
      while (this.indices.size > 1024) this.indices.delete(this.indices.keys().next().value!);
      this.data = data;
      this.error = '';
      this.draw();
      this.options?.shown?.(data);
    } catch (e) {
      if (this.current(visit) && request === this.request) this.error = String(e);
    } finally {
      if (this.current(visit)) {
        this.loading = false;
        // A download can finish or the reader can reconnect during read_content.
        // Read the latest state once, after the previous request has settled.
        if (this.options?.connected && request !== this.request) void this.load();
        else this.draw();
      }
    }
  }
  draw() {
    const o = this.options;
    if (!o) return;
    const registered = o.state?.transfers.find((t) => t.id === o.id),
      missing = !registered && !o.parent && !o.load && !!o.state?.ready;
    const d = missing ? null : this.data,
      t = o.parent && !d ? undefined : registered;
    const title =
      missing || (this.error && !d) ? 'Torrent unavailable' : d?.name || t?.name || 'Torrent';
    const status = missing
      ? ''
      : (!this.error && registered?.state) ||
        o.catalogState ||
        (d?.error || (this.error && !d) ? 'Error' : d ? 'Not downloaded' : 'Loading…');
    const download =
      d && !d.error && (o.download || d.source || d.source_uri)
        ? () =>
            o.download
              ? o.download(d)
              : this.download(
                  o.id,
                  d.source
                    ? { type: 'add_torrent', data: d.source }
                    : { type: 'add_magnet', uri: d.source_uri! },
                  o.parent || o.id,
                )
        : undefined;
    this.reader.header.update({
      is_private: d?.is_private,
      title,
      id: o.id,
      t,
      status,
      otherApproval: o.otherApproval,
      connected: o.connected,
      total: d?.total,
      error: [this.error || d?.error || o.error, o.actionError?.()].filter(Boolean).join('\n'),
      downloadPending:
        !t &&
        !!o.parent &&
        d?.source_index !== undefined &&
        o.entryPending?.(o.parent, d.source_index),
      source: o.source,
      sourceDigest: o.sourceDigest,
      info: o.info,
      download,
      action: (c) => this.host.call(c),
      remove: () => this.host.remove(o.id),
      pin: this.host.pin,
      protectedNames: t?.protected_by?.map(
        (id) => o.state?.transfers.find((t) => t.id === id)?.name || 'catalog',
      ),
      warning: d?.body_error,
    });
    this.reader.breadcrumbs(
      [...o.crumbs, { name: title, href: o.link?.(location.hash) || location.hash }],
      (href) => o.position?.back(href),
    );
    this.reader.dates(d, o.publisher?.(d));
    const imageContext = torrentImages(o.id, o.post, o.state);
    this.reader.content(
      `${o.id}/${d?.body_state}`,
      d?.body || null,
      (target) => () => void this.relative(target),
      imageContext,
      {
        state: o.state,
        catalog:
          o.connected && t && d?.kind === 'catalog'
            ? {
                id: o.id,
                revision: imageContext.availability,
                read: this.host.call,
              }
            : undefined,
      },
    );
    const bodyStatus =
      o.connected && d?.body_state === 'pending' ? 'Markdown is not downloaded and verified.' : '';
    if (this.bodyStatus.textContent !== bodyStatus) this.bodyStatus.textContent = bodyStatus;
    this.bodyStatus.hidden = !bodyStatus;
    const entries: ReaderEntry[] =
      d?.kind === 'catalog' && t
        ? (d.entries || []).map((e) => {
            const entry: ReaderEntry = {
              key: String(e.index),
              name: e.name,
              kind: e.kind,
              size: e.total ?? (e.kind === 'file' ? e.length : null),
              error: e.error,
            };
            if (e.kind === 'torrent' || e.kind === 'catalog') {
              if (e.infohash) entry.libraryTarget = { kind: 'torrent', id: e.infohash };
              const href = entryTorrentLink(e, d);
              entry.href = o.link?.(href) || href;
              entry.disabled = !e.infohash;
              entry.prepare = () => o.position?.follow(entry.href!, e.kind);
              if (e.infohash && !o.state?.transfers.some((t) => t.id === e.infohash) && !e.error) {
                entry.label = 'Download';
                entry.actionDisabled =
                  !o.connected || this.adding.has(e.infohash) || o.entryPending?.(o.id, e.index);
                entry.action = () => void this.downloadEntry(e);
              }
            } else if (e.post_magnet) {
              entry.href = '#/open?magnet=' + encodeURIComponent(e.post_magnet);
              entry.disabled = !o.connected;
            } else if (e.kind === 'file') {
              entry.label =
                capabilities()?.file_action === 'download' ? 'Download file' : 'Show in Folder';
              entry.disabled = !o.connected;
              entry.action = () =>
                void this.run({ type: 'reveal_entry', catalog: o.id, index: e.index });
            }
            return entry;
          })
        : (d?.files || []).map((f) => ({
            key: String(f.index),
            name: f.name,
            kind: 'file',
            size: f.length,
            label: t
              ? capabilities()?.file_action === 'download'
                ? 'Download file'
                : 'Show in Folder'
              : undefined,
            disabled: !o.connected || !t || !f.ready,
            action: () => void this.run({ type: 'reveal', id: o.id, file: f.index }),
          }));
    this.reader.entries(entries, !!d && d.body_state !== 'pending' && d.body_state !== 'metadata');
    this.pager.hidden = !d || d.count <= 100;
    this.range.textContent = d?.count
      ? `${this.offset + 1}–${this.offset + (d.entries?.length || 0)} / ${d.count}`
      : '';
    this.previous.disabled = !o.connected || this.loading || !this.offset;
    this.next.disabled =
      !o.connected || this.loading || !d || this.offset + (d.entries?.length || 0) >= d.count;
    const historySignature = JSON.stringify([this.visit.hash, d?.previous, d?.archive]);
    if (this.history.dataset.signature !== historySignature) {
      this.history.dataset.signature = historySignature;
      this.historyLinks.replaceChildren();
      for (const [label, pointer] of [
        ['Previous version', 'previous'],
        ['Archive', 'archive'],
      ] as const) {
        const id = d?.[pointer];
        if (id) {
          const a = document.createElement('a');
          const source = d.previous === d.archive ? pointer : undefined;
          a.href = o.historyPost
            ? historyVersionLink(o.historyPost, id, o.id, source)
            : torrentLink(id, this.visit.hash, source);
          a.textContent = label;
          a.className = 'btn';
          a.dataset.variant = 'ghost';
          this.historyLinks.append(a);
        }
      }
    }
    this.history.hidden = !this.historyLinks.children.length;
    if (d) {
      o.position?.patch({ offset: this.offset });
      o.position?.restore();
    }
  }
  private async downloadEntry(entry: PostEntry) {
    const o = this.options,
      visit = this.visit,
      id = entry.infohash;
    if (
      !o ||
      !id ||
      !o.connected ||
      this.adding.has(id) ||
      o.state?.transfers.some((t) => t.id === id)
    )
      return;
    this.adding.add(id);
    this.draw();
    try {
      if (o.entryDownload) {
        await o.entryDownload(entry);
        return;
      }
      const data = (await this.host.call(
        { type: 'read_content', id, parent: o.id, index: entry.index, offset: 0 },
        false,
      )) as ContentData;
      if (!this.current(visit) || this.options?.state?.transfers.some((t) => t.id === id)) return;
      if (data.id !== id) throw Error('Content identity mismatch');
      if (data.source)
        await this.download(id, {
          type: 'add_torrent',
          data: data.source,
          origin: { kind: 'catalog', parent: o.id, index: entry.index },
        });
      else throw Error('Torrent metadata unavailable');
    } catch (e) {
      if (this.current(visit)) this.error = String(e);
    } finally {
      this.adding.delete(id);
      // A new catalog can display the same in-flight download.
      if (this.current(visit) || this.data?.entries.some((e) => e.infohash === id)) this.draw();
    }
  }
  private download(id: string, c: Command, parent = this.options?.id) {
    if ((c.type === 'add_torrent' || c.type === 'add_magnet') && !c.origin && parent)
      c = { ...c, origin: { kind: 'catalog', parent, index: this.data?.source_index } };
    return this.host.download ? this.host.download(id, c) : this.host.call(c);
  }
  private async run(c: Command) {
    const visit = this.visit;
    try {
      await this.host.call(c);
    } catch (e) {
      if (!this.current(visit)) return;
      this.error = String(e);
      this.draw();
    }
  }
  private move(delta: number) {
    const o = this.options;
    if (!o || this.loading) return;
    o.position?.save();
    this.offset = Math.max(0, this.offset + delta);
    o.position?.patch({ offset: this.offset, scroll: 0, focus: null });
    this.render(o);
    scrollTo({ top: 0, behavior: 'instant' });
  }
  private async relative(target: string) {
    const o = this.options,
      d = this.data,
      visit = this.visit;
    if (!o || !d) return;
    try {
      if (target.startsWith('magnet:')) {
        await this.host.openMagnet(target);
        return;
      }
      const name = decodeURIComponent(target).replace(/^\.\//, '');
      if (!name || name.startsWith('/') || name.split('/').includes('..'))
        throw Error('Link unavailable');
      let entry: PostEntry | undefined;
      if (d.kind === 'catalog' && d.count > d.entries.length) {
        entry = (await this.host.call(
          { type: 'read_catalog_entry', id: o.id, path: name },
          false,
        )) as PostEntry | undefined;
        if (!this.current(visit)) return;
      } else {
        entry = uniqueLink(d.entries, (e) => e.source_name === name);
      }
      if (entry?.infohash && (entry.kind === 'catalog' || entry.kind === 'torrent')) {
        if (
          entry.kind === 'torrent' &&
          !this.options?.state?.transfers.some((t) => t.id === entry!.infohash)
        )
          await this.downloadEntry(entry);
        else {
          const href = entryTorrentLink(entry, d, visit.hash);
          const target = o.link?.(href) || href;
          o.position?.follow(target, entry.kind);
          location.hash = target;
        }
        return;
      }
      if (entry?.post_magnet) {
        await this.host.openMagnet(entry.post_magnet);
        return;
      }
      if (entry?.kind === 'file') {
        await this.run({ type: 'reveal_entry', catalog: o.id, index: entry.index });
        return;
      }
      const file = uniqueLink(d.files, (f) => f.name === name || f.name === d.name + '/' + name);
      if (file?.ready) {
        await this.run({ type: 'reveal', id: o.id, file: file.index });
        return;
      }
      throw Error('Link unavailable');
    } catch (e) {
      if (this.current(visit)) {
        this.error = String(e);
        this.draw();
      }
    }
  }
}
