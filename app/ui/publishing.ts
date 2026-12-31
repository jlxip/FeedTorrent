import { publisher } from './publisher.js';
import { routeParts, routeQuery, withQuery, torrentLink, torrentRoute } from './post-version.js';
import { execute, download, type PublishingCommand } from './services.js';
import { settingsButton } from './reader-settings.js';
import { ownImages } from './images.js';
import {
  addPage,
  moveEntryUp,
  removeEntry,
  type Draft,
  type Page,
  type TorrentEntry,
} from './draft.js';
import { action, bindAction } from './actions.js';
import { fileMenu, importFiles, importing } from './file-imports.js';
import { ContentReader, ContentPage, PostHistory, type ContentHost } from './content.js';
import type { MarkdownNode } from './markdown.js';
import { ReaderHistory, type ReaderEntry } from './reader.js';
import type { Snapshot } from './types.js';
export interface OwnPost {
  id: string;
  instance?: string;
  title: string;
  magnet: string;
  revision: number;
  published_revision: number;
  sequence: string | null;
  profile_conflict?: boolean;
  published_sequence: string | null;
  verification?: 'pending' | 'conflict';
  pending_sequence: string | null;
  state: string;
  error: string;
  active: boolean;
  operation: number | null;
  pending_revision: number | null;
  phase: string;
  next_retry_at: number | null;
  synchronization?: {
    sequence: string;
    conflict: boolean;
    downloading: boolean;
    waiting: boolean;
    error: string;
  };
  restoration?: { phase: string; error: string; retry_at: number; verified: number; total: number };
  availability?: { announced: boolean; local_seed: boolean; replicas: number | null };
}
export interface PublishingState {
  has_key: boolean;
  public_key: string;
  profile_magnet?: string | null;
  posts: OwnPost[];
  cleanup_warnings?: Record<string, string>;
  error: string;
}
type SynchronizationTarget = { id: string; instance?: string; revision: number; sequence: string };
interface Session {
  instance?: string;
  importing?: boolean;
  draft: Draft;
  pageIds: Set<number>;
  revision: number;
  edits: number;
  saved: number;
  queue: Promise<void>;
  timer: ReturnType<typeof setTimeout> | null;
  error: string;
}
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
function element(tag: string, text: string, cls = '') {
  const n = document.createElement(tag);
  n.textContent = text;
  n.className = cls;
  return n;
}
function button(label: string, fn: () => void, variant = 'default') {
  const n = element('button', label, 'btn') as HTMLButtonElement;
  n.dataset.variant = variant;
  n.type = 'button';
  n.onclick = fn;
  return n;
}
async function api(command: PublishingCommand) {
  return execute({ kind: 'publishing', command });
}
// Saving a draft replaces its entry objects even when the attachment
// itself is unchanged. Unsaved byte arrays have no persistent digest yet.
function attachmentKey(entry: TorrentEntry) {
  return entry.kind === 'stored_torrent' ? entry.data.sha256 : entry.data;
}

class DraftVisit {
  readonly hash = location.hash;
  bodyRequest?: { body: string };
  readonly downloads = new Map<ReturnType<typeof attachmentKey>, symbol>();
  downloadError?: { key: ReturnType<typeof attachmentKey>; id: string; message: string };

  retain(entries: Page['entries']) {
    // A replacement ends a pending inspection, even if a later revision
    // restores the original attachment before that inspection returns.
    const present = (key: ReturnType<typeof attachmentKey>) =>
      entries.some(
        (e) => (e.kind === 'torrent' || e.kind === 'stored_torrent') && attachmentKey(e) === key,
      );
    for (const key of this.downloads.keys()) {
      if (!present(key)) this.downloads.delete(key);
    }
    if (this.downloadError && !present(this.downloadError.key)) this.downloadError = undefined;
  }
}

