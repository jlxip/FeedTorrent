import assert from 'node:assert/strict';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

function readKeys(bytes) {
  const archive = Buffer.from(bytes);
  assert.equal(archive.readUInt32LE(), 0x04034b50);
  assert.equal(archive.readUInt16LE(8), 8);
  const end = archive.length - 22,
    directory = archive.readUInt32LE(end + 16),
    start = 30 + archive.readUInt16LE(26) + archive.readUInt16LE(28);
  assert.equal(archive.readUInt32LE(end), 0x06054b50);
  assert.equal(archive.readUInt16LE(end + 10), 1);
  assert.equal(archive.readUInt32LE(directory), 0x02014b50);
  assert.equal(archive.subarray(30, 30 + archive.readUInt16LE(26)).toString(), 'manifest.json');
  assert.equal(start + archive.readUInt32LE(18), directory);
  const manifest = JSON.parse(inflateRawSync(archive.subarray(start, directory)));
  assert.equal(manifest.kind, 'keys');
  assert.equal(manifest.version, 4);
  assert(!('library' in manifest));
  return { archive, end, directory, start, manifest };
}

export function keysWithoutPosts(bytes) {
  const { archive, end, directory, start, manifest } = readKeys(bytes);
  assert(manifest.posts.length > 0);
  manifest.posts = [];
  const plain = Buffer.from(JSON.stringify(manifest)),
    compressed = deflateRawSync(plain),
    header = archive.subarray(0, start),
    central = archive.subarray(directory);
  for (const [part, offset] of [
    [header, 14],
    [central, 16],
  ]) {
    part.writeUInt32LE(crc32(plain), offset);
    part.writeUInt32LE(compressed.length, offset + 4);
    part.writeUInt32LE(plain.length, offset + 8);
  }
  central.writeUInt32LE(start + compressed.length, end - directory + 16);
  return Buffer.concat([header, compressed, central]);
}

export function legacyKeys(bytes) {
  const { manifest } = readKeys(bytes);
  const payload = Buffer.from(
    JSON.stringify({
      version: 2,
      full: false,
      library: { version: 2, vault: manifest.vault, posts: {}, next_operation: 1 },
    }),
  );
  const header = Buffer.alloc(512);
  header.write('manifest.json');
  header.write(payload.length.toString(8).padStart(11, '0') + '\0', 124, 12);
  header.fill(32, 148, 156);
  header.write('0', 156);
  header.write('ustar\0' + '00', 257);
  header.write(
    header
      .reduce((sum, b) => sum + b, 0)
      .toString(8)
      .padStart(6, '0') + '\0 ',
    148,
    8,
  );
  return Buffer.concat([
    header,
    payload,
    Buffer.alloc(((512 - (payload.length % 512)) % 512) + 1024),
  ]);
}
