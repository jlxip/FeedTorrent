// Settings belong to a post, not to the current page or dialog.
import { SettingsConflict } from './services.js';
import { activeImages } from './images.js';
import type { OwnPost } from './publishing.js';
import type { Command, Post, PostConfig, PostMode, Snapshot } from './types.js';

type Field = 'name' | 'mode' | 'limit' | 'policy';
type Policy = 'inherit' | 'always' | 'ask';
// Editing again creates a new object. A response can retire only the exact
// edit it carried. An automatic retry binds its base when it is sent.
interface Edit<T> {
  before: T | undefined;
}
interface Edits {
  name?: Edit<string>;
  mode?: Edit<PostMode>;
  limit?: Edit<number | null>;
  policy?: { before: Policy; owned: boolean; instance?: string };
}
type Values = Partial<PostConfig> | Policy;
type Receipt = Pick<Snapshot, 'snapshot_epoch' | 'snapshot_serial'> & { after: number };
interface Draft {
  subscription?: string;
  owner?: OwnPost;
  edits: Edits;
  conflict?: SettingsConflict;
  name: string;
  mode: PostMode;
  limit: string;
  unlimited: boolean;
  policy: Policy;
  busy: false | 'subscription' | 'policy' | 'refresh';
  receipt?: Receipt & { values: Values; done?: () => void };
  error: string;
  timer?: ReturnType<typeof setTimeout>;
}
interface Target {
  id?: string;
  followed: boolean;
  route: string;
}
interface Host {
  send: (command: Command) => Promise<Receipt>;
  sync: () => Promise<boolean>;
  remove: (id: string, trigger: HTMLElement) => void;
}
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
let snapshot: Snapshot | null = null,
  connected = false,
  host: Host;
