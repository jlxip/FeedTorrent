import { execute, assetURL, type CreationCommand } from './services.js';
import { torrentRoute } from './content.js';
import { action, bindAction } from './actions.js';
import { fileMenu, importFiles, importing } from './file-imports.js';
import { size } from './reader.js';
import type { Snapshot } from './types.js';
export interface SourceFile {
  path: string[];
  source: string;
  length: number;
  modified: string;
}
export interface FilesEntry {
  kind: 'files';
  name: string;
  files: SourceFile[];
  linked: boolean;
  copy: boolean;
}
type Entry =
  | FilesEntry
  | { kind: 'page'; page: number }
  | { kind: 'torrent'; name: string; data: number[]; original?: SourceFile }
  | {
      kind: 'stored_torrent';
      name: string;
      data: { source: string; length: number; sha256: string; infohash: string };
      original?: SourceFile;
    };
interface Page {
  id: number;
  title: string;
  body: string;
  entries: Entry[];
}
export interface Draft {
  root: number;
  pages: Page[];
}
interface DraftView {
  id: string;
  revision: number;
  post: boolean;
  profile?: boolean;
  copy_files: boolean;
  draft: Draft;
  phase: string;
  error: string;
  done: number;
  total: number;
  operation: number;
  result: string | null;
}
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
function el(tag: string, text = '', cls = '') {
  const n = document.createElement(tag);
  n.textContent = text;
  n.className = cls;
  return n;
}
function button(text: string, fn: () => void, variant = 'outline') {
  const b = el('button', text, 'btn') as HTMLButtonElement;
  b.type = 'button';
  b.dataset.variant = variant;
  b.onclick = fn;
  return b;
}
export async function creationCall(command: CreationCommand, signal?: AbortSignal) {
  return execute({ kind: 'creation', command }, signal);
}
export class CreationUI {
  private state: Snapshot | null = null;
  private connected = false;
  private drafts: DraftView[] = [];
  private current: DraftView | null = null;
  private pageId = 1;
  private edits = 0;
  private saved = 0;
  private queue: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private unloading = false;
  private pollAbort: AbortController | null = null;
  private busy = false;
  private changingType = false;
  private typeChange: Promise<void> = Promise.resolve();
  private loading = '';
  private listSignature = '';
  constructor() {
    $('post-add').onclick = () => void this.create();
    $('post-add').setAttribute('aria-label', 'Create');
    $('creation-title').oninput = () => {
      const p = this.page();
      if (p) {
        p.title = $<HTMLInputElement>('creation-title').value;
        $('creation-heading').textContent = p.title || 'Untitled';
        this.changed();
      }
    };
    $('creation-body').oninput = () => {
      const p = this.page();
      if (p) {
        p.body = $<HTMLTextAreaElement>('creation-body').value;
        this.changed();
      }
    };
    $('creation-post').onchange = () => {
      this.typeChange = this.setType(true);
    };
    $('creation-regular').onchange = () => {
      this.typeChange = this.setType(false);
    };
    fileMenu($('creation-add-files'), (files) => void this.addFiles(files));
    $('creation-new-page').onclick = () => {
      const d = this.current,
        p = this.page();
      if (!d || !p) return;
      const id = Math.max(...d.draft.pages.map((p) => p.id)) + 1;
      d.draft.pages.push({ id, title: 'Untitled page', body: '', entries: [] });
      p.entries.push({ kind: 'page', page: id });
      this.pageId = id;
      this.changed();
      this.draw();
    };
    bindAction(
      $('creation-submit'),
      () => this.intent(),
      () => {
        const d = this.current;
        if (!d) return;
        const task = importing({ kind: 'creation', id: d.id });
        if (task) task.cancel();
        else if (!['Draft', 'Created', 'Bound'].includes(d.phase))
          void creationCall({ action: 'cancel', id: d.id, operation: d.operation })
            .then(() => this.poll())
            .catch((e) => this.error(e));
        else void this.submit();
      },
    );
    $('creation-delete').onclick = () => void this.remove();
    $('creation-password-form').onsubmit = (e) => {
      e.preventDefault();
      void this.publish();
    };
    $('creation-password-dialog').addEventListener('close', () => {
      $<HTMLInputElement>('creation-password').value = '';
      $<HTMLInputElement>('creation-confirm').value = '';
    });
    $('creation-copy-magnet').onclick = () => {
      const id = $('creation-download').dataset.torrent;
      if (id)
        void navigator.clipboard.writeText('magnet:?xt=urn:btih:' + id).catch((e) => this.error(e));
    };
    window.addEventListener('hashchange', () => {
      void this.flush().catch((e) => this.error(e));
      this.render(this.state, this.connected);
    });
    window.addEventListener('beforeunload', () => {
      this.unloading = true;
      this.pollAbort?.abort();
    });
    window.addEventListener('pageshow', () => {
      this.unloading = false;
      if (this.connected) void this.poll();
    });
    setInterval(() => {
      if (this.connected && !this.unloading) void this.poll();
    }, 1500);
  }
  private title(d: DraftView) {
    return d.draft.pages.find((p) => p.id === d.draft.root)?.title || 'Untitled';
  }
  private page() {
    return this.current?.draft.pages.find((p) => p.id === this.pageId);
  }
  private error(e: unknown) {
    $('creation-error').textContent = String(e);
  }
  async profileDraft(): Promise<string | undefined> {
    const { drafts } = (await creationCall({ action: 'list' })) as { drafts: DraftView[] };
    return drafts.find((d) => d.profile && !d.result)?.id;
  }
  async create(profile = false) {
    if (this.busy || !this.connected) return;
    this.busy = true;
    try {
      await this.flush();
      const d: DraftView = await creationCall({
        action: 'create_draft',
        ...(profile ? { profile: true } : {}),
      });
      if (this.current?.id === d.id) {
        location.hash = '#/create/' + d.id;
        return;
      }
      this.drafts = this.drafts.filter((existing) => existing.id !== d.id);
      this.current = d;
      this.edits = this.saved = 0;
      this.pageId = d.draft.root;
      this.drafts.push(d);
      location.hash = `#/create/${d.id}`;
      this.draw();
      this.drawLists();
    } catch (e) {
      if (profile) throw e;
      this.error(e);
    } finally {
      this.busy = false;
    }
  }
  private changed() {
    this.edits++;
    this.error('');
    $('creation-status').textContent = 'Saving…';
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush().catch((e) => this.error(e)), 400);
  }
  async flushPending() {
    await this.typeChange;
    await this.flush();
    if (this.current && this.edits !== this.saved)
      throw Error('Save the creation draft before updating.');
  }
  private async flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const d = this.current;
    if (!d || this.edits === this.saved) return this.queue;
    this.queue = this.queue
      .catch(() => {})
      .then(async () => {
        if (this.current !== d || this.edits === this.saved) return;
        const edit = this.edits,
          copy = structuredClone(d);
        const result: DraftView = await creationCall({
          action: 'save_draft',
          id: d.id,
          revision: d.revision,
          post: copy.post,
          copy_files: copy.copy_files,
          draft: copy.draft,
        });
        d.revision = result.revision;
        this.saved = edit;
        if (this.current === d)
          $('creation-status').textContent = this.edits === this.saved ? 'Draft saved' : 'Saving…';
        const i = this.drafts.findIndex((x) => x.id === d.id);
        if (i >= 0) this.drafts[i] = d;
        this.drawLists();
      });
    return this.queue;
  }
  private intent() {
    const d = this.current;
    if (!d) return '';
    return importing({ kind: 'creation', id: d.id })
      ? 'import/' + d.id
      : !['Draft', 'Created', 'Bound'].includes(d.phase)
        ? `cancel/${d.id}/${d.operation}`
        : 'ok/' + d.id;
  }
  private async setType(post: boolean) {
    const d = this.current;
    if (!d) return;
    this.changingType = true;
    this.status();
    try {
      await this.flush();
      const next: DraftView = await creationCall({
        action: 'save_draft',
        id: d.id,
        revision: d.revision,
        post,
        copy_files: true,
        draft: d.draft,
      });
      Object.assign(d, next);
      if (this.current === d) {
        this.pageId = d.draft.root;
        this.draw();
      }
      void this.poll();
    } catch (e) {
      this.error(e);
      if (this.current === d) {
        $<HTMLInputElement>('creation-post').checked = d.post;
        $<HTMLInputElement>('creation-regular').checked = !d.post;
      }
    } finally {
      this.changingType = false;
      this.status();
    }
  }
  private async addFiles(files: File[]) {
    const d = this.current,
      p = this.page();
    if (!d || !p) return;
    try {
      await this.typeChange;
      await this.flush();
      const value = await importFiles({ kind: 'creation', id: d.id }, p.id, d.revision, files, () =>
        this.status(),
      );
      d.revision = value.revision;
      d.draft = value.draft;
      if (this.current === d) this.draw();
      void this.poll();
    } catch (e) {
      if (this.current === d) this.error(e);
    }
  }
  private async remove() {
    const d = this.current;
    if (!d || this.busy) return;
    this.busy = true;
    try {
      await this.flush();
      await creationCall({ action: 'delete_draft', id: d.id, revision: d.revision });
      this.current = null;
      this.drafts = this.drafts.filter((x) => x.id !== d.id);
      location.hash = '#/library';
      this.drawLists();
    } catch (e) {
      this.error(e);
    } finally {
      this.busy = false;
    }
  }
  private async submit() {
    const d = this.current;
    if (!d || this.busy) return;
    this.busy = true;
    try {
      await this.flush();
      if (this.current !== d) return;
      if (d.post) {
        $('creation-password-error').textContent = '';
        $('creation-confirm-field').hidden = !!this.state?.publishing.has_key;
        $<HTMLInputElement>('creation-confirm').required = !this.state?.publishing.has_key;
        $<HTMLDialogElement>('creation-password-dialog').showModal();
      } else {
        await creationCall({ action: 'create_torrent', id: d.id, revision: d.revision });
        await this.poll();
      }
    } catch (e) {
      this.error(e);
    } finally {
      this.busy = false;
    }
  }
  private async publish() {
    const d = this.current;
    if (!d || this.busy) return;
    this.busy = true;
    $<HTMLButtonElement>('creation-password-submit').disabled = true;
    const password = $<HTMLInputElement>('creation-password').value;
    try {
      await this.flush();
      const result = await creationCall({
        action: 'bind_post',
        id: d.id,
        revision: d.revision,
        password,
        confirmation: $<HTMLInputElement>('creation-confirm').value,
      });
      await execute({
        kind: 'publishing',
        command: { action: 'publish', id: result.id, revision: result.revision, password },
      });
      $<HTMLDialogElement>('creation-password-dialog').close();
      await creationCall({ action: 'delete_draft', id: d.id, revision: d.revision });
      this.current = null;
      location.hash = `#/own/${result.id}/read`;
      void this.poll();
    } catch (e) {
      $('creation-password-error').textContent = String(e);
    } finally {
      this.busy = false;
      $<HTMLButtonElement>('creation-password-submit').disabled = false;
      $<HTMLInputElement>('creation-password').value = '';
      $<HTMLInputElement>('creation-confirm').value = '';
    }
  }
  private async poll() {
    if (this.polling || !this.connected || this.unloading) return;
    this.polling = true;
    const controller = new AbortController();
    this.pollAbort = controller;
    try {
      const result = await creationCall({ action: 'list' }, controller.signal);
      if (this.unloading) return;
      this.drafts = result.drafts;
      this.drawLists();
      const d = this.current,
        remote = this.drafts.find((x) => x.id === d?.id);
      if (d && remote && this.edits === this.saved && remote.revision >= d.revision) {
        if (remote.result) {
          const route = `#/create/${d.id}`;
          if (location.hash === route) {
            this.current = null;
            location.hash = remote.post ? `#/own/${remote.result}` : `#/library/${remote.result}`;
            void creationCall({
              action: 'delete_draft',
              id: d.id,
              revision: remote.revision,
            }).catch(() => {});
          }
          return;
        }
        const changed = d.revision !== remote.revision;
        if (changed) {
          const fresh: DraftView = await creationCall(
            { action: 'get_draft', id: d.id },
            controller.signal,
          );
          if (!this.unloading && this.current === d && this.edits === this.saved) {
            this.current = fresh;
            this.draw();
          }
        } else {
          d.phase = remote.phase;
          d.error = remote.error;
          d.done = remote.done;
          d.total = remote.total;
          d.operation = remote.operation;
          this.status();
        }
      }
    } catch (e) {
      if (!this.unloading && location.hash.startsWith('#/create/')) this.error(e);
    } finally {
      this.polling = false;
      if (this.pollAbort === controller) this.pollAbort = null;
    }
  }
  render(state: Snapshot | null, connected: boolean) {
    const before = this.connected;
    this.state = state;
    this.connected = connected;
    const route = location.hash.split('/'),
      active = route[1] === 'create';
    $('creation-view').hidden = !active;
    if (active) {
      for (const id of [
        'transfer-view',
        'library-catalog',
        'library-detail',
        'own-view',
        'post-view',
        'news-view',
      ])
        $(id).hidden = true;
    }
    const id = route[1] === 'library' ? torrentRoute()?.id || route[2] : undefined;
    const share = id && state?.transfers.some((t) => t.id === id);
    $('creation-share').hidden = !share;
    const link = $<HTMLAnchorElement>('creation-download');
    if (id && share) {
      if (link.dataset.torrent !== id) {
        if (link.href.startsWith('blob:')) URL.revokeObjectURL(link.href);
        link.dataset.torrent = id;
        link.removeAttribute('href');
        void assetURL({ kind: 'torrent', id })
          .then((url) => {
            if (link.dataset.torrent === id) link.href = url;
            else if (url.startsWith('blob:')) URL.revokeObjectURL(url);
          })
          .catch((error) => this.error(error));
      }
      link.download = 'torrent.torrent';
    } else if (link.dataset.torrent) {
      delete link.dataset.torrent;
      if (link.href.startsWith('blob:')) URL.revokeObjectURL(link.href);
      link.removeAttribute('href');
    }
    if (active && this.current?.id !== route[2] && this.loading !== route[2]) {
      this.loading = route[2];
      const id = route[2];
      void this.flush()
        .catch((e) => this.error(e))
        .then(() => creationCall({ action: 'get_draft', id }))
        .then((d: DraftView) => {
          if (location.hash !== `#/create/${id}`) return;
          if (d.id !== id) history.replaceState(history.state, '', `#/create/${d.id}`);
          this.current = d;
          this.pageId = d.draft.root;
          this.edits = this.saved = 0;
          this.draw();
        })
        .catch((e) => this.error(e))
        .finally(() => {
          if (this.loading === id) this.loading = '';
        });
    }
    this.status();
    if (connected && !before) void this.poll();
    this.drawLists();
    if (this.drafts.some((d) => !d.result && d.post && !d.profile)) $('no-posts').hidden = true;
    if (this.drafts.some((d) => !d.result && !d.post)) $('empty').hidden = true;
    for (const a of $('creation-post-drafts').querySelectorAll<HTMLAnchorElement>('a'))
      a.setAttribute('aria-current', a.hash === location.hash ? 'page' : 'false');
  }
  private status() {
    const d = this.current;
    if (!d) return;
    const task = importing({ kind: 'creation', id: d.id }),
      working = !!task || !['Draft', 'Created', 'Bound'].includes(d.phase);
    for (const input of $('creation-view').querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement | HTMLSelectElement
    >('input,textarea,button,select'))
      input.disabled = !this.connected || working || this.changingType;
    const submit = $('creation-submit');
    submit.toggleAttribute('disabled', !this.connected || this.changingType);
    action(submit, working ? 'x' : null, working ? 'Cancel' : 'OK', !working);
    $('creation-status').textContent = task
      ? `Importing · ${size(task.done)} / ${size(task.total)}`
      : working
        ? `${d.phase}${d.total ? ` · ${size(d.done)} / ${size(d.total)}` : ''}`
        : this.edits !== this.saved
          ? 'Saving…'
          : 'Draft saved';
    if (d.error) this.error(d.error);
  }
  private draw() {
    const d = this.current,
      p = this.page();
    if (!d || !p) return;
    $('creation-type-options').hidden = !!d.profile;
    $<HTMLInputElement>('creation-post').checked = d.post;
    $<HTMLInputElement>('creation-regular').checked = !d.post;
    $<HTMLInputElement>('creation-title').value = p.title;
    $('creation-heading').textContent = this.title(d);
    $<HTMLTextAreaElement>('creation-body').value = p.body;
    for (const id of ['creation-body-field', 'creation-new-page']) $(id).hidden = !d.post;
    $('creation-excluded').hidden =
      d.post || !d.draft.pages.some((p) => p.body || p.entries.some((e) => e.kind === 'page'));
    const nav = $('creation-pages');
    nav.replaceChildren();
    nav.hidden = !d.post || d.draft.pages.length === 1;
    if (d.post)
      for (const page of d.draft.pages) {
        const b = button(
          page.title,
          () => {
            this.pageId = page.id;
            this.draw();
          },
          'ghost',
        );
        b.setAttribute('aria-current', String(page.id === this.pageId));
        nav.append(b);
      }
    this.drawEntries();
    this.status();
  }
  private drawEntries() {
    const d = this.current,
      p = this.page();
    if (!d || !p) return;
    const list = $('creation-entries');
    list.replaceChildren();
    const entries = (d.post ? [p] : d.draft.pages)
      .flatMap((page) => page.entries.map((entry, index) => ({ page, entry, index })))
      .filter((x) => d.post || x.entry.kind !== 'page');
    for (const { page, entry: e, index } of entries) {
      const row = el('div', '', 'own-entry creation-entry');
      const name =
        e.kind === 'page' ? d.draft.pages.find((p) => p.id === e.page)?.title || 'Page' : e.name;
      row.append(
        e.kind === 'page'
          ? button(
              name,
              () => {
                this.pageId = e.page;
                this.draw();
              },
              'link',
            )
          : el('span', name, 'own-entry-name'),
      );
      if (e.kind === 'files') {
        row.append(
          el(
            'span',
            `${e.files.length} file${e.files.length === 1 ? '' : 's'} · ${size(e.files.reduce((n, f) => n + f.length, 0))}`,
            'muted',
          ),
        );
        if (d.post) {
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
        }
        const details = el('details');
        details.append(el('summary', 'Files'));
        for (const file of e.files)
          details.append(el('div', `${file.path.join('/')} · ${size(file.length)}`, 'muted'));
        row.append(details);
      }
      const up = button(
        '↑',
        () => {
          [page.entries[index - 1], page.entries[index]] = [
            page.entries[index],
            page.entries[index - 1],
          ];
          this.changed();
          this.drawEntries();
        },
        'ghost',
      );
      up.disabled = index === 0;
      up.setAttribute('aria-label', `Move ${name} up`);
      row.append(up);
      const remove = button(
        '×',
        () => {
          page.entries.splice(index, 1);
          const seen = new Set<number>();
          const walk = (id: number) => {
            if (seen.has(id)) return;
            seen.add(id);
            for (const e of d.draft.pages.find((p) => p.id === id)?.entries || [])
              if (e.kind === 'page') walk(e.page);
          };
          walk(d.draft.root);
          d.draft.pages = d.draft.pages.filter((p) => seen.has(p.id));
          this.changed();
          this.draw();
        },
        'ghost',
      );
      remove.setAttribute('aria-label', `Remove ${name}`);
      row.append(remove);
      list.append(row);
    }
    if (!entries.length) list.append(el('p', 'No items', 'muted'));
  }
  private drawLists() {
    const drafts = this.drafts.filter((d) => !d.result && !d.profile);
    const signature = JSON.stringify(drafts.map((d) => [d.id, d.post, this.title(d), d.phase]));
    if (signature === this.listSignature) return;
    this.listSignature = signature;
    const posts = $('creation-post-drafts'),
      library = $('creation-library');
    posts.replaceChildren();
    library.replaceChildren();
    for (const d of drafts) {
      const link = el('a', this.title(d)) as HTMLAnchorElement;
      link.href = `#/create/${d.id}`;
      if (d.post) {
        const li = el('li');
        link.className = 'btn post-link';
        link.dataset.variant = 'ghost';
        link.append(el('span', ' · Draft', 'muted'));
        li.append(link);
        posts.append(li);
      } else {
        const card = el('article', '', 'card transfer'),
          header = el('header'),
          title = el('h3');
        link.className = 'transfer-name';
        title.append(link);
        header.append(title);
        card.append(header, el('section', d.phase === 'Draft' ? 'Draft' : d.phase, 'muted'));
        library.append(card);
      }
    }
    library.hidden = !drafts.some((d) => !d.post);
    if (drafts.some((d) => d.post)) $('no-posts').hidden = true;
    if (drafts.some((d) => !d.post)) $('empty').hidden = true;
  }
}
