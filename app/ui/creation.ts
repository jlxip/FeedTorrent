import { execute, type CreationCommand } from './services.js';
import { action, bindAction } from './actions.js';
import { fileMenu, importFiles, importing } from './file-imports.js';
import { size } from './reader.js';
import type { Snapshot } from './types.js';
import { addPage, moveEntryUp, removeEntry, type Page } from './draft.js';
import {
  DraftTracker,
  incompatible,
  olderDraft,
  rootTitle,
  type DraftView,
  type DraftSummary,
  type CreationReplies,
} from './draft-tracker.js';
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
export async function creationCall<C extends CreationCommand>(
  command: C,
  signal?: AbortSignal,
): Promise<CreationReplies[C['action']]> {
  return execute<CreationReplies[C['action']]>({ kind: 'creation', command }, signal);
}
export class CreationUI {
  private state: Snapshot | null = null;
  private connected = false;
  private drafts: DraftSummary[] = [];
  private readonly tracker = new DraftTracker();
  private current: DraftView | null = null;
  private pageId = 1;
  private edits = 0;
  private saved = 0;
  private saveFailed = false;
  private queue: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly starting = new Set<string>();
  private unloading = false;
  private pollAbort: AbortController | null = null;
  private busy: { id?: string; visit?: number; destination?: string } | null = null;
  private visit = 0;
  private confirmation: { draft: DraftView; revision: number } | null = null;
  private changingType = false;
  private readonly imports = new Map<string, DraftView>();
  private typeChange: Promise<void> = Promise.resolve();
  private loading: { id: string } | null = null;
  private listSignature = '';
  constructor() {
    $('post-add').onclick = () => void this.create();
    $('post-add').setAttribute('aria-label', 'Create');
    $('creation-title').oninput = () => {
      const p = this.page();
      if (p) {
        p.title = $<HTMLInputElement>('creation-title').value;
        if (p.id === this.current?.draft.root)
          $('creation-heading').textContent = p.title || 'Untitled';
        const current = $('creation-pages').querySelector('[aria-current="true"]');
        if (current) current.textContent = p.title;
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
    bindAction($('creation-type-options'), () => this.intent());
    $('creation-post').onchange = () => {
      this.typeChange = this.setType(true);
    };
    $('creation-regular').onchange = () => {
      this.typeChange = this.setType(false);
    };
    fileMenu(
      $('creation-add-files'),
      () => this.page(),
      (files) => void this.addFiles(files),
    );
    bindAction(
      $('creation-new-page'),
      () => this.intent(this.page()),
      () => {
        const d = this.current,
          p = this.page();
        if (!d || !p) return;
        this.pageId = addPage(d.draft, p);
        this.changed();
        this.draw();
      },
    );
    bindAction(
      $('creation-submit'),
      () => this.intent(),
      () => {
        const d = this.current;
        if (!d) return;
        const task = importing({ kind: 'creation', id: d.id, instance: d.instance });
        if (task) task.cancel();
        else if (!['Draft', 'Created', 'Bound'].includes(d.phase)) {
          const { id, instance, operation } = d;
          void this.call({ action: 'cancel', id, instance, operation })
            .then(() => this.poll())
            .catch((e) => {
              if (this.inEditor(d) && operation === d.operation) this.error(e);
            });
        } else void this.submit();
      },
    );
    bindAction(
      $('creation-delete'),
      () => this.intent(),
      () => void this.remove(),
    );
    $('creation-password-form').onsubmit = (e) => {
      e.preventDefault();
      void this.publish();
    };
    $('creation-password-dialog').addEventListener('close', () => {
      const bound = this.confirmation?.draft;
      this.confirmation = null;
      if (bound?.result && !this.busy) {
        this.finishDraft(bound, bound);
        void this.poll();
      }
      $<HTMLInputElement>('creation-password').value = '';
      $<HTMLInputElement>('creation-confirm').value = '';
    });
    window.addEventListener('hashchange', () => {
      this.visit++;
      if (!location.hash.startsWith('#/create/')) void this.flush().catch((e) => this.error(e));
      // Returning to the same ID while a command completes is a new visit.
      if (
        this.busy &&
        this.current &&
        this.inEditor(this.current) &&
        this.loading?.id !== this.current.id
      )
        void this.load(this.current.id);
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
  private title(d: DraftSummary) {
    return rootTitle(d) || 'Untitled';
  }
  private page() {
    return this.current?.draft.pages.find((p) => p.id === this.pageId);
  }
  private error(e: unknown) {
    $('creation-error').textContent = String(e);
  }
  private async call<C extends CreationCommand>(
    command: C,
    signal?: AbortSignal,
    relevant?: () => boolean,
  ): Promise<CreationReplies[C['action']]> {
    const request = this.tracker.begin(
      command,
      this.current,
      !!this.current && this.canRefresh(this.current),
    );
    let reply: CreationReplies[C['action']];
    try {
      reply = await creationCall(command, signal);
    } finally {
      this.tracker.end(request);
    }
    // A detail from a previous visit must not invalidate the editor that replaced it.
    if (relevant && !relevant()) return reply;
    const current = this.current;
    const update = this.tracker.accept(
      request,
      reply,
      current,
      !!current && this.canRefresh(current),
    );
    if (current && update.editor === 'reload') this.reloadRestored(current);
    if (current && update.editor === 'finish') this.finishDraft(current);
    if (update.retry) return this.call(command, signal, relevant);
    return reply;
  }
  async profileDraft(): Promise<string | undefined> {
    const { drafts } = await this.call({ action: 'list' });
    return drafts.find((d) => d.profile && !d.result)?.id;
  }
  private resumeEditing() {
    const d = this.current;
    const update = d && this.tracker.invalidatedBy(d);
    if (d && update && this.canRefresh(d)) {
      if (update === 'finish') this.finishDraft(d);
      else {
        this.tracker.forget(d.id);
        this.reloadRestored(d);
      }
    }
    this.status();
  }
  private setBusy(busy: boolean, draft?: DraftView) {
    this.busy = busy ? (draft ? { id: draft.id } : { visit: this.visit }) : null;
    if (busy) this.status();
    else this.resumeEditing();
    return this.busy;
  }
  async create(profile = false) {
    if (this.busy || !this.connected) return;
    const origin = location.hash,
      opening = this.setBusy(true)!;
    const here = () => this.visit === opening.visit && location.hash === origin;
    try {
      await this.flushPending();
      const listing = this.tracker.listing;
      let d: DraftView = await this.call({
        action: 'create_draft',
        ...(profile ? { profile: true } : {}),
      });
      if (this.current?.id === d.id) {
        if (here()) location.hash = '#/create/' + d.id;
        return;
      }
      // A new draft can already have been edited or removed in another tab.
      // Reconcile an overlapping list by reading, never by creating a second draft.
      if (listing !== this.tracker.listing) {
        const latest = this.tracker.listing.get(d.id);
        if (!latest || olderDraft(d, latest) || incompatible(d, latest))
          d = await this.call({ action: 'get_draft', id: d.id });
      }
      this.drafts = [...this.drafts.filter((existing) => existing.id !== d.id), d];
      this.drawLists();
      if (!here()) return;
      this.current = d;
      this.error(d.error);
      this.edits = this.saved = 0;
      this.pageId = d.draft.root;
      location.hash = `#/create/${d.id}`;
      this.draw();
    } catch (e) {
      if (profile) throw e;
      if (here()) this.error(e);
    } finally {
      this.setBusy(false);
      if (opening.destination && here()) location.hash = opening.destination;
    }
  }
  private changed() {
    this.edits++;
    this.saveFailed = false;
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
    const save = this.queue.then(async () => {
      if (this.current !== d || this.edits === this.saved) return;
      const edit = this.edits,
        listing = this.tracker.listing,
        copy = structuredClone(d);
      const result: DraftView = await this.call({
        action: 'save_draft',
        id: d.id,
        instance: d.instance,
        revision: d.revision,
        post: copy.post,
        copy_files: copy.copy_files,
        draft: copy.draft,
      }).catch((error) => {
        if (this.current === d) {
          this.saveFailed = true;
          this.status();
        }
        throw error;
      });
      const update =
        this.current === d
          ? this.tracker.afterSave(d, result, listing, edit !== this.edits)
          : 'saved';
      if (update !== 'saved') {
        // A late list might still describe a previous copy. Preserve the
        // revision accepted for this editor if there is another edit queued.
        if (d.instance !== undefined && result.instance === d.instance) {
          d.revision = result.revision;
          d.operation = result.operation;
        }
        if (update !== 'pending') {
          this.saved = edit;
          if (update === 'finish') this.finishDraft(d);
          else this.reloadRestored(d);
        } else {
          this.saveFailed = true;
          this.status();
        }
        throw Error('Draft changed; reload it before continuing');
      }
      if (this.saveFailed || d.error) this.error(result.error);
      d.error = result.error;
      this.saveFailed = false;
      d.revision = result.revision;
      d.operation = result.operation;
      this.saved = edit;
      if (this.current === d)
        $('creation-status').textContent = this.edits === this.saved ? 'Draft saved' : 'Saving…';
      this.updateDraftList(d);
    });
    // Report failure to the caller without blocking the next save or draft.
    this.queue = save.catch(() => {});
    return save;
  }
  private updateDraftList(d: DraftView) {
    this.drafts = this.drafts.map((entry) => (entry.id === d.id ? d : entry));
    this.drawLists();
  }
  private intent(parent?: Page) {
    const d = this.current;
    if (!d) return '';
    const task = importing({ kind: 'creation', id: d.id, instance: d.instance });
    if (task) return { target: task };
    // A replacement swaps the draft. Local edits mutate it in place.
    // A save only changes the revision, a new attempt changes the operation.
    return !['Draft', 'Created', 'Bound'].includes(d.phase)
      ? { target: d.draft, version: `cancel/${d.operation}` }
      : {
          target: parent ?? d.draft,
          version: `${this.tracker.attempt(d.id)?.serial}/${this.edits}`,
        };
  }
  private async setType(post: boolean) {
    const d = this.current;
    if (!d) return;
    this.changingType = true;
    this.status();
    try {
      await this.flush();
      const next: DraftView = await this.call({
        action: 'save_draft',
        id: d.id,
        instance: d.instance,
        revision: d.revision,
        post,
        copy_files: true,
        draft: d.draft,
      });
      if (this.current !== d) return;
      Object.assign(d, next);
      this.updateDraftList(d);
      this.pageId = d.draft.root;
      this.error(d.error);
      this.draw();
      void this.poll();
    } catch (e) {
      // Loading another editor waits for this change, but a poll can already
      // have refreshed the same editor with a conflicting remote revision.
      const current = this.current;
      if (current?.id === d.id && current.instance === d.instance) {
        this.error(e);
        $<HTMLInputElement>('creation-post').checked = current.post;
        $<HTMLInputElement>('creation-regular').checked = !current.post;
      }
    } finally {
      this.changingType = false;
      this.resumeEditing();
    }
  }
  private async addFiles(files: File[]) {
    const d = this.current,
      p = this.page();
    if (!d || !p || this.imports.has(d.id)) return;
    this.imports.set(d.id, d);
    this.status();
    try {
      await this.flushPending();
      const value = await importFiles(
        { kind: 'creation', id: d.id, instance: d.instance },
        p.id,
        d.revision,
        files,
        () => this.status(),
      );
      d.revision = value.revision;
      d.draft = value.draft;
      d.error = '';
      this.updateDraftList(d);
      if (this.current === d) {
        this.error('');
        this.draw();
      }
      void this.poll();
    } catch (e) {
      if (this.current === d) this.error(e);
    } finally {
      this.imports.delete(d.id);
      this.resumeEditing();
    }
  }
  private reopened(d: DraftSummary) {
    return this.loading?.id === d.id || (this.current?.id === d.id && this.current !== d);
  }
  private async discard(d: DraftSummary) {
    const { id, revision, result } = d;
    await this.call({
      action: 'delete_draft',
      id,
      instance: d.instance,
      revision,
      expected_result: result ?? undefined,
    });
    if (this.reopened(d)) return;
    this.drafts = this.drafts.filter((entry) => entry.id !== id);
    this.drawLists();
  }
  private cleanup(d: DraftSummary) {
    // Cleanup is optional once the post or torrent exists. Never retry
    // unconditionally: the draft may already have been restored from backup.
    return this.discard(d).catch(() => {});
  }
  private leaveDraft(d: DraftView, destination: string) {
    if (this.reopened(d)) return;
    this.tracker.forget(d.id);
    if (this.current !== d) return;
    this.current = null;
    if (location.hash !== '#/create/' + d.id) return;
    // Retire the draft immediately. Only defer its redirect while another
    // draft is being created from this same visit.
    if (this.busy?.visit === this.visit) this.busy.destination = destination;
    else location.hash = destination;
  }
  private async remove() {
    const d = this.current;
    if (!d || this.busy) return;
    this.setBusy(true, d);
    try {
      try {
        await this.flush();
      } catch (error) {
        // Explicit discard may release local edits to a deleted or replaced copy.
        // Never send that discard to its replacement.
        const { drafts } = await this.call({ action: 'list' });
        if (drafts.some((entry) => entry.id === d.id && entry.instance === d.instance)) throw error;
        this.leaveDraft(d, '#/library');
        return;
      }
      await this.discard(d);
      this.leaveDraft(d, '#/library');
    } catch (e) {
      if (this.inEditor(d)) this.error(e);
    } finally {
      this.setBusy(false);
    }
  }
  private inEditor(d: DraftView, revision = d.revision) {
    return this.current === d && d.revision === revision && location.hash === '#/create/' + d.id;
  }
  private async submit() {
    const d = this.current;
    if (!d || this.busy) return;
    const attempt = this.tracker.attempt(d.id);
    this.setBusy(true, d);
    try {
      await this.flush();
      if (!this.inEditor(d) || this.tracker.attempt(d.id) !== attempt) return;
      if (d.post) {
        this.confirmation = { draft: d, revision: d.revision };
        $('creation-password-error').textContent = '';
        $<HTMLButtonElement>('creation-password-submit').disabled = false;
        $('creation-confirm-field').hidden = !!this.state?.publishing.has_key;
        $<HTMLInputElement>('creation-confirm').required = !this.state?.publishing.has_key;
        $<HTMLDialogElement>('creation-password-dialog').showModal();
      } else {
        await this.call({
          action: 'create_torrent',
          id: d.id,
          instance: d.instance,
          revision: d.revision,
        });
        // The reply only acknowledges the job. A previous list can still say Draft.
        this.starting.add(d.id);
        this.pollAbort?.abort();
        void this.poll();
      }
    } catch (e) {
      if (this.inEditor(d)) this.error(e);
    } finally {
      this.setBusy(false);
    }
  }
  private async publish() {
    if (!this.confirmation || this.busy) return;
    const { draft: d, revision } = this.confirmation;
    if (d.result) return;
    const dialog = $<HTMLDialogElement>('creation-password-dialog');
    this.setBusy(true, d);
    $<HTMLButtonElement>('creation-password-submit').disabled = true;
    const password = $<HTMLInputElement>('creation-password').value;
    try {
      await this.flush();
      if (!dialog.open || !this.inEditor(d, revision)) return;
      const result = await this.call({
        action: 'bind_post',
        id: d.id,
        instance: d.instance,
        revision,
        password,
        confirmation: $<HTMLInputElement>('creation-confirm').value,
      });
      d.result = result.id;
      await execute({
        kind: 'publishing',
        command: {
          action: 'publish',
          id: result.id,
          instance: result.instance,
          revision: result.revision,
          password,
        },
      });
      dialog.close();
      await this.cleanup(d);
      this.leaveDraft(d, `#/own/${result.id}/read`);
      void this.poll();
    } catch (e) {
      $('creation-password-error').textContent = String(e);
    } finally {
      this.setBusy(false);
      $<HTMLButtonElement>('creation-password-submit').disabled = !!d.result && dialog.open;
      $<HTMLInputElement>('creation-password').value = '';
      $<HTMLInputElement>('creation-confirm').value = '';
    }
  }
  private canRefresh(d: DraftView, remote?: DraftSummary) {
    // Binding creates the post before publication. Keep the error visible even
    // if another tab removes or restores the draft before the dialog is dismissed.
    return (
      !this.unloading &&
      this.current === d &&
      this.edits === this.saved &&
      !this.imports.has(d.id) &&
      this.busy?.id !== d.id &&
      // A newer revision can already reflect the type change in flight.
      (!this.changingType || (!!remote && !remote.result && remote.revision > d.revision)) &&
      !(d.result && this.confirmation?.draft === d)
    );
  }
  private reloadRestored(d: DraftView) {
    this.current = null;
    if (location.hash === '#/create/' + d.id) void this.load(d.id);
  }
  private finishDraft(d: DraftView, remote?: DraftSummary) {
    if (!this.canRefresh(d)) return;
    const { result, post } = remote ?? d;
    d.result = result;
    if (remote) {
      if (!this.inEditor(d)) return;
      void this.cleanup(remote);
    }
    this.leaveDraft(d, result ? (post ? '#/own/' : '#/library/') + result : '#/library');
  }
  private async poll() {
    if (!this.connected || this.unloading || (this.pollAbort && !this.pollAbort.signal.aborted))
      return;
    const controller = new AbortController();
    this.pollAbort = controller;
    try {
      // A local create, edit or deletion can finish before this list returns.
      const previous = this.drafts,
        polled = this.current,
        settled = polled && this.canRefresh(polled);
      const { drafts } = await this.call({ action: 'list' }, controller.signal);
      if (controller.signal.aborted || this.unloading || this.drafts !== previous) return;
      this.starting.clear();
      this.drafts = drafts;
      const d = this.current,
        remote = this.drafts.find((x) => x.id === d?.id);
      // A list requested before opening the draft cannot settle its outcome.
      if (d && polled !== d) return this.updateDraftList(d);
      if (
        d &&
        remote &&
        (olderDraft(remote, d) || (remote.revision === d.revision && incompatible(remote, d)))
      ) {
        // A poll that overlapped opening or saving can be out of date. A new
        // poll of the same settled editor can instead reveal a restored copy.
        if (!settled || !this.canRefresh(d)) return this.updateDraftList(d);
        this.tracker.forget(d.id);
        this.reloadRestored(d);
        this.drawLists();
        return;
      }
      this.drawLists();
      if (d && this.canRefresh(d, remote)) {
        if (!remote || remote.result) {
          this.finishDraft(d, remote);
          return;
        }
        const changed = d.revision !== remote.revision;
        if (changed) {
          const revision = d.revision;
          const fresh: DraftView | null = await this.call(
            { action: 'get_draft', id: d.id },
            controller.signal,
            () => this.current === d && !controller.signal.aborted,
          ).catch((error) => {
            if (this.canRefresh(d, remote) && this.inEditor(d, revision)) throw error;
            return null;
          });
          if (
            fresh &&
            !controller.signal.aborted &&
            this.canRefresh(d, fresh) &&
            fresh.revision > d.revision
          ) {
            this.current = fresh;
            this.error(fresh.error);
            if (!fresh.post || !this.page()) this.pageId = fresh.draft.root;
            this.draw();
          }
        } else {
          d.phase = remote.phase;
          if (d.error !== remote.error) {
            if (remote.error || $('creation-error').textContent === d.error)
              this.error(remote.error);
            d.error = remote.error;
          }
          d.done = remote.done;
          d.total = remote.total;
          d.operation = remote.operation;
          this.status();
        }
      }
    } catch (e) {
      if (!controller.signal.aborted && !this.unloading && location.hash.startsWith('#/create/'))
        this.error(e);
    } finally {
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
    const draftId = active ? route[2] : undefined;
    if (draftId && route.length > 3) history.replaceState(history.state, '', '#/create/' + draftId);
    if (this.loading?.id !== draftId) this.loading = null;
    const retired = this.busy?.visit === this.visit && this.busy.destination;
    if (draftId && this.current?.id !== draftId && !this.loading && !retired)
      void this.load(draftId);
    this.status();
    if (connected && !before) void this.poll();
    this.drawLists();
    if (this.drafts.some((d) => !d.result && d.post && !d.profile)) $('no-posts').hidden = true;
    if (this.drafts.some((d) => !d.result && !d.post)) $('empty').hidden = true;
    for (const a of $('creation-post-drafts').querySelectorAll<HTMLAnchorElement>('a'))
      a.setAttribute('aria-current', a.hash === location.hash ? 'page' : 'false');
  }
  private async load(id: string) {
    // The same draft can be requested again while a previous response is in flight.
    const request = { id };
    this.loading = request;
    this.status();
    const active = () => this.loading === request && location.hash === `#/create/${id}`;
    try {
      await this.flushPending();
      if (!active()) return;
      // A legacy alias can resolve after the import has already left the map.
      // Keep the objects that receive the committed revisions across the read.
      const before = this.drafts;
      const pending = new Map(this.imports);
      // A pending action can keep this editor alive after navigation. A
      // different editor, even for the same ID, owns its own observations.
      const retained = this.current?.id === id && this.current;
      const relevant = () => active() || this.current === retained;
      const loaded: DraftView =
        pending.get(id) ?? (await this.call({ action: 'get_draft', id }, undefined, relevant));
      if (!active()) return;
      const original = pending.get(loaded.id);
      const d = original && original.revision >= loaded.revision ? original : loaded;
      // A newer list can acknowledge a job while this editor is still loading.
      // Its rows omit the body and entries, so read the full draft again.
      if (this.drafts !== before) {
        const latest = this.drafts.find((entry) => entry.id === d.id);
        if (latest && (olderDraft(d, latest) || incompatible(d, latest))) {
          void this.load(id);
          return;
        }
      }
      if (d.id !== id) history.replaceState(history.state, '', '#/create/' + d.id);
      this.current = d;
      this.pageId = d.draft.root;
      this.edits = this.saved = 0;
      this.error(d.error);
      this.draw();
    } catch (e) {
      if (!active()) return;
      if (this.current) location.replace('#/create/' + this.current.id);
      this.error(e);
    } finally {
      if (this.loading === request) {
        this.loading = null;
        this.resumeEditing();
      }
    }
  }
  private status() {
    if (this.confirmation && !this.inEditor(this.confirmation.draft, this.confirmation.revision))
      $<HTMLDialogElement>('creation-password-dialog').close();
    const d = this.current && this.inEditor(this.current) ? this.current : null,
      task = d && importing({ kind: 'creation', id: d.id, instance: d.instance }),
      working = !!task || (!!d && !['Draft', 'Created', 'Bound'].includes(d.phase)),
      blocked =
        !d ||
        !!d.result ||
        this.starting.has(d.id) ||
        !this.connected ||
        !!this.busy ||
        this.changingType ||
        !!this.loading ||
        (!task && this.imports.has(d.id));
    for (const input of $('creation-view').querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement | HTMLSelectElement
    >('input,textarea,button,select'))
      input.disabled = blocked || working || input.hasAttribute('data-first-entry');
    const view = $('creation-view');
    if (!d || this.loading) {
      view.setAttribute('data-unavailable', '');
      $('creation-heading').textContent = this.loading ? 'Loading…' : 'Draft unavailable';
      return;
    }
    if (view.hasAttribute('data-unavailable')) {
      view.removeAttribute('data-unavailable');
      $('creation-heading').textContent = this.title(d);
    }
    const submit = $('creation-submit');
    submit.toggleAttribute('disabled', blocked);
    action(submit, working ? 'x' : null, working ? 'Cancel' : 'OK', !working);
    $('creation-status').textContent = task
      ? `Importing · ${size(task.done)} / ${size(task.total)}`
      : working
        ? `${d.phase}${d.total ? ` · ${size(d.done)} / ${size(d.total)}` : ''}`
        : this.edits === this.saved
          ? 'Draft saved'
          : this.saveFailed
            ? 'Not saved'
            : 'Saving…';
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
    for (const [position, { page, entry: e, index }] of entries.entries()) {
      // Regular torrents hide page links. Only reorder visible siblings.
      const above = entries[position - 1];
      const previous = above?.page === page ? above.index : -1;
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
          if (!moveEntryUp(page, index, previous)) return;
          this.changed();
          this.drawEntries();
        },
        'ghost',
      );
      up.toggleAttribute('data-first-entry', previous < 0);
      up.setAttribute('aria-label', `Move ${name} up`);
      row.append(up);
      const remove = button(
        '×',
        () => {
          removeEntry(d.draft, page, index);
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
    this.status();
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
