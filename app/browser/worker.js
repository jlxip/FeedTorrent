const encoder = new TextEncoder(),
  decoder = new TextDecoder();
let wasm,
  root,
  originRoot,
  db,
  building = false,
  queue = Promise.resolve();
const handles = new Map();
// WASM calls are serialized by the Worker. Keep raw bytes out of the JSON RPC
// and finish all OPFS writes before exposing the new IndexedDB checkpoint.
const staged = new Map();
// WASM decides which OPFS files to read and enforces the 32 MiB limit first.
// Use the normal handle cache while preparing synchronous reads.
const imported = new Map();
function stage_metainfo(ptr, len, start, count) {
  const memory = new Uint8Array(wasm.exports.memory.buffer);
  const path = safe(decoder.decode(memory.subarray(ptr, ptr + len)));
  if (!staged.has(path)) staged.set(path, memory.slice(start, start + count));
}
// The former read_file host cannot handle read_sources replies. Bind the
// length-aware interface at startup, before any checkpoint can be changed.
function read_source(ptr, len, offset, out, count, length) {
  try {
    const name = decoder.decode(new Uint8Array(wasm.exports.memory.buffer, ptr, len));
    const bytes = imported.get(name);
    if (bytes === null) return -1;
    if (bytes) {
      // Validate each reference even when several share one source.
      if (bytes.length !== length) return 0;
      const data = bytes.subarray(offset, offset + count);
      new Uint8Array(wasm.exports.memory.buffer, out, count).set(data);
      return data.length;
    }
    const entry = handles.get(safe(name));
    if (!entry || entry.closing) return -1;
    return entry.handle.read(new Uint8Array(wasm.exports.memory.buffer, out, count), {
      at: offset,
    });
  } catch {
    return -1;
  }
}

function readExact(h, bytes, offset = 0) {
  let used = 0;
  while (used < bytes.length) {
    const n = h.read(bytes.subarray(used), { at: offset + used });
    if (!n) return false;
    used += n;
  }
  return true;
}

async function bufferSources(files) {
  for (const { source, length, optional } of files) {
    if (imported.has(source)) continue;
    try {
      const h = await handle(source);
      const bytes = new Uint8Array(length);
      if (h.getSize() !== length || !readExact(h, bytes)) {
        // Report EOF on this file only when the decoder reaches it.
        imported.set(source, new Uint8Array(0));
        if (optional) continue;
        break;
      }
      imported.set(source, bytes);
    } catch {
      // As in read_source, distinguish unavailable sources from a short read.
      imported.set(source, null);
      if (!optional) break;
    }
  }
}

async function flushMetainfo() {
  for (const [path, bytes] of staged) {
    const h = await handle(path, true);
    const check = new Uint8Array(bytes.length);
    const matches = () =>
      h.getSize() === bytes.length && readExact(h, check) && check.every((b, i) => b === bytes[i]);
    if (!matches()) {
      h.truncate(0);
      if (h.write(bytes, { at: 0 }) !== bytes.length)
        throw Error('Incomplete torrent metadata write');
      h.flush();
      if (!matches()) throw Error('Torrent metadata verification failed');
    }
  }
}

async function persistMetainfo(value) {
  const restoring = value.op === 'app_restore_prepare' && value.action === 'catalog';
  const importing = value.op === 'app_prepare' && value.request?.kind === 'import_files';
  let result;
  try {
    try {
      if (restoring) {
        await prepareSources({
          pages: [{ entries: [{ kind: 'files', files: value.package.files }] }],
        });
      }
      if (importing) for (const file of value.request.files) await handle(file.source);
      result = call(value);
      while (result?.read_sources) {
        // An older library can need a separate, bounded read for each draft.
        imported.clear();
        await bufferSources(result.read_sources);
        // WASM keeps the pending library. Do not copy its entire checkpoint
        // through the boundary again for each draft.
        const resume = { ...value, sources_ready: true };
        if (value.op === 'app_load') {
          delete resume.checkpoint;
          delete resume.legacy;
        }
        result = call(resume);
        if (value.op === 'app_load' && result?.checkpoint === value.checkpoint)
          result.checkpoint = null;
      }
      if (staged.size) await flushMetainfo();
    } finally {
      // A failure to close a source must also roll back a staged checkpoint.
      if (restoring || importing) {
        building = false;
        closeAll();
      }
    }
    return result;
  } catch (error) {
    if (result?.token) call({ op: 'app_rollback', token: result.token });
    throw error;
  } finally {
    imported.clear();
    staged.clear();
  }
}
async function openMetainfo(data) {
  const h = await handle(data.source);
  if (h.getSize() !== data.length) throw Error('Torrent metadata length changed');
  return h;
}