let selected: Target | null = null;
const drafts = new Map<string, Draft>();
// An acknowledged edit may restrict the last complete view, never grant access.
export function pendingImagePolicy(id: string) {
  const values = drafts.get(id)?.receipt?.values;
  return typeof values === 'string' ? values : undefined;
}
const removing = new Map<string, 'own' | 'followed'>();
const awaitingSnapshot = new Set<string>();
const dialog = () => $<HTMLDialogElement>('reader-settings-dialog');
const followed = (id: string) => snapshot?.posts.find((post) => post.id === id);
const owned = (id: string) => snapshot?.publishing.posts.find((post) => post.id === id);
function target(): Target | null {
  const [, kind, id] = location.hash.split('/');
  if ((kind === 'posts' || kind === 'own') && id && awaitingSnapshot.has(id)) return null;
  if (kind === 'own' && id && owned(id)) return { id, followed: false, route: location.hash };
  if (kind === 'posts' && id && followed(id)) return { id, followed: true, route: location.hash };
  if (kind === 'library' && activeImages()?.hasExternal)
    return { followed: false, route: location.hash };
  return null;
}
function rebase(id: string): Draft {
  const post = followed(id),
    policy = snapshot?.image_preferences.posts[id] || 'inherit';
  let draft = drafts.get(id);
  if (!draft) {
    draft = {
      subscription: snapshot?.subscriptions?.[id],
      owner: owned(id),
      edits: {},
      name: '',
      mode: 'current_catalog',
      limit: '8',
      unlimited: false,
      policy: 'inherit',
      busy: false,
      error: '',
    };
    drafts.set(id, draft);
  }
  // Only the fields actually saved must wait for a fresh observation.
  const expected = draft.receipt?.values;
  const pending = typeof expected === 'object' ? expected : {};
  if (!draft.edits.name && !('name' in pending)) draft.name = post?.local_name || '';
  if (!draft.edits.mode && !('mode' in pending)) draft.mode = post?.mode || 'current_catalog';
  if (!draft.edits.limit && !('automatic_limit' in pending)) {
    draft.unlimited = post?.automatic_limit === null;
    draft.limit = String(post?.automatic_limit == null ? 8 : post.automatic_limit / 1048576);
  }
  if (typeof expected !== 'string' && !draft.edits.policy) draft.policy = policy;
  return draft;
}
function validLimit(draft: Draft) {
  const mib = Number(draft.limit);
  return (
    draft.unlimited ||
    (Number.isSafeInteger(mib) && mib >= 1 && Number.isSafeInteger(mib * 1048576))
  );
}
function fill(draft: Draft) {
  $<HTMLInputElement>('reader-post-name').value = draft.name;
  $<HTMLSelectElement>('reader-post-mode').value = draft.mode;
  $<HTMLInputElement>('reader-post-limit').value = draft.limit;
  $<HTMLInputElement>('reader-post-unlimited').checked = draft.unlimited;
  $<HTMLSelectElement>('reader-image-policy').value = draft.policy;
}
function refresh() {
  const current = target();
  for (const button of document.querySelectorAll<HTMLButtonElement>('.reader-settings')) {
    button.hidden = !current;
    button.disabled = !connected || !snapshot?.ready;
    button.setAttribute('aria-label', current?.id ? 'Post settings' : 'Reader settings');
  }
  if (!dialog().open || !selected) return;
  if (
    selected.route !== location.hash ||
    (selected.id && (!current || current.id !== selected.id))
  ) {
    dialog().close();
    return;
  }
  const post = selected.id ? followed(selected.id) : undefined,
    draft = selected.id ? rebase(selected.id) : null;
  if (draft) fill(draft);
  $('reader-following-settings').hidden = !selected.followed;
  $('reader-image-policy-field').hidden = !selected.id;
  $('reader-settings-title').textContent = selected.id ? 'Post settings' : 'Reader settings';
  $<HTMLInputElement>('reader-post-magnet').value = post?.magnet || '';
  const ready = connected && !!snapshot?.ready && !(selected.id && removing.has(selected.id));
  for (const input of dialog().querySelectorAll<HTMLInputElement | HTMLSelectElement>(
    'input:not([readonly]),select',
  ))
    input.disabled = !ready;
  $<HTMLInputElement>('reader-post-limit').disabled = !ready || !!draft?.unlimited;
  const invalid = !!draft?.edits.limit && !validLimit(draft);
  $<HTMLInputElement>('reader-post-limit').setAttribute('aria-invalid', String(invalid));
  const error = draft?.error || (invalid ? 'Enter a positive whole MiB limit' : '');
  $('reader-settings-error').textContent = error;
  $('reader-settings-error').hidden = !error;
  const status = $('reader-settings-status');
  status.hidden = !draft;
  status.textContent = draft?.busy ? 'Saving…' : draft && pending(draft) ? 'Not saved' : 'Saved';
  const remove = $<HTMLButtonElement>('reader-post-remove');
  remove.hidden = !selected.followed;
  remove.disabled = !ready;
  $('reader-load-images').hidden = !activeImages()?.pendingExternal;
}
function pending({ edits }: Draft) {
  return !!(edits.name || edits.mode || edits.limit || edits.policy);
}
function hasConfig(draft: Draft) {
  const { name, mode, limit } = draft.edits;
  return !!(name || mode || (limit && validLimit(draft)));
}
function edit<T>(previous: Edit<T> | undefined, current: T | undefined): Edit<T> {
  return { before: previous?.before === undefined ? current : previous.before };
}
function changed(field: Field, immediate = false) {
  const id = selected?.id;
  if (!id) return;
  const draft = rebase(id),
    { edits } = draft,
    post = followed(id);
  // A new edit of the contested field adopts the latest visible value.
  if (draft.conflict?.field === field) {
    delete edits[field];
    draft.conflict = undefined;
  }
  const accepted = draft.receipt?.values;
  const base = {
    name: post?.local_name,
    mode: post?.mode,
    automatic_limit: post?.automatic_limit,
    ...(typeof accepted === 'object' ? accepted : {}),
  };
  switch (field) {
    case 'name':
      edits.name = edit(edits.name, base.name);
      draft.name = $<HTMLInputElement>('reader-post-name').value;
      break;
    case 'mode':
      edits.mode = edit(edits.mode, base.mode);
      draft.mode = $<HTMLSelectElement>('reader-post-mode').value as PostMode;
      break;
    case 'limit':
      edits.limit = edit(edits.limit, base.automatic_limit);
      draft.limit = $<HTMLInputElement>('reader-post-limit').value;
      draft.unlimited = $<HTMLInputElement>('reader-post-unlimited').checked;
      break;
    case 'policy':
      edits.policy = edits.policy
        ? { ...edits.policy }
        : {
            before:
              typeof accepted === 'string'
                ? accepted
                : snapshot?.image_preferences.posts[id] || 'inherit',
            owned: !!owned(id),
            instance: owned(id)?.instance,
          };
      draft.policy = $<HTMLSelectElement>('reader-image-policy').value as Policy;
  }
  draft.error = draft.conflict?.message || '';
  clearTimeout(draft.timer);
  if (immediate) void flush(id);
  else draft.timer = setTimeout(() => void flush(id), 400);
  refresh();
}

