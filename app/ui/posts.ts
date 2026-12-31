import { initialPostRoute } from './initial-post.js';
import { publisher } from './publisher.js';
import { capabilities } from './services.js';
import { isPostReading } from './post-read.js';
import { SourcePreview, type PreviewTitle } from './source-preview.js';
import { navigateFromMagnet } from './magnet-url.js';
import { ReadingVersion, postRoot, torrentRoute } from './post-version.js';
import { torrentImages } from './images.js';
import type { MarkdownNode } from './markdown.js';
import {
  plainClick,
  postTitle,
  uniqueLink,
  resolvingPost,
  ReaderHistory,
  type Crumb,
  type ReaderEntry,
} from './reader.js';
import {
  ContentReader,
  ContentPage,
  PostHistory,
  entryTorrentLink,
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
const entryKey = (post: string, catalog: string, index: number) =>
  post + '/' + catalog + '/' + index;
type ReadReceipt = {
  command: Extract<Command, { type: 'mark_catalog_read' }>;
  sending: boolean;
  error: string;
};
const catalogVisit = () => ({
  lookups: new Map<string, symbol>(),
  reads: new Map<string, ReadReceipt>(),
  childConfirmed: false,
  pageError: '',
  error: '',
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
  private visit = catalogVisit();
  private busy = new Set<string>();
  private page: CatalogPage | null = null;
  private request = 0;
  private signature = '';
  // Post operations survive a newly discovered catalog on the same route.
  private route = { hash: '', error: '' };
  private initialRoute = '';
  private readPending = new Set<ReadReceipt>();
  private copyContext = '';
  private copyRequest = 0;
  private copying = false;
  private editButton = button('Edit', () => void this.edit(), 'outline');
  private editing?: { id: string; instance?: string };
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
      this.clearActionError();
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
    const fields = Object.keys(draft) as (keyof PostDraft)[];
    if (fields.some((key) => this.draft[key] !== draft[key])) {
      this.draft = draft;
      ++this.followRequest;
    }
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
    const current = () =>
      request === this.followRequest && $<HTMLDialogElement>('post-dialog').open;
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
      if (!current()) return;
      if (inspected.kind !== 'post') {
        $<HTMLInputElement>('post-magnet').setAttribute('aria-invalid', 'true');
        throw Error('Enter a BEP 46 post magnet');
      }
      const id = inspected.id;
      if (existing) {
        const route = await existing(inspected);
        if (!current()) return;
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
      if (!current()) return;
      this.host.followed();
      this.draft = emptyPostDraft();
      this.fillDraft(this.draft);
      $<HTMLDialogElement>('post-dialog').close();
      this.signature = '';
      navigateFromMagnet(`#/posts/${id}`, isPostReading());
    } catch (e) {
      if (!current()) return;
      $('follow-error').textContent = String(e);
      if (/BEP 46|InvalidMagnet|InvalidKey|magnet link|infohash/i.test(String(e)))
        $('post-magnet').setAttribute('aria-invalid', 'true');
    } finally {
      this.submitting = false;
      submit.disabled = !this.connected || !this.state?.ready;
    }
  }
  private clearActionError() {
    if (!this.route.error && !this.visit.error) return;
    this.route.error = this.visit.error = '';
    this.draw();
  }
  private actionError() {
    const messages = new Set([this.route.error, this.visit.error]);
    for (const { error } of this.visit.reads.values()) if (error) messages.add(error);
    return [...messages].filter(Boolean).join('\n');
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
      visit = this.route,
      instance = this.state?.publishing.posts.find((p) => p.id === this.postId)?.instance;
    const current = () =>
      this.current(visit) &&
      (instance === undefined ||
        this.state?.publishing.posts.find((p) => p.id === id)?.instance === instance);
    if (!id || this.editing) return;
    this.clearActionError();
    const editing = { id, instance };
    this.editing = editing;
    this.editButton.disabled = true;
    try {
      const result = await this.host.call({ type: 'prepare_post_edit', id, instance });
      if (current()) location.hash = `#/own/${result.id}`;
    } catch (error) {
      if (current()) {
        visit.error = String(error);
        this.draw();
      }
    } finally {
      if (this.editing === editing) {
        this.editing = undefined;
        this.editButton.disabled = !this.connected;
      }
    }
  }
  private async run(command: Command) {
    const visit = this.visit,
      owner = command.type === 'refresh_post' ? this.route : visit;
    try {
      await this.host.call(command);
      if (!this.current(visit) || command.type !== 'refresh_post') return;
      visit.reads.delete(this.catalogId);
      this.signature = '';
      this.render(this.state, this.connected);
    } catch (e) {
      if (this.current(owner)) {
        owner.error = String(e);
        this.draw();
      }
    }
  }
  private markRead(
    post: string,
    catalog: string,
    sequence: string | null,
    observed: string | null | undefined,
  ) {
    const previous = this.visit.reads.get(catalog);
    if (previous) {
      // The version can resolve after dispatch. Keep the same receipt for
      // retries and for explicit links to that revision.
      if (sequence !== null && previous.command.sequence === null)
        previous.command = { ...previous.command, sequence };
      return;
    }
    const through = sequence === null ? (observed ?? undefined) : undefined;
    if (sequence === null && through === undefined) return;
    const receipt = [...this.readPending].find(
      ({ command: c }) =>
        c.post === post &&
        c.catalog === catalog &&
        (sequence === null ? c.through === through : c.sequence === sequence),
    ) ?? {
      command: { type: 'mark_catalog_read' as const, post, catalog, sequence, through },
      sending: false,
      error: '',
    };
    this.visit.reads.set(catalog, receipt);
    this.readPending.add(receipt);
    this.flushRead();
  }
  private flushRead() {
    if (!this.connected || !this.state?.ready) return;
    for (const receipt of this.readPending) if (!receipt.sending) void this.sendReceipt(receipt);
  }
  private async sendReceipt(receipt: ReadReceipt) {
    const { command, error } = receipt;
    receipt.sending = true;
    try {
      await this.host.call(command);
      this.readPending.delete(receipt);
      receipt.error = '';
    } catch (e) {
      receipt.error = `Could not save reading state: ${e}`;
    } finally {
      receipt.sending = false;
      if (
        error !== receipt.error &&
        this.route.hash === location.hash &&
        this.visit.reads.get(command.catalog) === receipt
      )
        this.draw();
    }
  }
  openInitial(id: string) {
    if (!initialPostRoute(id)) return false;
    this.initialRoute = location.hash;
    return true;
  }
  private resetCatalog(id: string) {
    this.catalogId = id;
    this.visit = catalogVisit();
    this.request++;
    this.loading = false;
    this.signature = '';
    this.page = null;
    this.body = null;
    this.bodyLoaded = false;
  }
  private current(visit: typeof this.route | typeof this.visit) {
    return (this.route === visit || this.visit === visit) && this.route.hash === location.hash;
  }
  render(state: Snapshot | null, connected: boolean) {
    if (location.hash !== this.initialRoute) this.initialRoute = '';
    this.state = state;
    this.connected = connected;
    if (
      this.editing &&
      state?.publishing.posts.find((p) => p.id === this.editing?.id)?.instance !==
        this.editing.instance
    )
      this.editing = undefined;
    this.flushRead();
    const root = postRoot(),
      route = root.split('/'),
      nested = torrentRoute(),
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
    this.editButton.disabled = !connected || !!this.editing;
    const unavailable = !connected || !state?.ready;
    $<HTMLButtonElement>('post-submit').disabled = unavailable || this.submitting;
    $<HTMLButtonElement>('post-refresh').disabled = unavailable;
    this.localHistory.update('followed', active && !nested ? this.postId : null, state, connected);
    if (!active) {
      this.version.update(null, connected);
      this.content.leave();
      this.position.leave();
      if (this.route.hash) {
        this.route = { hash: '', error: '' };
        this.resetCatalog('');
      }
      $('post-help').hidden = true;
      return;
    }
    if (this.route.hash !== location.hash) {
      const previous = this.route.hash,
        departing = this.content.crumbs(),
        // A link can acquire the resolved sequence while its parent keeps
        // the original URL in browser history.
        descended =
          !!previous && (nested?.base === previous || nested?.base === this.version.href(previous));
      const priorTrail = descended ? (departing.length ? departing : this.trail) : [];
      this.route = { hash: location.hash, error: '' };
      this.resetCatalog('');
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
      if (this.catalogId) this.resetCatalog('');
      $('catalog-pages').hidden = true;
      this.reader.dates(null);
      this.version.update(null, connected);
      this.content.leave();
      this.reader.content('unavailable', null);
      this.reader.breadcrumbs([]);
      this.draw();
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
    if (target !== this.catalogId) this.resetCatalog(target);
    const headSequence = f.head_sequence ?? f.sequence;
    const selection = this.version.update(
      {
        post: f.id,
        catalog: target,
        through: f.sequence,
        sequence: route[4] || undefined,
      },
      connected,
      target === f.head ? headSequence : undefined,
    );
    const c = f.catalogs.find((c) => c.id === target);
    if (target && (c || /^\d+$/.test(route[4] || '')))
      this.markRead(f.id, target, selection, this.version.through);
    if (!this.trail.length) this.trail = [{ name, href: root }];
    else this.trail[0].name = name;
    const last = this.trail[this.trail.length - 1];
    if (this.trail.length > 1 && c?.name && !last.href.includes('/torrent/')) last.name = c.name;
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
    const latest = this.newerCatalog(target);
    $('post-new-version').hidden = !latest;
    $('post-version-status').textContent = latest?.ready
      ? 'New version available'
      : latest
        ? 'New version pending'
        : '';
    $<HTMLButtonElement>('post-open-latest').disabled = !connected || !latest?.ready;
    $('post-open-latest').onclick = () => {
      if (latest?.ready) this.go(latest.id, name, true, headSequence);
    };
    if (nested) {
      // The child can have become a published root since its parent opened.
      // Keep the child's own bound on Back and reload, even while loading.
      const nestedThrough = this.position.saved()?.nestedThrough ?? f.sequence ?? undefined;
      this.position.patch({ nestedThrough });
      $('post-history').hidden = true;
      $('catalog-pages').hidden = true;
      const catalog = f.catalogs.find((c) => c.id === nested.id);
      const markChild = () => {
        if (catalog && catalog.id !== target) this.markRead(f.id, catalog.id, null, nestedThrough);
      };
      // A link in the reader already identifies the child. Direct URLs must
      // wait for read_content to confirm the parent's reference.
      const entryKind = this.position.saved()?.entryKind;
      if (entryKind === 'catalog' || this.visit.childConfirmed) markChild();
      // Keep the immediate parent's original URL for Back. Earlier levels
      // must use the selection in the link, even while it is still loading.
      const crumbs = this.trail.filter((c) => !c.href.includes('/torrent/')),
        parents = this.trail.slice(crumbs.length),
        parts = location.hash.split('/');
      if (parents.length && crumbs.length)
        crumbs[crumbs.length - 1] = { ...crumbs[crumbs.length - 1], href: root };
      let depth = 0;
      for (let i = 4; i < parts.length - 1; i++) {
        const id = parts[i];
        if (parts[i - 1] !== 'torrent' || !/^[0-9a-f]{40}$/.test(id)) continue;
        const parent = parents[depth++],
          href = parts.slice(0, i + 1).join('/');
        crumbs.push({
          name: parent?.name || state?.transfers.find((t) => t.id === id)?.name || 'Catalog',
          href: parent && href === nested.base ? parent.href : href,
        });
      }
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
        actionError: () => this.actionError(),
        entryPending: (catalog, index) => this.entryPending(catalog, index),
        link: (href) => this.version.href(href),
        historyPost: f.id,
        entryDownload: f.catalogs.some((c) => c.id === nested.id)
          ? (e) =>
              this.downloadContent(e.infohash!, {
                type: 'download_entry',
                post: f.id,
                catalog: nested.id,
                index: e.index,
              })
          : undefined,
        shown: (data) => {
          // A history pointer can share a hash with an ordinary torrent row.
          if (entryKind !== 'torrent' && data.kind === 'catalog') {
            this.visit.childConfirmed = true;
            markChild();
          }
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
      this.visit.pageError = '';
      if (page.catalog.ready && this.bodyLoaded) {
        this.position.restore();
      }
    } catch (e) {
      if (current()) this.visit.pageError = String(e);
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
  // A local redraw must not request a new page or submit reading receipts.
  private draw() {
    const f = this.post();
    if (!f) {
      this.reader.header.update({
        title: this.state?.ready ? 'Post unavailable' : resolvingPost,
        error: this.actionError(),
        resolving: !this.state?.ready,
        connected: this.connected,
        noTorrent: true,
      });
      return;
    }
    if (torrentRoute()) return this.content.draw();
    const page = this.page,
      c = f.catalogs.find((c) => c.id === this.catalogId),
      t = this.state?.transfers.find((t) => t.id === this.catalogId);
    const latest = this.newerCatalog(this.catalogId);
    const name = postTitle(f);
    const title = this.trail.length > 1 ? c?.name || name : name;
    const status = this.catalogId
      ? c?.state || page?.catalog.state || 'Waiting for metadata'
      : resolvingPost;
    const age =
      f.last_checked_ms == null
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
        !f.error &&
        !this.state?.post_error &&
        !this.visit.pageError,
      otherApproval: this.otherApproval(latest?.id),
      connected: this.connected,
      total: c?.total,
      error: [
        f.error || this.state?.post_error || c?.error || latest?.error,
        this.visit.pageError,
        this.actionError(),
      ]
        .filter(Boolean)
        .join('\n'),
      source: name,
      info: `${{ current_catalog: 'Follow new', mirror_catalogs: 'Mirror old', latest_recursive_mirror: 'Latest recursive mirror', mirror_all: 'Full recursive mirror' }[f.mode]} · ${age} · ${this.version.text}`,
      action: (cmd) => this.host.call(cmd),
      remove: () => this.host.remove(this.catalogId),
      download:
        !t && this.catalogId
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
    const entries = page?.entries.map((e) => this.entry(page, e, 'row')) || [];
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
  private entryPending(catalog: string, index: number) {
    return this.busy.has(entryKey(this.postId, catalog, index));
  }
  private entry(page: CatalogPage, e: PostEntry, origin: 'row' | 'link'): ReaderEntry {
    const disabled =
      !this.connected || !this.page?.catalog.ready || this.entryPending(this.catalogId, e.index);
    const action = (run: () => Promise<void>) => () => {
      // A link already cleared the previous alert when the lookup started.
      if (origin === 'row') this.clearActionError();
      void run();
    };
    const registered = !!e.infohash && !!this.state?.transfers.some((t) => t.id === e.infohash);
    const item: ReaderEntry = {
      key: String(e.index),
      name: e.name,
      kind: e.kind,
      size: e.total ?? (e.kind === 'file' ? e.length : null),
      error: e.error,
      disabled,
    };
    if ((e.kind === 'catalog' || e.kind === 'torrent') && e.infohash) {
      item.libraryTarget = { kind: 'torrent', id: e.infohash };
      const base = location.hash.split('/')[3]
        ? location.hash
        : `#/posts/${this.postId}/${this.catalogId}`;
      item.href = this.version.href(entryTorrentLink(e, page, base));
      item.disabled = false;
      item.prepare = () => {
        this.position.follow(item.href!, e.kind);
        this.pendingTrail = [...this.trail];
      };
      item.label = registered ? undefined : 'Download';
      item.actionDisabled = disabled;
      item.action = action(() => this.download(e));
    } else if (e.post_magnet) {
      item.href = '#/open?magnet=' + encodeURIComponent(e.post_magnet);
    } else if (e.kind === 'file') {
      item.label = capabilities()?.file_action === 'download' ? 'Download file' : 'Show in Folder';
      item.action = action(() =>
        this.run({ type: 'reveal_entry', catalog: this.catalogId, index: e.index }),
      );
    }
    return item;
  }
  private async downloadContent(id: string, c: Command) {
    const send = () => (this.host.download ? this.host.download(id, c) : this.host.call(c));
    if (c.type !== 'download_entry') return send();
    // A row, a Markdown link and a nested header can submit the same entry.
    // The request survives navigation, its error belongs to the original visit.
    const key = entryKey(c.post, c.catalog, c.index);
    if (this.busy.has(key) || this.state?.transfers.some((t) => t.id === id)) return;
    this.busy.add(key);
    try {
      this.draw();
      return await send();
    } finally {
      this.busy.delete(key);
      if (this.postId === c.post && this.route.hash === location.hash) this.draw();
    }
  }
  private async download(e: PostEntry) {
    const visit = this.visit;
    try {
      await this.downloadContent(e.infohash!, {
        type: 'download_entry',
        post: this.postId,
        catalog: this.catalogId,
        index: e.index,
      });
    } catch (error) {
      if (this.current(visit)) {
        visit.error = String(error);
        this.draw();
      }
    }
  }
  private async relative(target: string) {
    const visit = this.visit,
      post = this.postId,
      catalog = this.catalogId,
      state = this.state;
    const lookup = Symbol();
    visit.lookups.set(target, lookup);
    const current = () => this.current(visit) && visit.lookups.get(target) === lookup;
    this.clearActionError();
    try {
      const name = decodeURIComponent(target).replace(/^\.\//, '');
      if (!name || name.startsWith('/') || name.split('/').includes('..'))
        throw Error('Link unavailable');
      const page = this.page;
      if (!page) return;
      // Followed catalog entries depend on the subscription's source.
      // Check every page of that same visit before acting on the match.
      let entry: PostEntry | undefined;
      for (let offset = 0; offset < page.total; offset += 100) {
        const next =
          offset === page.offset
            ? page
            : ((await this.host.call(
                { type: 'catalog_page', post, catalog, offset },
                false,
              )) as CatalogPage);
        if (!current()) return;
        if (
          !this.page?.catalog.ready ||
          this.post()?.catalogs.find((c) => c.id === catalog)?.ready === false ||
          next.catalog.id !== catalog ||
          !next.catalog.ready ||
          next.offset !== offset ||
          next.total !== page.total ||
          next.entries.length !== Math.min(100, page.total - offset)
        )
          throw Error('Link unavailable');
        entry = uniqueLink(next.entries, (e) => (e.source_name || e.name) === name, entry);
      }
      if (!entry) throw Error('Link unavailable');
      const item = this.entry(page, entry, 'link');
      if (item.disabled) return;
      if (entry.kind === 'torrent' && !state?.transfers.some((t) => t.id === entry!.infohash)) {
        if (!item.actionDisabled) item.action?.();
      } else if (item.href) {
        item.prepare?.();
        location.hash = item.href;
      } else item.action?.();
    } catch (e) {
      if (current()) {
        visit.error = String(e);
        this.draw();
      }
    } finally {
      if (visit.lookups.get(target) === lookup) visit.lookups.delete(target);
    }
  }
}
