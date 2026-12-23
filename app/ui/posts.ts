import { initialPostRoute } from './initial-post.js';
import { publisher } from './publisher.js';
import { capabilities } from './services.js';
import { isPostReading } from './post-read.js';
import { SourcePreview, type PreviewTitle } from './source-preview.js';
import { navigateFromMagnet } from './magnet-url.js';
import { ReadingVersion, withQuery } from './post-version.js';
import { torrentImages } from './images.js';
import type { MarkdownNode } from './markdown.js';
import {
  plainClick,
  postTitle,
  resolvingPost,
  ReaderHistory,
  type Crumb,
  type ReaderEntry,
} from './reader.js';
import {
  ContentReader,
  ContentPage,
  PostHistory,
  torrentRoute,
  type ContentHost,
} from './content.js';
import type {
  CatalogPage,
  Command,
  InspectedSource,
  PostConfig,
  PostEntry,
  PostMode,
  Snapshot,
} from './types.js';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
const node = (tag: string, value: string, cls = '') => {
  const n = document.createElement(tag);
  n.textContent = value;
  n.className = cls;
  return n;
};
const button = (label: string, action: () => void, variant = 'default', cls = '') => {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.className = ['btn', cls].filter(Boolean).join(' ');
  b.dataset.variant = variant;
  b.onclick = action;
  return b;
};
interface Host extends ContentHost {
  call: (command: Command, refresh?: boolean) => Promise<any>;
  transfer: (id: string) => void;
  followed: () => void;
}
interface PostDraft {
  uri: string;
  name: string;
  mode: PostMode;
  limit: string;
  unlimited: boolean;
}
const emptyPostDraft = (): PostDraft => ({
  uri: '',
  name: '',
  mode: 'current_catalog',
  limit: '8',
  unlimited: false,
});
export class PostsUI {
  private state: Snapshot | null = null;
  private connected = false;
  private postId = '';
  private catalogId = '';
  private offset = 0;
  private reader = new ContentReader($('post-reader'), 'post', $('post-title').parentElement!);
  private content: ContentPage;
  private localHistory: PostHistory;
  private version: ReadingVersion;
  private position = new ReaderHistory($('post-view'), 'postReader', $('post-title'));
  private trail: Crumb[] = [];
  private pendingTrail: Crumb[] | null = null;
  private body: MarkdownNode | null = null;
  private bodyLoaded = false;
  private busy = new Set<number>();
  private page: CatalogPage | null = null;
  private request = 0;
  private signature = '';
  private viewRoute = '';
  private initialRoute = '';
  private readKey = '';
  private readPending = new Map<
    string,
    { post: string; catalog: string; sequence: string | null }
  >();
  private readSending = new Set<string>();
  private readError = '';
  private copyContext = '';
  private copyRequest = 0;
  private copying = false;
  private editButton = button('Edit', () => void this.edit(), 'outline');
  private editing = false;
  private linkedExisting: ((source: InspectedSource) => Promise<string | null>) | null = null;
  private followRequest = 0;
  private preview: SourcePreview;
  private submitting = false;
  private loading = false;
  private draft = emptyPostDraft();
  constructor(private host: Host) {
    this.preview = new SourcePreview(
      $<HTMLInputElement>('post-magnet'),
      $('post-preview'),
      $<HTMLDialogElement>('post-dialog'),
    );
    this.editButton.hidden = true;
    this.editButton.id = 'post-edit';
    this.reader.actions.append(this.editButton);
    this.reader.toolbar.prepend($('post-refresh'));
    $('post-view').querySelector<HTMLElement>('.post-heading')!.hidden = true;
    this.content = new ContentPage(this.reader, host);
    this.reader.toolbar.prepend($('post-copy'), $('post-history'));
    this.version = new ReadingVersion(
      (c) => this.host.call(c, false),
      () => this.render(this.state, this.connected),
    );
    this.localHistory = new PostHistory(
      (c, refresh) => this.host.call(c, refresh),
      $('post-history') as HTMLDetailsElement,
    );
    $('post-copy').onclick = () => void this.copyMagnet();
    $('post-refresh').onclick = () => {
      this.readKey = '';
      this.readError = '';
      void this.run({ type: 'refresh_post', id: this.postId });
    };
    $<HTMLInputElement>('post-unlimited').onchange = () => {
      const limit = $<HTMLInputElement>('post-limit');
      limit.disabled = $<HTMLInputElement>('post-unlimited').checked;
      if (limit.disabled && limit.getAttribute('aria-invalid') === 'true') {
        limit.removeAttribute('aria-invalid');
        $('follow-error').textContent = '';
      }
    };
    $('post-form').onsubmit = async (event) => {
      event.preventDefault();
      await this.submit();
    };
    // Keep unsent edits independently of which dismissal method is used.
    $('post-form').addEventListener('input', () => this.saveDraft());
    $('post-form').addEventListener('change', () => this.saveDraft());
    $('post-dialog').addEventListener('close', () => {
      if (!$<HTMLDialogElement>('post-dialog').open) {
        this.linkedExisting = null;
        ++this.followRequest;
      }
    });
    window.addEventListener('hashchange', () => {
      if (this.linkedExisting) $<HTMLDialogElement>('post-dialog').close();
      this.render(this.state, this.connected);
    });
  }
  private saveDraft() {
    const draft: PostDraft = {
      uri: $<HTMLInputElement>('post-magnet').value,
      name: $<HTMLInputElement>('post-name').value,
      mode: $<HTMLSelectElement>('post-mode').value as PostMode,
      limit: $<HTMLInputElement>('post-limit').value,
      unlimited: $<HTMLInputElement>('post-unlimited').checked,
    };
    this.draft = draft;
  }
  private fillDraft(draft: PostDraft) {
    this.fill(draft.uri, {
      name: draft.name,
      mode: draft.mode,
      automatic_limit: draft.unlimited ? null : Number(draft.limit) * 1048576,
    });
    $<HTMLInputElement>('post-limit').value = draft.limit;
  }
  follow(
    uri?: string,
    existing?: (source: InspectedSource) => Promise<string | null>,
    title?: PreviewTitle,
  ) {
    ++this.followRequest;
    this.linkedExisting = existing || null;
    if (uri && uri !== this.draft.uri.trim()) this.draft = { ...emptyPostDraft(), uri };
    this.fillDraft(this.draft);
    $('post-dialog-title').textContent = 'Follow post';
    $('post-submit').textContent = 'Follow post';
    $<HTMLInputElement>('post-magnet').readOnly = false;
    $<HTMLDialogElement>('post-dialog').showModal();
    $<HTMLInputElement>('post-magnet').focus();
    this.preview.update(0, title);
  }
  private fill(uri: string, c: PostConfig) {
    $<HTMLInputElement>('post-magnet').value = uri;
    $<HTMLInputElement>('post-name').value = c.name;
    $<HTMLSelectElement>('post-mode').value = c.mode;
    $<HTMLInputElement>('post-limit').value = String(
      c.automatic_limit === null ? 8 : c.automatic_limit / 1048576,
    );
    $<HTMLInputElement>('post-unlimited').checked = c.automatic_limit === null;
    $<HTMLInputElement>('post-limit').disabled = c.automatic_limit === null;
    $('follow-error').textContent = '';
    for (const field of $('post-form').querySelectorAll('[aria-invalid]'))
      field.removeAttribute('aria-invalid');
  }
  private async submit() {
    if (this.submitting) return;
    this.submitting = true;
    $('follow-error').textContent = '';
    const submit = $<HTMLButtonElement>('post-submit');
    submit.disabled = true;
    const request = this.followRequest,
      existing = this.linkedExisting;
    try {
      const unlimited = $<HTMLInputElement>('post-unlimited').checked;
      const mib = Number($<HTMLInputElement>('post-limit').value);
      if (
        !unlimited &&
        (!Number.isSafeInteger(mib) || mib < 1 || !Number.isSafeInteger(mib * 1048576))
      ) {
        $<HTMLInputElement>('post-limit').setAttribute('aria-invalid', 'true');
        throw Error('Enter a positive whole MiB limit');
      }
      const config: PostConfig = {
        name: $<HTMLInputElement>('post-name').value.trim(),
        mode: $<HTMLSelectElement>('post-mode').value as PostMode,
        automatic_limit: unlimited ? null : mib * 1048576,
      };
      const uri = $<HTMLInputElement>('post-magnet').value.trim();
      const inspected = (await this.host.call(
        { type: 'inspect_source', uri },
        false,
      )) as InspectedSource;
      if (inspected.kind !== 'post') {
        $<HTMLInputElement>('post-magnet').setAttribute('aria-invalid', 'true');
        throw Error('Enter a BEP 46 post magnet');
      }
      const id = inspected.id;
      if (existing) {
        const route = await existing(inspected);
        if (request !== this.followRequest || !$<HTMLDialogElement>('post-dialog').open) return;
        if (route) {
          this.draft = emptyPostDraft();
          this.fillDraft(this.draft);
          $<HTMLDialogElement>('post-dialog').close();
          navigateFromMagnet(route, isPostReading());
          return;
        }
      }
      if (!this.state?.posts.some((f) => f.id === id)) {
        await this.host.call({ type: 'follow_post', uri, config });
      }
      if (request !== this.followRequest || !$<HTMLDialogElement>('post-dialog').open) return;
      this.host.followed();
      this.draft = emptyPostDraft();
      this.fillDraft(this.draft);
      $<HTMLDialogElement>('post-dialog').close();
      this.signature = '';
      navigateFromMagnet(`#/posts/${id}`, isPostReading());
    } catch (e) {
      $('follow-error').textContent = String(e);
      if (/BEP 46|InvalidMagnet|InvalidKey|magnet link|infohash/i.test(String(e)))
        $('post-magnet').setAttribute('aria-invalid', 'true');
    } finally {
      this.submitting = false;
      submit.disabled = !this.connected;
    }
  }
  private showError(message: string) {
    const error = $('post-error');
    if (error.firstElementChild!.textContent !== message)
      error.firstElementChild!.textContent = message;
    error.hidden = !message;
  }
  private post() {
    return this.state?.posts.find((f) => f.id === this.postId);
  }
  private syncCopy() {
    const post = this.post(),
      context = post ? JSON.stringify([location.hash, post.id, post.magnet]) : '';
    if (context !== this.copyContext) {
      this.copyContext = context;
      this.copyRequest++;
      this.copying = false;
      $('post-copy-status').textContent = '';
      $('post-copy-error').hidden = true;
      $('post-copy-error').firstElementChild!.textContent = '';
    }
    $<HTMLButtonElement>('post-copy').disabled = !post?.magnet || this.copying;
  }
  private async copyMagnet() {
    const post = this.post();
    if (!post?.magnet || this.copying) return;
    const magnet = post.magnet,
      route = location.hash,
      request = ++this.copyRequest;
    const current = () =>
      request === this.copyRequest &&
      location.hash === route &&
      this.post()?.id === post.id &&
      this.post()?.magnet === magnet;
    this.copying = true;
    this.syncCopy();
    $('post-copy-status').textContent = '';
    $('post-copy-error').hidden = true;
    try {
      if (!navigator.clipboard?.writeText) throw Error('Clipboard is not available');
      await navigator.clipboard.writeText(magnet);
      if (current()) $('post-copy-status').textContent = 'Post magnet copied';
    } catch (error) {
      if (current()) {
        $('post-copy-error').firstElementChild!.textContent =
          `Could not copy post magnet: ${error}`;
        $('post-copy-error').hidden = false;
      }
    } finally {
      if (current()) {
        this.copying = false;
        this.syncCopy();
      }
    }
  }
  private async edit() {
    const id = this.postId,
      route = location.hash;
    if (!id || this.editing) return;
    this.editing = true;
    this.editButton.disabled = true;
    try {
      const result = await this.host.call({ type: 'prepare_post_edit', id });
      if (this.postId === id && location.hash === route) location.hash = `#/own/${result.id}`;
    } catch (error) {
      if (this.postId === id && location.hash === route) this.showError(String(error));
    } finally {
      this.editing = false;
      this.editButton.disabled = !this.connected;
    }
  }
  private async run(command: Command) {
    try {
      await this.host.call(command);
      this.signature = '';
      this.render(this.state, this.connected);
    } catch (e) {
      this.showError(String(e));
    }
  }
  private markRead(post: string, catalog: string, sequence: string | null) {
    const key = `${post}/${catalog}/${sequence || ''}`;
    if (this.readKey !== key) {
      this.readKey = key;
      this.readPending.set(key, { post, catalog, sequence });
    }
    this.flushRead();
  }
  private flushRead() {
    if (!this.connected || !this.state?.ready) return;
    for (const [key, intent] of this.readPending) {
      if (this.readSending.has(key)) continue;
      this.readSending.add(key);
      void this.host
        .call({ type: 'mark_catalog_read', ...intent })
        .then(() => {
          this.readPending.delete(key);
          this.readError = '';
        })
        .catch((e) => {
          this.readError = `Could not save reading state: ${e}`;
          this.showError(this.readError);
        })
        .finally(() => {
          this.readSending.delete(key);
        });
    }
  }
  openInitial(id: string) {
    if (!initialPostRoute(id)) return false;
    this.initialRoute = location.hash;
    return true;
  }
  render(state: Snapshot | null, connected: boolean) {
    if (location.hash !== this.initialRoute) this.initialRoute = '';
    this.state = state;
    this.connected = connected;
    this.flushRead();
    const route = location.hash.split('/'),
      active = route[1] === 'posts';
    const isLibrary = !active && !isPostReading() && route[1] !== 'own' && route[1] !== 'new';
    $('transfer-view').hidden = !isLibrary;
    $('post-view').hidden = !active;
    $('transfers-nav').setAttribute('aria-current', isLibrary ? 'page' : 'false');
    this.postId = active ? route[2] || '' : '';
    this.syncCopy();
    this.editButton.hidden =
      !this.postId ||
      !(
        state?.editable_posts?.includes(this.postId) ||
        state?.publishing.posts.some((p) => p.id === this.postId)
      );
    this.editButton.disabled = !connected || this.editing;
    for (const id of ['post-submit', 'post-refresh'])
      $<HTMLButtonElement>(id).disabled = !connected || !state?.ready;
    this.localHistory.update(
      'followed',
      active && !torrentRoute() ? this.postId : null,
      state,
      connected,
    );
    if (!active) {
      this.version.update(null, connected);
      this.content.leave();
      this.position.leave();
      if (this.viewRoute) {
        this.viewRoute = '';
        this.request++;
        this.loading = false;
      }
      $('post-help').hidden = true;
      return;
    }
    if (this.viewRoute !== location.hash) {
      const previous = this.viewRoute,
        departing = this.content.crumbs(),
        descended = !!previous && location.hash.startsWith(previous + '/torrent/');
      const priorTrail = descended ? (departing.length ? departing : this.trail) : [];
      this.viewRoute = location.hash;
      this.request++;
      this.loading = false;
      this.signature = '';
      this.catalogId = '';
      this.readKey = '';
      this.readError = '';
      this.page = null;
      this.body = null;
      this.bodyLoaded = false;
      this.position.enter();
      const saved = this.position.saved();
      this.offset = saved?.offset || 0;
      this.trail = this.pendingTrail || saved?.trail || priorTrail;
      this.pendingTrail = null;
      this.reader.content(location.hash, null);
      this.reader.entries([], false);
      this.reader.breadcrumbs([]);
      $<HTMLDetailsElement>('post-history').open = false;
    }
    const f = this.post();
    if (!f) {
      this.reader.dates(null);
      this.version.update(null, connected);
      this.content.leave();
      this.reader.content('unavailable', null);
      this.reader.breadcrumbs([]);
      this.reader.header.update({
        title: state?.ready ? 'Post unavailable' : resolvingPost,
        resolving: !state?.ready,
        connected,
        noTorrent: true,
      });
      this.reader.entries([], !!state);
      $('post-new-version').hidden = true;
      return;
    }
    const name = postTitle(f) || resolvingPost;
    // During automatic opening a provisional head can be superseded before
    // it has any readable data. Pin the first available catalog, as on entry.
    const pinned =
      this.initialRoute && !this.bodyLoaded ? '' : this.catalogId || this.position.saved()?.catalog;
    const target = route[3] || pinned || f.available || f.head || '';
    if (f.available || this.bodyLoaded) this.initialRoute = '';
    if (target !== this.catalogId) {
      this.request++;
      this.loading = false;
      this.readError = '';
      this.catalogId = target;
      this.signature = '';
      this.bodyLoaded = false;
      this.body = null;
      this.page = null;
      this.readKey = '';
    }
    this.version.update(
      {
        post: f.id,
        catalog: target,
        sequence: route[4] && route[4] !== 'torrent' ? route[4] : undefined,
      },
      connected,
      target === f.head ? f.sequence : undefined,
    );
    const c = f.catalogs.find((c) => c.id === target);
    if (target && (c || /^\d+$/.test(route[4] || '')))
      this.markRead(f.id, target, /^\d+$/.test(route[4] || '') ? route[4] : null);
    if (!this.trail.length) this.trail = [{ name, href: location.hash.split('/torrent/')[0] }];
    else this.trail[0].name = name;
    if (this.trail.length > 1 && c?.name) this.trail[this.trail.length - 1].name = c.name;
    this.position.patch({ catalog: target, offset: this.offset, trail: this.trail });
    const age =
      f.last_checked_ms === null
        ? 'Not checked yet'
        : `${Math.floor(Math.max(0, (state?.post_time_ms || 0) - f.last_checked_ms) / 60000)} min since check`;
    $('post-help').textContent = [
      this.version.text,
      connected ? f.state : 'Server disconnected',
      {
        current_catalog: 'Follow new',
        mirror_catalogs: 'Mirror old',
        latest_recursive_mirror: 'Latest recursive mirror',
        mirror_all: 'Full recursive mirror',
      }[f.mode],
      f.mode === 'current_catalog' ? '' : f.mirror_status,
      `${f.update_peers} update peers`,
      age,
    ]
      .filter(Boolean)
      .join(' · ');
    const nested = torrentRoute(),
      latest = this.newerCatalog(target);
    $('post-new-version').hidden = !latest;
    $('post-version-status').textContent = latest?.ready
      ? 'New version available'
      : latest
        ? 'New version pending'
        : '';
    $<HTMLButtonElement>('post-open-latest').disabled = !connected || !latest?.ready;
    $('post-open-latest').onclick = () => {
      if (latest?.ready) this.go(latest.id, name, true, f.sequence);
    };
    if (nested) {
      $('post-history').hidden = true;
      $('catalog-pages').hidden = true;
      const catalog = f.catalogs.find((c) => c.id === nested.id);
      const crumbs = this.trail.length
          ? [...this.trail]
          : [{ name, href: `#/posts/${f.id}/${target}` }],
        parts = location.hash.split('/');
      for (let i = 4; i < parts.length - 1; i++)
        if (
          /^[0-9a-f]{40}$/.test(parts[i]) &&
          !crumbs.some((c) => c.href === parts.slice(0, i + 1).join('/'))
        )
          crumbs.push({
            name: state?.transfers.find((t) => t.id === parts[i])?.name || 'Catalog',
            href: parts.slice(0, i + 1).join('/'),
          });
      this.content.render({
        id: nested.id,
        parent: nested.parent,
        post: this.postId,
        state,
        publisher: (data) => {
          if (catalog?.foreign_post) return null;
          if (data?.kind !== 'catalog' || !c || c.foreign_post) return null;
          if (data.catalog_magnet && data.catalog_magnet !== f.magnet) return null;
          return publisher(this.state, f.magnet);
        },
        connected,
        crumbs,
        position: this.position,
        source: name,
        info: this.version.text,
        catalogState: catalog?.state,
        otherApproval: latest?.id !== nested.id ? this.otherApproval(latest?.id) : undefined,
        error: catalog?.error || latest?.error || f.error || state?.post_error,
        link: (href) => this.version.href(href),
        historyLink: (id) => withQuery('#/library/' + id, new URLSearchParams({ post: f.id })),
        entryDownload: f.catalogs.some((c) => c.id === nested.id)
          ? (e) =>
              this.downloadContent(e.infohash!, {
                type: 'download_entry',
                post: f.id,
                catalog: nested.id,
                index: e.index,
              })
          : undefined,
        shown: async (data) => {
          const catalog = f.catalogs.find((c) => c.id === data.id),
            key = f.id + '/' + data.id;
          if (data.kind === 'catalog' && catalog && this.readKey !== key)
            this.markRead(f.id, data.id, null);
        },
        download: async (data) => {
          if (
            state?.posts.find((x) => x.id === f.id)?.catalogs.some((c) => c.id === nested.parent) &&
            data.source_index !== undefined
          )
            await this.downloadContent(nested.id, {
              type: 'download_entry',
              post: f.id,
              catalog: nested.parent!,
              index: data.source_index,
            });
          else if (data.source)
            await this.downloadContent(nested.id, {
              type: 'add_torrent',
              data: data.source,
              origin: { kind: 'catalog', parent: nested.parent!, index: data.source_index },
            });
          else if (data.source_uri)
            await this.downloadContent(nested.id, {
              type: 'add_magnet',
              uri: data.source_uri,
              origin: { kind: 'catalog', parent: nested.parent! },
            });
        },
      });
      return;
    }
    this.content.leave();
    this.draw();
    const nextSignature = JSON.stringify([this.postId, target, this.offset, c, connected]);
    if (target && connected && nextSignature !== this.signature) {
      this.signature = nextSignature;
      if (!this.loading) void this.load();
    }
  }
  private prepare(id: string, name: string, reset = false, sequence?: string | null) {
    const href = this.version.href(`#/posts/${this.postId}/${id}${sequence ? '/' + sequence : ''}`);
    this.pendingTrail = reset ? [{ name, href }] : [...this.trail, { name, href }];
    return href;
  }
  private go(id: string, name = 'Page', reset = false, sequence?: string | null) {
    $<HTMLDetailsElement>('post-history').open = false;
    location.hash = this.prepare(id, name, reset, sequence);
  }
  private async load() {
    const request = ++this.request,
      signature = this.signature,
      post = this.postId,
      catalog = this.catalogId,
      offset = this.offset,
      route = location.hash;
    const current = () =>
      request === this.request &&
      location.hash === route &&
      post === this.postId &&
      catalog === this.catalogId;
    this.loading = true;
    try {
      if (!current()) return;
      const page = (await this.host.call(
        { type: 'catalog_page', post, catalog, offset },
        false,
      )) as CatalogPage;
      if (!current()) return;
      this.page = page;
      this.draw();
      if (page.catalog.ready && !this.bodyLoaded) {
        const value = await this.host.call({ type: 'read_catalog_body', post, catalog }, false);
        if (!current()) return;
        this.body = value.body || null;
        this.bodyLoaded = true;
        this.draw();
      }
      if (page.catalog.ready && this.bodyLoaded) {
        this.position.restore();
      }
    } catch (e) {
      if (current()) {
        this.readError = String(e);
        this.showError(this.readError);
      }
    } finally {
      if (current()) {
        this.loading = false;
        this.draw();
        // A live update can make the catalog readable while its pending page is in flight.
        if (this.signature !== signature && this.connected && this.post()) void this.load();
      }
    }
  }
  private newerCatalog(opened: string) {
    const f = this.post();
    return f?.head && f.head !== opened ? f.catalogs.find((c) => c.id === f.head) : undefined;
  }
  private otherApproval(id: string | undefined) {
    const t = this.state?.transfers.find((t) => t.id === id);
    return t?.state === 'Awaiting approval' && t.files.length ? t.id : undefined;
  }
  private draw() {
    if (torrentRoute()) return;
    const page = this.page,
      f = this.post(),
      c = f?.catalogs.find((c) => c.id === this.catalogId),
      t = this.state?.transfers.find((t) => t.id === this.catalogId);
    const latest = this.newerCatalog(this.catalogId);
    const name = f ? postTitle(f) : 'Post unavailable';
    const title = this.trail.length > 1 ? c?.name || name : name;
    const status = this.catalogId
      ? c?.state || page?.catalog.state || 'Waiting for metadata'
      : resolvingPost;
    const age =
      f?.last_checked_ms == null
        ? 'Not checked yet'
        : `${Math.floor(Math.max(0, (this.state?.post_time_ms || 0) - f.last_checked_ms) / 60000)} min since check`;
    this.reader.header.update({
      pin: this.host.pin,
      protectedNames: t?.protected_by?.map(
        (id) => this.state?.transfers.find((t) => t.id === id)?.name || 'catalog',
      ),
      title: title || resolvingPost,
      resolving: !title,
      id: this.catalogId,
      t,
      status,
      noTorrent:
        !title &&
        !this.catalogId &&
        this.connected &&
        !f?.error &&
        !this.state?.post_error &&
        !this.readError,
      otherApproval: this.otherApproval(latest?.id),
      connected: this.connected,
      total: c?.total,
      error: f?.error || this.state?.post_error || c?.error || latest?.error || this.readError,
      source: name,
      info: f
        ? `${{ current_catalog: 'Follow new', mirror_catalogs: 'Mirror old', latest_recursive_mirror: 'Latest recursive mirror', mirror_all: 'Full recursive mirror' }[f.mode]} · ${age} · ${this.version.text}`
        : '',
      action: (cmd) => this.host.call(cmd),
      remove: () => this.host.remove(this.catalogId),
      download:
        !t && f && this.catalogId
          ? () => this.host.call({ type: 'open_catalog', post: f.id, id: this.catalogId })
          : undefined,
    });
    this.reader.breadcrumbs(this.trail, (href) => {
      const index = this.trail.findIndex((c) => c.href === href);
      if (index >= 0) this.pendingTrail = this.trail.slice(0, index + 1);
    });
    this.reader.dates(
      page,
      publisher(this.state, (page?.catalog ?? c)?.foreign_post ? undefined : f?.magnet),
    );
    this.reader.content(
      `${this.postId}/${this.catalogId}`,
      this.body,
      (target) => {
        if (target.startsWith('magnet:')) return () => void this.host.openMagnet(target);
        return () => void this.relative(target);
      },
      torrentImages(this.catalogId, this.postId, this.state),
      {
        state: this.state,
        catalog:
          this.connected && page?.catalog.ready
            ? {
                id: this.catalogId,
                post: this.postId,
                revision: JSON.stringify(page.catalog),
                read: this.host.call,
              }
            : undefined,
      },
    );
    const entries = (page?.entries || []).map((e) => this.entry(e));
    this.reader.entries(entries, !!page?.catalog.ready && this.bodyLoaded);
    const pager = $('catalog-pages');
    pager.hidden = !page || page.total <= 100;
    $('catalog-range').textContent = page?.total
      ? `${this.offset + 1}–${this.offset + page.entries.length} / ${page.total}`
      : '';
    $<HTMLButtonElement>('catalog-previous').disabled = !this.connected || !this.offset;
    $<HTMLButtonElement>('catalog-next').disabled =
      !this.connected || !page || this.offset + page.entries.length >= page.total;
    const move = (offset: number) => {
      this.position.save();
      this.offset = offset;
      this.signature = '';
      this.position.patch({ offset, scroll: 0, focus: null });
      void this.load();
      scrollTo({ top: 0, behavior: 'instant' });
    };
    $('catalog-previous').onclick = () => move(Math.max(0, this.offset - 100));
    $('catalog-next').onclick = () => move(this.offset + 100);
  }
  private entry(e: PostEntry): ReaderEntry {
    const registered = !!e.infohash && !!this.state?.transfers.some((t) => t.id === e.infohash);
    const item: ReaderEntry = {
      key: String(e.index),
      name: e.name,
      kind: e.kind,
      size: e.total ?? (e.kind === 'file' ? e.length : null),
      error: e.error,
      disabled: !this.connected || !this.page?.catalog.ready || this.busy.has(e.index),
    };
    if ((e.kind === 'catalog' || e.kind === 'torrent') && e.infohash) {
      item.libraryTarget = { kind: 'torrent', id: e.infohash };
      item.href = this.version.href(
        (location.hash.split('/')[3] ? location.hash : `#/posts/${this.postId}/${this.catalogId}`) +
          `/torrent/${e.infohash}`,
      );
      item.disabled = false;
      item.prepare = () => {
        this.pendingTrail = [...this.trail];
      };
      item.label = registered ? undefined : 'Download';
      item.actionDisabled = !this.connected || !this.page?.catalog.ready || this.busy.has(e.index);
      item.action = () => void this.download(e);
    } else if (e.post_magnet) {
      item.href = '#/open?magnet=' + encodeURIComponent(e.post_magnet);
    } else if (e.kind === 'file') {
      item.label = capabilities()?.file_action === 'download' ? 'Download file' : 'Show in Folder';
      item.action = () =>
        void this.run({ type: 'reveal_entry', catalog: this.catalogId, index: e.index });
    }
    return item;
  }
  private downloadContent(id: string, c: Command) {
    return this.host.download ? this.host.download(id, c) : this.host.call(c);
  }
  private async download(e: PostEntry) {
    if (this.busy.has(e.index)) return;
    const route = location.hash;
    this.busy.add(e.index);
    this.draw();
    try {
      if (e.infohash && this.state?.transfers.some((t) => t.id === e.infohash)) return;
      await this.downloadContent(e.infohash!, {
        type: 'download_entry',
        post: this.postId,
        catalog: this.catalogId,
        index: e.index,
      });
    } catch (error) {
      if (location.hash === route) this.showError(String(error));
    } finally {
      this.busy.delete(e.index);
      if (location.hash === route) this.draw();
    }
  }
  private async relative(target: string) {
    const route = location.hash,
      post = this.postId,
      catalog = this.catalogId;
    try {
      const name = decodeURIComponent(target).replace(/^\.\//, '');
      if (!name || name.startsWith('/') || name.split('/').includes('..'))
        throw Error('Link unavailable');
      let page = this.page;
      if (!page) return;
      let entry = page.entries.find((e) => (e.source_name || e.name) === name);
      for (let offset = 0; !entry && offset < page.total; offset += 100) {
        if (offset === page.offset) continue;
        const next = (await this.host.call(
          { type: 'catalog_page', post, catalog, offset },
          false,
        )) as CatalogPage;
        if (location.hash !== route) return;
        entry = next.entries.find((e) => (e.source_name || e.name) === name);
      }
      if (!entry) throw Error('Link unavailable');
      const item = this.entry(entry);
      if (item.disabled) return;
      if (entry.kind === 'torrent' && !this.state?.transfers.some((t) => t.id === entry!.infohash))
        item.action?.();
      else if (item.href) location.hash = item.href;
      else item.action?.();
    } catch (e) {
      if (location.hash === route) this.showError(String(e));
    }
  }
}
