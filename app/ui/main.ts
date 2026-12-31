import { PostReading, postReadingRoute } from './post-read.js';
import { initPublisherDialog, profileMagnet, setPublisherView } from './publisher.js';
import { execute, events, capabilities, services } from './services.js';
import { renderCapabilities } from './capabilities.js';
import { SourcePreview } from './source-preview.js';
import { isMagnetURL, magnetFromURL, navigateFromMagnet, dismissMagnetURL } from './magnet-url.js';
import { UpdatesUI } from './updates.js';
import { initSettings } from './settings.js';
import { setupActions } from './actions.js';
import {
  initReaderSettings,
  pendingImagePolicy,
  readerSettingsState,
  removeReaderPost,
  flushReaderSettings,
} from './reader-settings.js';
import { imageState, refreshImages } from './images.js';
import { CreationUI } from './creation.js';
import { size } from './reader.js';
import { OrganizationUI } from './organization.js';
import { LibraryUI } from './library.js';
import { NewsUI } from './news.js';
import { PublishingUI } from './publishing.js';
import { PostsUI } from './posts.js';
import type { Snapshot, Command, InspectedSource, RemovalTarget, RemovalPreview } from './types.js';
const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)!;
const initial = await execute<Snapshot>({ kind: 'snapshot' })
  .catch(() => execute<Snapshot>({ kind: 'snapshot' }))
  .then(
    (snapshot) => ({ snapshot, error: null }),
    (error) => ({ snapshot: null, error }),
  );
let state: Snapshot | null = initial.snapshot,
  connected = state !== null;
