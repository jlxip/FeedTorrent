import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { temporary, startApp, dhtNetwork, wait, complete, cleanup } from './helpers.mjs';
import { checkSignature } from './dht-fixture.mjs';
import { signaling } from './webtorrent-fixture.mjs';
import { clientServer, stunServer, identity, signedRecord, now } from './client-fixture.mjs';

test('client records retain exact versions, forks, legacy cache and salt isolation', async ({
  page,
}) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const vectors = {
      a: signedRecord('ab'.repeat(20), '9007199254740993'),
      b: signedRecord('cd'.repeat(20), '9007199254740994'),
      fork: signedRecord('ef'.repeat(20), '9007199254740994'),
      other: signedRecord('01'.repeat(20), '2', ''),
      next: signedRecord('02'.repeat(20), '9007199254740995'),
    };
    const result = await page.evaluate(
      async ({ identity, vectors }) => {
        const { loadProtocol, createStorage } = await import('/client/worker.js');
        const { createRecords } = await import('/client/records.js');
        const protocol = await loadProtocol(),
          namespace = 'records-' + crypto.randomUUID(),
          storage = createStorage({ name: namespace, legacySalt: identity.salt }),
          records = createRecords({ storage, identity, verify: protocol.verify });
        const check = (v, m) => {
            if (!v) throw Error(m);
          },
          reject = async (promise, code) => {
            try {
              await promise;
              throw Error('Unexpected success');
            } catch (error) {
              check(error.code === code, 'Expected ' + code + ', got ' + error.code);
            }
          };
        const db = await storage.openDatabase();
        await new Promise((yes, no) => {
          const tx = db.transaction(['names'], 'readwrite');
          tx.objectStore('names').put({ ...vectors.a, publicKey: identity.key });
          tx.oncomplete = yes;
          tx.onabort = no;
        });
        db.close();
        check(
          (await records.cachedRecord()).sequence === vectors.a.sequence,
          'Legacy high water was lost',
        );
        await records.observeRecord(vectors.b);
        await reject(records.observeRecord(vectors.a), 'PUBLICATION_CONFLICT');
        await reject(records.observeRecord(vectors.fork), 'PUBLICATION_CONFLICT');
        await storage.clearCache();
        await reject(records.cachedRecord(), 'PUBLICATION_CONFLICT');
        await records.observeRecord(vectors.next);
        check(
          (await records.cachedRecord()).sequence === vectors.next.sequence,
          'Higher record did not resolve old fork',
        );
        const separate = createRecords({
          storage,
          identity: { key: identity.key, salt: '' },
          verify: protocol.verify,
        });
        await separate.observeRecord(vectors.other);
        check((await separate.cachedRecord()).sequence === '2', 'Empty salt was not isolated');
        check(
          (await records.cachedRecord()).sequence === vectors.next.sequence,
          'Other salt replaced high water',
        );
        await reject(
          records.observeRecord({ ...vectors.next, signature: '00'.repeat(64) }),
          'INVALID_PUBLICATION',
        );
        const otherPage = await new Promise((yes, no) => {
          const w = new Worker(
            URL.createObjectURL(
              new Blob(
                [
                  `import {createRecords} from '${location.origin}/client/records.js';import {createStorage,loadProtocol} from '${location.origin}/client/worker.js';onmessage=async({data})=>{try{const p=await loadProtocol();const r=createRecords({storage:createStorage(data.storage),identity:data.identity,verify:p.verify});await r.observeRecord(data.record);postMessage(true);}catch(e){postMessage({error:e.message});}};`,
                ],
                { type: 'text/javascript' },
              ),
            ),
            { type: 'module' },
          );
          w.onmessage = ({ data }) => {
            w.terminate();
            data === true ? yes(true) : no(Error(data.error));
          };
          w.onerror = (e) => {
            w.terminate();
            no(Error(e.message));
          };
          w.postMessage({
            storage: { name: namespace, legacySalt: identity.salt },
            identity,
            record: vectors.next,
          });
        });
        check(otherPage === true, 'Second Worker failed');
        return { legacy: true, exact: true, forks: true, salts: true };
      },
      { identity, vectors },
    );
    expect(result).toEqual({ legacy: true, exact: true, forks: true, salts: true });
  } finally {
    await server.stop();
  }
});

test('client readers retain the last pointer below an unsupported signed version', async ({
  page,
}) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const result = await page.evaluate(
      async ({ identity, old, middle, pointer, unsupported, later, next }) => {
        const { loadProtocol, createRecords, createStorage } = await import('/client/worker.js');
        const protocol = await loadProtocol();
        const publication = (storage = createStorage({ name: crypto.randomUUID() })) =>
          createRecords({ storage, identity, verify: protocol.verify });
        const read = async (records, value) => {
          return records.resolveRecord(window.testSources, { io: window.testBridge(() => value) });
        };
        const code = (promise) =>
          promise.then(
            (record) => record?.sequence,
            (error) => error.code,
          );

        const storage = createStorage({ name: crypto.randomUUID() });
        const first = publication(storage);
        await first.observeRecord(old);
        const fallback = await read(first, unsupported);
        const db = await storage.openDatabase();
        const row = await new Promise((resolve, reject) => {
          const request = db
            .transaction('names')
            .objectStore('names')
            .get(storage.recordKey(identity.key, identity.salt));
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        }).finally(() => db.close());
        // A legacy tab verifies the row as a single pointer before replacing
        // it. It must not mistake the fallback for the highest signed value.
        const legacy = await code(Promise.resolve().then(() => first.verifyRecord(row)));
        const versions = [
          fallback?.sequence,
          (await read(first, middle))?.sequence,
          (await first.cachedRecord()).sequence,
          // A second signed value at the unsupported version now proves
          // a conflict, even across separate lookups.
          await code(read(first, pointer)),
          await code(first.observeRecord(pointer)),
          await code(first.cachedRecord()),
          (await read(first, next))?.sequence,
        ];
        const second = publication();
        await second.observeRecord(pointer);
        const disputed = [
          await code(read(second, unsupported)),
          await code(second.cachedRecord()),
          await code(read(second, later)),
          await code(second.cachedRecord()),
          (await read(second, next))?.sequence,
        ];
        const retry = publication();
        await retry.observeRecord(old);
        const held = publication(),
          reversed = publication();
        await held.observeRecord(pointer);
        await reversed.observeRecord(pointer);
        const duringQuota = [],
          higherFirst = [];
        const put = IDBObjectStore.prototype.put;
        const recovered = [];
        try {
          IDBObjectStore.prototype.put = function (...args) {
            if (this.name === 'names') throw new DOMException('No space', 'QuotaExceededError');
            return put.apply(this, args);
          };
          recovered.push(await code(read(retry, unsupported)), await code(read(retry, middle)));
          // A higher unsupported signature does not settle a fork at
          // the last readable version, even if neither write succeeds.
          duringQuota.push(
            await code(read(held, unsupported)),
            await code(held.cachedRecord()),
            await new Promise((resolve, reject) => {
              const stop = held.watchRecord((state) => {
                stop();
                resolve(state.blocked);
              }, reject);
            }),
            await code(read(held, later)),
          );
          higherFirst.push(
            await code(read(reversed, later)),
            await code(read(reversed, unsupported)),
            await code(reversed.cachedRecord()),
          );
        } finally {
          IDBObjectStore.prototype.put = put;
        }
        recovered.push(
          await code(retry.cachedRecord()),
          await code(read(retry, pointer)),
          await code(retry.cachedRecord()),
          await code(read(retry, next)),
        );
        duringQuota.push(
          await code(read(held, old)),
          await code(held.cachedRecord()),
          await code(read(held, next)),
        );
        higherFirst.push(
          await code(read(reversed, old)),
          await code(reversed.cachedRecord()),
          await code(read(reversed, next)),
        );
        return { legacy, versions, disputed, recovered, duringQuota, higherFirst };
      },
      {
        identity,
        old: signedRecord('ab'.repeat(20), '7'),
        middle: signedRecord('cd'.repeat(20), '8'),
        pointer: signedRecord('ef'.repeat(20), '9'),
        unsupported: signedRecord('', '9'),
        later: signedRecord('', '10'),
        next: signedRecord('01'.repeat(20), '11'),
      },
    );
    const conflict = 'PUBLICATION_CONFLICT';
    expect(result).toEqual({
      legacy: 'INVALID_PUBLICATION',
      versions: ['7', '7', '7', conflict, conflict, conflict, '11'],
      disputed: [conflict, conflict, conflict, conflict, '11'],
      recovered: ['7', '7', '7', conflict, conflict, '11'],
      duringQuota: [conflict, conflict, true, conflict, conflict, conflict, '11'],
      higherFirst: ['9', conflict, conflict, conflict, conflict, '11'],
    });
  } finally {
    await server.stop();
  }
});

