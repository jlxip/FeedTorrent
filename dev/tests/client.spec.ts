import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { temporary, startApp, dhtNetwork, wait, complete, cleanup } from './helpers.mjs';
import { checkSignature, freePort } from './dht-gateway-fixture.mjs';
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

test('client discovery distinguishes early SSE from completion and reserves concurrent sequences', async ({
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
      async ({ identity, a, b, c, d, e }) => {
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
        const fetchOriginal = globalThis.fetch,
          frame = (event, value) =>
            new TextEncoder().encode(
              'event: ' + event + '\ndata: ' + JSON.stringify(value) + '\n\n',
            ),
          sources = { gateways: [location.origin], trackers: [] };
        let finish,
          observed = [],
          settled = false,
          attempts = 0;
        try {
          globalThis.fetch = async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(frame('record', a));
                  finish = () => {
                    controller.enqueue(frame('done', { record: b, error: null }));
                    controller.close();
                  };
                },
              }),
              { headers: { 'Content-Type': 'text/event-stream' } },
            );
          const lookup = records
            .resolveRecord(sources, { onRecord: (v) => observed.push(v.sequence) })
            .then((v) => {
              settled = true;
              return v;
            });
          while (!observed.length) await new Promise((r) => setTimeout(r, 0));
          check(!settled, 'Early record pretended traversal completed');
          finish();
          check((await lookup).sequence === b.sequence, 'Terminal newer record was lost');
          globalThis.fetch = async () => {
            attempts++;
            return new Response(JSON.stringify({ ...c, signature: '00'.repeat(64) }));
          };
          await records.resolveRecord(sources);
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
          globalThis.fetch = async () =>
            new Response(
              new ReadableStream({
                start(stream) {
                  stream.enqueue(frame('record', c));
                  controller.signal.addEventListener(
                    'abort',
                    () => stream.error(controller.signal.reason),
                    { once: true },
                  );
                },
              }),
              { headers: { 'Content-Type': 'text/event-stream' } },
            );
          const cancelled = records.resolveRecord(sources, {
            signal: controller.signal,
            onRecord: () => callbacks++,
          });
          controller.abort(Object.assign(Error('cancelled'), { code: 'CANCELLED' }));
          await reject(cancelled, 'CANCELLED');
          check(callbacks === 0, 'Cancelled lookup emitted a late record');
        } finally {
          globalThis.fetch = fetchOriginal;
        }
      },
      { identity, a, b, c, d, e },
    );
  } finally {
    await server.stop();
  }
});

test('independent Worker consumer publishes, reads verified ranges and observes a native replica', async ({
  browser,
}, info) => {
  const root = await temporary();
  let app: any, network: any, tls: any, stun: any, server: any, context: any;
  try {
    network = await dhtNetwork({ verify: checkSignature });
    await wait(() => network.nodes.every((n) => n.nodes.toArray().length === 2), 'SDK DHT routing');
    tls = await signaling(join(root, 'tls'));
    stun = await stunServer();
    app = await startApp(
      join(root, 'native'),
      ['--dht-bootstrap', network.bootstrap.map((n) => n.host + ':' + n.port).join(',')],
      { env: tls.env },
    );
    const listen = '127.0.0.1:' + (await freePort());
    await app.command({
      type: 'configure',
      settings: {
        ...(await app.api()).settings,
        webtorrent_trackers: [tls.url],
        webtorrent_stun_server: stun.address,
        dht_gateway: { enabled: true, listen, allow_publish: true },
      },
    });
    server = await clientServer('http://' + listen);
    context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    await page.goto(server.url);
    await page.waitForFunction(() => typeof window.clientHarness === 'function');
    const bytes = Array.from({ length: 600001 }, (_, i) => (i * 31 + 17) % 251),
      sources = { gateways: [server.url], trackers: [tls.url] },
      iceServers = [{ urls: stun.url }];
    const hash = await page.evaluate(
      async (options) => {
        window.owner = await window.clientHarness(options);
        return window.owner.call('prepare', { bytes: options.bytes });
      },
      { namespace: 'owner-' + info.project.name, identity, sources, iceServers, now, bytes },
    );
    let record = signedRecord(hash, now);
    server.uncertain();
    const published = await page.evaluate(
      async ({ bytes, record }) => {
        window.published = await window.owner.call('publish', { bytes, record });
        return window.published;
      },
      { bytes, record },
    );
    expect(published.status.state).toBe('unconfirmed');
    expect(published.status.replicas.complete).toBe(0);
    const uncertain = await page.evaluate(() =>
      window.owner.call('announce', { id: window.published.id }),
    );
    expect(uncertain.replicas.complete).toBe(0);
    expect(['unconfirmed', 'seeding']).toContain(uncertain.state);
    if (uncertain.state === 'unconfirmed')
      expect(uncertain.error.code).toBe('PUBLICATION_UNAVAILABLE');
    expect(server.puts).toHaveLength(2);
    expect(server.puts[1]).toEqual(server.puts[0]);
    // A separate explicit revision exercises the normal ACK path; the uncertain
    // attempt above never acquires success from an unverified local assumption.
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
      await window.owner.close();
    });
    expect(stun.requests).toBeGreaterThan(0);
  } finally {
    if (server)
      await writeFile(
        info.outputPath('client-network.json'),
        JSON.stringify(
          {
            gateway: server.events,
            puts: server.puts,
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
    await tls?.stop();
    await stun?.stop();
    await network?.stop();
    await cleanup(root);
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
    await page.evaluate((a) => window.shared.records.observeRecord(a), a);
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
    const reserved = await Promise.all([reserve(page), reserve(other)]);
    expect(reserved.sort()).toEqual([b.sequence, c.sequence]);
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