// Legacy bookmarks share the Library entry rather than adding a redirect to Back.
function normalizeRoute() {
  if (history.state?.feedReader && !history.state?.postReader)
    history.replaceState({ ...history.state, postReader: history.state.feedReader }, '');
  if (!location.hash || location.hash === '#' || location.hash === '#/')
    history.replaceState(history.state, '', '#/new');
  else if (location.hash === '#/transfers') history.replaceState(history.state, '', '#/library');
  if (location.hash.startsWith('#/feeds/'))
    history.replaceState(history.state, '', location.hash.replace(/^#\/feeds\//, '#/posts/'));
  history.scrollRestoration = ['new', 'library', 'posts', 'own'].includes(
    location.hash.split('/')[1],
  )
    ? 'manual'
    : 'auto';
}
normalizeRoute();
window.addEventListener('hashchange', normalizeRoute);
let opening = false;
function updateOpenButtons() {
  const ready = connected && !!state?.ready && !opening;
  $<HTMLButtonElement>('#magnet-form button[type=submit]').disabled =
    !ready || !$<HTMLInputElement>('#magnet').value.trim();
  const file = $<HTMLInputElement>('#torrent-file').files?.[0];
  $<HTMLButtonElement>('#torrent-form button[type=submit]').disabled =
    !ready || !file || file.size > 8 * 1024 * 1024;
}
type TabsElement = HTMLElement & {
  select: (tab: HTMLButtonElement, focus?: boolean) => void;
};
declare global {
  interface Window {
    basecoat: { init: (name: string) => void };
  }
}
window.basecoat.init('tabs');
window.basecoat.init('sidebar');
type SidebarElement = HTMLElement & { open: () => void; close: () => void; toggle: () => void };
const sidebar = $<SidebarElement>('#sidebar');
const sectionsButton = $<HTMLButtonElement>('#sections-button');
const mobileSections = matchMedia('(max-width: 767px)');
const appHeader = $('body > header');
let sectionsDialog: HTMLDialogElement | null = null;
let sectionsWereOpen = sidebar.getAttribute('aria-hidden') === 'false';
function syncSections() {
  const open = sidebar.getAttribute('aria-hidden') === 'false';
  const overlay = mobileSections.matches && open;
  sectionsButton.setAttribute('aria-expanded', String(open));
  $('.workspace > main').inert = overlay;
  $('body > footer').inert = overlay;
  for (const button of appHeader.querySelectorAll<HTMLElement>('button:not(#sections-button)'))
    button.inert = overlay;
  if (mobileSections.matches && sectionsWereOpen && !open)
    requestAnimationFrame(() => {
      if (sidebar.getAttribute('aria-hidden') === 'true' && !document.querySelector('dialog[open]'))
        sectionsButton.focus();
    });
  sectionsWereOpen = open;
}
new MutationObserver(syncSections).observe(sidebar, {
  attributes: true,
  attributeFilter: ['aria-hidden'],
});
function updateSidebarTop() {
  document.documentElement.style.setProperty(
    '--app-header-height',
    `${Math.max(0, appHeader.getBoundingClientRect().bottom)}px`,
  );
}
new ResizeObserver(updateSidebarTop).observe(appHeader);
window.addEventListener('scroll', updateSidebarTop, { passive: true });
sectionsButton.onclick = () => {
  sidebar.toggle();
  syncSections();
  if (sidebar.getAttribute('aria-hidden') === 'false')
    sidebar.querySelector<HTMLElement>('a')?.focus();
};
mobileSections.addEventListener('change', () => {
  const focused = sidebar.contains(document.activeElement);
  const toggleFocused = document.activeElement === sectionsButton;
  if (mobileSections.matches) {
    // A breakpoint change must not queue a focus return over ongoing editing.
    sectionsWereOpen = false;
    sidebar.close();
  } else sidebar.open();
  syncSections();
  if (mobileSections.matches && focused) sectionsButton.focus();
  else if (!mobileSections.matches && toggleFocused)
    sidebar.querySelector<HTMLElement>('a')?.focus();
});
window.addEventListener('hashchange', () => {
  if (mobileSections.matches) sidebar.close();
});
// Sidebar 1.0.2 blurs the active element when a button closes it. Dialog
// launchers opt out of that path so their newly focused field stays focused.
sidebar.addEventListener('click', (event) => {
  if (
    !mobileSections.matches ||
    !(event.target as Element).closest('[data-keep-mobile-sidebar-open]')
  )
    return;
  sectionsDialog = document.querySelector<HTMLDialogElement>('dialog[open]');
  if (sectionsDialog) sidebar.close();
});
document.addEventListener('keydown', (event) => {
  if (
    !mobileSections.matches ||
    sidebar.getAttribute('aria-hidden') !== 'false' ||
    document.querySelector('dialog[open]')
  )
    return;
  if (event.key === 'Escape') {
    event.preventDefault();
    sidebar.close();
    syncSections();
  } else if (event.key === 'Tab') {
    const controls = [
      sectionsButton,
      ...sidebar.querySelectorAll<HTMLElement>('a[href], button:not(:disabled)'),
    ].filter((e) => e.getClientRects().length);
    const index = controls.indexOf(document.activeElement as HTMLElement);
    const next = event.shiftKey
      ? index <= 0
        ? controls.length - 1
        : index - 1
      : (index + 1) % controls.length;
    event.preventDefault();
    controls[next].focus();
  }
});
document.addEventListener(
  'close',
  (event) => {
    if (event.target !== sectionsDialog) return;
    sectionsDialog = null;
    if (
      mobileSections.matches &&
      sidebar.getAttribute('aria-hidden') === 'true' &&
      !document.querySelector('dialog[open]')
    )
      sectionsButton.focus();
  },
  true,
);
syncSections();
const openTabs = $<TabsElement>('#open-tabs');
const openPreview = new SourcePreview(
  $<HTMLInputElement>('#magnet'),
  $('#magnet-preview'),
  $<HTMLDialogElement>('#open-dialog'),
);
function opened() {
  $<HTMLInputElement>('#magnet').value = '';
  $<HTMLInputElement>('#torrent-file').value = '';
  $('#magnet-error').textContent = '';
  $('#open-torrent-error').textContent = '';
  $('#torrent-name').textContent = 'No file selected';
  $<HTMLDialogElement>('#open-dialog').close();
  notice('');
}
function notice(value: string) {
  const content = $('#notice > section');
  if (content.textContent !== value) content.textContent = value;
  $('#notice').hidden = !value;
}
// A successful write can be followed by a failed read or an older notification.
// Only Settings and the global image choice are confirmed by the short reply.
type SettingsReceipt = Pick<Snapshot, 'snapshot_epoch' | 'settings'> & {
  snapshot_serial: number;
  automatic: boolean;
};
let receipt: SettingsReceipt | undefined;
let automaticPaused = false;
// A receipt can stop automatic loading. Only a full view contains the post-specific
// permissions and the readers that can still use them.
function updateImagePermissions() {
  if (state?.image_preferences?.automatic && automaticPaused)
    imageState(
      { ...state, image_preferences: { ...state.image_preferences, automatic: false } },
      pendingImagePolicy,
    );
  else imageState(state, pendingImagePolicy);
}
async function send(c: Command) {
  if (!connected) throw Error('Server disconnected. Restart FeedTorrent to reconnect.');
  if (c.type === 'configure' || c.type === 'set_image_preferences') {
    const { signal } = pageLifetime;
    const saved = await execute<SettingsReceipt>({
      kind: 'command',
      command: { ...c, include_settings: true },
    });
    if (
      !signal.aborted &&
      state &&
      saved?.settings &&
      saved.snapshot_epoch === state.snapshot_epoch &&
      saved.snapshot_serial > (receipt?.snapshot_serial ?? state.snapshot_serial ?? 0)
    ) {
      receipt = saved;
      if (!saved.automatic) {
        automaticPaused = true;
        updateImagePermissions();
      }
    }
    return saved;
  }
  return execute({ kind: 'command', command: c });
}
let pageLifetime = new AbortController();
window.addEventListener('pagehide', () => pageLifetime.abort());
window.addEventListener('pageshow', () => {
  if (pageLifetime.signal.aborted) pageLifetime = new AbortController();
});
let refreshWarning = '';
function renderWarning() {
  const warning = [state?.warning, refreshWarning].filter(Boolean).join(' · ');
  const content = $('#network-warning > section');
  if (content.textContent !== warning) content.textContent = warning;
  $('#network-warning').hidden = !warning;
}
function refreshAfterWrite(signal = pageLifetime.signal) {
  return signal.aborted ? Promise.resolve() : sync(signal, true);
}
async function command(c: Command) {
  const { signal } = pageLifetime;
  const result = await send(c);
  await refreshAfterWrite(signal);
  return result;
}
type TorrentRemoval = Extract<RemovalTarget, { kind: 'torrent' | 'unpin' }>;
type RemovalRequest = { target: TorrentRemoval; preview?: RemovalPreview };
const removalDialog = $<HTMLDialogElement>('#remove-dialog');
const removalSubmit = $<HTMLButtonElement>('#remove-form button[type=submit]');
const deleteFiles = $<HTMLInputElement>('#delete-files');
// Checks for different torrents can overlap as the user navigates.
const unpinChecks = new Map<string, Extract<RemovalTarget, { kind: 'unpin' }>>();
// Changing the checkbox replaces the request within the same dialog session.
let removal: RemovalRequest | undefined;
let removalSession = 0,
  removalBusy = false;
function rootName(root: string) {
  const [kind, id] = root.split(':');
  return kind === 'own'
    ? state?.publishing.posts.find((p) => p.id === id)?.title || 'Post'
    : state?.posts.find((p) => p.id === id)?.name || 'Post';
}
function updateRemovalSubmit() {
  removalSubmit.disabled = removalBusy || !removal?.preview || !connected;
}
async function refreshRemoval(target: TorrentRemoval) {
  const request: RemovalRequest = { target };
  removal = request;
  updateRemovalSubmit();
  try {
    const preview = (await send({ type: 'preview_removal', target })) as RemovalPreview;
    if (removal !== request) return;
    request.preview = preview;
    const used = (preview.used_by || []).map(rootName);
    $('#remove-preview').textContent =
      target.kind === 'unpin'
        ? `Unpin and delete ${preview.deleting.length} unreferenced torrents (${size(preview.bytes)}).`
        : `${used.length ? 'Used by ' + used.join(', ') + '. This removes the downloaded copy for all of them. ' : ''}${target.delete_files ? 'Downloaded files will be deleted.' : 'Downloaded files will be kept.'}`;
  } catch (e) {
    if (removal === request) $('#remove-error').textContent = String(e);
  } finally {
    if (removal === request) updateRemovalSubmit();
  }
}
function showRemoval(target: TorrentRemoval) {
  const { id } = target;
  ++removalSession;
  $('#remove-error').textContent = '';
  $('#remove-preview').textContent = 'Checking references…';
  $('#remove-name').textContent = state?.transfers.find((t) => t.id === id)?.name || id;
  $('#remove-title').textContent = target.kind === 'unpin' ? 'Unpin and delete?' : 'Remove torrent';
  removalSubmit.textContent = target.kind === 'unpin' ? 'Unpin and delete' : 'Remove';
  deleteFiles.checked = target.kind === 'torrent' && target.delete_files;
  deleteFiles.closest<HTMLElement>('.field')!.hidden = target.kind !== 'torrent';
  removalDialog.showModal();
  $('#remove-dialog [data-close]').focus();
  void refreshRemoval(target);
}
function removeTorrent(id: string) {
  showRemoval({ kind: 'torrent', id, delete_files: false });
}
async function pinTorrent(id: string, pinned: boolean, current: () => boolean) {
  if (!connected) return;
  const target = { kind: 'unpin', id } as const;
  try {
    if (pinned) {
      await command({ type: 'set_pin', id, pinned: true });
      return;
    }
    const { signal } = pageLifetime,
      session = removalSession;
    unpinChecks.set(id, target);
    const preview = (await send({ type: 'preview_removal', target })) as RemovalPreview;
    if (signal.aborted || unpinChecks.get(id) !== target) return;
    if (preview.deleting.length) {
      // Only a new confirmation needs the original visit. An unpin without
      // deletions was already authorized by the click.
      if (session !== removalSession || !current() || document.querySelector('dialog[open]'))
        return;
      showRemoval(target);
    } else await command({ type: 'set_pin', id, pinned: false, revision: preview.revision });
  } catch (e) {
    notice(String(e));
  } finally {
    if (unpinChecks.get(id) === target) unpinChecks.delete(id);
  }
}
deleteFiles.addEventListener('change', () => {
  if (removal?.target.kind === 'torrent')
    void refreshRemoval({ ...removal.target, delete_files: deleteFiles.checked });
});
$('#remove-form').onsubmit = async (e) => {
  e.preventDefault();
  if (!removal?.preview || removalBusy || !connected) return;
  const { target, preview } = removal,
    id = target.id,
    session = removalSession;
  removalBusy = true;
  updateRemovalSubmit();
  try {
    if (target.kind === 'unpin')
      await command({ type: 'set_pin', id, pinned: false, revision: preview.revision });
    else
      await command({
        type: 'remove',
        id,
        delete_files: target.delete_files,
        revision: preview.revision,
      });
    if (session === removalSession) {
      removalDialog.close();
      removal = undefined;
      notice('');
    }
    libraryUI.removed(id);
  } catch (error) {
    if (session !== removalSession || !removalDialog.open) return;
    $('#remove-error').textContent = String(error);
    if (removal && /References changed/.test(String(error))) await refreshRemoval(removal.target);
  } finally {
    removalBusy = false;
    updateRemovalSubmit();
  }
};
async function downloadContent(id: string, c: Command) {
  try {
    return await command(c);
  } catch (e) {
    await sync();
    if (!state?.transfers.some((t) => t.id === id)) throw e;
  }
}
const contentHost = {
  openMagnet: openMagnetLink,
  download: downloadContent,
  call: (c: Command, refresh = true) => (refresh ? command(c) : send(c)),
  remove: removeTorrent,
  pin: pinTorrent,
};
const libraryUI = new LibraryUI({ ...contentHost, action: (c) => void action(c) });
function showLibrary(id?: string) {
  libraryUI.open(id);
}
const newsUI = new NewsUI((c, refresh = true) => (refresh ? command(c) : send(c)));
const postUI = new PostsUI({
  ...contentHost,
  transfer: (id) => showLibrary(id),
  followed: () => opened(),
});
const readingUI = new PostReading({
  openMagnet: openMagnetLink,
  existing: async (uri, remote) => {
    const source = (await send({ type: 'inspect_source', uri })) as InspectedSource;
    if (source.kind !== 'post') throw Error('Invalid post magnet');
    return existingMagnetRoute(source, remote);
  },
  follow: (uri, remote, title) =>
    postUI.follow(uri, (source) => refreshMagnetRoute(source, remote), title),
  download: (id, data) => downloadContent(id, { type: 'add_torrent', data }),
});
const publishingUI = new PublishingUI(
  (uri) => void openMagnetLink(uri),
  async (data, id, post, instance) => {
    try {
      await command({ type: 'add_torrent', data, origin: { kind: 'own', id: post, instance } });
    } catch (e) {
      await sync();
      if (!state?.transfers.some((t) => t.id === id)) throw e;
    }
  },
  (id) => showLibrary(id),
  contentHost,
  flushDrafts,
);
const organizationUI = new OrganizationUI(
  async (c) => {
    // Even a dismissed post review supersedes a pending Unpin confirmation.
    if (c.type === 'preview_removal') ++removalSession;
    try {
      return await command(c);
    } catch (error) {
      await sync().catch(() => {});
      throw error;
    }
  },
  async (post_kind, id, revision, origin) => {
    const { signal } = pageLifetime;
    const remove = async () => {
      const reply = await send({ type: 'delete_post', post_kind, id, revision, ...origin });
      // A notification collected before deletion can still be on its way,
      // including when both subsequent GETs fail.
      if (signal.aborted) return;
      deletedThrough = snapshotSequence;
      if (
        reply?.snapshot_serial !== undefined &&
        (reply.snapshot_epoch !== deletion?.epoch ||
          reply.snapshot_serial > (deletion?.serial ?? 0))
      )
        deletion = { epoch: reply.snapshot_epoch, serial: reply.snapshot_serial };
    };
    await removeReaderPost(id, post_kind, async () => {
      const refreshed = () =>
        appliedSequence > deletedThrough &&
        !!(connected && state?.ready && !state.post_error && !state.publishing.error);
      try {
        if (post_kind === 'own') await publishingUI.removePost(id, remove);
        else await remove();
      } finally {
        // A refresh error cannot undo a deletion already acknowledged.
        for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
          try {
            await sync(signal);
          } catch (error) {
            if (attempt === 1 && !signal.aborted && !refreshed()) notice(String(error));
          }
          if (refreshed()) break;
        }
      }
      return refreshed();
    });
  },
);
async function confirmSettings() {
  const after = snapshotSequence;
  await sync(pageLifetime.signal);
  // A disconnect can discard the GET even if a notification has since
  // reopened the connection. Only an applied read can resolve a lost reply.
  return connected && !!state?.ready && lastRead > Math.max(after, disconnectedThrough);
}
initReaderSettings({
  send: async (c) => {
    const reply = await send(c);
    return {
      after: snapshotSequence,
      snapshot_epoch: reply?.snapshot_epoch,
      snapshot_serial: reply?.snapshot_serial,
    };
  },
  sync: confirmSettings,
  remove: (id, trigger) => organizationUI.openRemove('followed:' + id, trigger),
});
initPublisherDialog(
  async (command) => {
    const { signal } = pageLifetime;
    await send(command);
    setPublisherView(command.key, null);
    await refreshAfterWrite(signal);
  },
  (key) => void openMagnetLink(profileMagnet(key)),
);
const creationUI = new CreationUI();
const myProfileDialog = $<HTMLDialogElement>('#my-profile-dialog');
const myProfileCreate = $<HTMLButtonElement>('#my-profile-create');
const myProfileRetry = $<HTMLButtonElement>('#my-profile-retry');
let profileRequest = 0;
function profileStatus(status: string, error = '') {
  $('#my-profile-status').textContent = status;
  $('#my-profile-status').hidden = !status;
  $('#my-profile-error').textContent = error;
  $('#my-profile-error').hidden = !error;
}
function currentOwnProfile() {
  const publishing = state?.publishing;
  return publishing?.profile_magnet
    ? publishing.posts.find((post) => post.magnet === publishing.profile_magnet)
    : undefined;
}
async function openMyProfile() {
  if (!connected || !state?.ready) return;
  const own = currentOwnProfile();
  if (own) {
    myProfileDialog.close();
    location.hash = '#/own/' + own.id + (own.published_revision > 0 ? '/read' : '');
    return;
  }
  const request = ++profileRequest;
  const origin = location.hash;
  const current = () =>
    myProfileDialog.open && request === profileRequest && location.hash === origin;
  if (!myProfileDialog.open) myProfileDialog.showModal();
  myProfileCreate.hidden = myProfileRetry.hidden = true;
  profileStatus('Checking for your profile…');
  try {
    const draft = await creationUI.profileDraft();
    if (!current()) return;
    if (draft) {
      myProfileDialog.close();
      location.hash = '#/create/' + draft;
      return;
    }
    const followed = state?.posts.find(
      (post) => post.magnet === state?.publishing.profile_magnet && post.head,
    );
    const result = await command(
      followed ? { type: 'prepare_post_edit', id: followed.id } : { type: 'recover_profile' },
    );
    if (!current()) return;
    if (result.id) {
      myProfileDialog.close();
      location.hash = '#/own/' + result.id + '/read';
      return;
    }
    profileStatus('');
    myProfileCreate.hidden = false;
    myProfileCreate.focus();
  } catch (error) {
    if (!current()) return;
    profileStatus('', String(error));
    myProfileRetry.hidden = false;
    myProfileRetry.focus();
  }
}
$('#my-profile-open').onclick = () => void openMyProfile();
myProfileRetry.onclick = () => void openMyProfile();
myProfileCreate.onclick = async () => {
  myProfileCreate.disabled = true;
  try {
    if (currentOwnProfile()) {
      await openMyProfile();
      return;
    }
    await creationUI.create(true);
    myProfileDialog.close();
  } catch (error) {
    profileStatus('', String(error));
  } finally {
    myProfileCreate.disabled = false;
  }
};
window.addEventListener('hashchange', () => myProfileDialog.close());
$('#own-profile-delete').onclick = () => {
  const profile = currentOwnProfile();
  if (profile) organizationUI.openRemove('own:' + profile.id, $('#own-profile-delete'));
};
$('#own-profile-remote').onclick = () => {
  const profile = currentOwnProfile();
  if (!profile || !profile.profile_conflict) return;
  if (state?.posts.some((post) => post.id === profile.id)) location.hash = '#/posts/' + profile.id;
  else location.hash = postReadingRoute(profile.magnet, [], true);
};

async function action(c: Command) {
  try {
    notice('');
    await command(c);
  } catch (e) {
    notice(String(e));
  }
}
const cleanupRows = new Map<number, HTMLElement>(),
  retrying = new Set<number>();
function renderCleanup() {
  const jobs = state?.cleanup || [],
    container = $('#cleanup-jobs');
  $('#cleanup-status').hidden = !jobs.length;
  for (const [id, row] of cleanupRows)
    if (!jobs.some((j) => j.id === id)) {
      row.remove();
      cleanupRows.delete(id);
    }
  for (const job of jobs) {
    let row = cleanupRows.get(job.id);
    if (!row) {
      row = document.createElement('div');
      const text = document.createElement('span'),
        retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn';
      retry.dataset.variant = 'outline';
      retry.textContent = 'Retry cleanup';
      retry.onclick = async () => {
        if (retrying.has(job.id)) return;
        retrying.add(job.id);
        renderCleanup();
        try {
          await command({ type: 'retry_cleanup', id: job.id });
        } catch (e) {
          notice(String(e));
        } finally {
          retrying.delete(job.id);
          renderCleanup();
        }
      };
      row.append(text, retry);
      container.append(row);
      cleanupRows.set(job.id, row);
    }
    const text = job.error || `Deleting downloaded content… ${job.remaining.length} remaining`;
    if (row.firstElementChild!.textContent !== text) row.firstElementChild!.textContent = text;
    const retry = row.lastElementChild as HTMLButtonElement;
    retry.hidden = !job.error;
    retry.disabled = !connected || retrying.has(job.id);
  }
}
function render() {
  if (state?.application_version)
    $('#application-version-header').textContent = `v${state.application_version}`;
  renderCapabilities(state?.capabilities);
  settingsUI.render(state, connected);
  updateImagePermissions();
  const transfers = state?.transfers || [];
  // The same pinned ID can reappear while its reader is hidden or reconnecting.
  for (const id of unpinChecks.keys())
    if (!connected || !transfers.some((t) => t.id === id && t.pinned)) unpinChecks.delete(id);
  libraryUI.render(state, connected);
  updateRemovalSubmit();
  for (const b of document.querySelectorAll<HTMLButtonElement>(
    'body > header button:not(#sections-button)',
  ))
    b.disabled = !connected || !state?.ready;
  $('#status').textContent = connected
    ? `${transfers.filter((t) => t.active).length} active`
    : capabilities()?.gateway_client
      ? 'Browser storage unavailable'
      : 'Server disconnected';
  $('#network').textContent = state
    ? capabilities()?.gateway_client
      ? 'WebRTC'
      : `DHT · ${state.dht_nodes} nodes · Port ${state.listen_port || '…'}`
    : 'Connecting…';
  renderWarning();
  updateOpenButtons();
  postUI.render(state, connected);
  readingUI.render(state, connected);
  publishingUI.render(state, connected);
  const ownProfile = currentOwnProfile();
  const route = location.hash.split('/');
  const inProfile = !!ownProfile && route[1] === 'own' && route[2] === ownProfile.id;
  $('#my-profile-open').toggleAttribute('disabled', !connected || !state?.ready);
  $('#my-profile-open').setAttribute('aria-current', inProfile ? 'page' : 'false');
  $('#own-profile-delete').hidden = !inProfile;
  $('#own-profile-delete').toggleAttribute('disabled', !connected);
  $('#own-profile-remote').hidden = !inProfile || !ownProfile?.profile_conflict;
  $('#own-profile-remote').toggleAttribute('disabled', !connected);
  newsUI.render(state, connected);
  organizationUI.render(state, connected);
  renderCleanup();
  creationUI.render(state, connected);
  readerSettingsState(state, connected, appliedSequence, lastRead);
  refreshImages();
}
let snapshotSequence = 0,
  appliedSequence = 0,
  lastRead = 0,
  disconnectedThrough = 0,
  deletedThrough = 0;
let deletion: { epoch?: string; serial: number } | undefined;
// Serials order the observations at the source. Local sequence numbers still
// identify reads requested after a specific write, and support older servers.
function applySnapshot(snapshot: Snapshot | null, request?: number) {
  const sequence = request ?? ++snapshotSequence;
  const before =
    (connected || snapshot?.snapshot_epoch !== undefined) &&
    state?.snapshot_epoch === snapshot?.snapshot_epoch
      ? state?.snapshot_serial
      : undefined;
  const serial = snapshot?.snapshot_serial;
  const ordered = serial !== undefined && before !== undefined;
  if (
    deletion &&
    snapshot?.snapshot_epoch === deletion.epoch &&
    serial !== undefined &&
    serial <= deletion.serial
  )
    return;
  if (!ordered && sequence < appliedSequence) return;
  if (request !== undefined) {
    lastRead = Math.max(lastRead, request);
    appliedSequence = Math.max(appliedSequence, request);
  }
  if (ordered && serial < before) {
    // The displayed state is even newer than this GET. It can confirm the
    // write without rolling back edits or rendering a stale subscription.
    if (request !== undefined) readerSettingsState(state, connected, appliedSequence, lastRead);
    return;
  }
  if (request === undefined) appliedSequence = sequence;
  if (snapshot) {
    state = snapshot;
    if (
      receipt &&
      (snapshot.snapshot_epoch !== receipt.snapshot_epoch ||
        (snapshot.snapshot_serial ?? 0) >= receipt.snapshot_serial)
    )
      receipt = undefined;
    if (!receipt) {
      automaticPaused = false;
      refreshWarning = '';
    }
    // The first usable view may arrive by notification after both initial reads failed.
    services().capabilities ??= snapshot.capabilities;
  } else {
    disconnectedThrough = sequence;
    if (deletion?.epoch === undefined) deletion = undefined;
  }
  connected = snapshot !== null;
  render();
}
async function sync(signal?: AbortSignal, afterWrite = false): Promise<void> {
  const sequence = ++snapshotSequence;
  const pending = receipt;
  let snapshot: Snapshot;
  try {
    snapshot = await execute<Snapshot>({ kind: 'snapshot' }, signal);
  } catch (error) {
    if (!afterWrite) throw error;
    if (
      !signal?.aborted &&
      sequence > disconnectedThrough &&
      (sequence > appliedSequence || (pending && pending === receipt))
    ) {
      refreshWarning = 'Could not refresh the view. ' + String(error);
      renderWarning();
    }
    return;
  }
  if (signal?.aborted || sequence <= disconnectedThrough) return;
  if (sequence <= deletedThrough) {
    if (sequence >= appliedSequence) return sync(signal, afterWrite);
    return;
  }
  applySnapshot(snapshot, sequence);
}
let magnetRequest = 0;
let linkedOpen: number | null = null;
function existingMagnetRoute(source: InspectedSource, remote = false): string | null {
  const same = (id: string) => id.toLowerCase() === source.id.toLowerCase();
  if (source.kind === 'post') {
    const own = state?.publishing.posts.find((p) => same(p.id));
    if (own && !remote) return `#/own/${own.id}/read`;
    const followed = state?.posts.find((p) => same(p.id));
    if (followed) return `#/posts/${followed.id}`;
  } else {
    const torrent = state?.transfers.find((t) => same(t.id));
    if (torrent) return `#/library/${torrent.id}`;
  }
  return null;
}
async function refreshMagnetRoute(source: InspectedSource, remote = false) {
  await sync();
  return existingMagnetRoute(source, remote);
}
async function openMagnetLink(uri: string) {
  const request = ++magnetRequest,
    origin = location.hash;
  const current = () => request === magnetRequest && origin === location.hash;
  try {
    const source = (await send({ type: 'inspect_source', uri })) as InspectedSource;
    if (!current()) return;
    const route = await refreshMagnetRoute(source);
    if (!current() || document.querySelector('dialog[open]')) return;
    notice('');
    if (route) {
      navigateFromMagnet(route);
      return;
    }
    if (source.kind === 'post') navigateFromMagnet(postReadingRoute(source.magnet));
    else {
      $<HTMLInputElement>('#magnet').value = source.uri;
      $('#magnet-error').textContent = '';
      $('#magnet').removeAttribute('aria-invalid');
      linkedOpen = request;
      showOpenDialog();
    }
  } catch (error) {
    if (current()) notice(String(error));
  }
}
window.addEventListener('hashchange', () => {
  ++magnetRequest;
  if (linkedOpen !== null) $<HTMLDialogElement>('#open-dialog').close();
});
$('#open-dialog').addEventListener('close', () => {
  if (!$<HTMLDialogElement>('#open-dialog').open) linkedOpen = null;
});
function showOpenDialog() {
  openTabs.select($<HTMLButtonElement>('#magnet-tab'));
  updateOpenButtons();
  $<HTMLDialogElement>('#open-dialog').showModal();
  $<HTMLInputElement>('#magnet').focus();
  openPreview.update();
}
$('#open-button').onclick = () => {
  ++magnetRequest;
  linkedOpen = null;
  showOpenDialog();
};
$('#magnet').oninput = () => {
  ++magnetRequest;
  linkedOpen = null;
  $('#magnet-error').textContent = '';
  updateOpenButtons();
};
$('#choose-torrent').onclick = () => $<HTMLInputElement>('#torrent-file').click();
$('#torrent-file').onchange = () => {
  ++magnetRequest;
  const file = $<HTMLInputElement>('#torrent-file').files?.[0];
  $('#torrent-name').textContent = file?.name || 'No file selected';
  $('#open-torrent-error').textContent =
    file && file.size > 8 * 1024 * 1024 ? 'Torrent metadata exceeds 8 MiB' : '';
  $('#torrent-file').setAttribute('aria-invalid', String(!!file && file.size > 8 * 1024 * 1024));
  updateOpenButtons();
};
function openSubmission() {
  const request = magnetRequest,
    { signal } = pageLifetime;
  return () =>
    !signal.aborted && request === magnetRequest && $<HTMLDialogElement>('#open-dialog').open;
}
$('#magnet-form').onsubmit = async (event) => {
  event.preventDefault();
  if (opening || $<HTMLButtonElement>('#magnet-form button[type=submit]').disabled) return;
  const current = openSubmission();
  opening = true;
  updateOpenButtons();
  try {
    const uri = $<HTMLInputElement>('#magnet').value.trim();
    const link = linkedOpen;
    const source = (await send({ type: 'inspect_source', uri })) as InspectedSource;
    if (!current()) return;
    if (link !== null) {
      const route = await refreshMagnetRoute(source);
      if (!current()) return;
      if (route) {
        navigateFromMagnet(route);
        opened();
        return;
      }
    }
    if (source.kind === 'post') {
      $<HTMLDialogElement>('#open-dialog').close();
      navigateFromMagnet(existingMagnetRoute(source) || postReadingRoute(source.magnet));
      opened();
    } else {
      await command({ type: 'add_magnet', uri });
      if (!current()) return;
      if (isMagnetURL()) {
        navigateFromMagnet(`#/library/${source.id}`);
        opened();
      } else {
        opened();
        showLibrary();
      }
    }
  } catch (error) {
    if (!current()) return;
    $('#magnet-error').textContent = String(error);
    if (/magnet|infohash/i.test(String(error))) $('#magnet').setAttribute('aria-invalid', 'true');
  } finally {
    opening = false;
    updateOpenButtons();
  }
};
$('#torrent-form').onsubmit = async (event) => {
  event.preventDefault();
  const file = $<HTMLInputElement>('#torrent-file').files?.[0];
  if (opening || !file || $<HTMLButtonElement>('#torrent-form button[type=submit]').disabled)
    return;
  const current = openSubmission();
  opening = true;
  updateOpenButtons();
  try {
    const data = await file.arrayBuffer();
    if (!current()) return;
    await command({ type: 'add_torrent', data: Array.from(new Uint8Array(data)) });
    if (!current()) return;
    opened();
    showLibrary();
  } catch (error) {
    if (!current()) return;
    $('#open-torrent-error').textContent = String(error);
    if (/torrent|metadata|bencode|decode/i.test(String(error)))
      $('#torrent-file').setAttribute('aria-invalid', 'true');
  } finally {
    opening = false;
    updateOpenButtons();
  }
};
const settingsUI = initSettings({
  confirmSettings,
  accepted: () =>
    receipt ??
    (state && { settings: state.settings, automatic: !!state.image_preferences?.automatic }),
  send,
  command,
  sync,
  refreshAfterWrite,
  notice,
});
async function flushDrafts() {
  await publishingUI.flushPending();
  await creationUI.flushPending();
}
const updatesUI = new UpdatesUI(async () => {
  await flushDrafts();
  await flushReaderSettings();
  await settingsUI.flush();
});
document.addEventListener(
  'invalid',
  (event) => {
    if (
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLSelectElement ||
      event.target instanceof HTMLTextAreaElement
    )
      event.target.setAttribute('aria-invalid', 'true');
  },
  true,
);
document.addEventListener('input', (event) => {
  if (
    event.target instanceof HTMLInputElement ||
    event.target instanceof HTMLSelectElement ||
    event.target instanceof HTMLTextAreaElement
  )
    event.target.removeAttribute('aria-invalid');
});
document.addEventListener(
  'submit',
  (event) => {
    if (!(event.target instanceof HTMLFormElement)) return;
    for (const input of event.target.querySelectorAll('[aria-invalid]'))
      input.removeAttribute('aria-invalid');
    for (const error of event.target.querySelectorAll('p[role=alert]')) error.textContent = '';
  },
  true,
);
function dismissDialog(dialog: HTMLDialogElement) {
  if (dialog.id === 'settings-dialog') void settingsUI.close();
  else {
    dialog.close();
    if (['open-dialog', 'post-dialog'].includes(dialog.id)) dismissMagnetURL();
  }
}
for (const b of document.querySelectorAll<HTMLElement>('[data-close]'))
  b.onclick = () => {
    const dialog = b.closest('dialog');
    if (dialog) dismissDialog(dialog);
  };
for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog')) {
  const outside = (event: MouseEvent) => {
    const surface = dialog.querySelector<HTMLElement>(':scope > .dialog-surface') || dialog;
    const bounds = surface.getBoundingClientRect();
    return (
      event.clientX < bounds.left ||
      event.clientX > bounds.right ||
      event.clientY < bounds.top ||
      event.clientY > bounds.bottom
    );
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (event) => {
    pressedOutside = event.button === 0 && event.isPrimary && outside(event);
  });
  dialog.addEventListener('pointercancel', () => {
    pressedOutside = false;
  });
  dialog.addEventListener('click', (event) => {
    const dismiss = pressedOutside && event.target === dialog && outside(event);
    pressedOutside = false;
    if (dismiss) dismissDialog(dialog);
  });
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismissDialog(dialog);
  });
}
let handledMagnetURL = '';
async function openURLMagnet() {
  if (!isMagnetURL()) {
    handledMagnetURL = '';
    return;
  }
  if (
    !connected ||
    !state?.ready ||
    handledMagnetURL === location.hash ||
    document.querySelector('dialog[open]')
  )
    return;
  handledMagnetURL = location.hash;
  try {
    await openMagnetLink(magnetFromURL());
  } catch (error) {
    notice(String(error));
    navigateFromMagnet('#/new');
  }
}
window.addEventListener('hashchange', () => void openURLMagnet());
let initialPostTaken = false;
async function openInitialPost() {
  if (initialPostTaken || !connected || !state?.ready || !state.initial_post) return;
  initialPostTaken = true;
  try {
    const { id } = await execute<{ id: string | null }>({
      kind: 'command',
      command: { type: 'take_initial_post' },
    });
    if (id && postUI.openInitial(id)) render();
  } catch (error) {
    initialPostTaken = false;
    notice(String(error));
  }
}
function boot() {
  render();
  if (connected) {
    void openInitialPost();
    void openURLMagnet();
  } else notice(String(initial.error));
  const stream = events();
  stream.addEventListener('application_update', (event) =>
    updatesUI.receive(JSON.parse((event as MessageEvent).data)),
  );
  stream.addEventListener('snapshot', (event) => {
    applySnapshot(JSON.parse((event as MessageEvent).data));
    void openInitialPost();
    void openURLMagnet();
  });
  stream.onerror = () => applySnapshot(null);
}