test('client watchers already reading a disputed pointer are notified when storage is full', async ({
  page,
}) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const error = await page.evaluate(
      async ({ identity, first, other }) => {
        const { loadProtocol, createRecords, createStorage } = await import('/client/worker.js');
        const { verify } = await loadProtocol();
        const records = createRecords({
          identity,
          verify,
          storage: createStorage({ name: crypto.randomUUID() }),
        });
        await records.observeRecord(first);
        const changes = [];
        window.changes = changes;
        await new Promise((resolve, reject) => {
          window.unwatch = records.watchRecord((state) => {
            changes.push([state.record?.sequence, state.blocked]);
            resolve(true);
          }, reject);
        });
        const put = IDBObjectStore.prototype.put;
        try {
          IDBObjectStore.prototype.put = function (...args) {
            if (this.name === 'names') throw new DOMException('No space', 'QuotaExceededError');
            return put.apply(this, args);
          };
          return await records.observeRecord(other).then(
            () => null,
            (error) => error.code,
          );
        } finally {
          IDBObjectStore.prototype.put = put;
        }
      },
      {
        identity,
        first: signedRecord('ab'.repeat(20), '9'),
        other: signedRecord('cd'.repeat(20), '9'),
      },
    );
    expect(error).toBe('STORAGE_FULL');
    await expect
      .poll(() => page.evaluate(() => window.changes))
      .toEqual([
        ['9', false],
        ['9', true],
      ]);
  } finally {
    await page.evaluate(() => window.unwatch?.()).catch(() => {});
    await server.stop();
  }
});

test('client keeps the fork of the committed record while higher writes fail', async ({ page }) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const results = await page.evaluate(
      async ({ identity, a, b, c, d }) => {
        const { loadProtocol, createRecords, createStorage } = await import('/client/worker.js');
        const { verify } = await loadProtocol();
        const code = (promise) =>
          promise.then(
            (r) => r?.sequence,
            (error) => error.code,
          );
        const put = IDBObjectStore.prototype.put,
          rows = [];
        for (const order of [
          [c, b],
          [b, c],
          [b, c, d],
          [c, d, b],
        ]) {
          const records = createRecords({
            identity,
            verify,
            storage: createStorage({ name: crypto.randomUUID() }),
          });
          await records.observeRecord(a);
          try {
            IDBObjectStore.prototype.put = function (...args) {
              if (this.name === 'names') throw new DOMException('No space', 'QuotaExceededError');
              return put.apply(this, args);
            };
            const errors = [];
            for (const record of order) errors.push(await code(records.observeRecord(record)));
            rows.push([
              errors.every((error) => error === 'STORAGE_FULL'),
              await code(records.cachedRecord()),
            ]);
          } finally {
            IDBObjectStore.prototype.put = put;
          }
          await records.flushObservation();
          rows.at(-1).push(await code(records.cachedRecord()));
        }
        return rows;
      },
      {
        identity,
        a: signedRecord('01'.repeat(20), '7'),
        b: signedRecord('02'.repeat(20), '7'),
        c: signedRecord('03'.repeat(20), '9'),
        d: signedRecord('04'.repeat(20), '9'),
      },
    );
    const conflict = 'PUBLICATION_CONFLICT';
    expect(results).toEqual([
      [true, conflict, '9'],
      [true, conflict, '9'],
      [true, conflict, conflict],
      [true, conflict, conflict],
    ]);
  } finally {
    await server.stop();
  }
});

test('client records retain a mixed signed conflict in either stream order', async ({ page }) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const results = await page.evaluate(
      async ({ identity, old, readable, unsupported, next }) => {
        const { loadProtocol, createRecords, createStorage } = await import('/client/worker.js');
        const protocol = await loadProtocol();
        const code = (promise) =>
          promise.then(
            (record) => record?.sequence ?? null,
            (error) => error.code,
          );
        const results = [];

        for (const initial of [null, old]) {
          for (const [one, two] of [
            [readable, unsupported],
            [unsupported, readable],
          ]) {
            const name = crypto.randomUUID();
            const open = () =>
              createRecords({
                storage: createStorage({ name }),
                identity,
                verify: protocol.verify,
              });
            const records = open();
            if (initial) await records.observeRecord(initial);
            const result = await code(
              records.resolveRecord(window.testSources, {
                io: window.testBridge((progress) => {
                  progress(one);
                  return two;
                }),
              }),
            );
            const restored = open();
            const cached = await code(restored.cachedRecord());
            const offline = await code(
              restored.resolveRecord(window.testSources, { io: window.testBridge(() => null) }),
            );
            const later = await code(restored.observeRecord(next));
            // A tab from before mixed forks verified every conflictProof
            // element as a pointer. A newer edition must be readable there.
            const storage = createStorage({ name });
            const db = await storage.openDatabase();
            const row = await new Promise((resolve, reject) => {
              const request = db
                .transaction('names')
                .objectStore('names')
                .get(storage.recordKey(identity.key, identity.salt));
              request.onsuccess = () => resolve(request.result);
              request.onerror = () => reject(request.error);
            }).finally(() => db.close());
            const compatible = await code(
              Promise.resolve().then(() => {
                for (const branch of row.conflictProof ?? []) restored.verifyRecord(branch);
                // The old reader must still reject rollbacks. The new
                // reader retains the signed pair without exposing a non-pointer.
                if (row.previousMixedProof?.length !== 2 || restored.rowState(row).proof !== null)
                  throw Error('Missing mixed evidence');
                return restored.verifyRecord(row);
              }),
            );
            results.push([result, cached, offline, later, compatible]);
          }
        }
        return results;
      },
      {
        identity,
        old: signedRecord('ab'.repeat(20), '7'),
        readable: signedRecord('ef'.repeat(20), '9'),
        unsupported: signedRecord('', '9'),
        next: signedRecord('12'.repeat(20), '10'),
      },
    );
    const conflict = 'PUBLICATION_CONFLICT';
    expect(results).toEqual(Array(4).fill([conflict, conflict, conflict, '10', '10']));
  } finally {
    await server.stop();
  }
});

