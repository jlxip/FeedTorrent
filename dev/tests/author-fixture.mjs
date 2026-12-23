import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

async function read(path) {
  const value = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(value.version, 1, path);
  return value;
}

export async function readAuthor(state) {
  const index = await read(join(state, 'author.json'));
  assert(Array.isArray(index.posts));
  return index;
}

export async function readPost(state, id) {
  const dir = join(state, 'posts', id);
  const post = await read(join(dir, 'post.json'));
  const { draft } = await read(join(dir, 'draft/draft.json'));
  assert.equal(post.id, id);
  assert(!('draft' in post));
  assert(draft.pages.length);
  return { ...post, draft };
}

async function snapshot(path) {
  const { ino, mtimeNs } = await stat(path, { bigint: true });
  return { ino, mtimeNs, bytes: await readFile(path) };
}

export async function snapshotPost(state, id) {
  const dir = join(state, 'posts', id);
  return Promise.all([snapshot(join(dir, 'post.json')), snapshot(join(dir, 'draft/draft.json'))]);
}

export async function snapshotAuthor(state, id) {
  return Promise.all([snapshot(join(state, 'author.json')), snapshotPost(state, id)]);
}

export function managedPath(draftDir, source) {
  assert.match(source, /^(files|sources)\/[a-f0-9]{64}$/);
  return join(draftDir, 'files', source.split('/')[1]);
}
