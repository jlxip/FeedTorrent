const encoder = new TextEncoder(),
  decoder = new TextDecoder('utf-8', { fatal: true }),
  // Path components are length-delimited. A leading U+FEFF belongs to the name.
  pathDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const error = (code, message) => Object.assign(new Error(message), { code });
const invalid = (message) => error('INVALID_PUBLICATION', message);
export const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
export function unhex(value, length) {
  if (
    !Number.isSafeInteger(length) ||
    length < 0 ||
    typeof value !== 'string' ||
    value.length !== length * 2 ||
    !/^[0-9a-f]*$/.test(value)
  )
    throw invalid('Invalid canonical hexadecimal value');
  return Uint8Array.from(value.match(/../g) || [], (part) => parseInt(part, 16));
}
export function infoHash(value) {
  unhex(value, 20);
  return value;
}
function concat(...parts) {
  const result = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
export function bdecode(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length > 8 * 1024 * 1024)
    throw invalid('Torrent metadata exceeds limits');
  return decodeBencode(bytes, false);
}

// A BEP 44 value is already limited to 1000 bytes. Its dictionary keys
// are arbitrary bytes and it permits 64 nested containers, including
// extension fields that are irrelevant to the BEP 46 pointer.
function decodeBencode(bytes, mutable) {
  let offset = 0,
    nodes = 0;
  function number(end, negative = false) {
    const start = offset;
    while (offset < bytes.length && bytes[offset] !== end) offset++;
    if (offset === bytes.length || offset - start > (negative ? 20 : 17))
      throw invalid('Invalid torrent integer');
    const text = String.fromCharCode(...bytes.subarray(start, offset++));
    if (!(negative ? /^(0|-?[1-9][0-9]*)$/ : /^(0|[1-9][0-9]*)$/).test(text))
      throw invalid('Noncanonical bencode integer');
    if (negative) {
      const value = BigInt(text);
      if (value < -9223372036854775808n || value > 9223372036854775807n)
        throw invalid('Bencode integer exceeds i64');
      return Number.isSafeInteger(Number(value)) ? Number(value) : value;
    }
    if (!Number.isSafeInteger(Number(text))) throw invalid('Unsafe torrent length');
    return Number(text);
  }
  function parse(depth = 0) {
    const start = offset,
      type = bytes[offset];
    const tooDeep = mutable ? depth >= 64 && (type === 100 || type === 108) : depth > 16;
    if (++nodes > 4096 || tooDeep || offset >= bytes.length)
      throw invalid('Torrent metadata structure exceeds limits');
    let value;
    if (type === 105) {
      offset++;
      value = number(101, true);
    } else if (type === 100) {
      offset++;
      value = Object.create(null);
      let previous;
      while (bytes[offset] !== 101) {
        const key = parse(depth + 1);
        if (!(key.value instanceof Uint8Array)) throw invalid('Invalid dictionary key');
        // Preserve byte ordering and the exact spelling of the ih key.
        const name = mutable ? String.fromCharCode(...key.value) : decoder.decode(key.value);
        if (previous !== undefined && name <= previous) throw invalid('Noncanonical dictionary');
        previous = name;
        value[name] = parse(depth + 1);
      }
      offset++;
    } else if (type === 108) {
      offset++;
      value = [];
      while (bytes[offset] !== 101) value.push(parse(depth + 1));
      offset++;
    } else if (type >= 48 && type <= 57) {
      const length = number(58);
      if (offset + length > bytes.length) throw invalid('Truncated torrent string');
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else throw invalid('Invalid bencoding');
    return { value, start, end: offset };
  }
  const result = parse();
  if (offset !== bytes.length) throw invalid('Trailing torrent metadata');
  return result;
}
const text = (node, utf8 = decoder) => {
  if (!(node?.value instanceof Uint8Array)) throw invalid('Expected torrent text');
  return utf8.decode(node.value);
};
function component(node) {
  const name = text(node, pathDecoder);
  if (!name || name === '.' || name === '..' || /[\x00-\x1f\x7f/\\:]/.test(name))
    throw invalid('Unsafe torrent path');
  return name;
}
export function sequence(value) {
  if (
    typeof value !== 'string' ||
    !/^(0|[1-9][0-9]*)$/.test(value) ||
    value.length > 19 ||
    BigInt(value) > 9223372036854775807n
  )
    throw invalid('Invalid exact publication sequence');
  return BigInt(value);
}
// Gateways can return a signed BEP 44 value that is not a BEP 46 pointer.
// It is evidence for the publisher, never a torrent for the reader.
export function verifyMutable(value, identity, verifySignature) {
  if (!value || value.key !== identity.key || value.salt !== identity.salt)
    throw invalid('Invalid publication identity or salt');
  sequence(value.sequence);
  const key = unhex(value.key, 32),
    signature = unhex(value.signature, 64);
  if (typeof value.value !== 'string' || value.value.length > 2000)
    throw invalid('Invalid BEP44 value');
  const wire = unhex(value.value, value.value.length / 2),
    decoded = decodeBencode(wire, true).value;
  const ih = decoded?.ih?.value;
  const salt = unhex(identity.salt, identity.salt.length / 2);
  if (salt.length > 64) throw invalid('Invalid publication salt');
  const payload = concat(
    ...(salt.length ? [encoder.encode('4:salt' + salt.length + ':'), salt] : []),
    encoder.encode('3:seqi' + value.sequence + 'e1:v'),
    wire,
  );
  if (typeof verifySignature !== 'function' || verifySignature(key, payload, signature) !== true)
    throw invalid('Invalid publication signature');
  return Object.freeze({
    key: value.key,
    salt: value.salt,
    sequence: value.sequence,
    signature: value.signature,
    value: value.value,
    infoHash: ih instanceof Uint8Array && ih.length === 20 ? hex(ih) : null,
  });
}
export function verifyRecord(value, identity, verifySignature) {
  const record = verifyMutable(value, identity, verifySignature);
  if (!record.infoHash) throw invalid('Invalid BEP46 pointer');
  return record;
}
export function gatewayValue(input) {
  let value;
  try {
    value = JSON.parse(input);
  } catch {
    throw invalid('Invalid gateway JSON');
  }
  return value;
}
export function parseRecord(input, identity, verifySignature) {
  return verifyRecord(gatewayValue(input), identity, verifySignature);
}
export function compareRecords(previous, candidate) {
  if (!previous) return true;
  if (previous.key !== candidate.key || previous.salt !== candidate.salt)
    throw invalid('Cannot compare different identities');
  if (sequence(candidate.sequence) < sequence(previous.sequence))
    throw error('PUBLICATION_CONFLICT', 'Publication is older than the highest observed version');
  if (candidate.sequence === previous.sequence) {
    if (candidate.value !== previous.value)
      throw error('PUBLICATION_CONFLICT', 'Conflicting publications have the same sequence');
    return false;
  }
  return true;
}
export async function metadataInfoHash(bytes) {
  const info = bdecode(bytes).value?.info;
  if (!info) throw invalid('Missing torrent info');
  return hex(
    new Uint8Array(await crypto.subtle.digest('SHA-1', bytes.subarray(info.start, info.end))),
  );
}
export async function verifyMetadata(input, expected, kind) {
  infoHash(expected);
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input),
    outer = bdecode(bytes).value,
    info = outer?.info;
  if (!info?.value || Array.isArray(info.value)) throw invalid('Missing torrent info');
  const value = info.value,
    name = component(value.name),
    raw = bytes.subarray(info.start, info.end);
  const actualHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-1', raw)));
  if (actualHash !== expected) throw invalid('Torrent metadata does not match its infohash');
  const pieceLength = value['piece length']?.value,
    hashes = value.pieces?.value;
  if (
    !Number.isSafeInteger(pieceLength) ||
    pieceLength < 16384 ||
    pieceLength > 128 * 1024 * 1024 ||
    pieceLength & (pieceLength - 1) ||
    !(hashes instanceof Uint8Array)
  )
    throw invalid('Invalid torrent pieces');
  let offset = 0,
    files = [];
  if (value.files) {
    if (value.length || !Array.isArray(value.files.value) || value.files.value.length > 64)
      throw invalid('Invalid multifile torrent');
    const paths = new Set();
    for (const entry of value.files.value) {
      const f = entry.value,
        length = f?.length?.value,
        path = f?.path?.value;
      if (!Number.isSafeInteger(length) || length < 0 || !Array.isArray(path) || !path.length)
        throw invalid('Invalid torrent file');
      const parts = path.map(component),
        filename = parts.join('/');
      if (paths.has(filename)) throw invalid('Duplicate torrent path');
      paths.add(filename);
      const attributes = f.attr ? text(f.attr) : '';
      if (attributes.includes('l')) throw invalid('Symlinks are not supported');
      files.push({
        path: parts,
        filename,
        length,
        offset,
        padding: attributes.includes('p'),
        sha1: f.sha1?.value,
      });
      offset += length;
    }
  } else {
    const length = value.length?.value;
    if (!Number.isSafeInteger(length) || length < 1) throw invalid('Invalid torrent length');
    files = [{ path: [name], filename: name, length, offset: 0, padding: false }];
    offset = length;
  }
  if (
    !Number.isSafeInteger(offset) ||
    offset < 1 ||
    hashes.length !== 20 * Math.ceil(offset / pieceLength)
  )
    throw invalid('Invalid torrent length or piece count');
  const catalog = !!value.bep49;
  let items,
    source = null;
  if (kind === 'catalog' && !catalog) throw invalid('Expected a BEP49 catalog');
  if (catalog) {
    if (
      !value.files ||
      typeof value.bep49.value !== 'object' ||
      Array.isArray(value.bep49.value) ||
      value.bep49.value instanceof Uint8Array ||
      offset > 32 * 1024 * 1024
    )
      throw invalid('Invalid BEP49 catalog');
    const fields = value.bep49.value;
    if (fields.archive || fields['archive next'])
      throw invalid('Expected a complete HEAD snapshot');
    source = fields['bep46 source'] ? text(fields['bep46 source']) : null;
    items = files
      .filter((f) => !f.padding && f.path.length === 1)
      .map((f) => {
        if (
          !(f.sha1 instanceof Uint8Array) ||
          f.sha1.length !== 20 ||
          f.length < 0 ||
          f.length > 8 * 1024 * 1024
        )
          throw invalid('Invalid catalog item');
        return { ...f, sha1: hex(f.sha1) };
      });
  }
  if (value.private?.value === 1) throw invalid('Private torrents are not supported');
  return {
    infoHash: expected,
    kind: catalog ? 'catalog' : 'torrent',
    filename: name,
    size: offset,
    totalLength: offset,
    payloadOffset: 0,
    pieceLength,
    pieces: Math.ceil(offset / pieceLength),
    pieceHashes: hashes.slice(),
    files,
    ...(items ? { items, source } : {}),
    metadata: concat(encoder.encode('d4:info'), raw, encoder.encode('e')),
  };
}
export async function verifyCatalogItem(bytes, item) {
  if (
    bytes.length !== item.length ||
    hex(new Uint8Array(await crypto.subtle.digest('SHA-1', bytes))) !== item.sha1
  )
    throw invalid('Catalog item checksum mismatch');
  const parsed = bdecode(bytes).value,
    info = parsed?.info;
  if (!info) throw invalid('Catalog item is not a torrent');
  const ih = hex(
    new Uint8Array(await crypto.subtle.digest('SHA-1', bytes.subarray(info.start, info.end))),
  );
  return verifyMetadata(bytes, ih);
}
export function verifyCatalogSource(source, identity) {
  let url;
  try {
    url = new URL(source);
  } catch {
    throw invalid('Catalog has no BEP46 identity');
  }
  if (
    url.protocol !== 'magnet:' ||
    url.searchParams.getAll('xs').length !== 1 ||
    url.searchParams.get('xs')?.toLowerCase() !== 'urn:btpk:' + identity.key ||
    url.searchParams.getAll('s').length > 1 ||
    (url.searchParams.get('s') || '').toLowerCase() !== identity.salt
  )
    throw invalid('Catalog identity does not match publication');
}

export function publicationIdentity(value) {
  if (!value || typeof value !== 'object') throw invalid('Expected a public identity');
  unhex(value.key, 32);
  const salt = value.salt ?? '';
  unhex(salt, salt.length / 2);
  if (salt.length > 128) throw invalid('Invalid publication salt');
  return Object.freeze({ key: value.key, salt });
}