test('client publication needs a matching acknowledgement for a configured target', async ({
  page,
}) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const states = await page.evaluate(
      async ({ identity, record }) => {
        const { createPublisher, createStorage, loadProtocol, createRecords } =
          await import('/client/worker.js');
        const protocol = await loadProtocol();
        const target = protocol.call({ op: 'identity', ...identity }).target;
        const clock = Date.now;
        const states = [];
        try {
          Date.now = () => Number(record.sequence);
          for (const [configured, reply, count = 1] of [
            [false, undefined],
            [false, ''],
            [true, undefined],
            [true, 'ff'.repeat(20)],
            [true, target, 0x100000000],
            [true, target],
            [true, target, 0xffffffff],
          ]) {
            const storage = createStorage({ name: 'ack-' + crypto.randomUUID() });
            const records = createRecords({ storage, identity, verify: protocol.verify });
            const { PublicationJob } = createPublisher({
              storage,
              identity,
              verify: protocol.verify,
              records,
            });
            const job = new PublicationJob({
              publicKey: identity.key,
              verify: protocol.verify,
              sign: () => record,
              io: window.testBridge(
                () => null,
                () => ({ acknowledged_nodes: count, target: reply }),
              ),
              sources: window.testSources,
            });
            if (configured) job.target = target;
            try {
              const status = await job.start({ infoHash: record.infoHash, parts: [] });
              states.push([status.state, status.error?.code ?? null]);
            } finally {
              await job.stop();
            }
          }
          return states;
        } finally {
          Date.now = clock;
        }
      },
      { identity, record: signedRecord('ab'.repeat(20), String(now)) },
    );
    expect(states).toEqual([
      ...Array(5).fill(['unconfirmed', 'INVALID_PUBLICATION']),
      ['seeding', null],
      ['seeding', null],
    ]);
  } finally {
    await server.stop();
  }
});

test('a stopped client publication retains only its confirmed catalog and sequence', async ({
  page,
}) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const results = await page.evaluate(
      async ({ identity, record }) => {
        const { createPublisher, createStorage, loadProtocol, createRecords } =
          await import('/client/worker.js');
        const protocol = await loadProtocol();
        const clock = Date.now;
        let puts = 0,
          signs = 0;
        const results = [];
        try {
          Date.now = () => Number(record.sequence);
          for (const stopDuringSigning of [false, true]) {
            const storage = createStorage({ name: 'stop-' + crypto.randomUUID() });
            const records = createRecords({ storage, identity, verify: protocol.verify });
            const { PublicationJob } = createPublisher({
              storage,
              identity,
              verify: protocol.verify,
              records,
            });
            const job = new PublicationJob({
              publicKey: identity.key,
              verify: protocol.verify,
              sign() {
                signs++;
                if (stopDuringSigning) void job.stop();
                return record;
              },
              io: window.testBridge(
                () => null,
                () => {
                  puts++;
                  return { target: job.target, acknowledged_nodes: 1 };
                },
              ),
              sources: window.testSources,
            });
            job.target = protocol.call({ op: 'identity', ...identity }).target;
            const start = async (infoHash: string) =>
              job
                .start({ infoHash, parts: [] })
                .catch((error: Error & { code: string }) => ({ state: error.code }));
            const first = await start(record.infoHash);
            await job.stop();
            const stopped = job.current();
            await start('cd'.repeat(20));
            results.push({ first: first.state, stopped, current: job.current() });
          }
        } finally {
          Date.now = clock;
        }
        return { puts, signs, results };
      },
      { identity, record: signedRecord('ab'.repeat(20), String(now)) },
    );
    expect(results.puts).toBe(1);
    expect(results.signs).toBe(2);
    const [published, canceled] = results.results;
    expect(published.first).toBe('seeding');
    expect(published.stopped).toMatchObject({
      state: 'stopped',
      sequence: String(now),
      catalogMagnet: 'magnet:?xt=urn:btih:' + 'ab'.repeat(20),
    });
    expect(canceled.first).toBe('CANCELLED');
    expect(canceled.stopped).not.toHaveProperty('sequence');
    expect(canceled.stopped).not.toHaveProperty('catalogMagnet');
    for (const row of results.results) expect(row.current).toEqual(row.stopped);
  } finally {
    await server.stop();
  }
});

test('client discovery reports one final status after a bridge error or a signed fork', async ({
  page,
}) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const results = await page.evaluate(
      async ({ identity, a, b, unsupported, older }) => {
        const { loadProtocol, createRecords, createStorage } = await import('/client/worker.js');
        const protocol = await loadProtocol();
        const records = createRecords({
          storage: createStorage({ name: crypto.randomUUID() }),
          identity,
          verify: protocol.verify,
        });
        let resultRecord;
        const run = async () => {
          const terminal = [];
          const result = await records
            .resolveRecord(window.testSources, {
              io: {
                call: async () => [
                  resultRecord
                    ? { provider: 'a', record: resultRecord }
                    : { provider: 'a', error: { conflict: true } },
                ],
              },
              onStatus: ({ state }) => {
                if (state !== 'checking') terminal.push(state);
              },
            })
            .then(
              (record) => record?.sequence ?? null,
              (error) => error.code,
            );
          return [result, terminal];
        };

        resultRecord = null;
        const empty = await run();
        resultRecord = unsupported;
        const incompatible = await run();
        const rollback = await records.observeRecord(older).then(
          (v) => v.sequence,
          (e) => e.code,
        );
        await records.observeRecord(a);
        const fallback = await run();
        resultRecord = null;
        const cached = await run();
        resultRecord = b;
        return [empty, incompatible, rollback, fallback, cached, await run()];
      },
      {
        identity,
        unsupported: signedRecord('', '9'),
        older: signedRecord('bb'.repeat(20), '8'),
        a: signedRecord('ab'.repeat(20), '9007199254740993'),
        b: signedRecord('cd'.repeat(20), '9007199254740993'),
      },
    );
    expect(results).toEqual([
      ['BRIDGE_CONFLICT', ['unavailable']],
      ['INVALID_PUBLICATION', ['unavailable']],
      'PUBLICATION_CONFLICT',
      ['9007199254740993', ['unavailable']],
      ['9007199254740993', ['unavailable']],
      ['PUBLICATION_CONFLICT', ['conflict']],
    ]);
  } finally {
    await server.stop();
  }
});

