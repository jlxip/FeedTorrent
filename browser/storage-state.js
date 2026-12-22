export function transferRecord(record) {
  // Only the original metainfo is durable. Derived data belongs to this session.
  return Object.defineProperties(record, {
    meta: { value: undefined, writable: true, configurable: true, enumerable: false },
    cachedFiles: { value: undefined, writable: true, configurable: true, enumerable: false },
  });
}
export function migrateStorage(saved, namespace) {
  if (saved && ![1, 2, 3, 4].includes(saved.version))
    throw Error('Unsupported FeedTorrent browser storage version');
  const state =
    saved?.version >= 3
      ? { ...saved }
      : structuredClone(
          saved || {
            version: 4,
            application: null,
            checkpoint: null,
            transfers: {},
            retained: {},
            storage_namespace: namespace,
          },
        );
  state.storage_namespace ||= namespace;
  state.retained ||= {};
  for (const records of [state.transfers, state.retained])
    for (const record of Object.values(records)) {
      transferRecord(record);
      if (state.version < 3) {
        record.payload_enabled = record.authorized === true;
        record.permission = record.owners?.some((owner) => owner.startsWith('restoring:'))
          ? 'recovery'
          : 'policy';
        delete record.authorized;
      }
      if (
        typeof record.payload_enabled !== 'boolean' ||
        !['explicit', 'policy', 'recovery'].includes(record.permission)
      )
        throw Error('Invalid transfer permission');
    }
  state.version = 4;
  return state;
}