export class PublishingUI {
  private state: Snapshot | null = null;
  private connected = false;
  private sessions = new Map<string, Session>();
  private unsavedText = new Map<string, string>();
  private removing = new Map<string, { instance?: string }>();
  private opened?: { id: string; instance?: string };
  private publicationRequests = new Set<string>();
  private id = '';
  private current = 0;
  private trail: number[] = [];
  private reading = false;
  private pendingEdit: { route: string } | null = null;
  private loading?: { id: string; instance?: string; ready: Promise<void> };
  private loadError = '';
  private ownIdentity = $('own-heading').parentElement!;
  private ownHeadingRow = this.ownIdentity.parentElement!;
  private reader = new ContentReader($('own-preview'), 'own-reader');
  private content: ContentPage;
  private localHistory: PostHistory;
  private position = new ReaderHistory($('own-preview'), 'ownReader', $('own-heading'));
  // Returning to the same URL starts a new visit for outstanding row actions.
  private readRoute?: DraftVisit;
  private torrentIds = new WeakMap<TorrentEntry['data'], string>();
  private metadataKey = '';
  private publishOrigin: {
    id: string;
    instance?: string;
    page: number;
    route: string;
    revision: number;
  } | null = null;
  private publishedDates = new Map<
    string,
    {
      dates: Record<string, { created_at: number | null; updated_at: number } | null>;
      revision: number;
      differs: boolean;
    }
  >();
  private bodyCache = new Map<string, MarkdownNode>();
  private backupBusy = false;
  constructor(
    private link: (uri: string) => void,
    private addTorrent: (
      data: number[],
      id: string,
      post: string,
      instance?: string,
    ) => Promise<void>,
    private transfer: (id: string) => void,
    private host: ContentHost,
    private flushDrafts: () => Promise<void>,
  ) {
    $('own-info').after(settingsButton('own'));
    this.content = new ContentPage(this.reader, host);
    this.localHistory = new PostHistory((c, refresh) => this.host.call(c, refresh));
    this.localHistory.root.id = 'own-local-history';
    this.reader.toolbar.prepend(this.localHistory.root);
    $('own-title').oninput = () => {
      const p = this.page();
      if (p) {
        p.title = $<HTMLInputElement>('own-title').value;
        if (p.id === this.session()?.draft.root)
          $('own-heading').textContent = p.title || 'Own post';
        const current = $('own-breadcrumb').querySelector('[aria-current="page"]');
        if (current) current.textContent = p.title;
        this.changed();
      }
    };
    $('own-body').oninput = () => {
      const p = this.page();
      if (p) {
        p.body = $<HTMLTextAreaElement>('own-body').value;
        this.changed();
      }
    };
    $('own-new-page').onclick = () => {
      const s = this.session(),
        p = this.page();
      if (!s || !p) return;
      const id = addPage(s.draft, p, s.pageIds);
      s.pageIds.add(id);
      this.changed();
      this.openPage(id);
      $('own-title').focus();
      $<HTMLInputElement>('own-title').select();
    };
    fileMenu(
      $('own-add-files'),
      () => this.page(),
      (files) => void this.importFiles(files),
    );
    $('own-toggle').onclick = async () => {
      if (!this.reading) {
        location.hash = this.readHref(this.current);
        return;
      }
      const id = this.id,
        edit = { route: location.hash };
      this.pendingEdit = edit;
      this.render(this.state, this.connected);
      try {
        await this.host.call({ type: 'prepare_post_edit', id, instance: this.session()?.instance });
        if (this.pendingEdit === edit && this.id === id && location.hash === edit.route)
          location.hash = `#/own/${id}`;
      } catch (error) {
        if (this.pendingEdit !== edit) return;
        this.pendingEdit = null;
        this.render(this.state, this.connected);
        this.error(error);
      }
    };
    $('own-copy').onclick = async () => {
      try {
        await navigator.clipboard.writeText(this.post()?.magnet || '');
        $('own-status').textContent = 'Post magnet copied';
      } catch (e) {
        this.error(e);
      }
    };
    $('own-sync-action').onclick = () => void this.openSynchronization();
    $('own-discard-form').onsubmit = (event) => {
      event.preventDefault();
      const confirmation = this.discardConfirmation;
      if (confirmation) void this.synchronize(confirmation, true);
    };
    $('own-discard-dialog').addEventListener('close', () => {
      this.discardConfirmation = null;
    });
    bindAction(
      $('own-retry'),
      () => this.publicationTarget(),
      () => void this.publicationAction('retry_publication'),
    );
    bindAction(
      $('own-publish'),
      () => this.intent(),
      () => void this.submit(),
    );
    /* The confirmation keeps its explicit text and password handling below. */
    const publishDialog = $<HTMLDialogElement>('own-publish-dialog');
    const submit = $<HTMLButtonElement>('own-publish-submit');
    this.openPublish = async () => {
      const session = this.session();
      if (!session) return;
      const origin = {
        id: this.id,
        instance: session.instance,
        page: this.current,
        route: location.hash,
        revision: session.revision,
      };
      this.publishOrigin = origin;
      const current = () =>
        this.publishOrigin === origin &&
        location.hash === origin.route &&
        this.id === origin.id &&
        this.current === origin.page &&
        this.session() === session &&
        !!this.post();
      try {
        await this.flush(origin.id);
        if (!current()) return;
        origin.revision = session.revision;
        this.clearSecrets(publishDialog.id);
        submit.disabled = false;
        $('own-publish-error').textContent = '';
        $('own-publish-password').removeAttribute('aria-invalid');
        publishDialog.showModal();
        $('own-publish-password').focus();
      } catch (e) {
        if (current()) this.error(e);
      }
    };
    $('own-publish-form').onsubmit = async (e) => {
      e.preventDefault();
      const origin = this.publishOrigin;
      if (!origin || !publishDialog.open || submit.disabled) return;
      const active = () => this.publishOrigin === origin && publishDialog.open;
      submit.disabled = true;
      try {
        await this.flush(origin.id);
        if (!active() || location.hash !== origin.route) return;
        const previous = this.post();
        if (this.sessions.get(origin.id)?.revision !== origin.revision) {
          this.closePublish();
          return;
        }
        const { revision } = origin;
        const result = await api({
          action: 'publish',
          id: origin.id,
          instance: origin.instance,
          revision,
          password: $<HTMLInputElement>('own-publish-password').value,
        });
        const post = this.state?.publishing.posts.find((p) => p.id === origin.id);
        // Do not overwrite a newer SSE snapshot received before this response.
        if (post && post === previous) {
          post.operation = result.operation;
          post.pending_sequence = null;
          post.pending_revision = revision;
          post.phase = 'Queued';
          post.state = 'Queued';
          post.error = '';
          this.render(this.state, this.connected);
        }
        if (!active()) return;
        const show =
          this.id === origin.id &&
          this.current === origin.page &&
          location.hash === origin.route &&
          post;
        this.closePublish();
        if (show) location.hash = `#/own/${origin.id}/read/${origin.page}`;
      } catch (e) {
        if (active()) $('own-publish-error').textContent = String(e);
      } finally {
        if (!this.publishOrigin || this.publishOrigin === origin) {
          submit.disabled = false;
          this.clearSecrets(publishDialog.id);
        }
      }
    };
    $('publishing-keys-open').onclick = () => {
      for (const input of $('publishing-keys-dialog').querySelectorAll('[aria-invalid]'))
        input.removeAttribute('aria-invalid');
      $<HTMLDialogElement>('publishing-keys-dialog').showModal();
    };
    $('own-export-keys').onclick = () => this.export(false);
    $('own-export-full').onclick = () => this.export(true);
    $('own-import-form').onsubmit = async (e) => {
      e.preventDefault();
      if (this.backupBusy) return;
      this.backupBusy = true;
      this.backupControls();
      $('own-keys-status').textContent = 'Restoring backup…';
      try {
        const file = $<HTMLInputElement>('own-import-file').files?.[0];
        if (!file) throw Error('Select a backup');
        const password = $<HTMLInputElement>('own-import-password').value;
        await this.flushDrafts();
        await execute({ kind: 'backup_import', file, password });
        $('own-keys-status').textContent =
          'Backup restored. Publishing remains disabled until you choose Publish.';
        $<HTMLFormElement>('own-import-form').reset();
      } catch (e) {
        $('own-import-error').textContent = String(e);
        $('own-keys-status').textContent = '';
      } finally {
        this.backupBusy = false;
        this.backupControls();
        this.clearSecrets('publishing-keys-dialog');
      }
    };
    let changingPassword = false;
    $('own-password-form').onsubmit = async (e) => {
      e.preventDefault();
      if (changingPassword) return;
      changingPassword = true;
      const submit = $('own-password-form').querySelector<HTMLButtonElement>('button')!;
      submit.disabled = true;
      $('own-password-error').textContent = '';
      $('own-keys-status').textContent = '';
      for (const input of $('own-password-form').querySelectorAll('[aria-invalid]'))
        input.removeAttribute('aria-invalid');
      try {
        await api({
          action: 'change_password',
          old: $<HTMLInputElement>('own-old-password').value,
          password: $<HTMLInputElement>('own-new-password').value,
          confirmation: $<HTMLInputElement>('own-confirm-password').value,
        });
        $('own-keys-status').textContent = 'Password changed';
        $<HTMLFormElement>('own-password-form').reset();
      } catch (e) {
        $('own-password-error').textContent = String(e);
        if (
          /confirm|match/i.test(String(e)) &&
          $<HTMLInputElement>('own-new-password').value !==
            $<HTMLInputElement>('own-confirm-password').value
        )
          $('own-confirm-password').setAttribute('aria-invalid', 'true');
      } finally {
        this.clearSecrets('publishing-keys-dialog');
        changingPassword = false;
        submit.disabled = false;
      }
    };
    // The close event can arrive while a new confirmation is opening.
    // The dialog's open flag changes synchronously, including on dismissal.
    publishDialog.addEventListener('close', () => {
      if (!publishDialog.open) this.clearSecrets(publishDialog.id);
    });
    $('publishing-keys-dialog').addEventListener('close', () =>
      this.clearSecrets('publishing-keys-dialog'),
    );
    window.addEventListener('hashchange', () => {
      $<HTMLDialogElement>('own-discard-dialog').close();
      if (this.publishOrigin && location.hash !== this.publishOrigin.route) this.closePublish();
      this.render(this.state, this.connected);
    });
  }
  private discardConfirmation: SynchronizationTarget | null = null;