test('client discovery can read an undisputed edition after the lookup times out', async ({
  page,
}) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const results = await page.evaluate(
      async ({ identity, record }) => {
        const { loadProtocol, createRecords, createStorage } = await import('/client/worker.js');
        const protocol = await loadProtocol();
        const lookup = async (mode: string) => {
          const records = createRecords({
            storage: createStorage({ name: crypto.randomUUID() }),
            identity,
            verify: protocol.verify,
          });
          if (['cache', 'cancel', 'publish'].includes(mode)) await records.observeRecord(record);
          const caller = new AbortController();
          if (mode === 'cancel before lookup') caller.abort(false);
          const seen: string[] = [],
            states: string[] = [];
          const io = window.testBridge(async (progress, signal) => {
            if (mode === 'other bridge') progress(record);
            if (mode === 'cancel on delivery') await records.observeRecord(record);
            if (mode === 'cancel')
              caller.abort(Object.assign(Error('Cancelled'), { code: 'CANCELLED' }));
            return new Promise((_, reject) => {
              if (signal.aborted) reject(signal.reason);
              else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          });
          const result = await records
            .resolveRecord(window.testSources, {
              io,
              signal: mode.startsWith('cancel') ? caller.signal : undefined,
              timeout: 250,
              publishing: mode === 'publish',
              onRecord: (r) => {
                seen.push(r.sequence);
                if (mode === 'cancel on delivery') caller.abort(null);
              },
              onStatus: ({ state, error }) => {
                if (mode === 'cancel at start') {
                  if (state === 'checking') caller.abort(false);
                  else states.push(error?.code);
                } else if (state !== 'checking') states.push(state);
              },
            })
            .then(
              (r) => r?.sequence,
              (e) => e.code ?? e,
            );
          return [result, seen, states];
        };

        return [
          await lookup('cache'),
          await lookup('other bridge'),
          await lookup('empty'),
          await lookup('cancel before lookup'),
          await lookup('cancel at start'),
          await lookup('cancel'),
          await lookup('cancel on delivery'),
          await lookup('publish'),
        ];
      },
      { identity, record: signedRecord('ac'.repeat(20), '8') },
    );
    expect(results).toEqual([
      ['8', ['8'], ['unavailable']],
      ['8', ['8'], ['unavailable']],
      ['PUBLICATION_UNAVAILABLE', [], ['unavailable']],
      [false, [], []],
      ['CANCELLED', [], ['CANCELLED']],
      ['CANCELLED', ['8'], ['unavailable']],
      ['CANCELLED', ['8'], ['unavailable']],
      ['PUBLICATION_UNAVAILABLE', ['8'], ['unavailable']],
    ]);
  } finally {
    await server.stop();
  }
});

test('client discovery distinguishes provisional records from completion and reserves concurrent sequences', async ({
  page,
}) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const a = signedRecord('ab'.repeat(20), '9007199254740993'),
      b = signedRecord('cd'.repeat(20), '9007199254740994'),
      c = signedRecord('ef'.repeat(20), '9007199254740995'),
      d = signedRecord('01'.repeat(20), '9007199254740996'),
      e = signedRecord('02'.repeat(20), '9007199254740997');
    await page.evaluate(
      async ({ identity, a, b, c, d, e, otherSalt, ceiling }) => {
        const { loadProtocol, createStorage } = await import('/client/worker.js'),
          { createRecords } = await import('/client/records.js'),
          { createPublisher } = await import('/client/publisher.js');
        const protocol = await loadProtocol(),
          storage = createStorage({ name: 'discovery-' + crypto.randomUUID() }),
          records = createRecords({ storage, identity, verify: protocol.verify }),
          publisher = createPublisher({ storage, identity, verify: protocol.verify, records });
        const check = (v, m) => {
            if (!v) throw Error(m);
          },
          reject = async (promise, code) => {
            try {
              await promise;
              throw Error('Unexpected success');
            } catch (e) {
              check(e.code === code, 'Expected ' + code + ', got ' + e.code);
            }
          };
        const sources = window.testSources;
        // A direct caller can bring a signed base without a local cache.
        const reserveAfter = (expected) =>
          publisher.reservePublication({
            publicKey: identity.key,
            infoHash: b.infoHash,
            expected,
            now: 0,
            verify: protocol.verify,
            sign: (_hash, sequence) => {
              check(
                sequence === b.sequence,
                'Expected ' + b.sequence + ' after the signed base, got ' + sequence,
              );
              return b;
            },
          });
        await reserveAfter(a);
        await reject(reserveAfter(ceiling), 'PUBLICATION_CONFLICT');
        let finish,
          observed = [],
          settled = false,
          attempts = 0;

        const io = window.testBridge(
          (progress) =>
            new Promise((resolve) => {
              progress(a);
              finish = () => resolve(b);
            }),
        );
        const lookup = records
          .resolveRecord(sources, { io, onRecord: (v) => observed.push(v.sequence) })
          .then((v) => {
            settled = true;
            return v;
          });
        while (!observed.length) await new Promise((r) => setTimeout(r, 0));
        check(!settled, 'Early record pretended traversal completed');
        finish();
        check((await lookup).sequence === b.sequence, 'Terminal newer record was lost');
        await records.resolveRecord(sources, {
          io: window.testBridge(() => {
            attempts++;
            return { ...c, signature: '00'.repeat(64) };
          }),
        });
        check(attempts === 1, 'Invalid signature was retried');
        check(
          (await records.cachedRecord()).sequence === b.sequence,
          'Bad record changed high water',
        );
        const sign = (hash, sequence) => {
          const v = [c, d, e].find(
            (v) =>
              v.sequence === sequence &&
              v.infoHash === Array.from(hash, (x) => x.toString(16).padStart(2, '0')).join(''),
          );
          if (!v) throw Error('Unexpected signing request');
          return v;
        };
        const before = await records.cachedRecord();
        await reject(
          publisher.reservePublication({
            publicKey: identity.key,
            infoHash: c.infoHash,
            known: before,
            verify: protocol.verify,
            sign: async () => c,
          }),
          'INVALID_PUBLICATION',
        );
        await reject(
          publisher.reservePublication({
            publicKey: identity.key,
            infoHash: c.infoHash,
            known: before,
            verify: protocol.verify,
            sign: () => ({ ...c, sequence: '0' }),
          }),
          'INVALID_PUBLICATION',
        );
        // A matching pointer and sequence in another publication do not
        // satisfy the caller's precondition. Do not spend a sequence.
        for (const [known, expected] of [
          [before, otherSalt],
          [otherSalt, before],
          [before, { ...before, signature: '00'.repeat(64) }],
        ]) {
          await reject(
            publisher.reservePublication({
              publicKey: identity.key,
              infoHash: c.infoHash,
              known,
              expected,
              verify: protocol.verify,
              sign,
            }),
            'INVALID_PUBLICATION',
          );
        }
        const one = await publisher.reservePublication({
          publicKey: identity.key,
          infoHash: c.infoHash,
          known: before,
          verify: protocol.verify,
          sign,
        });
        check(one.sequence === c.sequence, 'Reservation rounded its sequence');
        const concurrent = await Promise.all(
          [d, e].map((v) =>
            publisher.reservePublication({
              publicKey: identity.key,
              infoHash: v.infoHash,
              known: before,
              verify: protocol.verify,
              sign,
            }),
          ),
        );
        check(
          concurrent[0].sequence === d.sequence && concurrent[1].sequence === e.sequence,
          'Concurrent reservations reused or rounded a sequence',
        );
        await records.observeRecord(c);
        await reject(
          publisher.reservePublication({
            publicKey: identity.key,
            infoHash: c.infoHash,
            known: c,
            expected: b,
            verify: protocol.verify,
            sign,
          }),
          'PUBLICATION_CONFLICT',
        );
        const controller = new AbortController();
        let callbacks = 0;
        const cancelled = records.resolveRecord(sources, {
          io: window.testBridge(() => c),
          signal: controller.signal,
          onRecord: () => callbacks++,
        });
        controller.abort(Object.assign(Error('cancelled'), { code: 'CANCELLED' }));
        await reject(cancelled, 'CANCELLED');
        check(callbacks === 0, 'Cancelled lookup emitted a late record');
      },
      {
        identity,
        a,
        b,
        c,
        d,
        e,
        otherSalt: signedRecord(b.infoHash, b.sequence, ''),
        ceiling: signedRecord(b.infoHash, '9223372036854775807'),
      },
    );
  } finally {
    await server.stop();
  }
});

