import type { CreationCommand } from './services.js';
import type { Draft, Page } from './draft.js';

export interface DraftView {
  id: string;
  instance?: string;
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
export type DraftSummary = Omit<DraftView, 'draft'> & {
  draft: {
    root: number;
    pages: Pick<Page, 'id' | 'title'>[];
  };
};
export type CreationReplies = {
  list: { drafts: DraftSummary[] };
  create_draft: DraftView;
  get_draft: DraftView;
  save_draft: DraftView;
  delete_draft: { ok: true };
  create_torrent: { ok: true };
  cancel: { ok: true };
  bind_post: { id: string; instance?: string; revision: number };
};
// Preparing a torrent advances its operation without changing the saved revision.
export function olderDraft(
  candidate: Pick<DraftView, 'revision' | 'operation' | 'result'>,
  known: Pick<DraftView, 'revision' | 'operation' | 'result'>,
) {
  if (candidate.revision !== known.revision) return candidate.revision < known.revision;
  if (candidate.operation !== known.operation) return candidate.operation < known.operation;
  return !candidate.result && !!known.result;
}
export function rootTitle(d: DraftSummary) {
  return d.draft.pages.find((p) => p.id === d.draft.root)?.title;
}
// An edited backup can reach the same revision and operation again.
export function incompatible(a: DraftSummary, b: DraftSummary) {
  if (a.instance !== b.instance) return true;
  return (
    a.revision === b.revision &&
    !a.result &&
    !b.result &&
    (a.post !== b.post ||
      a.copy_files !== b.copy_files ||
      a.draft.root !== b.draft.root ||
      rootTitle(a) !== rootTitle(b))
  );
}

type Attempt = { operation: number; serial: number };
type Listing = ReadonlyMap<string, DraftSummary>;
interface Observation {
  listing: Listing;
  known?: Map<string, Attempt>;
  operation?: number;
  detail: boolean;
  editor: DraftView | null;
  revision?: number;
  discarded: Set<string>;
}
type Update = { retry: boolean; editor?: 'reload' | 'finish' };

// Track what was known when a request began. Only list and detail requests
// may be retried. A change to one draft must not cancel an unrelated read.
export class DraftTracker {
  private latest: Listing = new Map();
  private readonly attempts = new Map<string, Attempt>();
  private serial = 0;
  private readonly pending = new Set<Observation>();
  private readonly invalidated = new WeakMap<DraftView, 'reload' | 'finish'>();

  get listing() {
    return this.latest;
  }
  attempt(id: string) {
    return this.attempts.get(id);
  }
  forget(id: string) {
    this.attempts.delete(id);
    this.invalidate(id);
  }
  private invalidate(id: string) {
    for (const request of this.pending) request.discarded.add(id);
  }
  invalidatedBy(d: DraftView) {
    return this.invalidated.get(d);
  }

  begin(command: CreationCommand, editor: DraftView | null, settled: boolean): Observation {
    const list = command.action === 'list',
      detail = command.action === 'get_draft';
    const request: Observation = {
      listing: this.latest,
      known: list ? new Map(this.attempts) : undefined,
      operation: 'id' in command ? this.attempt(command.id)?.operation : undefined,
      detail,
      editor,
      revision: (list || detail) && settled ? editor?.revision : undefined,
      discarded: new Set(),
    };
    this.pending.add(request);
    return request;
  }
  end(request: Observation) {
    this.pending.delete(request);
  }

  // A list may describe an earlier copy. When more edits are pending, their
  // next save will check the same instance and revision at the server again.
  afterSave(d: DraftView, result: DraftView, listing: Listing, hasLaterEdit: boolean) {
    const changed = listing !== this.latest;
    const remote = changed && this.latest.get(d.id);
    const reason = this.invalidatedBy(d);
    if (!reason && !(remote && incompatible(result, remote))) return 'saved';
    this.forget(d.id);
    if (hasLaterEdit) {
      this.invalidated.delete(d);
      return 'pending';
    }
    return reason ?? 'reload';
  }

  private behind(request: Observation, d: DraftSummary) {
    const latest = request.listing !== this.latest && this.latest.get(d.id);
    return !!latest && (olderDraft(d, latest) || incompatible(d, latest));
  }

  // An operation number can go backwards after a restore, but it can also
  // arrive out of order. Compare it to the value known at request time.
  private observe(
    request: Observation,
    d: DraftSummary,
    current: DraftView | null,
    settled: boolean,
  ) {
    const { known, detail, listing, editor, revision } = request;
    const prior = (known || detail) && listing.get(d.id);
    if (prior && (d.revision < prior.revision || incompatible(d, prior))) this.invalidate(d.id);

    // Notice a replacement even if the editor is locked. A lower revision
    // alone is meaningful only if we started with this same settled editor.
    const active = current?.id === d.id && current;
    if ((known || detail) && active && d.instance !== active.instance)
      this.invalidated.set(active, 'reload');
    const before = known ? known.get(d.id)?.operation : request.operation;
    const restored =
      active &&
      settled &&
      (incompatible(d, active) ||
        (editor === active && revision === active.revision && d.revision < active.revision));
    const reset = restored || (before !== undefined && before > d.operation);
    if (reset) this.forget(d.id);
    if ((this.attempt(d.id)?.operation ?? -1) < d.operation)
      this.attempts.set(d.id, { operation: d.operation, serial: ++this.serial });
    return reset && !!active && settled;
  }

  accept(
    request: Observation,
    reply: CreationReplies[CreationCommand['action']],
    current: DraftView | null,
    settled: boolean,
  ): Update {
    const { known, detail, discarded, editor } = request;
    const update: Update = { retry: false };
    if ('drafts' in reply && known) {
      for (const row of reply.drafts) {
        if (!discarded.has(row.id) && this.observe(request, row, current, settled))
          update.editor = 'reload';
        // Invalidate a held press immediately, even when the list must be read again.
        if (this.behind(request, row)) discarded.add(row.id);
        known.delete(row.id);
      }
      for (const id of known.keys()) if (!discarded.has(id)) this.forget(id);
      // The editor can outlive its attempt, including while a save is in flight.
      // Only a list requested for this same editor can confirm its deletion.
      if (
        editor &&
        editor === current &&
        !discarded.has(editor.id) &&
        !reply.drafts.some((row) => row.id === editor.id)
      ) {
        this.invalidated.set(editor, 'finish');
        update.editor = 'finish';
      }
      // Preserve the observations for other IDs even if this list must be
      // read again. A detail can finish before the next list arrives.
      const rows = new Map(reply.drafts.map((d) => [d.id, d]));
      for (const id of discarded) {
        const prior = this.latest.get(id);
        if (prior) rows.set(id, prior);
        else rows.delete(id);
      }
      this.latest = rows;
      update.retry = discarded.size > 0;
    } else if ('operation' in reply) {
      if (discarded.has(reply.id)) return { retry: detail };
      if (this.observe(request, reply, current, settled)) update.editor = 'reload';
      // A lookup of B remains active if the previous editor A went away.
      const active = editor?.id !== reply.id || (editor === current && !update.editor);
      update.retry =
        detail &&
        active &&
        (this.behind(request, reply) ||
          (request.listing !== this.latest && !this.latest.has(reply.id)));
    }
    return update;
  }
}
