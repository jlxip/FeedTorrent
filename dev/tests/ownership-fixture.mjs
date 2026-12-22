import assert from 'node:assert/strict';
export function keysWithoutPosts(bytes) {
  const archive = Buffer.from(bytes),
    header = Buffer.from(archive.subarray(0, 512));
  assert.equal(header.subarray(0, 100).toString().replace(/\0.*$/s, ''), 'manifest.json');
  const size = parseInt(header.subarray(124, 136).toString(), 8),
    manifest = JSON.parse(archive.subarray(512, 512 + size));
  assert.equal(manifest.full, false);
  manifest.library.posts = {};
  delete manifest.library.local_records;
  delete manifest.library.recoveries;
  const payload = Buffer.from(JSON.stringify(manifest));
  header.write(payload.length.toString(8).padStart(11, '0') + '\0', 124, 12);
  header.fill(32, 148, 156);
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