test('independent Worker consumer publishes, reads verified ranges and observes a native replica', async ({
  browser,
}, info) => {
  const root = await temporary();
  let app: any, verifier: any, network: any, tls: any, stun: any, server: any, context: any;
  try {
    network = await dhtNetwork({ verify: checkSignature });
    await wait(() => network.nodes.every((n) => n.nodes.toArray().length === 2), 'SDK DHT routing');
    tls = await signaling(join(root, 'tls'));
    stun = await stunServer();
    const startBridge = async (name: string, mode: string) => {
      const node = await startApp(
        join(root, name),
        ['--dht-bootstrap', network.bootstrap.map((n) => n.host + ':' + n.port).join(',')],
        { env: tls.env },
      );
      try {
        await node.command({
          type: 'configure',
          settings: {
            ...(await node.api()).settings,
            webtorrent_trackers: [tls.url],
            webtorrent_stun_server: stun.address,
            dht_bridge: mode,
          },
        });
        return node;
      } catch (error) {
        await node.stop();
        throw error;
      }
    };
    app = await startBridge('native', 'read_write');
    server = await clientServer();
    const httpDhtRequests: string[] = [];
    context = await browser.newContext({ ignoreHTTPSErrors: true });
    context.on('request', (req) => {
      if (new URL(req.url()).pathname.includes('/dht/')) httpDhtRequests.push(req.url());
    });
    const page = await context.newPage();
    await page.goto(server.url);
    await page.waitForFunction(() => typeof window.clientHarness === 'function');
    const bytes = Array.from({ length: 600001 }, (_, i) => (i * 31 + 17) % 251),
      sources = { trackers: [tls.url] },
      iceServers = [{ urls: stun.url }];
    const hash = await page.evaluate(
      async (options) => {
        window.owner = await window.clientHarness(options);
        const host = window.owner.host,
          run = host.execute.bind(host);
        window.puts = [];
        host.execute = async (op, args, ...rest) => {
          if (op === 'dhtPut') window.puts.push(args);
          return run(op, args, ...rest);
        };
        return window.owner.call('prepare', { bytes: options.bytes });
      },
      { namespace: 'owner-' + info.project.name, identity, sources, iceServers, now, bytes },
    );
    let record = signedRecord(hash, now);
    const published = await page.evaluate(
      async ({ bytes, record }) => {
        window.published = await window.owner.call('publish', { bytes, record });
        return window.published;
      },
      { bytes, record },
    );
    expect(published.status).toMatchObject({
      state: 'unconfirmed',
      acknowledged: true,
      verified: false,
      replicas: { complete: 0 },
    });
    expect((await app.api()).posts).toEqual([]);
    verifier = await startBridge('verifier', 'read_only');
    const verified = await page.evaluate(() =>
      window.owner.call('announce', { id: window.published.id }),
    );
    expect(verified).toMatchObject({
      state: 'seeding',
      acknowledged: true,
      verified: true,
      replicas: { complete: 0 },
    });
    expect(await page.evaluate(() => window.puts.length)).toBe(1);
    const renewed = await page.evaluate(() =>
      window.owner.call('announce', { id: window.published.id }),
    );
    expect(renewed).toMatchObject({ state: 'seeding', acknowledged: true, verified: true });
    const puts = await page.evaluate(() => window.puts);
    expect(puts).toHaveLength(2);
    expect(puts[1]).toEqual(puts[0]);
    const name = 'Independent consumer revision';
    const nextHash = await page.evaluate(
      ({ bytes, name }) => window.owner.call('prepare', { bytes, name }),
      { bytes, name },
    );
    const next = signedRecord(nextHash, now + 1);
    const confirmed = await page.evaluate(
      async ({ bytes, name, record, expected }) => {
        window.published = await window.owner.call('publish', {
          bytes,
          name,
          record,
          expected,
          previous: window.published.id,
        });
        return window.published.status;
      },
      { bytes, name, record: next, expected: record },
    );
    expect(confirmed.state).toBe('seeding');
    expect(confirmed.replicas.complete).toBe(0);
    record = next;

    const magnet = 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt;
    await app.command({
      type: 'follow_post',
      uri: magnet,
      config: { name: 'Independent client', mode: 'mirror_all', automatic_limit: 8 * 1024 * 1024 },
    });
    await complete(app, record.infoHash);
    const nativeFile = await wait(async () => {
      const t = (await app.api()).transfers.find(
        (t) => t.id !== record.infoHash && t.name === 'arbitrary.bin' && t.progress === 1,
      );
      return t;
    }, 'native generic payload');
    expect(
      createHash('sha256')
        .update(await readFile(join(nativeFile.save_path, nativeFile.files[0].name)))
        .digest('hex'),
    ).toBe(createHash('sha256').update(new Uint8Array(bytes)).digest('hex'));
    await expect
      .poll(() => page.evaluate(() => window.owner.call('status', { id: window.published.id })))
      .toMatchObject({ replicas: { complete: 1 } });
    await page.evaluate(() => window.owner.close());
    await app.command({
      type: 'configure',
      settings: { ...(await app.api()).settings, dht_bridge: 'disabled' },
    });
    await page.evaluate(
      async (options) => {
        window.reader = await window.clientHarness(options);
        window.snapshot = await window.reader.call('open');
        window.files = await window.reader.call('entries', { id: window.snapshot.id });
      },
      { namespace: 'reader-' + info.project.name, identity, sources, iceServers },
    );
    const files = await page.evaluate(() => window.files);
    expect(files).toHaveLength(1);
    expect(files[0].path).toEqual(['arbitrary.torrent', 'arbitrary.bin']);
    const cancel = await page.evaluate(async () => {
      const pending = window.reader
        .call('read', {
          id: window.snapshot.id,
          file: window.files[0].id,
          offset: 0,
          length: 600001,
          token: 'one',
        })
        .then(
          () => 'finished',
          (e) => e.code,
        );
      await window.reader.call('cancel', { token: 'one' });
      return pending;
    });
    expect(cancel).toBe('CANCELLED');
    const received = await page.evaluate(async () =>
      Array.from(
        await window.reader.call('read', {
          id: window.snapshot.id,
          file: window.files[0].id,
          offset: 262140,
          length: 29,
        }),
      ),
    );
    expect(received).toEqual(bytes.slice(262140, 262169));
    const prefetched = await page.evaluate(async () => {
      const file = window.files[0];
      await window.reader.call('prefetch', {
        id: window.snapshot.id,
        file: file.id,
        ranges: [{ offset: file.size - 1, length: 1 }],
      });
      const entry = [...window.reader.host.sessions.values()]
        .flatMap((t) => [...t.entries.values()])
        .find((e) => e.infoHash === file.infoHash);
      await entry.prefetchTask;
      return entry.torrent.bitfield.get(entry.pieces - 1);
    });
    expect(prefetched).toBe(true);
    const all = await page.evaluate(async () =>
      Array.from(
        await window.reader.call('read', {
          id: window.snapshot.id,
          file: window.files[0].id,
          offset: 0,
          length: 600001,
        }),
      ),
    );
    expect(all).toEqual(bytes);
    const readerPolicy = await page.evaluate(() => ({
      audit: window.reader.audit,
      torrents: [...window.reader.host.sessions.values()].flatMap((t) =>
        [...t.entries.values()].map((e) => ({
          slots: e.torrent._rechokeNumSlots,
          metadata: e.torrent.wires.every((w) => !w.extendedHandshake?.metadata_size),
        })),
      ),
    }));
    expect(readerPolicy.audit.wires).toBeGreaterThan(0);
    expect(readerPolicy.audit.payloadBytes).toBe(0);
    expect(readerPolicy.audit.metadataPackets).toBe(0);
    expect(readerPolicy.torrents.length).toBeGreaterThan(0);
    for (const policy of readerPolicy.torrents) {
      expect(policy.slots).toBe(0);
      expect(policy.metadata).toBe(true);
    }
    await page.evaluate(async () => {
      await window.reader.call('closeSnapshot', { id: window.snapshot.id });
      window.snapshot = await window.reader.call('open');
      window.files = await window.reader.call('entries', { id: window.snapshot.id });
    });
    const warm = await page.evaluate(async () =>
      Array.from(
        await window.reader.call('read', {
          id: window.snapshot.id,
          file: window.files[0].id,
          offset: 0,
          length: 600001,
        }),
      ),
    );
    expect(warm).toEqual(bytes);
    await page.evaluate(async () => {
      await window.reader.close();
    });
    expect(stun.requests).toBeGreaterThan(0);
    expect(httpDhtRequests).toEqual([]);
  } finally {
    if (server)
      await writeFile(
        info.outputPath('client-network.json'),
        JSON.stringify(
          {
            verifier: verifier?.logs,
            native: app ? await app.api().catch((e) => String(e)) : null,
            logs: app?.logs,
          },
          null,
          2,
        ) + '\n',
      );
    await context?.close();
    await server?.stop();
    await app?.stop();
    await verifier?.stop();
    await tls?.stop();
    await stun?.stop();
    await network?.stop();
    await cleanup(root);
  }
});

