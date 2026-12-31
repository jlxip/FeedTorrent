import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { wait } from './helpers.mjs';

export async function assertReadOnly(app, read, message) {
  const response = await fetch(app.url + '/api/events', { headers: { Cookie: app.cookie } });
  assert.equal(response.status, 200);
  const input = Readable.fromWeb(response.body);
  const lines = createInterface({ input, crlfDelay: Infinity });
  let snapshots = 0,
    failure;
  lines.on('error', (error) => {
    failure = error;
  });
  lines.on('line', (line) => {
    if (line === 'event: snapshot') snapshots++;
  });
  const count = () => {
    if (failure) throw failure;
    assert(!lines.closed, 'snapshot stream closed during read-only queries');
    return snapshots;
  };
  try {
    await wait(count, 'initial snapshot event');
    const before = count(),
      started = Date.now();
    for (let i = 0; i < 20; i++) await read();
    // Allow the regular one-second tick and a tick already in flight.
    assert(count() - before <= Math.ceil((Date.now() - started) / 1000) + 1, message);
  } finally {
    lines.close();
    input.destroy();
  }
}
