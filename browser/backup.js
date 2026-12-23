const dec = new TextDecoder('utf-8', { fatal: true });
export function backup(archive) {
  const bytes = new Uint8Array(archive.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(archive.slice(i * 2, i * 2 + 2), 16);
  return new Blob([bytes], { type: 'application/zip' });
}
export async function readBackup(file, storage) {
  if (file.size > 32 * 1024 * 1024)
    throw Error('Use a keys-only FeedTorrent backup (maximum 32 MiB)');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const parts = [];
    for (let i = 0; i < bytes.length; i += 65536)
      parts.push(
        Array.from(bytes.subarray(i, i + 65536), (b) => b.toString(16).padStart(2, '0')).join(''),
      );
    return storage.wasm({ op: 'app_read_backup', archive: parts.join('') });
  }
  return readLegacyTar(bytes);
}
function readLegacyTar(bytes) {
  if (bytes.length % 512 !== 0 || bytes.length < 1024) throw Error('Invalid keys backup');
  let manifest;
  for (let offset = 0; offset + 512 <= bytes.length;) {
    const h = bytes.subarray(offset, offset + 512);
    if (h.every((b) => b === 0)) {
      if (bytes.subarray(offset).some((b) => b !== 0)) throw Error('Invalid keys backup');
      break;
    }
    const text = (start, size) =>
      dec
        .decode(h.subarray(start, start + size))
        .replace(/\0.*$/s, '')
        .trim();
    const name = text(0, 100),
      size = parseInt(text(124, 12), 8),
      stored = parseInt(text(148, 8), 8);
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 32 : h[i];
    if (
      text(345, 155) ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      offset + 512 + size > bytes.length ||
      stored !== checksum ||
      !['0', ''].includes(text(156, 1))
    )
      throw Error('Invalid keys backup');
    if (name === 'manifest.json') {
      if (manifest !== undefined) throw Error('Duplicate backup manifest');
      const json = dec.decode(bytes.subarray(offset + 512, offset + 512 + size));
      manifest = json;
    } else throw Error('Use a keys-only FeedTorrent backup');
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (!manifest) throw Error('Missing backup manifest');
  return manifest;
}