test('client publication stops before signing over a fork of its unconfirmed reservation', async ({
  page,
}) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const old = signedRecord('ab'.repeat(20), '7'),
      reserved = signedRecord('cd'.repeat(20), '8'),
      remote = signedRecord('ef'.repeat(20), '8');
    const result = await page.evaluate(
      async ({ identity, old, reserved, remote }) => {
        const { createStorage, loadProtocol, createRecords, createPublisher } =
          await import('/client/worker.js');
        const { verify } = await loadProtocol(),
          storage = createStorage({ name: 'reservation-' + crypto.randomUUID() }),
          records = createRecords({ storage, identity, verify }),
          publisher = createPublisher({ storage, identity, verify, records });
        await records.observeRecord(old);
        await publisher.reservePublication({
          publicKey: identity.key,
          infoHash: reserved.infoHash,
          known: old,
          now: 0,
          verify,
          sign: () => reserved,
        });
        const calls = [];
        const job = new publisher.PublicationJob({
          publicKey: identity.key,
          verify,
          io: window.testBridge(() => {
            calls.push('read');
            return remote;
          }),
          sources: window.testSources,
          sign() {
            calls.push('sign');
            throw Error('Unexpected signature');
          },
        });
        try {
          await job.start({ parts: [], infoHash: old.infoHash });
          return ['accepted', calls];
        } catch (error) {
          return [error.code, calls];
        } finally {
          await job.stop();
        }
      },
      { identity, old, reserved, remote },
    );
    expect(result).toEqual(['PUBLICATION_CONFLICT', ['read']]);
  } finally {
    await server.stop();
  }
});

test('client announcement compares a streamed fork with the signed reservation before sending', async ({
  page,
}) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const hash = 'ab'.repeat(20);
    const results = await page.evaluate(
      async ({ identity, hash, old, reserved, pairs }) => {
        const { createStorage, loadProtocol, createRecords, createPublisher } =
          await import('/client/worker.js');
        const protocol = await loadProtocol();
        const results = [];

        for (const [a, b, withCache, full] of pairs) {
          const storage = createStorage({ name: crypto.randomUUID() }),
            records = createRecords({ storage, identity, verify: protocol.verify });
          if (withCache) await records.observeRecord(old);
          const publisher = createPublisher({
            storage,
            identity,
            verify: protocol.verify,
            records,
          });
          const job = new publisher.PublicationJob({
            publicKey: identity.key,
            verify: protocol.verify,
            io: window.testBridge(
              (progress) => {
                if (retryEmpty) return null;
                progress(a);
                return b;
              },
              () => {
                puts++;
                return { target: job.target, acknowledged_nodes: 1 };
              },
            ),
            sources: window.testSources,
          });
          job.record = await publisher.reservePublication({
            publicKey: identity.key,
            infoHash: hash,
            known: old,
            verify: protocol.verify,
            now: 9,
            sign: () => reserved,
          });
          job.target = protocol.call({ op: 'identity', ...identity }).target;
          let puts = 0,
            retryEmpty = false,
            writes = 0;
          const put = IDBObjectStore.prototype.put;
          if (full)
            IDBObjectStore.prototype.put = function (...args) {
              if (this.name === 'names' && ++writes === 2)
                throw new DOMException('No space', 'QuotaExceededError');
              return put.apply(this, args);
            };
          try {
            const status = await job.announce();
            results.push([status.error?.code, puts]);
            if (full) {
              // Both branches must survive a failed write. A subsequent
              // empty lookup cannot settle the dispute at the reserved sequence.
              IDBObjectStore.prototype.put = put;
              retryEmpty = true;
              const retry = await job.announce();
              results.push([retry.error?.code, puts]);
            }
          } finally {
            IDBObjectStore.prototype.put = put;
            await job.stop();
          }
        }

        return results;
      },
      {
        identity,
        hash,
        old: signedRecord(hash, '7'),
        reserved: signedRecord(hash, '9'),
        pairs: [
          ...['8', '9', '10'].map((seq) => [
            signedRecord(hash, seq),
            signedRecord('cd'.repeat(20), seq),
            true,
          ]),
          [signedRecord(hash, '8'), signedRecord('', '8'), false],
          [signedRecord('', '8'), signedRecord(hash, '8'), false],
          [signedRecord(hash, '8'), signedRecord('', '8'), false, true],
          [signedRecord('', '8'), signedRecord(hash, '8'), false, true],
          [signedRecord(hash, '9'), signedRecord('', '9'), true, true],
        ],
      },
    );
    expect(results).toEqual([
      [undefined, 1],
      ['PUBLICATION_CONFLICT', 0],
      ['PUBLICATION_CONFLICT', 0],
      [undefined, 1],
      [undefined, 1],
      ['STORAGE_FULL', 0],
      [undefined, 1],
      ['STORAGE_FULL', 0],
      [undefined, 1],
      ['STORAGE_FULL', 0],
      ['PUBLICATION_CONFLICT', 0],
    ]);
  } finally {
    await server.stop();
  }
});