// Field help is visible on hover, keyboard focus and touch/click.
for (const trigger of document.querySelectorAll<HTMLButtonElement>('[data-help]')) {
  const tooltip = document.getElementById(trigger.dataset.help!)!;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const show = () => {
    clearTimeout(pending);
    tooltip.hidden = false;
  };
  const hide = () => {
    clearTimeout(pending);
    tooltip.hidden = true;
  };
  const leave = () => {
    pending = setTimeout(() => {
      if (document.activeElement !== trigger && !tooltip.matches(':hover')) hide();
    }, 100);
  };
  trigger.addEventListener('mouseenter', show);
  trigger.addEventListener('mouseleave', leave);
  trigger.addEventListener('focus', show);
  trigger.addEventListener('blur', hide);
  trigger.addEventListener('click', show);
  document.addEventListener('pointerdown', (event) => {
    if (!trigger.contains(event.target as Node) && !tooltip.contains(event.target as Node)) hide();
  });
  tooltip.addEventListener('mouseenter', show);
  tooltip.addEventListener('mouseleave', leave);
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && !tooltip.hidden) {
        event.preventDefault();
        event.stopImmediatePropagation();
        hide();
      }
    },
    true,
  );
}

window.addEventListener('hashchange', render);

setupActions();
boot();
