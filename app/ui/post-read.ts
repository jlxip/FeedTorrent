import { action, icon } from './actions.js';
import { ContentReader } from './content.js';
import { navigateFromMagnet } from './magnet-url.js';
import { publisher } from './publisher.js';
import { resolvingPost, size, type Crumb, type ReaderEntry } from './reader.js';
import { download, execute } from './services.js';
import type { PreviewTitle } from './source-preview.js';
import type { ContentData, PostEntry, Snapshot } from './types.js';

type Source = { kind: 'post'; uri: string } | { kind: 'entry'; parent: string; id: string };
type Query =
  | { type: 'page'; offset: number }
  | { type: 'reference'; id: string; index: number }
  | { type: 'entry'; path: string }
  | { type: 'link_targets'; paths: string[] };
export type PostReadRequest =
  | { type: 'load'; source: Source; approved: string | null; refresh: boolean }
  | { type: 'query'; id: string; query: Query };
export type PostReadProgress =
  | { phase: 'resolving' | 'metadata' }
  | { phase: 'downloading'; name: string; total: number; verified: number };
type Summary = { id: string; name: string; total: number } & (
  { phase: 'ready' } | { phase: 'approval'; limit: number }
);

const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const postRead = <T>(
  request: PostReadRequest,
  signal?: AbortSignal,
  progress?: (value: PostReadProgress) => void,
) => execute<T>({ kind: 'post_read', request, progress }, signal);
export const isPostReading = () => location.hash.startsWith('#/read?');
export function postReadingRoute(uri: string, pages: string[] = [], remote = false) {
  const params = new URLSearchParams({ magnet: uri });
  if (remote) params.set('remote', '1');
  for (const id of pages) params.append('page', id);
  return '#/read?' + params;
}
function currentRoute() {
  const params = new URLSearchParams(location.hash.slice('#/read?'.length));
  const uri = params.get('magnet') || '';
  const pages = params.getAll('page');
  if (
    params.getAll('magnet').length !== 1 ||
    uri.length > 16384 ||
    !uri.startsWith('magnet:') ||
    pages.length > 32 ||
    pages.some((id) => !/^[a-f0-9]{40}$/.test(id))
  ) {
    throw Error('Invalid post link');
  }
  return { uri, pages, remote: params.get('remote') === '1' };
}

interface Host {
  openMagnet: (uri: string) => Promise<void>;
  existing: (uri: string, remote: boolean) => Promise<string | null>;
  follow: (uri: string, remote: boolean, title?: PreviewTitle) => void;
  download: (id: string, data: number[]) => Promise<unknown>;
}