let cacheCheck;
const safe = (name) => {
  if (typeof name !== 'string' || !/^([a-z0-9-]+\/)*[a-z0-9-]+$/.test(name))
    throw Error('Invalid storage path');
  return name;
};
async function directory(path, create = true) {
  let dir = root;
  for (const name of path.split('/').filter(Boolean))
    dir = await dir.getDirectoryHandle(name, { create });
  return dir;
}
async function handle(path, create = false) {
  safe(path);
  const cached = handles.get(path);
  if (cached?.closing) closeHandle(path);
  else if (cached) {
    handles.delete(path);
    handles.set(path, cached);
    return cached.handle;
  }
  const parts = path.split('/'),
    name = parts.pop(),
    dir = await directory(parts.join('/'), create);
  const file = await dir.getFileHandle(name, { create });
  // Make room before opening. Repeated close failures must not grow the cache.
  if (!building) {
    while (handles.size >= 48) closeHandle(handles.keys().next().value);
  }
  const h = await file.createSyncAccessHandle();
  handles.set(path, { handle: h, closing: false });
  return h;
}
function closeHandle(path) {
  // A failed close can leave the file locked or already closed. Retry the
  // idempotent close before reopening it, never read through that handle.
  const entry = handles.get(path);
  entry.closing = true;
  entry.handle.close();
  handles.delete(path);
}
function closeAll(prefix = '') {
  let failure;
  for (const path of handles.keys()) {
    if (!path.startsWith(prefix)) continue;
    try {
      closeHandle(path);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}
async function transaction(mode, work) {
  return new Promise((resolve, reject) => {
    let value;
    const tx = db.transaction('state', mode);
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(tx.error || Error('Storage transaction aborted'));
    tx.onerror = () => {};
    work(tx.objectStore('state'), (result) => {
      value = result;
    });
  });
}
async function init() {
  root = originRoot = await navigator.storage.getDirectory();
  db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('feedtorrent-browser', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('state');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(Error('Close other FeedTorrent tabs to open browser storage'));
  });
  const url = new URL('./feedtorrent.wasm', import.meta.url);
  url.search = new URL(import.meta.url).search;
  const bytes = await fetch(url).then((r) => {
    if (!r.ok) throw Error('Cannot load FeedTorrent WASM');
    return r.arrayBuffer();
  });
  const host = {
    stage_metainfo,
    read_source,
    random(ptr, len) {
      const memory = new Uint8Array(wasm.exports.memory.buffer);
      for (let offset = 0; offset < len; offset += 65536)
        crypto.getRandomValues(memory.subarray(ptr + offset, ptr + Math.min(len, offset + 65536)));
    },
  };
  try {
    wasm = (await WebAssembly.instantiate(bytes, { host })).instance;
  } catch (error) {
    if (error instanceof WebAssembly.LinkError)
      throw Error('Browser files are from different versions. Reload FeedTorrent.');
    throw error;
  }
  return true;
}
function call(value) {
  const bytes = encoder.encode(JSON.stringify(value));
  const ptr = wasm.exports.ft_alloc(bytes.length);
  new Uint8Array(wasm.exports.memory.buffer, ptr, bytes.length).set(bytes);
  const out = wasm.exports.ft_call(ptr, bytes.length);
  const result = JSON.parse(
    decoder.decode(new Uint8Array(wasm.exports.memory.buffer, out, wasm.exports.ft_len())),
  );
  if (!result.ok) {
    const error = Error(result.error);
    if (result.external) error.external = result.external;
    if (result.settings_conflict) error.settings_conflict = result.settings_conflict;
    throw error;
  }
  return result.value;
}
async function checkSourceSize(source, length) {
  // Reads detect truncation, but stop at the declared length even if the file grew.
  if ((await handle(source)).getSize() > length) throw Error('Source file changed');
}

async function prepareSources(draft) {
  closeAll();
  building = true;
  for (const page of draft.pages)
    for (const entry of page.entries) {
      if (entry.kind === 'stored_torrent') {
        await openMetainfo(entry.data);
        continue;
      }
      const files =
        entry.kind === 'files'
          ? entry.files
          : entry.kind === 'torrent' && entry.original
            ? [entry.original]
            : [];
      for (const file of files) await checkSourceSize(file.source, file.length);
    }
}
async function writePiece(id, index, bytes) {
  const h = await handle(`pieces/${id}/${index}`, true);
  h.truncate(bytes.length);
  if (h.write(bytes, { at: 0 }) !== bytes.length)
    throw Error('Browser storage write was incomplete');
  h.flush();
}
async function prepareTorrent(v) {
  const { meta, hashes } = pieceInfo(v.metainfo);
  const piece = new Uint8Array(meta.piece_length);
  let used = 0,
    index = 0;
  async function flush() {
    // The source may have changed since building. Never overwrite a good piece with bad data.
    const bytes = piece.subarray(0, used);
    await verifyPieceHash(hashes, index, bytes);
    await writePiece(meta.id, index, bytes);
    index++;
    used = 0;
  }
  for (const entry of meta.entries) {
    const file = v.files.find((f) => f.path.join('/') === entry.path.join('/'));
    if (!file && !entry.padding)
      throw Error('Publication payload is incomplete: ' + entry.path.join('/'));
    const inline = entry.padding || file.source ? null : new Uint8Array(file.data);
    if (inline && inline.length !== entry.length) throw Error('Publication source is incomplete');
    if (!entry.padding && file.source) await checkSourceSize(file.source, entry.length);
    let offset = 0;
    while (offset < entry.length) {
      const count = Math.min(piece.length - used, entry.length - offset);
      if (entry.padding) {
        piece.fill(0, used, used + count);
      } else if (inline) {
        piece.set(inline.subarray(offset, offset + count), used);
      } else {
        const h = await handle(file.source);
        if (!readExact(h, piece.subarray(used, used + count), offset))
          throw Error('Publication source is incomplete');
      }
      used += count;
      offset += count;
      if (used === piece.length) await flush();
    }
  }
  if (used) await flush();
  return meta;
}
function pieceInfo(metainfo, id) {
  const bytes = metainfo instanceof Uint8Array ? metainfo : Uint8Array.from(metainfo);
  const meta = call({ op: 'inspect_torrent', data: Array.from(bytes) });
  if (id && meta.id !== id) throw Error('Torrent identity mismatch');
  const { pieces_offset, piece_count } = meta;
  const hashes = bytes.subarray(pieces_offset, pieces_offset + 20 * piece_count);
  if (hashes.length !== 20 * piece_count) throw Error('Invalid piece hashes');
  return { meta, hashes };
}
const layouts = new Map();
function layout({ id, metainfo }) {
  if (!metainfo) return layouts.get(id);
  const { meta, hashes } = pieceInfo(metainfo, id);
  let offset = 0;
  const offsets = meta.entries.map((entry) => {
    const start = offset;
    offset += entry.length;
    return start;
  });
  const value = { meta, hashes, offsets };
  layouts.delete(meta.id);
  layouts.set(meta.id, value);
  if (layouts.size > 4) layouts.delete(layouts.keys().next().value);
  return value;
}
function checkedFiles(meta, pieces) {
  return {
    meta: {
      id: meta.id,
      name: meta.name,
      total: meta.total,
      catalog: meta.catalog,
      padding_indices: meta.padding_indices,
    },
    files: call({ op: 'verified_files', meta, pieces }),
  };
}
class InvalidPiece extends Error {}

async function verifyPieceHash(hashes, index, bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes));
  if (!hash.every((byte, j) => byte === hashes[index * 20 + j]))
    throw new InvalidPiece('Piece verification failed');
}
async function verifiedPiece({ meta, hashes }, index) {
  const size = Math.min(meta.piece_length, meta.total - index * meta.piece_length);
  if (size < 0) throw Error('Invalid piece range');
  const h = await handle(`pieces/${meta.id}/${index}`),
    bytes = new Uint8Array(size);
  if (h.getSize() !== size) throw new InvalidPiece('Piece is incomplete');
  if (!readExact(h, bytes)) throw Error('Piece is incomplete');
  await verifyPieceHash(hashes, index, bytes);
  return bytes;
}
async function pieceAvailable(meta, index) {
  try {
    await verifiedPiece(meta, index);
    return true;
  } catch (error) {
    if (error instanceof InvalidPiece || error.name === 'NotFoundError') return false;
    throw error;
  }
}
async function cached(v) {
  const data = layout(v),
    pieces = [];
  for (let i = 0; i < data.meta.piece_count; i++) pieces.push(await pieceAvailable(data, i));
  return checkedFiles(data.meta, pieces);
}
// Bound each turn on the Worker, including when several authors or a
// paused scan verify different catalogs concurrently.
async function pieceBatch(data, start) {
  const end = Math.min(start + 16, data.meta.piece_count);
  const deadline = performance.now() + 12,
    ready = [];
  for (let i = start; i < end; i++) {
    ready.push(await pieceAvailable(data, i));
    if (performance.now() >= deadline) break;
  }
  return ready;
}
async function checkCatalog(v) {
  const data = layout(v);
  if (!data) return null;
  const ready = await pieceBatch(data, v.start);
  if (ready.includes(false)) throw Error('Published files are not downloaded and verified');
  const next = v.start + ready.length;
  return next < data.meta.piece_count ? next : true;
}
async function cachedStep({ id, metainfo }) {
  if (metainfo) cacheCheck = { ...layout({ id, metainfo }), pieces: [] };
  if (cacheCheck?.meta.id !== id) throw Error('Missing cache verification');
  const { meta, pieces } = cacheCheck;
  const count = meta.piece_count;
  pieces.push(...(await pieceBatch(cacheCheck, pieces.length)));
  if (pieces.length < count) return null;
  cacheCheck = undefined;
  return checkedFiles(meta, pieces);
}
// The layout includes physical padding entries. Verify every intersecting
// piece before exposing its bytes, including for a partial first or last piece.
async function* verifiedFileParts(data, entry) {
  if (!entry.length) return;
  const size = data.meta.piece_length;
  const offset = data.offsets[entry.index];
  const end = offset + entry.length;
  for (let piece = Math.floor(offset / size); piece * size < end; piece++) {
    const bytes = await verifiedPiece(data, piece);
    const start = piece * size;
    yield {
      bytes: bytes.subarray(Math.max(0, offset - start), Math.min(bytes.length, end - start)),
      at: Math.max(0, start - offset),
    };
  }
}