interface Write {
  command: Extract<Command, { type: 'configure_post' | 'set_image_preferences' }>;
  edits: Edits;
  values: Values;
}
function configuration(id: string, post: Post, draft: Draft): Write {
  const { name, mode, limit } = draft.edits;
  const config: PostConfig = {
    name: name?.before ?? post.local_name,
    mode: mode?.before ?? post.mode,
    automatic_limit: limit?.before === undefined ? post.automatic_limit : limit.before,
  };
  // Only edits in this request participate in the atomic comparison.
  const expected: Partial<PostConfig> = {},
    values: Partial<PostConfig> = {};
  if (name) {
    expected.name = name.before = config.name;
    values.name = draft.name.trim();
  }
  if (mode) {
    expected.mode = mode.before = config.mode;
    values.mode = draft.mode;
  }
  const valid = limit && validLimit(draft) ? limit : undefined;
  if (valid) {
    expected.automatic_limit = valid.before = config.automatic_limit;
    values.automatic_limit = draft.unlimited ? null : Number(draft.limit) * 1048576;
  }
  return {
    command: {
      type: 'configure_post',
      id,
      config: { ...config, ...values },
      subscription: draft.subscription,
      expected: draft.subscription ? expected : undefined,
    },
    edits: { name, mode, limit: valid },
    values,
  };
}

function imagePolicy(id: string, draft: Draft, policy: NonNullable<Edits['policy']>): Write {
  return {
    command: {
      type: 'set_image_preferences',
      subscription: policy.owned ? undefined : draft.subscription,
      instance: policy.instance,
      expected: snapshot?.subscriptions
        ? { policy: policy.before === 'inherit' ? null : policy.before, owned: policy.owned }
        : undefined,
      update: { scope: 'post', id, policy: draft.policy === 'inherit' ? null : draft.policy },
    },
    edits: { policy },
    values: draft.policy,
  };
}

// A queued edit starts at the value just accepted, even before the next GET.
function remaining<T>(
  current: Edit<T> | undefined,
  sent: Edit<T> | undefined,
  value: T | undefined,
) {
  if (!sent || !current) return current;
  if (current === sent) return undefined;
  current.before = value;
  return current;
}
function acknowledge(current: Edits, { edits, values }: Write) {
  if (typeof values === 'string') {
    if (current.policy === edits.policy) delete current.policy;
    else if (current.policy) current.policy.before = values;
    return;
  }
  current.name = remaining(current.name, edits.name, values.name);
  current.mode = remaining(current.mode, edits.mode, values.mode);
  current.limit = remaining(current.limit, edits.limit, values.automatic_limit);
}

