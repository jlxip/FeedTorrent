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
function stage_metainfo(ptr, len, start, count) {
  const memory = new Uint8Array(wasm.exports.memory.buffer);
  const path = safe(decoder.decode(memory.subarray(ptr, ptr + len)));
  if (!staged.has(path)) staged.set(path, memory.slice(start, start + count));
}
async function persistMetainfo(value) {
  let result;
  try {
    result = call(value);
    for (const [path, bytes] of staged) {
      const h = await handle(path, true);
      const check = new Uint8Array(bytes.length);
      const matches = () =>
        h.getSize() === bytes.length &&
        h.read(check, { at: 0 }) === bytes.length &&
        check.every((b, i) => b === bytes[i]);
      if (!matches()) {
        h.truncate(0);
        if (h.write(bytes, { at: 0 }) !== bytes.length)
          throw Error('Incomplete torrent metadata write');
        h.flush();
        if (!matches()) throw Error('Torrent metadata verification failed');
      }
    }
    return result;
  } catch (error) {
    if (result?.token) call({ op: 'app_rollback', token: result.token });
    throw error;
  } finally {
    staged.clear();
  }
}
async function openMetainfo(data) {
  const h = await handle(data.source);
  if (h.getSize() !== data.length) throw Error('Torrent metadata length changed');
}