  private async openSynchronization() {
    const id = this.id,
      session = this.session();
    if (!session) return;
    try {
      await this.flush(id);
      const sync = this.post()?.synchronization;
      if (id !== this.id || this.session() !== session || !sync) return;
      const target = {
        id,
        instance: session.instance,
        revision: session.revision,
        sequence: sync.sequence,
      };
      if (sync.conflict) {
        this.discardConfirmation = target;
        $('own-discard-message').textContent =
          `Load version ${sync.sequence} and discard your unpublished local changes?`;
        $('own-discard-error').textContent = '';
        $<HTMLDialogElement>('own-discard-dialog').showModal();
      } else {
        await this.synchronize(target, false);
      }
    } catch (error) {
      this.error(error);
    }
  }

  private async synchronize(target: SynchronizationTarget, discard: boolean) {
    const button = $<HTMLButtonElement>(discard ? 'own-discard-submit' : 'own-sync-action');
    button.disabled = true;
    try {
      const session = this.session();
      if (
        this.id !== target.id ||
        session?.revision !== target.revision ||
        session.instance !== target.instance ||
        session.edits !== session.saved ||
        this.post()?.synchronization?.sequence !== target.sequence
      )
        throw Error('Post changed; review the update again');
      await api({ action: 'synchronize_post', ...target, discard });
      if (discard && this.discardConfirmation === target)
        $<HTMLDialogElement>('own-discard-dialog').close();
    } catch (error) {
      if (discard && this.discardConfirmation === target)
        $('own-discard-error').textContent = String(error);
      else if (this.id === target.id && this.session()?.instance === target.instance)
        this.error(error);
    } finally {
      button.disabled = false;
    }
  }

  private showSynchronization(post: OwnPost, session?: Session) {
    const sync = post.synchronization;
    const pending = !!session && session.edits !== session.saved;
    const conflict = !!sync && (sync.conflict || pending);
    const confirmation = this.discardConfirmation;
    if (
      confirmation &&
      (confirmation.id !== post.id ||
        confirmation.instance !== post.instance ||
        confirmation.sequence !== sync?.sequence ||
        confirmation.revision !== post.revision)
    )
      $<HTMLDialogElement>('own-discard-dialog').close();
    $('own-sync').hidden =
      !sync || (!conflict && !sync.waiting && !sync.downloading && !sync.error);
    $('own-sync-title').textContent = conflict
      ? 'Synchronization conflict'
      : sync?.downloading
        ? 'Downloading update'
        : 'Update available';
    $('own-sync-message').textContent = conflict
      ? `Version ${sync!.sequence} is available, but you have unpublished local changes.` +
        (sync!.error ? ` ${sync!.error}` : '')
      : sync?.error ||
        (sync?.waiting ? `Download version ${sync.sequence} to update this post.` : '');
    const action = $<HTMLButtonElement>('own-sync-action');
    action.textContent = conflict ? 'Discard local changes' : 'Download update';
    action.hidden = !conflict && !sync?.waiting && !sync?.error;
    action.disabled =
      !session || pending || !this.connected || (!!sync?.downloading && !sync.error);
  }