// A failed refresh retries only the read, never the accepted write.
async function readBack(id: string, draft: Draft) {
  const receipt = draft.receipt!;
  const confirmed = new Promise<void>((resolve) => {
    receipt.done = resolve;
  });
  try {
    await Promise.race([host.sync(), confirmed]);
  } catch (error) {
    if (draft.receipt) throw error;
  }
  if (drafts.get(id) === draft && draft.receipt) throw Error('Post settings unavailable');
}
async function save(id: string, draft: Draft, write: Write) {
  const { command, edits, values } = write;
  try {
    const receipt = await host.send(command);
    if (drafts.get(id) !== draft) return;
    draft.receipt = { ...receipt, values };
  } catch (error) {
    if (error instanceof SettingsConflict) throw error;
    if (error instanceof Error && 'settings_conflict' in error)
      throw new SettingsConflict(
        error.message,
        error.settings_conflict as SettingsConflict['field'],
      );
    const fresh = await host.sync().catch(() => false);
    if (drafts.get(id) !== draft) return;
    if (!fresh || !settingsConfirmed(id, values, false)) {
      // Only a read of the original values permits rebasing a rejected
      // request. Neither a lost reply nor an intervening edit is enough.
      if (
        fresh &&
        command.type === 'configure_post' &&
        command.expected &&
        settingsConfirmed(id, command.expected, false)
      ) {
        for (const key of ['name', 'mode', 'limit'] as const) {
          const sent = edits[key];
          if (sent && draft.edits[key] === sent) sent.before = undefined;
        }
      }
      throw error;
    }
  }
  acknowledge(draft.edits, write);
  if (draft.receipt) await readBack(id, draft);
}

async function flush(id: string) {
  const draft = drafts.get(id);
  if (!draft || draft.conflict || removing.has(id) || awaitingSnapshot.has(id)) return;
  clearTimeout(draft.timer);
  if (draft.busy || (!draft.receipt && !pending(draft))) return;
  if (!connected || !snapshot?.ready) {
    draft.error = 'Server disconnected. Restart FeedTorrent to reconnect.';
    refresh();
    return;
  }
  if (replaced(id, draft)) return;
  const post = !snapshot.post_error && hasConfig(draft) && followed(id);
  const policy = (followed(id) || owned(id)) && draft.edits.policy;
  if (!draft.receipt && !post && !policy) return;
  draft.busy = draft.receipt ? 'refresh' : post ? 'subscription' : 'policy';
  draft.error = '';
  refresh();
  try {
    if (draft.receipt) await readBack(id, draft);
    else {
      if (post) await save(id, draft, configuration(id, post, draft));
      // Capture the policy only when its own request can start.
      if (
        policy &&
        draft.edits.policy &&
        (followed(id) || owned(id)) &&
        drafts.get(id) === draft &&
        !replaced(id, draft) &&
        !removing.has(id) &&
        !awaitingSnapshot.has(id)
      ) {
        draft.busy = 'policy';
        await save(id, draft, imagePolicy(id, draft, draft.edits.policy));
      }
    }
  } catch (error) {
    if (error instanceof SettingsConflict) {
      if (error.field === 'subscription') {
        // A stale target can never be made current by editing a field.
        if (drafts.get(id) === draft) {
          awaitingSnapshot.add(id);
          readerSettingsRemoved(id, draft.busy === 'policy' && !!draft.edits.policy?.owned);
        }
      } else {
        draft.conflict = error;
        draft.error = error.message;
      }
      await host.sync().catch(() => {});
    } else {
      draft.error = String(error);
    }
  } finally {
    draft.busy = false;
    if (drafts.get(id) === draft) rebase(id);
    refresh();
  }
  if (drafts.get(id) !== draft) return;
  if (!draft.conflict && draft.error && (pending(draft) || draft.receipt !== undefined))
    draft.timer = setTimeout(() => void flush(id), 2000);
  if (!draft.error && (draft.edits.policy || hasConfig(draft))) void flush(id);
}
async function waitForSave(draft: Draft, deadline: number) {
  while (draft.busy && pending(draft) && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 25));
  if (draft.busy && pending(draft)) throw Error('Post settings are still saving.');
}
export async function flushReaderSettings() {
  const deadline = Date.now() + 10000;
  for (const [id, draft] of drafts) {
    await waitForSave(draft, deadline);
    if (!pending(draft)) continue;
    void flush(id);
    await waitForSave(draft, deadline);
    if (pending(draft)) throw Error(draft.error || 'Fix post settings before updating.');
  }
}
export function settingsButton(prefix: string) {
  const button = document.createElement('button');
  button.type = 'button';
  button.id = prefix + '-settings';
  button.className = 'btn reader-settings';
  button.dataset.variant = 'ghost';
  button.dataset.size = 'icon-sm';
  button.setAttribute('aria-label', 'Post settings');
  button.hidden = true;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }))
    svg.setAttribute(key, value);
  svg.innerHTML =
    '<path d="m9.7 4.2.5-2.2h3.6l.5 2.2 1.5.9 2.2-.7 1.8 3.2-1.7 1.5v1.8l1.7 1.5-1.8 3.2-2.2-.7-1.5.9-.5 2.2h-3.6l-.5-2.2-1.5-.9-2.2.7-1.8-3.2 1.7-1.5V9.1L4.3 7.6l1.8-3.2 2.2.7z" transform="translate(0 2)"/><circle cx="12" cy="12" r="3"/>';
  button.append(svg);
  return button;
}
export function initReaderSettings(value: Host) {
  host = value;
  document.addEventListener('click', (event) => {
    if (!(event.target as Element).closest('.reader-settings')) return;
    const current = target();
    if (!current || !connected || !snapshot?.ready) return;
    selected = current;
    if (current.id) fill(rebase(current.id));
    dialog().showModal();
    refresh();
  });
  $('reader-settings-form').onsubmit = (event) => {
    event.preventDefault();
    if (selected?.id) void flush(selected.id);
  };
  $('reader-post-name').oninput = () => changed('name');
  $('reader-post-limit').oninput = () => changed('limit');
  $('reader-post-mode').onchange = () => changed('mode', true);
  $('reader-post-unlimited').onchange = () => changed('limit', true);
  $('reader-image-policy').onchange = () => changed('policy', true);
  $('reader-load-images').onclick = () => {
    const images = activeImages();
    if (selected?.route === location.hash && images?.pendingExternal) {
      images.loadExternal();
      dialog().close();
    }
  };
  $('reader-post-remove').onclick = () => {
    const id = selected?.id;
    if (id) host.remove(id, $('reader-post-remove'));
  };
  dialog().addEventListener('close', () => {
    const id = selected?.id;
    selected = null;
    if (id && !drafts.get(id)?.error) void flush(id);
  });
  window.addEventListener('hashchange', () => {
    if (dialog().open) dialog().close();
    refresh();
  });
  document.addEventListener('reader-images-change', refresh);
}
// A notification received after a write can have been sent before it. It may
// unblock a queued edit only if it reflects the accepted values. A GET started
// after the write may already reflect someone else's later changes.
function settingsConfirmed(id: string, expected: Values, fromRead: boolean) {
  const post = followed(id);
  if (typeof expected === 'string')
    return (
      !!(post || owned(id)) &&
      (fromRead || (snapshot?.image_preferences.posts[id] || 'inherit') === expected)
    );
  return (
    !!post &&
    !snapshot?.post_error &&
    (fromRead ||
      ((expected.name === undefined || post.local_name === expected.name) &&
        (expected.mode === undefined || post.mode === expected.mode) &&
        (expected.automatic_limit === undefined ||
          post.automatic_limit === expected.automatic_limit)))
  );
}
function replaced(id: string, draft: Draft) {
  const instance = snapshot?.subscriptions?.[id];
  return (
    (draft.subscription !== undefined &&
      instance !== undefined &&
      draft.subscription !== instance) ||
    (draft.edits.policy?.instance !== undefined &&
      owned(id)?.instance !== draft.edits.policy.instance)
  );
}