test('client tabs share exact sequence reservations and durable fork evidence', async ({
  page,
}) => {
  const server = await clientServer(),
    other = await page.context().newPage();
  try {
    const namespace = 'tabs-' + crypto.randomUUID(),
      hash = 'ab'.repeat(20);
    const a = signedRecord(hash, '9007199254740993'),
      b = signedRecord(hash, '9007199254740994'),
      c = signedRecord(hash, '9007199254740995'),
      fork = signedRecord('cd'.repeat(20), c.sequence);
    for (const tab of [page, other]) {
      await tab.goto(server.url);
      await tab.evaluate(
        async ({ namespace, identity }) => {
          const { createStorage, loadProtocol, createRecords, createPublisher } =
            await import('/client/worker.js');
          const protocol = await loadProtocol(),
            storage = createStorage({ name: namespace }),
            records = createRecords({ storage, identity, verify: protocol.verify });
          window.shared = {
            storage,
            records,
            protocol,
            publisher: createPublisher({ storage, identity, verify: protocol.verify, records }),
            observations: [],
          };
          window.shared.stop = records.watchRecord((state) =>
            window.shared.observations.push({
              sequence: state.record?.sequence,
              blocked: state.blocked,
              proof: state.proof?.length || 0,
            }),
          );
        },
        { namespace, identity },
      );
    }
    const observe = (record) =>
      page.evaluate((value) => window.shared.records.observeRecord(value), record);
    const reserve = (tab) =>
      tab.evaluate(
        async ({ identity, hash, a, b, c }) => {
          const { publisher, protocol } = window.shared;
          return (
            await publisher.reservePublication({
              publicKey: identity.key,
              infoHash: hash,
              known: a,
              verify: protocol.verify,
              now: 0,
              sign: (_hash, sequence) => [b, c].find((record) => record.sequence === sequence),
            })
          ).sequence;
        },
        { identity, hash, a, b, c },
      );
    const announce = (
      response: null | ReturnType<typeof signedRecord> | 'interrupted' | 'conflict' | 'unavailable',
      reconcile = true,
      current = a,
      full = false,
    ) =>
      page.evaluate(
        async ({ identity, a, response, reconcile, full }) => {
          const { publisher, protocol, records } = window.shared;
          const job = new publisher.PublicationJob({
            publicKey: identity.key,
            verify: protocol.verify,
            io: window.testBridge(
              (progress) => {
                if (response === 'conflict')
                  throw Object.assign(Error('Conflict'), { code: 'BRIDGE_CONFLICT' });
                if (response === 'interrupted') progress(a);
                if (response === 'interrupted' || response === 'unavailable')
                  throw Object.assign(Error('Unavailable'), { code: 'PUBLICATION_UNAVAILABLE' });
                return response;
              },
              () => {
                puts++;
                return { target: job.target, acknowledged_nodes: 1 };
              },
            ),
            sources: window.testSources,
          });
          job.record = a;
          job.target = protocol.call({ op: 'identity', ...identity }).target;
          const put = IDBObjectStore.prototype.put;
          if (full)
            IDBObjectStore.prototype.put = function (...args) {
              if (this.name === 'names') throw new DOMException('No space', 'QuotaExceededError');
              return put.apply(this, args);
            };
          let puts = 0;
          try {
            const status = await job.announce(undefined, reconcile);
            return [status.error?.code, puts, (await records.cachedRecord()).sequence];
          } finally {
            IDBObjectStore.prototype.put = put;
            await job.stop();
          }
        },
        { identity, a: current, response, reconcile, full },
      );
    const old = signedRecord(hash, '7'),
      higher = signedRecord(hash, '9'),
      unsupported = signedRecord('', '10');
    await observe(old);
    // A cached record and an early signed frame can both be read. A
    // publisher waits for at least one completed lookup before resending.
    expect([
      await announce('unavailable', true, old),
      await announce('interrupted', true, old),
      await announce(null, true, old),
    ]).toEqual([
      ['PUBLICATION_UNAVAILABLE', 0, old.sequence],
      ['PUBLICATION_UNAVAILABLE', 0, old.sequence],
      [undefined, 1, old.sequence],
    ]);
    expect(await announce(higher, true, old, true)).toEqual(['STORAGE_FULL', 0, old.sequence]);
    expect(await announce(null, false, old, true)).toEqual(['STORAGE_FULL', 0, old.sequence]);
    // Space comes back before the next retry. A missing record on the
    // bridge does not undo the authenticated observation.
    expect(await announce(null, true, old)).toEqual(['PUBLICATION_CONFLICT', 0, higher.sequence]);
    // An invalid terminal reply cannot authorize a new PUT.
    expect(await announce({ ...unsupported, signature: '00'.repeat(64) }, true, higher)).toEqual([
      'INVALID_PUBLICATION',
      0,
      higher.sequence,
    ]);
    // A valid mutable value need not be a usable torrent pointer.
    expect(await announce(unsupported, true, higher)).toEqual([
      'PUBLICATION_CONFLICT',
      0,
      higher.sequence,
    ]);
    expect(await announce(null, true, higher)).toEqual([
      'PUBLICATION_CONFLICT',
      0,
      higher.sequence,
    ]);
    expect(await announce(null, false, higher)).toEqual([
      'PUBLICATION_CONFLICT',
      0,
      higher.sequence,
    ]);
    await observe(a);
    // A bridge report interrupts publishing without invalidating the cached signature.
    expect(await announce('conflict')).toEqual(['BRIDGE_CONFLICT', 0, a.sequence]);
    const reserved = await Promise.all([reserve(page), reserve(other)]);
    expect(reserved.sort()).toEqual([b.sequence, c.sequence]);
    // The later signatures have no ACK. A reader still sees A, but the
    // publisher in the first tab must not send A, even without reconciliation.
    for (const reconcile of [true, false])
      expect(await announce(null, reconcile)).toEqual(['PUBLICATION_CONFLICT', 0, a.sequence]);
    // A signed, unsupported value between the last readable edition and
    // the newer reservation must not prevent a clean retry of that reservation.
    expect(await announce(signedRecord('', b.sequence), true, a)).toEqual([
      'PUBLICATION_CONFLICT',
      0,
      a.sequence,
    ]);
    expect(await announce(null, true, c)).toEqual([undefined, 1, c.sequence]);
    await page.evaluate((c) => window.shared.records.observeRecord(c), c);
    await expect
      .poll(() =>
        other.evaluate(() =>
          window.shared.observations.some(
            (state) => state.sequence === '9007199254740995' && !state.blocked,
          ),
        ),
      )
      .toBe(true);
    expect(
      await other.evaluate(async (fork) => {
        try {
          await window.shared.records.observeRecord(fork);
          return 'accepted';
        } catch (error) {
          return error.code;
        }
      }, fork),
    ).toBe('PUBLICATION_CONFLICT');
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.shared.observations.some((state) => state.blocked && state.proof === 2),
        ),
      )
      .toBe(true);
    await other.evaluate(() => window.shared.storage.clearCache());
    for (const tab of [page, other])
      expect(
        await tab.evaluate(async () => {
          try {
            await window.shared.records.cachedRecord();
            return 'accepted';
          } catch (error) {
            return error.code;
          }
        }),
      ).toBe('PUBLICATION_CONFLICT');
  } finally {
    await Promise.all(
      [page, other].map((tab) => tab.evaluate(() => window.shared?.stop()).catch(() => {})),
    );
    await other.close();
    await server.stop();
  }
});

