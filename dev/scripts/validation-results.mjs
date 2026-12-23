import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest, stamp } from './validation-inputs.mjs';

export const resultPath = (directory, id) => join(directory, digest(id) + '.json');

export function readResult(directory, id) {
  try {
    const result = JSON.parse(readFileSync(resultPath(directory, id), 'utf8'));
    if (
      result?.id === id &&
      typeof result.key === 'string' &&
      typeof result.passed === 'boolean' &&
      Number.isFinite(result.seconds) &&
      result.seconds >= 0
    )
      return result;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

export function previous(directory, id, key, attempt) {
  const result = readResult(directory, id);
  return result?.key === key && result.passed && (!attempt || result.attempt === attempt)
    ? result
    : null;
}

export function record(directory, id, key, passed, seconds, attempt) {
  mkdirSync(directory, { recursive: true });
  const path = resultPath(directory, id),
    temp = path + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify({ id, key, passed, seconds, attempt }), { flag: 'wx' });
  renameSync(temp, path);
}

export const journal = process.env.FEEDTORRENT_VALIDATION_JOURNAL
  ? JSON.parse(readFileSync(process.env.FEEDTORRENT_VALIDATION_JOURNAL, 'utf8'))
  : null;

export function recordTest(id, passed, seconds) {
  if (!journal) return;
  const item = journal.items[id];
  if (!item) throw Error(`Unexpected validation result: ${id}`);
  const stable =
    passed && [...journal.stamps, ...item.stamps].every(([path, value]) => stamp(path) === value);
  record(journal.directory, id, item.key, stable, seconds, journal.attempt);
}
