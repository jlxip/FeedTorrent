const enc = new TextEncoder(),
  dec = new TextDecoder();
const octal = (value, size) => value.toString(8).padStart(size - 1, '0') + '\0';
export function backup(manifest) {
  const bytes = enc.encode(manifest),
    header = new Uint8Array(512),
    put = (start, text) => header.set(enc.encode(text), start);
  put(0, 'manifest.json');
  put(100, octal(0o600, 8));
  put(108, octal(0, 8));
  put(116, octal(0, 8));
  put(124, octal(bytes.length, 12));
  put(136, octal(0, 12));
  header.fill(32, 148, 156);
  put(156, '0');
  put(257, 'ustar\0');
  put(263, '00');
  put(
    148,
    octal(
      header.reduce((n, b) => n + b, 0),
      7,
    ) + ' ',
  );
  return new Blob([header, bytes, new Uint8Array(((512 - (bytes.length % 512)) % 512) + 1024)], {
    type: 'application/x-tar',
  });
}
export async function readBackup(file) {
  if (file.size > 32 * 1024 * 1024)
    throw Error('Use a keys-only FeedTorrent backup (maximum 32 MiB)');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let manifest;
  for (let offset = 0; offset + 512 <= bytes.length;) {
    const h = bytes.subarray(offset, offset + 512);
    if (h.every((b) => b === 0)) break;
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
      !Number.isSafeInteger(size) ||
      size < 0 ||
      offset + 512 + size > bytes.length ||
      stored !== checksum ||
      !['0', ''].includes(text(156, 1))
    )
      throw Error('Invalid keys backup');
    if (name === 'manifest.json') {
      if (manifest) throw Error('Duplicate backup manifest');
      const json = dec.decode(bytes.subarray(offset + 512, offset + 512 + size));
      manifest = json;
    } else throw Error('Use a keys-only FeedTorrent backup');
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (!manifest) throw Error('Missing backup manifest');
  return manifest;
}