test('client retains a verified response queued when its subscriber stops', async ({ page }) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    const result = await page.evaluate(
      async ({ identity, a, b }) => {
        const { loadProtocol, createStorage } = await import('/client/worker.js');
        const { createRecords } = await import('/client/records.js');
        const protocol = await loadProtocol(),
          storage = createStorage({
            name: 'cancel-' + crypto.randomUUID(),
            legacySalt: identity.salt,
          });
        const open = storage.openDatabase.bind(storage);
        const higher = Promise.withResolvers<void>();
        let calls = 0,
          verified = false;
        storage.openDatabase = async () => {
          if (++calls === 2) await higher.promise;
          return open();
        };
        const verify = (...args: any[]) => {
          const ok = protocol.verify(...args);
          if (ok && new TextDecoder().decode(args[1]).includes('3:seqi9e')) {
            verified = true;
            higher.resolve();
          }
          return ok;
        };
        const records = createRecords({ storage, identity, verify }),
          controller = new AbortController(),
          seen: string[] = [];
        const error = await records
          .resolveRecord(window.testSources, {
            io: {
              call: async () => [
                { provider: 'a', record: a },
                { provider: 'b', record: b },
              ],
            },
            signal: controller.signal,
            onRecord: (record: any) => {
              seen.push(record.sequence);
              controller.abort(Error('Subscriber stopped'));
            },
          })
          .then(
            () => null,
            (e: any) => e.message,
          );
        const cached = await records.cachedRecord();

        return { verified, seen, sequence: cached.sequence, error };
      },
      { identity, a: signedRecord('ab'.repeat(20), '7'), b: signedRecord('cd'.repeat(20), '9') },
    );
    expect(result).toEqual({
      verified: true,
      seen: ['7'],
      sequence: '9',
      error: 'Subscriber stopped',
    });
  } finally {
    await server.stop();
  }
});

test('closing either endpoint cancels a real Worker lookup and releases the Window', async ({
  page,
}) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    for (const first of ['window', 'worker']) {
      const result = await page.evaluate(
        async ({ first, identity }) => {
          const consumer = await window.clientHarness({
            identity,
            namespace: crypto.randomUUID(),
            sources: window.testSources,
          });
          let seen;
          const started = new Promise((resolve) => {
            seen = resolve;
          });
          const host = consumer.host;
          try {
            host.execute = async (op, args, signal) => {
              if (op !== 'dhtRead') throw Error('Unexpected ' + op);
              seen();
              return new Promise((_, reject) =>
                signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
              );
            };
            const lookup = consumer.call('open').then(
              () => 'unexpected success',
              (e) => e.code,
            );
            await started;
            if (first === 'window') await Promise.all([host.close(), host.close()]);
            else await consumer.call('close');
            const outcome = await lookup;
            while (!host.closed) await new Promise((r) => setTimeout(r, 5));
            await host.close();
            return [outcome, host.requests.size, host.sessions.size];
          } finally {
            await consumer.close();
          }
        },
        { first, identity },
      );
      expect(result).toEqual(['CANCELLED', 0, 0]);
    }
  } finally {
    await server.stop();
  }
});

test('protocol failure closes the Worker port while a borrowed transport survives', async ({
  page,
}) => {
  const server = await clientServer();
  try {
    await page.route('**/client/protocol.wasm', (route) => route.fulfill({ status: 503 }));
    await page.goto(server.url);
    const result = await page.evaluate(async () => {
      const { attachTransport } = await import('/client/window.js');
      const { createClient } = await import('/client/worker.js');
      const channel = new MessageChannel(),
        host = attachTransport(channel.port1);
      const worker = new Worker('/fixture/client-worker.js', { type: 'module' });
      try {
        const response = new Promise((yes, no) => {
          worker.onmessage = (e) => yes(e.data.error?.code);
          worker.onerror = (e) => no(Error(e.message));
        });
        worker.postMessage(
          {
            id: 1,
            op: 'init',
            args: {
              port: channel.port2,
              namespace: crypto.randomUUID(),
              sources: window.testSources,
            },
          },
          [channel.port2],
        );
        const code = await response;
        while (!host.closed) await new Promise((r) => setTimeout(r, 5));
        let closed = 0;
        const borrowed = await createClient({
          io: {
            async call() {},
            close() {
              ++closed;
            },
          },
          sources: window.testSources,
        }).then(
          () => null,
          (e) => e.code,
        );
        return [code, borrowed, closed];
      } finally {
        worker.terminate();
        await host.close();
      }
    });
    expect(result).toEqual(['PROTOCOL_UNAVAILABLE', 'PROTOCOL_UNAVAILABLE', 0]);
  } finally {
    await server.stop();
  }
});

test('Worker handovers retire old jobs only after independent verification', async ({ page }) => {
  const server = await clientServer();
  try {
    await page.goto(server.url);
    await page.evaluate(
      async ({ identity, now }) => {
        const owner = (window.owner = await window.clientHarness({
          identity,
          now,
          namespace: crypto.randomUUID(),
          sources: window.testSources,
        }));
        let latest = null,
          disconnected = false;
        window.puts = [];
        owner.host.execute = async (op, args) => {
          if (op === 'dhtRead') {
            // The first signature is cached when the bridge drops just before replacement.
            if (latest && !args.one && !disconnected) {
              disconnected = true;
              throw Object.assign(Error('No DHT bridge available'), { transient: true });
            }
            if (args.one && !args.exclude.includes('writer'))
              throw Error('Writer was eligible to verify itself');
            return [{ provider: 'reader', record: latest }];
          }
          if (op === 'dhtWriters') return ['writer'];
          if (op === 'dhtPut') {
            window.puts.push(args.record.sequence);
            if (window.puts.length === 2) throw Error('Lost acknowledgement');
            latest = args.record;
            return { target: args.target, acknowledged_nodes: 1 };
          }
          if (!['create', 'seed', 'close'].includes(op)) throw Error('Unexpected ' + op);
        };
      },
      { identity, now },
    );
    try {
      let previous;
      for (let i = 0; i < 3; i++) {
        const bytes = [i + 1, 2, 3],
          hash = await page.evaluate((bytes) => window.owner.call('prepare', { bytes }), bytes);
        const job = await page.evaluate((args) => window.owner.call('publish', args), {
          bytes,
          previous,
          record: signedRecord(hash, now + i),
        });
        previous = job.id;
        if (i === 1) {
          expect(job.status).toMatchObject({ state: 'unconfirmed', acknowledged: false });
          expect(await page.evaluate(() => window.owner.call('jobCount'))).toBe(2);
          expect(
            await page.evaluate((id) => window.owner.call('announce', { id }), job.id),
          ).toMatchObject({ verified: true });
        } else expect(job.status).toMatchObject({ verified: true });
        expect(await page.evaluate(() => window.owner.call('jobCount'))).toBe(1);
      }
      expect(await page.evaluate(() => window.puts)).toEqual(
        [now, now + 1, now + 1, now + 2].map(String),
      );
      await page.evaluate((id) => window.owner.call('closeJob', { id }), previous);
      expect(await page.evaluate(() => window.owner.call('jobCount'))).toBe(0);
    } finally {
      await page.evaluate(() => window.owner.close());
    }
  } finally {
    await server.stop();
  }
});