  private closePublish() {
    this.publishOrigin = null;
    $<HTMLDialogElement>('own-publish-dialog').close();
  }
  private dropSession(id: string) {
    this.sessions.delete(id);
    if (this.publishOrigin?.id === id) this.closePublish();
  }
  private showUnsavedText(id: string) {
    const details = $<HTMLDetailsElement>('own-unsaved');
    const text = details.querySelector('textarea')!;
    const content = this.unsavedText.get(id) ?? '';
    if (text.value !== content) {
      details.open = false;
      text.value = content;
    }
    details.hidden = !content;
  }
  private forget(id: string) {
    const session = this.sessions.get(id);
    if (session?.timer) clearTimeout(session.timer);
    if (session && session.edits !== session.saved && !this.removing.has(id)) {
      // A different tab removed this post. Keep text for manual recovery
      // in this tab only, never as an editable draft of a later restore.
      const pages = session.draft.pages.map((p) => p.title + '\n' + p.body);
      this.unsavedText.set(id, [this.unsavedText.get(id), ...pages].filter(Boolean).join('\n\n'));
    }
    this.removing.delete(id);
    if (this.opened?.id === id) this.opened = undefined;
    this.dropSession(id);
    this.publishedDates.delete(id);
    if (this.loading?.id === id) this.loading = undefined;
    if (this.id === id) {
      this.loadError = '';
      this.current = 0;
      this.trail = [];
      this.readRoute = undefined;
      this.pendingEdit = null;
      this.metadataKey = '';
      this.content.leave();
      this.reader.header.reset();
      this.reader.content('removed', null);
      this.reader.entries([], false);
      if (this.discardConfirmation?.id === id) $<HTMLDialogElement>('own-discard-dialog').close();
    }
  }
  async removePost(id: string, remove: () => Promise<unknown>) {
    if (!this.connected || !this.state?.ready) throw Error('Server disconnected');
    if (this.removing.has(id)) throw Error('Post removal already running');
    const removal = { instance: this.post()?.instance };
    this.removing.set(id, removal);
    const session = this.sessions.get(id);
    if (session?.timer) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    if (this.id === id) $('own-view').inert = true;
    let removed = false;
    try {
      // Finish a request already sent; queued saves observe the removal guard.
      await session?.queue.catch(() => {});
      if (!this.connected) throw Error('Server disconnected');
      await remove();
      removed = true;
      if (this.sessions.get(id) === session) this.forget(id);
    } finally {
      if (this.removing.get(id) === removal) this.removing.delete(id);
      if (this.id === id && !this.removing.has(id)) $('own-view').inert = false;
      if (!removed) {
        if (
          this.connected &&
          session &&
          this.sessions.get(id) === session &&
          session.edits !== session.saved
        )
          void this.flush(id).catch(() => {});
      }
    }
  }
  private clearSecrets(id: string) {
    for (const input of $(id).querySelectorAll<HTMLInputElement>('input[type=password]'))
      input.value = '';
  }
  private post() {
    return this.state?.publishing.posts.find((f) => f.id === this.id);
  }
  private session() {
    return this.sessions.get(this.id);
  }
  private importTask() {
    const session = this.session();
    return session && importing({ kind: 'own', id: this.id, instance: session.instance });
  }
  private page() {
    return this.session()?.draft.pages.find((p) => p.id === this.current);
  }
  private error(e: unknown) {
    $('own-error').firstElementChild!.textContent = String(e);
    $('own-error').hidden = false;
  }
  private changed() {
    const s = this.session();
    if (!s || this.removing.has(this.id)) return;
    s.edits++;
    s.error = '';
    this.indicator();
    $('own-draft-status').textContent = 'Saving…';
    if (s.timer) clearTimeout(s.timer);
    const id = this.id;
    s.timer = setTimeout(() => void this.flush(id).catch(() => {}), 400);
  }
  async flushPending() {
    for (const id of this.sessions.keys()) {
      await this.flush(id);
      const s = this.sessions.get(id);
      if (s && s.saved !== s.edits) throw Error(s.error || 'Save the post draft before updating.');
    }
  }
  private async flush(id = this.id) {
    const s = this.sessions.get(id);
    if (!s) return;
    if (s.timer) {
      clearTimeout(s.timer);
      s.timer = null;
    }
    s.queue = s.queue
      .catch(() => {})
      .then(async () => {
        if (s.saved === s.edits || this.removing.has(id) || this.sessions.get(id) !== s) return;
        const edits = s.edits,
          draft = structuredClone(s.draft);
        try {
          const value = await api({
            action: 'save_draft',
            id,
            instance: s.instance,
            revision: s.revision,
            draft,
          });
          if (this.sessions.get(id) !== s) return;
          s.revision = value.revision;
          s.saved = edits;
          s.error = '';
          if (this.id === id && this.reading) this.drawReading();
          if (this.id === id && !this.removing.has(id))
            $('own-draft-status').textContent = s.saved === s.edits ? 'Draft saved' : 'Saving…';
        } catch (e) {
          if (this.sessions.get(id) !== s) return;
          s.error = String(e);
          if (this.id === id && !this.removing.has(id)) {
            this.error(e);
            $('own-draft-status').textContent = 'Not saved';
          }
          throw e;
        }
      });
    await s.queue;
  }
  private openPage(page: number) {
    if (this.reading) {
      location.hash = this.readHref(page);
      return;
    }
    this.current = page;
    this.trail.push(page);
    this.draw();
  }
  private drawEntries() {
    const s = this.session(),
      p = this.page();
    if (!s || !p) return;
    const container = $('own-entries');
    container.replaceChildren();
    p.entries.forEach((e, i) => {
      const row = element('div', '', 'own-entry'),
        name =
          e.kind === 'page'
            ? s.draft.pages.find((p) => p.id === e.page)?.title || 'Unavailable page'
            : e.name;
      const label =
        e.kind === 'page'
          ? button(name, () => this.openPage(e.page), 'link')
          : this.reading && (e.kind === 'torrent' || e.kind === 'stored_torrent')
            ? button(name, () => void this.downloadOwn(e, 'page'), 'link')
            : element('span', name);
      label.classList.add('own-entry-name');
      row.append(
        label,
        element(
          'span',
          e.kind === 'page' ? 'Page' : e.kind === 'files' ? `${e.files.length} files` : 'Torrent',
          'muted',
        ),
      );
      if (e.kind === 'files') {
        row.classList.add('files-entry');
        const select = document.createElement('select');
        select.className = 'select';
        select.setAttribute('aria-label', `Include ${name}`);
        select.add(new Option('Include files', 'include'));
        select.add(new Option('Link as torrent', 'link'));
        select.value = e.linked ? 'link' : 'include';
        select.onchange = () => {
          e.linked = select.value === 'link';
          this.changed();
        };
        row.append(select);
        const details = element('details', ''),
          summary = element('summary', 'Files');
        details.append(summary);
        for (const f of e.files)
          details.append(element('div', f.path.join('/') + ' · ' + f.length + ' B', 'muted'));
        row.append(details);
      }
      const up = button(
        '↑',
        () => {
          if (!moveEntryUp(p, i)) return;
          this.changed();
          this.drawEntries();
        },
        'link',
      );
      up.dataset.variant = 'ghost';
      up.dataset.size = 'icon-sm';
      up.toggleAttribute('data-first-entry', i === 0);
      up.setAttribute('aria-label', `Move ${name} up`);
      const remove = button(
        '×',
        () => {
          removeEntry(s.draft, p, i);
          this.changed();
          this.drawEntries();
        },
        'link',
      );
      remove.dataset.variant = 'destructive';
      remove.dataset.size = 'icon-sm';
      remove.setAttribute('aria-label', `Remove ${name}`);
      if (!this.reading) row.append(up, remove);
      container.append(row);
    });
    if (!p.entries.length) {
      const empty = element('div', '', 'empty'),
        header = element('header', '');
      header.append(element('h3', 'No items'));
      empty.append(header);
      container.append(empty);
    }
    this.updateEditorControls();
  }
  private updateEditorControls() {
    const post = this.post();
    const disabled =
      !this.connected ||
      !this.session() ||
      !post ||
      (!post.synchronization && !!post.restoration) ||
      !!this.session()?.importing;
    for (const input of document.querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement | HTMLSelectElement
    >(
      '#own-editor input, #own-editor textarea, #own-add-files, #own-new-page, #own-entries button, #own-entries select',
    ))
      input.disabled = disabled || input.hasAttribute('data-first-entry');
  }
  private draw() {
    const s = this.session(),
      p = this.page(),
      editing = !!s && !this.reading,
      reading = !!s && this.reading;
    this.localHistory.update(
      'own',
      reading && !torrentRoute() ? this.id : null,
      this.state,
      this.connected,
    );
    $('own-post-help').textContent = [this.id, this.post()?.magnet].filter(Boolean).join('\n');
    $('own-editor').hidden = !editing;
    $('own-preview').hidden = !reading;
    $('own-contents-heading').hidden = !editing;
    $('own-entries').hidden = !editing;
    $('own-editor-actions').hidden = !editing;
    $('own-breadcrumb').hidden = !editing || this.trail.length < 2;
    action($('own-toggle'), reading ? 'pencil' : 'book-open', reading ? 'Edit' : 'Public view');
    // During a load the previous post is hidden, but a running job can still be cancelled.
    const actions = editing ? $('own-editor-actions').lastElementChild! : $('own-top-actions');
    const before = editing ? null : $('own-toggle');
    for (const id of ['own-retry', 'own-publish']) {
      const control = $(id);
      if (control.parentElement !== actions) actions.insertBefore(control, before);
    }
    $('own-add-files').closest<HTMLElement>('.file-menu')!.hidden = !editing;
    $('own-new-page').hidden = !editing;
    const header = this.reader.header,
      topActions = $('own-top-actions');
    this.reader.actions.hidden = !reading;
    const target = reading ? header.identity : this.ownHeadingRow;
    if (this.ownIdentity.parentElement !== target) {
      const focused =
        document.activeElement instanceof HTMLElement &&
        (this.ownIdentity.contains(document.activeElement) ||
          topActions.contains(document.activeElement) ||
          document.activeElement === $('own-copy'))
          ? document.activeElement
          : null;
      if (reading) {
        header.adopt(this.ownIdentity);
        this.reader.toolbar.prepend($('own-copy'));
        this.reader.actions.append(topActions);
      } else {
        header.restoreIdentity();
        this.ownHeadingRow.prepend(this.ownIdentity);
        topActions.prepend($('own-copy'));
        this.ownHeadingRow.append(topActions);
      }
      this.ownHeadingRow.hidden = reading;
      focused?.focus({ preventScroll: true });
    }
    if (reading) {
      this.drawReading();
      return;
    }
    this.content.leave();
    if (!s || !p) return;
    $<HTMLInputElement>('own-title').value = p.title;
    $<HTMLTextAreaElement>('own-body').value = p.body;
    const crumbs = $('own-breadcrumb');
    crumbs.replaceChildren();
    const list = element('ol', '');
    crumbs.append(list);
    this.trail.forEach((id, i) => {
      if (i) {
        const separator = element('li', '/');
        separator.setAttribute('aria-hidden', 'true');
        list.append(separator);
      }
      const item = element('li', ''),
        title = s.draft.pages.find((p) => p.id === id)?.title || 'Page';
      if (i === this.trail.length - 1) {
        const current = element('span', title);
        current.setAttribute('aria-current', 'page');
        item.append(current);
      } else {
        const link = button(
          title,
          () => {
            this.trail = this.trail.slice(0, i + 1);
            this.current = id;
            this.draw();
          },
          'link',
        );
        link.dataset.size = 'sm';
        item.append(link);
      }
      list.append(item);
    });
    this.drawEntries();
  }
  private readHref(page: number) {
    return `#/own/${this.id}/read/${page}`;
  }
  private readPage() {
    const value = location.hash.split('/')[4],
      id =
        value === undefined
          ? this.session()?.draft.root
          : value && /^\d+$/.test(value)
            ? Number(value)
            : NaN;
    this.current =
      Number.isSafeInteger(id) && this.session()?.draft.pages.some((p) => p.id === id) ? id! : 0;
    if (value === undefined && this.current) {
      history.replaceState(history.state, '', this.readHref(this.current));
      this.readRoute = new DraftVisit();
      this.position.enter();
    }
  }
  private rememberIds(id: string, value: any) {
    const s = this.sessions.get(id);
    if (!s) return;
    // A deleted page still has a previous version and a creation date in the published post.
    const dates = value.published_dates || {};
    for (const page of Object.keys(dates)) s.pageIds.add(Number(page));
    for (const page of value.reserved_page_ids ?? []) s.pageIds.add(page);
    this.publishedDates.set(id, {
      dates,
      revision: value.revision,
      differs: !!value.draft_differs,
    });
    this.rememberTorrents(s.draft, value);
  }
  private rememberTorrents(draft: Draft, value: any) {
    for (const meta of value.torrent_ids || []) {
      const local = draft.pages.find((p) => p.id === meta.page)?.entries[meta.index];
      const remote = value.draft.pages.find((p: Page) => p.id === meta.page)?.entries[meta.index];
      if (
        local?.kind === 'stored_torrent' &&
        remote?.kind === 'stored_torrent' &&
        local.data.sha256 === remote.data.sha256 &&
        local.data.infohash === meta.infohash
      )
        this.torrentIds.set(local.data, meta.infohash);
      if (
        local?.kind === 'torrent' &&
        remote?.kind === 'torrent' &&
        local.data.length === remote.data.length &&
        local.data.every((v, i) => v === remote.data[i])
      )
        this.torrentIds.set(local.data, meta.infohash);
    }
  }
  private findTrail(page: number) {
    const draft = this.session()?.draft;
    if (!draft) return null;
    const find = (id: number, path: number[]): number[] | null => {
      const trail = [...path, id];
      if (id === page) return trail;
      for (const entry of draft.pages.find((p) => p.id === id)?.entries || []) {
        if (entry.kind !== 'page') continue;
        const found = find(entry.page, trail);
        if (found) return found;
      }
      return null;
    };
    return find(draft.root, []);
  }
  private retainDownloads(page?: Page) {
    if (!page || !torrentRoute()) {
      this.readRoute?.retain(page?.entries ?? []);
      return;
    }
    const id = routeParts()[6],
      digest = routeQuery().get('sha256');
    const entry = page.entries.find(
      (e): e is TorrentEntry =>
        (e.kind === 'torrent' || e.kind === 'stored_torrent') &&
        this.torrentIds.get(e.data) === id &&
        (digest === null || (e.kind === 'stored_torrent' && e.data.sha256 === digest)),
    );
    this.readRoute?.retain(entry ? [entry] : []);
    return entry;
  }
  private drawReading() {
    const s = this.session(),
      p = this.page(),
      visit = this.readRoute;
    if (!s || !visit) return;
    const current = () => this.readRoute === visit && location.hash === visit.hash;
    if (visit.bodyRequest?.body !== p?.body) visit.bodyRequest = undefined;
    const selected = this.retainDownloads(p);
    if (!p) {
      this.content.leave();
      this.reader.header.update({
        title: 'Page unavailable',
        connected: this.connected,
        noTorrent: true,
      });
      this.reader.dates(null);
      this.reader.content('missing', null);
      this.reader.entries([], false);
      this.reader.breadcrumbs([
        { name: this.post()?.title || 'Post', href: this.readHref(s.draft.root) },
        { name: 'Page unavailable', href: location.hash },
      ]);
      return;
    }
    this.trail = this.findTrail(p.id) || [p.id];
    const trail = this.trail.map((id) => ({
      name: s.draft.pages.find((p) => p.id === id)?.title || 'Page',
      href: this.readHref(id),
    }));
    const key = `${s.instance ?? this.id}/${s.revision}/${s.edits}/${this.post()?.published_revision}`;
    if (this.connected && s.edits === s.saved && this.metadataKey !== key) {
      this.metadataKey = key;
      const id = this.id;
      void api({ action: 'get_post', id, instance: s.instance })
        .then((value) => {
          // The originating session may be cached while another view is active.
          if (this.sessions.get(id) !== s || this.metadataKey !== key) return;
          this.rememberIds(id, value);
          if (this.id === id && this.reading) this.drawReading();
        })
        .catch((e) => {
          if (this.metadataKey !== key || this.sessions.get(id) !== s) return;
          if (current()) this.error(e);
          this.metadataKey = '';
        });
    }
    const nested = torrentRoute();
    if (nested) {
      const parts = routeParts(),
        query = routeQuery(),
        rootId = parts[6];
      const entry = selected;
      if (!entry) {
        this.content.leave();
        this.reader.header.update({
          title: 'Torrent unavailable',
          connected: this.connected,
          noTorrent: true,
        });
        this.reader.dates(null);
        this.reader.content('unavailable', null);
        this.reader.entries([], false);
        this.reader.breadcrumbs([...trail, { name: 'Torrent unavailable', href: location.hash }]);
        return;
      }
      const crumbs = [...trail];
      for (let i = 6; i < parts.length - 1; i++)
        if (/^[0-9a-f]{40}$/.test(parts[i]))
          crumbs.push({
            name: this.state?.transfers.find((t) => t.id === parts[i])?.name || 'Catalog',
            href: withQuery(parts.slice(0, i + 1).join('/'), query),
          });
      this.content.render({
        id: nested.id,
        sourceDigest:
          nested.id === rootId && entry.kind === 'stored_torrent' ? entry.data.sha256 : undefined,
        parent: nested.id === rootId ? undefined : nested.parent,
        post: this.id,
        state: this.state,
        connected: this.connected,
        crumbs,
        position: this.position,
        source: this.post()?.title,
        signature: `${s.instance ?? this.id}/${s.revision}/${s.edits}/${s.saved}`,
        load:
          nested.id !== rootId
            ? undefined
            : (offset) =>
                this.state?.transfers.some((t) => t.id === nested.id)
                  ? this.host.call({ type: 'read_content', id: nested.id, offset }, false)
                  : api({
                      action: 'inspect_entry',
                      id: this.id,
                      instance: s.instance,
                      page: p.id,
                      infohash: nested.id,
                      sha256: entry.kind === 'stored_torrent' ? entry.data.sha256 : undefined,
                    }),
        download: nested.id === rootId ? () => this.downloadOwn(entry, 'header') : undefined,
      });
      return;
    }
    this.content.leave();
    this.reader.breadcrumbs(trail, (href) => this.position.back(href));
    this.reader.header.update({
      title: p.title || 'Page',
      id: this.id,
      connected: this.connected,
      noTorrent: true,
      source: 'Current draft',
    });
    const published = this.publishedDates.get(this.id),
      hasPublished = !!published && Object.hasOwn(published.dates, String(p.id));
    this.reader.dates(
      hasPublished
        ? {
            ...published.dates[p.id],
            // A save can finish before get_post confirms the dates for its revision.
            last_published:
              published.differs || published.revision !== s.revision || s.edits !== s.saved,
          }
        : null,
      publisher(this.state, this.post()?.magnet),
    );
    const tree = this.bodyCache.get(p.body) || null;
    // Different .torrent files can describe the same payload. Keep existing
    // links for unambiguous entries and bind a variant to its bytes, not its index.
    const variants = new Map<string, Set<string>>();
    for (const entry of p.entries) {
      if (entry.kind !== 'stored_torrent') continue;
      const { infohash, sha256 } = entry.data;
      let hashes = variants.get(infohash);
      if (!hashes) variants.set(infohash, (hashes = new Set()));
      hashes.add(sha256);
    }
    const entryHref = (entry: TorrentEntry, id: string) => {
      const href = torrentLink(id, this.readHref(p.id));
      return entry.kind === 'stored_torrent' && (variants.get(id)?.size ?? 0) > 1
        ? withQuery(href, new URLSearchParams({ sha256: entry.data.sha256 }))
        : href;
    };
    const draftEntry = (name: string) =>
      p.entries.find(
        (e) =>
          (e.kind !== 'page'
            ? e.name
            : s.draft.pages.find((page) => page.id === e.page)?.title + '.torrent') === name,
      );
    this.reader.content(
      `${s.instance ?? this.id}/${p.id}`,
      tree,
      (target) => {
        if (target.startsWith('magnet:')) return () => this.link(target);
        let name: string;
        try {
          name = decodeURIComponent(target).replace(/^\.\//, '');
        } catch {
          return null;
        }
        const entry = draftEntry(name);
        if (entry?.kind === 'page') return () => this.openPage(entry.page);
        if (entry?.kind === 'torrent' || entry?.kind === 'stored_torrent')
          return () => {
            const id = this.torrentIds.get(entry.data);
            if (id && this.state?.transfers.some((t) => t.id === id))
              location.hash = entryHref(entry, id);
            else void this.downloadOwn(entry, 'page');
          };
        return null;
      },
      ownImages(this.id, p.id, s.revision, s.edits, s.saved, s.instance),
      {
        state: this.state,
        relative: (path) => {
          const entry = draftEntry(path);
          if (entry?.kind !== 'torrent' && entry?.kind !== 'stored_torrent') return undefined;
          const id = this.torrentIds.get(entry.data);
          return id ? { kind: 'torrent', id } : undefined;
        },
      },
    );
    const entries: ReaderEntry[] = p.entries.map((e, index) => {
      if (e.kind === 'page') {
        const page = s.draft.pages.find((p) => p.id === e.page);
        return {
          key: String(index),
          name: page?.title || 'Page unavailable',
          kind: 'page',
          href: page ? this.readHref(e.page) : undefined,
        };
      }
      if (e.kind === 'files')
        return {
          key: String(index),
          name: e.name,
          kind: 'file',
          size: e.files.reduce((n, f) => n + f.length, 0),
        };
      const id = this.torrentIds.get(e.data),
        t = this.state?.transfers.find((t) => t.id === id);
      return {
        key: String(index),
        name: e.name,
        kind: 'torrent',
        size: t?.total,
        libraryTarget: id ? { kind: 'torrent', id } : undefined,
        sourceDigest: e.kind === 'stored_torrent' ? e.data.sha256 : undefined,
        href: id ? entryHref(e, id) : undefined,
        label: t ? undefined : 'Download',
        disabled: !id,
        actionDisabled: !this.connected || !id || visit.downloads.has(attachmentKey(e)),
        action: () => void this.downloadOwn(e, 'page'),
      };
    });
    this.reader.entries(entries, !!tree || !p.body);
    this.position.patch({ trail });
    if (tree || !p.body) this.position.restore();
    if (p.body && !tree && this.connected && !visit.bodyRequest) {
      const body = p.body;
      const request = { body };
      visit.bodyRequest = request;
      const showing = () =>
        current() && visit.bodyRequest === request && this.page()?.body === body;
      void api({ action: 'preview', body })
        .then((value: { body: MarkdownNode }) => {
          this.bodyCache.set(body, value.body);
          if (showing()) this.drawReading();
        })
        .catch((e) => {
          if (showing()) this.error(e);
        })
        .finally(() => {
          if (visit.bodyRequest === request) visit.bodyRequest = undefined;
        });
    }
  }
  // The header handles its own errors. A row reports only errors that still
  // belong to the same visit and attachment.
  private async downloadOwn(entry: TorrentEntry, source: 'page' | 'header') {
    const id = this.torrentIds.get(entry.data),
      visit = this.readRoute,
      page = this.page(),
      post = this.id,
      instance = this.session()?.instance;
    const key = attachmentKey(entry);
    const registered = () => this.state?.transfers.some((t) => t.id === id);
    if (!id || !visit || !page || !this.connected || visit.downloads.has(key) || registered())
      return;
    const request = Symbol();
    if (visit.downloadError?.key === key) visit.downloadError = undefined;
    visit.downloads.set(key, request);
    const selected = async () => {
      // A concurrent save hides the draft until its attachments are known.
      // Wait for that revision before either dispatching or reporting an error.
      while (this.readRoute === visit && this.loading?.id === post) await this.loading.ready;
      return (
        this.readRoute === visit &&
        location.hash === visit.hash &&
        !!this.post() &&
        this.page()?.id === page.id &&
        visit.downloads.get(key) === request
      );
    };
    this.drawReading();
    try {
      const data =
        entry.kind === 'torrent'
          ? entry.data
          : (
              await api({
                action: 'inspect_entry',
                id: post,
                instance,
                page: page.id,
                infohash: id,
                sha256: entry.data.sha256,
              })
            ).source;
      if ((await selected()) && !registered()) await this.addTorrent(data, id, post, instance);
    } catch (error) {
      if (!(await selected())) return;
      if (source === 'header') throw error;
      if (!registered()) {
        visit.downloadError = { key, id, message: String(error) };
        this.error(error);
      }
    } finally {
      if (visit.downloads.get(key) === request) {
        visit.downloads.delete(key);
        if (this.readRoute === visit && location.hash === visit.hash) this.drawReading();
      }
    }
  }

  render(state: Snapshot | null, connected: boolean) {
    this.state = state;
    this.connected = connected;
    if (state) {
      // A restore can reuse both the ID and the revision between snapshots.
      const current = (id: string, instance?: string) =>
        state.publishing.posts.some((f) => f.id === id && f.instance === instance);
      for (const [id, session] of this.sessions)
        if (!current(id, session.instance)) this.forget(id);
      if (this.opened && !current(this.opened.id, this.opened.instance))
        this.forget(this.opened.id);
      const loading = this.loading;
      if (loading && !current(loading.id, loading.instance)) this.forget(loading.id);
    }
    // A snapshot can render the new route before hashchange runs. Queue
    // the outgoing draft's save while it still owns the editor.
    const routeChanged = this.readRoute?.hash !== location.hash;
    if (routeChanged && this.readRoute) {
      const session = this.session();
      if (session && session.edits !== session.saved) void this.flush(this.id).catch(() => {});
    }
    if (this.pendingEdit?.route !== location.hash) this.pendingEdit = null;
    const route = location.hash.split('/'),
      active = route[1] === 'own';
    $('own-view').hidden = !active;
    if (this.unsavedText.size) this.showUnsavedText(active ? route[2] : '');
    if (active) {
      $('transfer-view').hidden = true;
      $('post-view').hidden = true;
    }
    this.backupControls();
    for (const id of ['post-add', 'publishing-keys-open'])
      $<HTMLButtonElement>(id).disabled = !connected || !state?.ready;
    if (!active) {
      this.localHistory.update('own', null, state, connected);
      this.content.leave();
      this.position.leave();
      this.readRoute = undefined;
      $('own-publication-help').hidden = true;
      this.id = '';
      return;
    }
    const id = route[2] || '';
    if (this.id !== id) {
      this.loadError = '';
      $('own-publication-help').hidden = true;
      this.id = id;
      this.trail = [];
      this.current = 0;
      this.reading = false;
    }
    this.reading = route[3] === 'read';
    if (!this.reading) this.position.leave();
    if (routeChanged) {
      // Even identical .torrent bytes in another post have a different owner.
      this.reader.entries([], false);
      this.readRoute = new DraftVisit();
    }
    if (this.reading) {
      this.position.enter();
      if (this.session()) this.readPage();
    }
    const f = this.post();
    $('own-view').inert = this.removing.has(id);
    $('own-view').toggleAttribute('data-unavailable', !f);
    $('own-unavailable').hidden = !!f;
    if (!f) {
      this.readRoute = undefined;
      this.content.leave();
      this.position.leave();
      $('own-unavailable').querySelector('h3')!.textContent = state
        ? 'Post unavailable'
        : 'Loading…';
      return;
    }
    this.opened = { id, instance: f.instance };
    let session = this.sessions.get(id);
    let previousPage: { id: number; title: string } | undefined;
    if (
      session &&
      f.revision > session.revision &&
      session.edits === session.saved &&
      !session.importing
    ) {
      previousPage = session.draft.pages.find((page) => page.id === this.current);
      this.dropSession(id);
      this.current = 0;
      session = undefined;
    }
    const restoration = !f.synchronization && f.restoration;
    this.showSynchronization(f, session);
    // The input and its heading must share a draft: delayed snapshots must not
    // reflow the actions after autosave has already reported success.
    const title =
      session && (session.edits !== session.saved || session.revision >= f.revision)
        ? session.draft.pages.find((p) => p.id === session.draft.root)?.title
        : f.title;
    $('own-heading').textContent = title || 'Own post';
    this.indicator();
    $<HTMLButtonElement>('own-toggle').disabled = !session || !!this.pendingEdit;
    $('own-retry').hidden = !f?.operation || f.next_retry_at === null;
    const task = this.importTask();
    action(
      $('own-publish'),
      task || f?.operation != null ? 'x' : 'arrow-up',
      task || f?.operation != null ? 'Cancel' : 'Publish',
    );
    if (task && session)
      $('own-draft-status').textContent = `Importing · ${task.done} / ${task.total}`;
    this.updateEditorControls();
    this.updatePublicationControls(f, task);
    const visit = this.readRoute;
    if (visit?.downloadError && state?.transfers.some((t) => t.id === visit.downloadError?.id))
      visit.downloadError = undefined;
    const problem =
      this.loadError ||
      session?.error ||
      (restoration && restoration.error) ||
      state?.publishing.error ||
      state?.publishing.cleanup_warnings?.[id] ||
      visit?.downloadError?.message ||
      '';
    if ($('own-error').firstElementChild!.textContent !== problem)
      $('own-error').firstElementChild!.textContent = problem;
    $('own-error').hidden = !problem;
    if (restoration) $('own-draft-status').textContent = this.restorationLabel(f);
    if (!restoration && !task && session && f && session.edits === session.saved)
      $('own-draft-status').textContent =
        'Draft saved' +
        (f.published_revision > 0 && session.revision > f.published_revision
          ? ' · Unpublished changes'
          : '');
    if (!session && id && this.loading?.id !== id) {
      this.loadDraft(f, previousPage);
    } else if (session && !this.current && !this.reading) {
      this.current = session.draft.root;
      this.trail = [this.current];
      this.draw();
    }
    if (!session || this.reading || routeChanged) this.draw();
  }
  private loadDraft(
    post: OwnPost,
    previousPage?: { id: number; title: string },
    confirming = false,
  ) {
    const { id, instance } = post;
    const ready: Promise<void> = api({ action: 'get_post', id, instance })
      .then((value) => {
        if (this.loading?.ready !== ready) return;
        const latest = this.state?.publishing.posts.find((p) => p.id === id);
        if (!latest) return;
        // An inspection can complete while this response is in flight.
        // Confirm the selection once against the saved draft: another tab's
        // next save may already be visible to get_post but not yet to SSE.
        const pending = this.id === id && this.readRoute?.downloads.size;
        if (
          (latest.revision > post.revision && value.revision < latest.revision) ||
          (pending && !confirming)
        ) {
          // A replacement in an intermediate draft ends a click even if the
          // next save restores the original attachment. Never display this draft.
          if (pending) {
            this.rememberTorrents(value.draft, value);
            this.retainDownloads(value.draft.pages.find((p: Page) => p.id === previousPage?.id));
          }
          this.loadDraft(latest, previousPage, true);
          return;
        }
        this.sessions.set(id, {
          instance,
          draft: value.draft,
          pageIds: new Set(value.draft.pages.map((p: Page) => p.id)),
          revision: value.revision,
          edits: 0,
          saved: 0,
          queue: Promise.resolve(),
          timer: null,
          error: '',
        });
        this.rememberIds(id, value);
        if (this.id === id) {
          this.loadError = '';
          const page =
            previousPage &&
            value.draft.pages.find(
              (p: Page) => p.id === previousPage.id && p.title === previousPage.title,
            );
          this.current = page?.id ?? value.draft.root;
          this.trail = this.findTrail(this.current) ?? [this.current];
          if (this.reading) this.readPage();
          this.draw();
          this.render(this.state, this.connected);
        }
      })
      .catch((e) => {
        if (this.id === id && this.loading?.ready === ready && this.post()) {
          this.loadError = String(e);
          this.error(e);
        }
      })
      .finally(() => {
        if (this.loading?.ready === ready) this.loading = undefined;
      });
    this.loading = { id, instance, ready };
  }
  private restorationLabel(f: OwnPost) {
    const r = f.restoration!;
    return r.error
      ? 'Post recovery failed'
      : r.phase + (r.total ? ` · ${Math.floor((100 * r.verified) / r.total)}%` : '');
  }
  private indicator() {
    const f = this.post(),
      session = this.session();
    const indicator = $('own-indicator');
    const problem = session?.error || this.state?.publishing.error || '';
    const dirty =
      !!session &&
      (session.edits !== session.saved || session.revision > (f?.published_revision || 0));
    let color = 'draft',
      label = 'Draft';
    const details: string[] = [];
    if (!this.connected) {
      label = 'Server disconnected';
    } else if (f?.synchronization) {
      const sync = f.synchronization;
      const conflict = sync.conflict || (!!session && session.edits !== session.saved);
      color = conflict ? 'error' : 'pending';
      label = conflict
        ? 'Synchronization conflict'
        : sync.downloading
          ? 'Downloading update'
          : 'Update available';
      if (conflict)
        details.push(
          `Version ${sync.sequence} is available, but you have unpublished local changes.`,
        );
    } else if (f?.restoration) {
      color = f.restoration.error ? 'error' : 'pending';
      label = this.restorationLabel(f);
      if (f.restoration.error)
        details.push(
          f.restoration.error,
          `Next retry: ${new Date(f.restoration.retry_at).toLocaleTimeString()}`,
        );
    } else if (problem || f?.state === 'Error') {
      color = 'error';
      label = 'Publication error';
    } else if (f?.operation != null) {
      color = 'pending';
      label = f.phase || f.state;
    } else if (f?.state === 'Canceled') {
      label = 'Publication canceled';
    } else if (
      f?.state === 'Restored; publishing disabled' &&
      f.sequence !== null &&
      f.revision === f.published_revision &&
      !dirty
    ) {
      label = 'Restored; publishing disabled';
    } else if (f && f.published_revision > 0 && f.published_revision === f.revision && !dirty) {
      color =
        f.verification === 'conflict'
          ? 'error'
          : f.verification === 'pending'
            ? 'pending'
            : 'published';
      label =
        f.verification === 'conflict'
          ? 'Publication verification conflict'
          : f.verification === 'pending'
            ? 'Pending verification'
            : 'Published';
    } else if (f && (f.published_revision > 0 || dirty)) {
      label = 'Unpublished changes';
    }
    if (f?.pending_sequence != null) details.push(`Publishing Version ${f.pending_sequence}`);
    else if (f?.operation == null && f?.sequence != null && f.sequence !== f.published_sequence)
      details.push(`Signed Version ${f.sequence}`);
    if (f?.published_sequence != null)
      details.push(
        `${f.verification ? 'Awaiting verification for version' : 'Published Version'} ${f.published_sequence}`,
      );
    else if (f?.published_revision) details.push('Published Version unknown');
    if (f?.availability) {
      details.push(
        f.availability.announced
          ? 'DHT announcement acknowledged'
          : 'DHT announcement not acknowledged',
        f.availability.local_seed ? 'Sharing from this browser' : 'Not sharing from this browser',
        f.availability.replicas === null
          ? 'Remote replicas unknown'
          : `${f.availability.replicas} remote replicas`,
      );
    }
    if (f?.next_retry_at != null)
      details.push(`Next retry: ${new Date(f.next_retry_at).toLocaleTimeString()}`);
    if (problem || f?.error) details.push(problem || f!.error);
    indicator.dataset.state = color;
    indicator.setAttribute('aria-label', label);
    $('own-publication-help').textContent = [label, ...details].join('\n');
    if ($('own-status').textContent !== label) $('own-status').textContent = label;
  }
  private openPublish: () => Promise<void> = async () => {};
  private publicationTarget(post = this.post()) {
    return `${post?.instance ?? this.id}/${post?.operation}`;
  }
  private updatePublicationControls(f: OwnPost, task = this.importTask()) {
    const blocked = !this.connected || (!f.synchronization && !!f.restoration);
    const sending = this.publicationRequests.has(this.publicationTarget(f));
    $<HTMLButtonElement>('own-retry').disabled = blocked || sending;
    // Do not open a publication dialog for a route that Edit is about to leave.
    $<HTMLButtonElement>('own-publish').disabled =
      blocked ||
      (!task &&
        (sending ||
          !!f.synchronization ||
          this.session()?.importing ||
          ((!this.session() || !!this.pendingEdit) && f.operation == null)));
  }
  private intent() {
    const f = this.post();
    const task = this.importTask();
    if (task) return { target: task };
    if (f?.operation != null) return `cancel/${this.publicationTarget(f)}`;
    const session = this.session();
    return session ? { target: session.draft, version: session.edits } : '';
  }
  private async submit() {
    const task = this.importTask();
    if (task) {
      task.cancel();
      return;
    }
    if (this.post()?.operation != null) {
      await this.publicationAction('cancel_publication');
      return;
    }
    await this.openPublish();
  }
  private async importFiles(files: File[]) {
    const id = this.id,
      p = this.page(),
      s = this.session();
    if (!p || !s || s.importing) return;
    s.importing = true;
    this.render(this.state, this.connected);
    try {
      await this.flush(id);
      if (this.sessions.get(id) !== s) return;
      const value = await importFiles(
        { kind: 'own', id, instance: s.instance },
        p.id,
        s.revision,
        files,
        () => this.render(this.state, this.connected),
      );
      if (this.sessions.get(id) === s) {
        s.revision = value.revision;
        s.draft = value.draft;
        if (this.id === id) this.draw();
      }
    } catch (e) {
      if (this.sessions.get(id) === s) {
        s.error = String(e);
        if (this.id === id) this.error(e);
      }
    } finally {
      s.importing = false;
      if (this.id === id && this.session() === s) {
        this.draw();
        this.render(this.state, this.connected);
      }
    }
  }
  private async publicationAction(action: 'retry_publication' | 'cancel_publication') {
    const f = this.post();
    if (!this.connected || f?.operation == null) return;
    const target = this.publicationTarget(f);
    if (this.publicationRequests.has(target)) return;
    this.publicationRequests.add(target);
    let succeeded = false;
    try {
      this.updatePublicationControls(f);
      await api({ action, id: f.id, instance: f.instance, operation: f.operation });
      succeeded = true;
    } catch (e) {
      if (this.publicationTarget() === target) this.error(e);
    } finally {
      this.publicationRequests.delete(target);
      const current = this.post();
      // On success the original snapshot still offers the command we just sent.
      if (current && (!succeeded || current !== f) && this.publicationTarget(current) === target)
        this.updatePublicationControls(current);
    }
  }
  private backupControls() {
    const hasKey = !!this.state?.publishing.has_key;
    const disabled =
      !this.connected || !this.state?.ready || this.backupBusy || !!this.state?.storage_progress;
    $('own-password-form').hidden = !hasKey;
    $<HTMLButtonElement>('own-export-keys').disabled = disabled || !hasKey;
    $<HTMLButtonElement>('own-export-full').disabled = disabled;
    $('own-import-form').querySelector<HTMLButtonElement>('button')!.disabled = disabled;
  }
  private async export(full: boolean) {
    if (this.backupBusy) return;
    this.backupBusy = true;
    this.backupControls();
    try {
      $('own-keys-status').textContent = 'Preparing backup…';
      if (full) await this.flushDrafts();
      const value = await execute({ kind: 'backup_prepare', full });
      await download(
        { kind: 'backup', full, token: value.token },
        full ? 'feedtorrent-author.zip' : 'feedtorrent-keys.zip',
      );
      $('own-keys-status').textContent = 'Backup ready';
    } catch (e) {
      $('own-keys-status').textContent = String(e);
    } finally {
      this.backupBusy = false;
      this.backupControls();
    }
  }
}
