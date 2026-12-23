import type { Command, Snapshot } from './types.js';

export interface Publisher {
  key: string;
  name: string;
}

// Matrix SAS emoji table order. These symbols encode the key prefix only.
const emojis = [
  '🐶',
  '🐱',
  '🦁',
  '🐎',
  '🦄',
  '🐷',
  '🐘',
  '🐰',
  '🐼',
  '🐓',
  '🐧',
  '🐢',
  '🐟',
  '🐙',
  '🦋',
  '🌷',
  '🌳',
  '🌵',
  '🍄',
  '🌏',
  '🌙',
  '☁️',
  '🔥',
  '🍌',
  '🍎',
  '🍓',
  '🌽',
  '🍕',
  '🎂',
  '❤️',
  '😀',
  '🤖',
  '🎩',
  '👓',
  '🔧',
  '🎅',
  '👍',
  '☂️',
  '⌛',
  '⏰',
  '🎁',
  '💡',
  '📕',
  '✏️',
  '📎',
  '✂️',
  '🔒',
  '🔑',
  '🔨',
  '☎️',
  '🏁',
  '🚂',
  '🚲',
  '✈️',
  '🚀',
  '🏆',
  '⚽',
  '🎸',
  '🎺',
  '🔔',
  '⚓',
  '🎧',
  '📁',
  '📌',
] as const;
const views = ['name', 'emoji', 'key'] as const;
type PublisherView = (typeof views)[number];
const storageKey = 'publisherViews';
const unsavedViews = new Map<string, PublisherView | null>();
let lastStoredViews: Record<string, PublisherView> = {};

function storedViews(): Record<string, PublisherView> {
  const value = localStorage.getItem(storageKey);
  if (value === null) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function setPublisherView(key: string, view: PublisherView | null) {
  try {
    const stored = storedViews();
    if (view === null) delete stored[key];
    else stored[key] = view;
    localStorage.setItem(storageKey, JSON.stringify(stored));
    lastStoredViews = stored;
    unsavedViews.delete(key);
  } catch {
    unsavedViews.set(key, view);
  }
}

function preferredView(key: string) {
  if (unsavedViews.has(key)) return unsavedViews.get(key);
  // A refresh while storage is inaccessible must not change the next toggle.
  try {
    lastStoredViews = storedViews();
  } catch {}
  return lastStoredViews[key];
}

function emojiPrefix(key: string) {
  const prefix = BigInt('0x' + key.slice(0, 12));
  let text = '';
  for (let shift = 42n; shift >= 0n; shift -= 6n) text += emojis[Number((prefix >> shift) & 63n)];
  return text;
}

export function publisherPresentation({ key, name }: Publisher) {
  const available = name ? views : views.slice(1);
  const preferred = preferredView(key);
  const index = preferred ? Math.max(0, available.indexOf(preferred)) : 0;
  const view = available[index];
  const text =
    view === 'name'
      ? name
      : view === 'emoji'
        ? emojiPrefix(key)
        : key.slice(0, 12) + '…' + key.slice(-8);
  const next = available[(index + 1) % available.length];
  const action = {
    name: { icon: 'user-round', label: 'Show publisher name' },
    emoji: { icon: 'smile', label: 'Show publisher emojis' },
    key: { icon: 'key-round', label: 'Show abbreviated public key' },
  }[next];
  return { text, next, ...action };
}

export function publisher(state: Snapshot | null, magnet: string | undefined): Publisher | null {
  const match = magnet?.match(/^magnet:\?xs=urn:btpk:([0-9a-f]{64})(?:&s=(?:[0-9a-f]{2}){1,64})?$/);
  if (!match) return null;
  const key = match[1];
  return { key, name: state?.publisher_names?.[key] ?? '' };
}

export function catalogPublisher(
  state: Snapshot | null,
  post: string | null,
  id: string,
): Publisher | null {
  if (!state?.library_posts.some((p) => p.id === post && p.catalog_ids.includes(id))) return null;
  return publisher(
    state,
    state.posts.find((p) => p.id === post)?.magnet ??
      state.publishing.posts.find((p) => p.id === post)?.magnet,
  );
}

const drafts = new Map<string, string>();
const saving = new Set<string>();
const dialog = () => document.querySelector<HTMLDialogElement>('#publisher-dialog')!;
const field = <T extends HTMLElement>(name: string) =>
  document.querySelector<T>('#publisher-' + name)!;

export function openPublisher(value: Publisher) {
  const modal = dialog();
  modal.dataset.key = value.key;
  field<HTMLInputElement>('key').value = value.key;
  field<HTMLInputElement>('name').value = drafts.get(value.key) ?? value.name;
  field('error').textContent = '';
  updateSaving(saving.has(value.key));
  modal.showModal();
}

function updateSaving(pending: boolean) {
  field<HTMLInputElement>('name').readOnly = pending;
  field<HTMLButtonElement>('save').disabled = pending;
}

export function profileMagnet(key: string): string {
  return 'magnet:?xs=urn:btpk:' + key;
}

export function initPublisherDialog(
  save: (command: Extract<Command, { type: 'set_publisher_name' }>) => Promise<unknown>,
  openProfile: (key: string) => void,
) {
  const modal = dialog();
  const input = field<HTMLInputElement>('name');
  field<HTMLButtonElement>('profile').onclick = () => {
    const key = modal.dataset.key!;
    modal.close();
    openProfile(key);
  };
  input.oninput = () => drafts.set(modal.dataset.key!, input.value);
  field<HTMLFormElement>('form').onsubmit = async (event) => {
    event.preventDefault();
    const key = modal.dataset.key!;
    if (saving.has(key)) return;
    const name = input.value;
    drafts.set(key, name);
    saving.add(key);
    updateSaving(true);
    const current = () => modal.open && modal.dataset.key === key;
    try {
      await save({ type: 'set_publisher_name', key, name });
      drafts.delete(key);
      if (current()) modal.close();
    } catch (error) {
      if (current()) field('error').textContent = String(error);
    } finally {
      saving.delete(key);
      if (current()) updateSaving(false);
    }
  };
}