export function readerSettingsState(
  state: Snapshot | null,
  online: boolean,
  sequence: number,
  lastRead: number,
) {
  const previous = connected && snapshot?.ready ? snapshot : null;
  const complete = online && state?.ready && !state.post_error && !state.publishing.error;
  const fresh = complete && state !== snapshot;
  snapshot = state;
  connected = online;
  // A new subscription can be identified before the publishing service
  // recovers. Absence, on the other hand, needs a complete snapshot.
  if (online && state?.ready)
    for (const [id, draft] of drafts) {
      const owner = owned(id);
      // A restored author can reuse the ID without a subscription or a visible gap.
      if (draft.owner && (owner ? owner.instance !== draft.owner.instance : complete)) {
        readerSettingsRemoved(id, true);
        continue;
      }
      const changed = replaced(id, draft);
      if (owner) draft.owner = owner;
      if (!changed && !complete) continue;
      if (changed && state.publishing.error && draft.edits.policy) awaitingSnapshot.add(id);
      if (complete || owner) draft.owner = owner;
      draft.subscription = state.subscriptions?.[id];
      if (changed || !followed(id)) readerSettingsRemoved(id);
    }
  // Release a pending policy only after adopting the current subscription.
  if (fresh)
    for (const id of awaitingSnapshot) {
      awaitingSnapshot.delete(id);
      if (owned(id)) void flush(id);
      else readerSettingsRemoved(id, true);
    }
  if (online && state?.ready)
    for (const [id, draft] of drafts) {
      const receipt = draft.receipt;
      const confirmed =
        receipt &&
        sequence > receipt.after &&
        // Two delayed notifications may first match the write and then undo it.
        (receipt.snapshot_epoch !== state.snapshot_epoch ||
          receipt.snapshot_serial === undefined ||
          state.snapshot_serial === undefined ||
          state.snapshot_serial >= receipt.snapshot_serial) &&
        settingsConfirmed(id, receipt.values, lastRead > receipt.after);
      if (confirmed) {
        receipt.done?.();
        draft.receipt = undefined;
        draft.error = '';
        clearTimeout(draft.timer);
      }
      const restored =
        !previous ||
        (previous.post_error && !state.post_error) ||
        (followed(id) && !previous.posts.some((post) => post.id === id)) ||
        (owned(id) && !previous.publishing.posts.some((post) => post.id === id));
      if ((restored || confirmed) && (pending(draft) || draft.receipt) && !draft.busy)
        void flush(id);
    }
  refresh();
}

