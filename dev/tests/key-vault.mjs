// Current FTKV key storage; no protocol or live publishing operations.
import assert from 'node:assert/strict';
import { readFile, writeFile, chmod, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkPrivateFile } from './private-file.mjs';
import { readAuthor, readPost, snapshotPost } from './author-fixture.mjs';
import { decryptVault } from './key-vault-fixture.mjs';
import { temporary, startApp, cleanup } from './helpers.mjs';
const root = await temporary();
let app;
try {
  app = await startApp(join(root, 'app'));
  const password = 'original vault test password',
    next = 'changed vault test password';
  const pub = (c) => app.api('/api/publishing', c),
    folder = join(root, 'app/state'),
    file = join(folder, 'author.json');
  await pub({ action: 'create_key', password, confirmation: password });
  const { id } = await pub({ action: 'create_post', title: 'Stable identity' });
  let library = await readAuthor(folder);
  const seed = decryptVault(library.vault, password),
    identity = library.vault.public_key,
    post = (await readPost(folder, id)).magnet;
  assert.deepEqual(library.posts, [id]);
  const bytes = await readFile(file),
    before = await snapshotPost(folder, id);
  const unchanged = async () => {
    assert.deepEqual(await readFile(file), bytes);
    assert.deepEqual(await snapshotPost(folder, id), before);
  };
  await assert.rejects(
    pub({ action: 'change_password', old: 'wrong', password: next, confirmation: next }),
    /Incorrect password/,
  );
  await unchanged();
  await assert.rejects(
    pub({ action: 'change_password', old: password, password: next, confirmation: 'different' }),
    /match/,
  );
  await unchanged();
  const mode = (await stat(folder)).mode & 0o777;
  if (process.platform === 'win32')
    execFileSync('icacls.exe', [folder, '/deny', '*S-1-1-0:(WD,AD)']);
  else await chmod(folder, 0o500);
  try {
    await assert.rejects(
      pub({ action: 'change_password', old: password, password: next, confirmation: next }),
    );
  } finally {
    if (process.platform === 'win32') execFileSync('icacls.exe', [folder, '/remove:d', '*S-1-1-0']);
    else await chmod(folder, mode);
  }
  await unchanged();
  await pub({ action: 'change_password', old: password, password: next, confirmation: next });
  library = await readAuthor(folder);
  assert.equal(library.vault.public_key, identity);
  assert.deepEqual(library.posts, [id]);
  assert.equal((await readPost(folder, id)).magnet, post);
  assert.deepEqual(await snapshotPost(folder, id), before);
  assert.deepEqual(decryptVault(library.vault, next), seed);
  assert.throws(() => decryptVault(library.vault, password));
  await checkPrivateFile(file);
  await app.stop();
  app = await startApp(join(root, 'app'));
  assert.equal((await app.api()).publishing.public_key, identity);
  assert.equal((await app.api()).publishing.posts[0].magnet, post);
  assert.deepEqual(decryptVault((await readAuthor(folder)).vault, next), seed);
  assert(!app.logs.includes(password));
  assert(!app.logs.includes(next));
  seed.fill(0);
  console.log(
    'PASS: independent Node/Rust FTKV interoperability, atomic password change, permissions and restart preserve identity',
  );

  // A damaged post disables publishing even though the key index is healthy.
  await app.stop();
  const index = await readFile(file),
    metadata = join(folder, 'posts', id, 'post.json'),
    original = await readFile(metadata);
  await writeFile(metadata, 'invalid post');
  app = await startApp(join(root, 'app'));
  assert.match((await app.api()).publishing.error, /original data preserved/);
  const preview = await pub({ action: 'preview', body: 'Still readable' });
  assert.match(JSON.stringify(preview.body), /Still readable/);
  await app.stop();
  assert((await readFile(file)).equals(index), 'Preview replaced the author index');
  await writeFile(metadata, original);
  app = await startApp(join(root, 'app'));
  const { publishing } = await app.api();
  assert.equal(publishing.public_key, identity);
  assert.equal(publishing.posts[0].magnet, post);
  console.log('PASS preview preserves the key and post index when a post cannot be loaded');
} finally {
  await cleanup(root, app);
}