let cacheCheck;
const safe = (name) => {
  if (typeof name !== 'string' || !/^([a-z0-9-]+\/)*[a-z0-9-]+$/.test(name))
    throw Error('Invalid storage path');
  return name;
};
async function directory(path) {
  let dir = root;
  for (const name of path.split('/').filter(Boolean))
    dir = await dir.getDirectoryHandle(name, { create: true });
  return dir;
}
async function handle(path, create = false) {
  safe(path);
  if (handles.has(path)) {
    const h = handles.get(path);
    handles.delete(path);
    handles.set(path, h);
    return h;
  }
  const parts = path.split('/'),
    name = parts.pop(),
    dir = await directory(parts.join('/'));
  const file = await dir.getFileHandle(name, { create });
  const h = await file.createSyncAccessHandle();
  handles.set(path, h);
  if (!building && handles.size > 48) {
    const [old, value] = handles.entries().next().value;
    value.close();
    handles.delete(old);
  }
  return h;
}
function closeAll() {
  for (const h of handles.values()) h.close();
  handles.clear();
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
  const bytes = await fetch('./feedtorrent.wasm').then((r) => {
    if (!r.ok) throw Error('Cannot load FeedTorrent WASM');
    return r.arrayBuffer();
  });
  wasm = (
    await WebAssembly.instantiate(bytes, {
      host: {
        stage_metainfo,
        random(ptr, len) {
          const memory = new Uint8Array(wasm.exports.memory.buffer);
          for (let offset = 0; offset < len; offset += 65536)
            crypto.getRandomValues(
              memory.subarray(ptr + offset, ptr + Math.min(len, offset + 65536)),
            );
        },
        read_file(ptr, len, offset, out, count) {
          try {
            const name = decoder.decode(new Uint8Array(wasm.exports.memory.buffer, ptr, len));
            const h = handles.get(safe(name));
            if (!h) return -1;
            return h.read(new Uint8Array(wasm.exports.memory.buffer, out, count), { at: offset });
          } catch {
            return -1;
          }
        },
      },
    })
  ).instance;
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
  if (!result.ok) throw Error(result.error);
  return result.value;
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
      for (const file of files)
        if ((await handle(file.source)).getSize() < 0) throw Error('Source unavailable');
    }
}
async function prepareTorrent(v) {
  const meta = call({ op: 'inspect_torrent', data: Array.from(v.metainfo) });
  const length = v.pieceLength;
  let piece = new Uint8Array(length),
    used = 0,
    index = 0;
  for (const entry of meta.entries) {
    const file = v.files.find((f) => f.path.join('/') === entry.path.join('/'));
    if (!file && !entry.padding)
      throw Error('Publication payload is incomplete: ' + entry.path.join('/'));
    let offset = 0;
    while (offset < entry.length) {
      const count = Math.min(length - used, entry.length - offset);
      if (entry.padding) {
        piece.fill(0, used, used + count);
      } else if (file.source) {
        const h = await handle(file.source);
        if (h.read(piece.subarray(used, used + count), { at: offset }) !== count)
          throw Error('Publication source is incomplete');
      } else piece.set(new Uint8Array(file.data).subarray(offset, offset + count), used);
      used += count;
      offset += count;
      if (used === length) {
        const h = await handle(`pieces/${meta.id}/${index++}`, true);
        h.truncate(used);
        if (h.write(piece, { at: 0 }) !== used) throw Error('Browser storage write was incomplete');
        h.flush();
        piece = new Uint8Array(length);
        used = 0;
      }
    }
  }
  if (used) {
    const h = await handle(`pieces/${meta.id}/${index}`, true);
    h.truncate(used);
    if (h.write(piece.subarray(0, used), { at: 0 }) !== used)
      throw Error('Browser storage write was incomplete');
    h.flush();
  }
  return meta;
}
const layouts = new Map();
function layout({ id, metainfo }) {
  if (!metainfo) return layouts.get(id);
  const bytes = metainfo instanceof Uint8Array ? metainfo : Uint8Array.from(metainfo);
  const meta = call({ op: 'inspect_torrent', data: Array.from(bytes) });
  if (id && meta.id !== id) throw Error('Torrent identity mismatch');
  const { pieces_offset, piece_count } = meta;
  const hashes = bytes.subarray(pieces_offset, pieces_offset + 20 * piece_count);
  if (hashes.length !== 20 * piece_count) throw Error('Invalid piece hashes');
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
    meta: { id: meta.id, total: meta.total, catalog: meta.catalog },
    files: call({ op: 'verified_files', meta, pieces }),
  };
}
async function verifiedPiece({ meta, hashes }, index) {
  const size = Math.min(meta.piece_length, meta.total - index * meta.piece_length);
  if (size < 0) throw Error('Invalid piece range');
  const h = await handle(`pieces/${meta.id}/${index}`),
    bytes = new Uint8Array(size);
  if (h.getSize() !== size || h.read(bytes, { at: 0 }) !== size) throw Error('Piece is incomplete');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes));
  if (!hash.every((byte, j) => byte === hashes[index * 20 + j]))
    throw Error('Piece verification failed');
  return bytes;
}
async function pieceAvailable(meta, index) {
  try {
    await verifiedPiece(meta, index);
    return true;
  } catch {
    return false;
  }
}
async function cached(v) {
  const data = layout(v),
    pieces = [];
  for (let i = 0; i < data.meta.piece_count; i++) pieces.push(await pieceAvailable(data, i));
  return checkedFiles(data.meta, pieces);
}
async function cachedStep({ id, metainfo }) {
  if (metainfo) cacheCheck = { ...layout({ id, metainfo }), pieces: [] };
  if (cacheCheck?.meta.id !== id) throw Error('Missing cache verification');
  const { meta, pieces } = cacheCheck;
  const count = meta.piece_count;
  const end = Math.min(pieces.length + 16, count);
  // Return to the RPC queue regularly so the Feed can query the same worker.
  const deadline = performance.now() + 12;
  while (pieces.length < end) {
    pieces.push(await pieceAvailable(cacheCheck, pieces.length));
    if (performance.now() >= deadline) break;
  }
  if (pieces.length < count) return null;
  cacheCheck = undefined;
  return checkedFiles(meta, pieces);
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
  const offset = data.offsets[v.index],
    end = offset + file.length,
    parts = [];
  const output = v.asBytes ? new Uint8Array(file.length) : null;
  for (
    let piece = Math.floor(offset / meta.piece_length);
    piece * meta.piece_length < end;
    piece++
  ) {
    const bytes = await verifiedPiece(data, piece),
      start = piece * meta.piece_length;
    const part = bytes.subarray(Math.max(0, offset - start), Math.min(bytes.length, end - start));
    if (output) output.set(part, Math.max(0, start - offset));
    else parts.push(part);
  }
  return output ?? new Blob(parts);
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
    case 'save':
      return transaction('readwrite', (store) => store.put(v.state, 'app'));
    case 'wasm': {
      if (v.value.op === 'read_metainfo') {
        await openMetainfo(v.value.reference);
        return call(v.value);
      }
      if (v.value.op === 'app_restore_prepare' && v.value.action === 'catalog') {
        try {
          await prepareSources({
            pages: [{ entries: [{ kind: 'files', files: v.value.package.files }] }],
          });
          return await persistMetainfo(v.value);
        } finally {
          building = false;
          closeAll();
        }
      }
      if (
        v.value.op === 'build' ||
        v.value.op === 'build_torrent' ||
        v.value.op === 'import_draft'
      ) {
        try {
          await prepareSources(
            v.value.op === 'import_draft'
              ? { pages: [{ entries: [{ kind: 'files', files: v.value.files }] }] }
              : v.value.draft || {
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
    case 'put': {
      const h = await handle(`pieces/${v.hash}/${v.index}`, true);
      h.truncate(v.data.length);
      if (h.write(v.data, { at: 0 }) !== v.data.length)
        throw Error('Browser storage write was incomplete');
      h.flush();
      return true;
    }
    case 'get': {
      const h = await handle(`pieces/${v.hash}/${v.index}`);
      const bytes = new Uint8Array(v.length ?? h.getSize() - (v.offset || 0));
      if (h.read(bytes, { at: v.offset || 0 }) !== bytes.length) throw Error('Piece is incomplete');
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
      if (h.read(bytes, { at: v.offset }) !== bytes.length)
        throw Error('Source file is incomplete');
      return bytes;
    }
    case 'restore_sources': {
      if (!/^[a-f0-9]{40}$/.test(v.owner)) throw Error('Invalid restoration owner');
      const data = layout(v),
        { meta } = data,
        files = [];
      let offset = 0;
      for (const entry of meta.entries) {
        if (!entry.padding) {
          const name = `sources/restored-${v.owner}-${meta.id}-${entry.index}`;
          (await handle(name, true)).truncate(0);
          let written = 0;
          for (
            let piece = Math.floor(offset / meta.piece_length);
            piece * meta.piece_length < offset + entry.length;
            piece++
          ) {
            const bytes = await verifiedPiece(data, piece),
              start = piece * meta.piece_length,
              part = bytes.subarray(
                Math.max(0, offset - start),
                Math.min(bytes.length, offset + entry.length - start),
              );
            if ((await handle(name)).write(part, { at: written }) !== part.length)
              throw Error('Browser storage write was incomplete');
            written += part.length;
          }
          (await handle(name)).flush();
          files.push({ path: entry.path, source: name, length: entry.length, modified: 'browser' });
        }
        offset += entry.length;
      }
      return files;
    }
    case 'prepare':
      return prepareTorrent(v);
    case 'cached':
      return cached(v);
    case 'cached_step':
      return cachedStep(v);
    case 'cancel_cached':
      if (cacheCheck?.meta.id === v.id) cacheCheck = undefined;
      return true;
    case 'read_cached':
      return readCached(v);
    case 'delete': {
      layouts.delete(v.hash);
      const prefix = `pieces/${v.hash}/`;
      for (const [path, h] of handles)
        if (path.startsWith(prefix)) {
          h.close();
          handles.delete(path);
        }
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
      cacheCheck = undefined;
      layouts.clear();
      closeAll();
      db?.close();
      return true;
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
          error:
            error.name === 'QuotaExceededError'
              ? 'Not enough browser storage. Free space and retry.'
              : String(error.message || error),
        });
      }
    });
};