async function readCached(v) {
  const data = layout(v);
  if (!data) return null;
  const { meta } = data,
    file = meta.entries[v.index];
  if (!file) throw Error('File unavailable');
  if (
    (v.asBytes && !Number.isSafeInteger(v.limit)) ||
    (v.limit !== undefined && file.length > v.limit)
  )
    throw Error('Content metadata exceeds limit');
  const parts = [];
  const output = v.asBytes ? new Uint8Array(file.length) : null;
  for await (const { bytes, at } of verifiedFileParts(data, file)) {
    if (output) output.set(bytes, at);
    else parts.push(bytes);
  }
  return output ?? new Blob(parts);
}
async function discardSources(names) {
  const dir = await directory('sources');
  let failure;
  for (const path of names) {
    if (!/^sources\/[a-z0-9-]+$/.test(path)) throw Error('Invalid source path');
    try {
      if (handles.has(path)) closeHandle(path);
      await dir.removeEntry(path.slice('sources/'.length));
    } catch (error) {
      if (error.name !== 'NotFoundError') failure ??= error;
    }
  }
  if (failure) throw failure;
}

async function compareSource(data, entry, name) {
  try {
    if ((await handle(name)).getSize() !== entry.length) return 'different';
  } catch (error) {
    if (error.name === 'NotFoundError') return 'missing';
    throw error;
  }
  for await (const { bytes, at } of verifiedFileParts(data, entry)) {
    const current = new Uint8Array(bytes.length);
    if (
      !readExact(await handle(name), current, at) ||
      !current.every((byte, i) => byte === bytes[i])
    )
      return 'different';
  }
  return 'same';
}