export async function removeReaderPost(
  id: string,
  kind: 'own' | 'followed',
  remove: () => Promise<boolean>,
) {
  const draft = rebase(id);
  removing.set(id, kind);
  refresh();
  let removed = false;
  try {
    // Let a command already sent finish. New edits and retries are suspended
    // until the deletion fails or a snapshot shows this subscription is gone.
    await waitForSave(draft, Date.now() + 10000);
    if (!removing.has(id)) return;
    const refreshed = await remove();
    // The old values cannot be sent back to a possible new subscription.
    if (!refreshed && removing.has(id)) awaitingSnapshot.add(id);
    removed = true;
  } finally {
    // An observed removal already retired this draft. A new Follow can have the same ID.
    if (removing.has(id)) {
      if (removed) readerSettingsRemoved(id, kind === 'own');
      else {
        removing.delete(id);
        void flush(id);
      }
      refresh();
    }
  }
}

function readerSettingsRemoved(id: string, removedOwner = false) {
  // Losing a subscription must not cancel an in-flight owner deletion.
  const deletingOwner =
    removing.get(id) === 'own' && !removedOwner && (owned(id) || !!snapshot?.publishing.error);
  const requested = !deletingOwner && removing.delete(id);
  // Following and owning the same post share the image policy, not the subscription.
  const keepPolicy =
    !removedOwner &&
    (owned(id) || awaitingSnapshot.has(id) || !snapshot?.ready || !!snapshot.publishing.error);
  const draft = drafts.get(id);
  if (draft) {
    const released = draft.conflict && (draft.conflict.field !== 'policy' || !keepPolicy);
    if (released) {
      draft.conflict = undefined;
      draft.error = '';
    }
    const policy = keepPolicy && draft.edits.policy?.owned ? draft.edits.policy : undefined;
    draft.edits = { policy };
    const obsolete = draft.busy === 'subscription' || typeof draft.receipt?.values === 'object';
    const awaitingPolicy = keepPolicy && typeof draft.receipt?.values === 'string';
    if (!awaitingPolicy && (!pending(draft) || obsolete || (requested && !draft.busy))) {
      clearTimeout(draft.timer);
      drafts.delete(id);
      draft.receipt?.done?.();
      // A late subscription response must not hold up the owner's image policy.
      if (policy) {
        draft.edits = {};
        const next = rebase(id);
        next.policy = draft.policy;
        next.edits.policy = policy;
        next.conflict = draft.conflict;
        next.error = draft.conflict?.message || '';
        void flush(id);
      }
    } else if (released && draft.edits.policy) void flush(id);
  }
  if (selected?.id === id && (selected.followed || !keepPolicy)) {
    selected = null;
    dialog().close();
  }
}