export class PostReading {
  private view = element('post-reading-view');
  private reader = new ContentReader(element('post-reading'), 'post-reading');
  private button(label: string, work: () => void, glyph: string | null = null) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn';
    button.dataset.variant = 'ghost';
    action(button, glyph, label, glyph === null);
    button.onclick = work;
    this.reader.toolbar.append(button);
    return button;
  }
  private retry = this.button('Retry', () => void this.load(this.retryRefresh));
  private copy = this.button('Copy post magnet', () => void this.copyMagnet(), 'magnet');
  private refresh = this.button('Refresh', () => void this.load(true), 'refresh-cw');
  private follow = this.button('Follow', () =>
    this.host.follow(this.uri, currentRoute().remote, this.rootTitle || this.pendingTitle),
  );
  private rootTitle?: string;
  private pendingTitle?: Promise<string | undefined>;
  private approval = document.createElement('div');
  private amount = document.createElement('span');
  private once = this.button('Download once', () => void this.load(false, this.pendingSource));
  private pendingSource?: Source;
  private status = document.createElement('span');
  private route = '';
  private uri = '';
  private trail: Crumb[] = [];
  private summary: Summary | null = null;
  private page: ContentData | null = null;
  private state: Snapshot | null = null;
  private controller: AbortController | null = null;
  private connected = false;
  private busy = false;
  private progress: PostReadProgress | null = null;
  private error = '';
  private retryRefresh = false;
  private copyGeneration = 0;
  private attempted = false;
  private previous = element<HTMLButtonElement>('post-reading-previous');
  private next = element<HTMLButtonElement>('post-reading-next');

  constructor(private host: Host) {
    this.follow.dataset.variant = 'outline';
    this.once.dataset.variant = 'primary';
    this.approval.className = 'alert post-approval';
    this.approval.hidden = true;
    this.approval.setAttribute('role', 'alert');
    const message = document.createElement('section');
    const title = document.createElement('strong');
    title.textContent = 'Download requires approval';
    message.append(title, this.amount);
    this.approval.append(icon('triangle-alert'), message, this.once);
    this.reader.actions.before(this.approval);
    this.status.className = 'sr-only';
    this.status.setAttribute('role', 'status');
    this.reader.actions.after(this.status);
    this.previous.onclick = () => void this.turn(-100);
    this.next.onclick = () => void this.turn(100);
    addEventListener('pagehide', () => {
      this.controller?.abort();
      this.attempted = false;
    });
    addEventListener('pageshow', (event) => {
      if (event.persisted && !this.attempted) this.render(this.state, this.connected);
    });
  }

  render(state: Snapshot | null, connected: boolean) {
    this.view.hidden = !isPostReading();
    this.connected = connected && !!state?.ready;
    this.state = state;
    const route = this.view.hidden ? '' : location.hash;
    if (this.route !== route) {
      this.controller?.abort();
      this.route = route;
      this.uri = '';
      this.copyGeneration++;
      this.status.textContent = '';
      this.page = null;
      this.summary = null;
      this.pendingSource = undefined;
      this.rootTitle = undefined;
      this.pendingTitle = undefined;
      this.trail = [];
      this.busy = false;
      this.progress = null;
      this.error = '';
      this.attempted = false;
      this.retryRefresh = false;
      if (route) {
        try {
          this.uri = currentRoute().uri;
        } catch (error) {
          this.error = String(error);
        }
        this.reader.header.root.querySelector('h2')?.focus({ preventScroll: true });
      } else {
        this.reader.content('', null);
      }
    }
    if (!route) return;
    if (this.connected && this.uri && !this.attempted) void this.load();
    else this.draw();
  }

  private same(signal: AbortSignal) {
    return !signal.aborted && this.route === location.hash;
  }

  private async load(refresh = false, resume?: Source) {
    this.attempted = true;
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    this.error = '';
    this.retryRefresh = refresh;
    let resolveTitle: ((title?: string) => void) | undefined;
    if (!this.rootTitle) {
      this.pendingTitle = new Promise((resolve) => {
        resolveTitle = resolve;
      });
    }
    const showTitle = (title: string) => {
      this.rootTitle = title;
      resolveTitle?.(title);
    };
    const pending = resume && this.summary?.phase === 'approval' ? this.summary : null;
    this.progress = pending
      ? { phase: 'downloading', name: pending.name, total: pending.total, verified: 0 }
      : { phase: 'resolving' };
    this.busy = true;
    this.draw();
    try {
      const { uri, pages, remote } = currentRoute();
      const existing = await this.host.existing(uri, remote);
      if (!this.same(signal)) return;
      if (existing) {
        navigateFromMagnet(existing, true);
        return;
      }
      const trail: Crumb[] = pending ? this.trail.slice(0, -1) : [];
      let source: Source = resume || { kind: 'post', uri };
      let approved = pending?.id || null;
      let result: Summary;
      for (let depth = trail.length; ; depth++) {
        result = await postRead<Summary>(
          { type: 'load', source, approved, refresh: refresh && depth === 0 },
          signal,
          (value) => {
            if (!this.same(signal)) return;
            if (!depth && value.phase === 'downloading') showTitle(value.name);
            this.progress = value;
            this.draw();
          },
        );
        if (!this.same(signal)) return;
        if (!depth) showTitle(result.name);
        trail.push({
          name: result.name,
          href: postReadingRoute(uri, pages.slice(0, depth), remote),
        });
        if (result.phase === 'approval' || depth === pages.length) break;
        approved = null;
        source = { kind: 'entry', parent: result.id, id: pages[depth] };
      }
      this.trail = trail;
      this.summary = result;
      this.pendingSource = result.phase === 'approval' ? source : undefined;
      const page =
        result.phase === 'ready'
          ? await this.query<ContentData>({ type: 'page', offset: 0 }, signal)
          : null;
      if (this.same(signal)) this.page = page;
    } catch (error) {
      if (this.same(signal)) this.error = String(error);
    } finally {
      resolveTitle?.();
      if (this.same(signal)) {
        this.pendingTitle = undefined;
        this.busy = false;
        this.progress = null;
        this.draw();
      }
    }
  }

  private query<T>(query: Query, signal?: AbortSignal) {
    return postRead<T>({ type: 'query', id: this.summary!.id, query }, signal);
  }

  private draw() {
    const summary = this.summary,
      page = this.page,
      ready = summary?.phase === 'ready';
    this.copy.disabled = !this.uri;
    this.follow.disabled = !this.connected || !this.uri;
    this.refresh.disabled = !this.connected || this.busy || !this.uri;
    this.retry.hidden = !this.error || !this.uri;
    this.retry.disabled = !this.connected || this.busy;
    const progress = this.progress;
    this.approval.hidden = summary?.phase !== 'approval' || !!progress;
    if (summary?.phase === 'approval') {
      const limit = size(summary.limit);
      const total = size(summary.total);
      const amount = total === limit ? summary.total.toLocaleString('en-US') + ' bytes' : total;
      const text = `${amount} exceeds the ${limit} automatic download limit.`;
      if (this.amount.textContent !== text) this.amount.textContent = text;
    }
    this.once.disabled = !this.connected || this.busy;
    const title = progress?.phase === 'downloading' ? progress.name : summary?.name;
    let status = '';
    if (progress?.phase === 'downloading')
      status = 'Downloading · ' + size(progress.verified) + ' / ' + size(progress.total);
    else if (progress?.phase === 'metadata') status = 'Waiting for metadata…';
    else if (progress && title) status = resolvingPost;
    this.reader.header.update({
      title: title || (this.error ? 'Post unavailable' : resolvingPost),
      resolving: !title && !this.error,
      connected: this.connected,
      status,
      error: this.error,
      warning: page?.body_error,
      noTorrent: !status && !this.error && this.connected,
    });
    this.reader.breadcrumbs(this.trail);
    this.reader.dates(
      page,
      page?.catalog_magnet
        ? publisher(this.state, page.catalog_magnet)
        : publisher(this.state, this.uri),
    );
    const signal = this.controller?.signal;
    this.reader.content(
      summary?.id || this.route,
      page?.body || null,
      (target) => () => void this.link(target),
      summary && ready
        ? {
            page: 'read/' + summary.id,
            route: this.route,
            availability: summary.id,
            attachment: (path) => ({ kind: 'image', context: 'post_read', id: summary.id, path }),
          }
        : undefined,
      {
        state: this.state,
        catalog:
          page && ready
            ? {
                id: summary.id,
                revision: summary.id,
                read: (command) =>
                  command.type === 'read_link_targets'
                    ? this.query({ type: 'link_targets', paths: command.paths }, signal)
                    : Promise.resolve({}),
              }
            : undefined,
      },
    );
    this.reader.entries(
      (page?.entries || []).map((entry) => this.row(entry)),
      !!page,
    );
    element('post-reading-pages').hidden = !page || page.count <= 100;
    element('post-reading-range').textContent = page
      ? page.offset + 1 + '–' + (page.offset + page.entries.length) + ' / ' + page.count
      : '';
    this.previous.disabled = this.busy || !page?.offset;
    this.next.disabled = this.busy || !page || page.offset + page.entries.length >= page.count;
  }

  private row(entry: PostEntry): ReaderEntry {
    const item: ReaderEntry = {
      key: String(entry.index),
      name: entry.name,
      kind: entry.kind,
      size: entry.total ?? entry.length,
      error: entry.error,
      disabled: !!entry.error,
    };
    if (entry.post_magnet) {
      item.href = '#/open?magnet=' + encodeURIComponent(entry.post_magnet);
    } else if (entry.kind === 'catalog' && entry.infohash) {
      const { uri, pages, remote } = currentRoute();
      item.href = postReadingRoute(uri, [...pages, entry.infohash], remote);
    } else if (entry.kind === 'torrent' && entry.infohash) {
      const id = entry.infohash,
        known = this.state?.transfers.some((transfer) => transfer.id === id);
      item.libraryTarget = { kind: 'torrent', id };
      if (known) item.href = '#/library/' + id;
      else {
        item.label = 'Download';
        item.actionDisabled = !this.connected || this.busy;
        item.action = () =>
          void this.act(async (signal) => {
            const data = await this.query<number[]>(
              { type: 'reference', id, index: entry.index },
              signal,
            );
            if (this.same(signal)) await this.host.download(id, data);
          });
      }
    } else if (entry.kind === 'file') {
      item.label = 'Download file';
      item.action = () =>
        void this.act(() =>
          download(
            {
              kind: 'post_read_file',
              id: this.summary!.id,
              index: entry.index,
            },
            entry.name.split('/').at(-1) || 'download',
          ),
        );
    }
    return item;
  }

  private async act(work: (signal: AbortSignal) => Promise<unknown>) {
    if (this.busy || !this.controller) return;
    const { signal } = this.controller;
    this.busy = true;
    this.error = '';
    this.draw();
    try {
      await work(signal);
    } catch (error) {
      if (this.same(signal)) this.error = String(error);
    } finally {
      if (this.same(signal)) {
        this.busy = false;
        this.draw();
      }
    }
  }

  private async turn(delta: number) {
    if (!this.page) return;
    const offset = this.page.offset + delta;
    await this.act(async (signal) => {
      const page = await this.query<ContentData>({ type: 'page', offset }, signal);
      if (this.same(signal)) {
        this.page = page;
        scrollTo({ top: 0, behavior: 'instant' });
      }
    });
  }

  private async link(target: string) {
    if (target.startsWith('magnet:')) {
      await this.host.openMagnet(target);
      return;
    }
    await this.act(async (signal) => {
      const path = decodeURIComponent(target).replace(/^\.\//, '');
      if (!path || path.startsWith('/') || path.split('/').includes('..'))
        throw Error('Link unavailable');
      const entry =
        this.page?.entries.find((row) => row.source_name === path) ||
        (await this.query<PostEntry>({ type: 'entry', path }, signal));
      if (!this.same(signal)) return;
      const item = this.row(entry);
      if (item.href) {
        location.hash = item.href;
        return;
      }
      if (entry.kind === 'file' && this.summary) {
        await download(
          { kind: 'post_read_file', id: this.summary.id, index: entry.index },
          entry.name.split('/').at(-1) || 'download',
        );
        return;
      }
      if (entry.kind === 'torrent' && entry.infohash) {
        const data = await this.query<number[]>(
          { type: 'reference', id: entry.infohash, index: entry.index },
          signal,
        );
        if (this.same(signal)) await this.host.download(entry.infohash, data);
        return;
      }
      throw Error('Link unavailable');
    });
  }

  private async copyMagnet() {
    const generation = ++this.copyGeneration;
    try {
      await navigator.clipboard.writeText(this.uri);
      if (generation === this.copyGeneration) this.status.textContent = 'Post magnet copied';
    } catch (error) {
      if (generation === this.copyGeneration) {
        this.error = String(error);
        this.draw();
      }
    }
  }
}