async function writeSource(data, entry, name) {
  await handle(name, true);
  for await (const { bytes, at } of verifiedFileParts(data, entry)) {
    if ((await handle(name)).write(bytes, { at }) !== bytes.length)
      throw Error('Browser storage write was incomplete');
  }
  (await handle(name)).flush();
}

async function restoredSource(data, entry, owner, created) {
  // A pending edit may still reference an earlier edition, even if it is
  // not in the live draft. Never truncate a source to check or replace it.
  const hash = data.meta.id;
  const legacy = `sources/restored-${owner}-${hash}-${entry.index}`;
  if ((await compareSource(data, entry, legacy)) === 'same') return legacy;
  const key = `${owner}${hash}-${entry.index}`;
  for (let copy = 0; ; copy++) {
    const name = copy === 0 ? `sources/restored-${key}` : `sources/r-${key}-${copy}`;
    const comparison = await compareSource(data, entry, name);
    if (comparison === 'same') return name;
    if (comparison === 'different') continue;
    created.push(name);
    await writeSource(data, entry, name);
    return name;
  }
}
async function restoreSources(v) {
  if (!/^[a-f0-9]{40}$/.test(v.owner)) throw Error('Invalid restoration owner');
  const data = layout(v),
    created = [],
    files = [];
  try {
    for (const entry of data.meta.entries) {
      if (entry.padding) continue;
      const source = await restoredSource(data, entry, v.owner, created);
      files.push({ path: entry.path, source, length: entry.length, modified: 'browser' });
    }
    return { files, created };
  } catch (error) {
    // Preserve the original failure. Startup retries any interrupted cleanup.
    await discardSources(created).catch(() => {});
    throw error;
  }
}
async function command(v) {
  if (v.op === 'init') return init();
  switch (v.op) {
    case 'namespace':
      if (!/^[a-f0-9]{32}$/.test(v.value)) throw Error('Invalid storage identity');
      cacheCheck = undefined;
      layouts.clear();
      closeAll();
      root = await originRoot.getDirectoryHandle('feedtorrent-' + v.value, { create: true });
      return true;
    case 'load':
      return transaction('readonly', (store, done) => {
        const req = store.openCursor('app');
        req.onsuccess = () => {
          const row = req.result;
          if (!row) done(null);
          else if (!row.value || typeof row.value !== 'object' || Array.isArray(row.value))
            store.transaction.abort();
          else done(row.value);
        };
      });
    case 'save': {
      // The worker serializes whole commands, including the IndexedDB write.
      // No tick or lookup can see an uncommitted decision or be overwritten.
      const change = v.decision && call({ op: 'post_prepare', decision: v.decision });
      if (change) v.state.checkpoint = change.checkpoint;
      try {
        await transaction('readwrite', (store) => store.put(v.state, 'app'));
      } catch (error) {
        if (change) call({ op: 'post_rollback' });
        throw error;
      }
      if (change) call({ op: 'post_commit' });
      return change;
    }
    case 'inspect_entry': {
      const reference = call({ ...v, op: 'app_entry' });
      await openMetainfo(reference);
      return call({ op: 'preview_entry', reference });
    }
    case 'wasm': {
      if (v.value.op === 'build' || v.value.op === 'build_torrent') {
        try {
          await prepareSources(
            v.value.draft || {
              pages: [{ entries: [{ kind: 'files', files: v.value.files }] }],
            },
          );
          return call(v.value);
        } finally {
          building = false;
          closeAll();
        }
      }
      if (v.value.op === 'item_file') {
        await handle(v.value.file.source);
        try {
          return call(v.value);
        } finally {
          building = false;
          closeAll();
        }
      }
      return persistMetainfo(v.value);
    }
    case 'put':
      await writePiece(v.hash, v.index, v.data);
      return true;
    case 'get': {
      const h = await handle(`pieces/${v.hash}/${v.index}`);
      const bytes = new Uint8Array(v.length ?? h.getSize() - (v.offset || 0));
      if (!readExact(h, bytes, v.offset)) throw Error('Piece is incomplete');
      return bytes;
    }
    case 'source_write': {
      const h = await handle(safe(v.name), true);
      if (v.offset === 0) h.truncate(0);
      if (v.offset + v.data.length > v.total) throw Error('Source length mismatch');
      if (h.write(v.data, { at: v.offset }) !== v.data.length)
        throw Error('Browser storage write was incomplete');
      h.flush();
      return true;
    }
    case 'source_size':
      return (await handle(safe(v.name))).getSize();
    case 'source_read': {
      const h = await handle(safe(v.name)),
        bytes = new Uint8Array(v.length);
      if (!readExact(h, bytes, v.offset)) throw Error('Source file is incomplete');
      return bytes;
    }
    case 'restore_sources':
      return restoreSources(v);
    case 'discard_sources':
      return discardSources(v.names);
    case 'prepare':
      return prepareTorrent(v);
    case 'cached':
      return cached(v);
    case 'check_catalog':
      return checkCatalog(v);
    case 'cached_step':
      return cachedStep(v);
    case 'cancel_cached':
      if (cacheCheck?.meta.id === v.id) cacheCheck = undefined;
      return true;
    case 'read_cached':
      return readCached(v);
    case 'delete': {
      layouts.delete(v.hash);
      closeAll(`pieces/${v.hash}/`);
      const dir = await directory('pieces');
      try {
        await dir.removeEntry(v.hash, { recursive: true });
      } catch (error) {
        if (error.name !== 'NotFoundError') throw error;
      }
      return true;
    }
    case 'prune_sources': {
      closeAll();
      const dir = await directory('sources');
      for await (const [name] of dir.entries())
        if (!v.keep.includes('sources/' + name)) await dir.removeEntry(name);
      return true;
    }
    case 'close':
      try {
        if (v.entries) {
          // Earlier writes may have committed a different draft or transfer
          // checkpoint. Merge into that row instead of replacing it on close.
          await transaction('readwrite', (store) => {
            const request = store.openCursor('app');
            request.onsuccess = () => {
              const row = request.result;
              if (!row) return store.transaction.abort();
              const state = row.value;
              Object.assign((state.publication_checks ??= {}), v.entries);
              row.update(state);
            };
          });
        }
        return true;
      } finally {
        cacheCheck = undefined;
        layouts.clear();
        closeAll();
        db?.close();
      }
    default:
      throw Error('Unknown storage operation');
  }
}
self.onmessage = ({ data: { id, value } }) => {
  queue = queue
    .catch(() => {})
    .then(async () => {
      try {
        const result = await command(value);
        // These reads allocate an independent buffer. Never detach cached metadata.
        const transfer =
          (value.op === 'get' || value.op === 'source_read' || value.op === 'read_cached') &&
          result instanceof Uint8Array;
        self.postMessage({ id, value: result }, transfer ? [result.buffer] : []);
      } catch (error) {
        self.postMessage({
          id,
          external: error.external,
          settings_conflict: error.settings_conflict,
          error:
            error.name === 'QuotaExceededError'
              ? 'Not enough browser storage. Free space and retry.'
              : String(error.message || error),
        });
      }
    });
};
