const preferences = [
  'themeMode',
  'newsHideRead',
  'postTreeFolded',
  'feedTreeFolded',
  'postArchiveOpen',
  'feedArchiveOpen',
  'publisherViews',
];
function deleteDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase('feedtorrent-browser');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(Error('Close other FeedTorrent tabs and retry the reset.'));
  });
}
export function registerFullReset(app, notice) {
  let running;
  let requested = false;
  const reset = () => {
    if (running) return running;
    requested = true;
    running = (async () => {
      try {
        await app.acquireOwner();
        await app.close({ retainOwner: true });
        await app.acquireOwner();
        const root = await navigator.storage.getDirectory();
        for await (const [name, handle] of root.entries())
          if (handle.kind === 'directory' && /^feedtorrent-[a-f0-9]{32}$/.test(name))
            await root.removeEntry(name, { recursive: true });
        await deleteDatabase();
        for (const name of preferences) localStorage.removeItem(name);
        const entry = new URL('../', import.meta.url);
        entry.search = '';
        entry.hash = '';
        location.replace(entry.href);
      } catch (error) {
        notice(error);
        throw error;
      } finally {
        running = null;
      }
    })();
    return running;
  };
  window._full_reset = reset;
  return () => requested;
}
