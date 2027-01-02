import { persistentContext } from './browser-profile.mjs';
import { test, expect, type BrowserContext } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import bencode from 'bencode';
import { cleanup, dhtNetwork, temporary, wait } from './helpers.mjs';
import { checkSignature } from './dht-fixture.mjs';
import { signaling } from './webtorrent-fixture.mjs';

test.use({ ignoreHTTPSErrors: true });

const controlHash = 'a503da95bbc74f1c572b793072dc3ad2bf9e29c7';

test('dht_bridge treats a full connection and a dropped wire as retryable', async ({ page }) => {
  const origin = 'http://127.0.0.1:8761';
  await page.route(origin + '/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    if (path === '/dht-bridge.js' || path === '/webtorrent.js')
      return route.fulfill({ contentType: 'text/javascript', path: 'dist/browser/browser' + path });
    return route.abort();
  });
  await page.goto(origin);
  const result = await page.evaluate(async () => {
    const { attachDhtBridge } = await import('/dht-bridge.js' as string);
    let handshake: (value: object) => void;
    let close: () => void;
    let bridge: { read: (identity: { key: Uint8Array; salt: Uint8Array }) => Promise<unknown> };
    const extendedHandshake = {};
    attachDhtBridge(
      {
        extendedHandshake,
        type: 'webrtc',
        peerId: 'fixture',
        use(Extension: new () => { onExtendedHandshake: (value: object) => void }) {
          const extension = new Extension();
          handshake = (value) => extension.onExtendedHandshake(value);
        },
        once(event: string, callback: () => void) {
          if (event === 'close') close = callback;
        },
        extended() {},
      },
      (provider: typeof bridge) => {
        bridge = provider;
      },
    );
    const m = { dht_bridge: 37 };
    handshake!({ m, dht_bridge: { read: 1 } });
    handshake!({ m, dht_bridge: { v: 2, read: 1 } });
    const acceptedIncompatible = !!bridge;
    handshake!({ m, dht_bridge: { v: 1, read: 1 } });
    const identity = { key: new Uint8Array(32), salt: new Uint8Array() };
    const request = () =>
      bridge.read(identity).catch((error) => ({ code: error.code, transient: error.transient }));
    const inflight = [request(), request()];
    const busy = await request();
    close!();
    return {
      extendedHandshake,
      acceptedIncompatible,
      errors: [busy, ...(await Promise.all(inflight))],
    };
  });
  expect(result.extendedHandshake).toEqual({ dht_bridge: { v: 1 } });
  expect(result.acceptedIncompatible).toBe(false);
  expect(result.errors).toEqual([
    { code: 'busy', transient: true },
    { code: 'disconnected', transient: true },
    { code: 'disconnected', transient: true },
  ]);
});

async function native(state: string, bootstrap: string, env: NodeJS.ProcessEnv, mainline: boolean) {
  await mkdir(state, { recursive: true });
  const peer = spawn(
    resolve('target/release/examples/bep44-peer'),
    [state, bootstrap, '0', ...(mainline ? ['mainline'] : [])],
    { env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const pending = new Map<number, { resolve: Function; reject: Function }>();
  const events = new Map();
  let next = 0,
    errors = '';
  peer.stderr.on('data', (data) => {
    errors = (errors + data).slice(-4096);
  });
  createInterface({ input: peer.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.event !== undefined) events.set(message.event, message);
    const call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    if (message.error) call.reject(Error(message.error));
    else call.resolve(message.result);
  });
  const fail = (error: Error) => {
    for (const call of pending.values()) call.reject(error);
    pending.clear();
  };
  peer.on('error', fail);
  peer.on('exit', (code) => fail(Error(`Native DHT peer exited ${code}: ${errors}`)));
  const call = <T = any>(op: string, fields: object = {}) =>
    new Promise<T>((resolve, reject) => {
      if (peer.exitCode !== null) return reject(Error(errors || 'Native DHT peer already exited'));
      const id = ++next;
      pending.set(id, { resolve, reject });
      peer.stdin.write(JSON.stringify({ id, op, ...fields }) + '\n');
    });
  return {
    call,
    async lookup(fields: object) {
      const { request } = await call('start', { kind: 'get_mutable', ...fields });
      const reply = await wait(() => events.get(request), 'native DHT result', 45000);
      events.delete(request);
      if (reply.error) throw Error(reply.error);
      return reply.result.item;
    },
    async stop() {
      if (peer.exitCode !== null || !peer.pid) return;
      const ended = once(peer, 'exit');
      peer.stdin.end('{"op":"exit"}\n');
      const timer = setTimeout(() => peer.kill('SIGKILL'), 8000);
      try {
        await ended;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

for (const mode of ['controlled', 'mainline'] as const) {
  test(`dht_bridge reads a signed pointer via WebRTC in ${mode} DHT`, async ({ page }) => {
    const mainline = mode === 'mainline';
    const reference = process.env.FEEDTORRENT_DHT_BRIDGE_REFERENCE;
    test.skip(mainline && !reference, 'Requires a published BEP46 reference');
    const root = await temporary();
    let tracker, network, provider, reader;
    try {
      tracker = await signaling(join(root, 'tls'));
      if (!mainline) network = await dhtNetwork({ verify: checkSignature });
      const bootstrap = network ? `${network.bootstrap[0].host}:${network.bootstrap[0].port}` : '';
      provider = await native(join(root, 'provider'), bootstrap, tracker.env, mainline);
      reader = await native(join(root, 'reader'), bootstrap, tracker.env, mainline);
      const observations: unknown[] = [];
      let expected, magnet: string;
      if (network) {
        const salt = '00ff03';
        const value = { ih: Buffer.alloc(20, 42) };
        expected = await reader.call('sign', {
          seed: '17'.repeat(32),
          sequence: '7',
          salt,
          value: Buffer.from(bencode.encode(value)).toString('hex'),
        });
        const key = Buffer.from(expected.key, 'hex');
        await wait(
          () => network.nodes.every((node) => node.nodes.toArray().length === 2),
          'DHT peers',
        );
        await new Promise<void>((done, fail) =>
          network.nodes[0].put(
            {
              k: key,
              salt: Buffer.from(salt, 'hex'),
              seq: 7,
              v: value,
              sig: Buffer.from(expected.signature, 'hex'),
            },
            (error, _, count) => (error || !count ? fail(error || Error('No DHT stores')) : done()),
          ),
        );
        magnet = `magnet:?xs=urn:btpk:${expected.key}&s=${salt}`;
        // Keep the first GET open until its provisional record reaches the browser.
        // Leave the real UDP, signature verification and terminal result in the path.
        const observed = Promise.withResolvers<void>();
        let first = true;
        await page.exposeFunction('bridgeObservation', (record: unknown) => {
          observations.push(record);
          observed.resolve();
        });
        for (const node of network.nodes) {
          const rpc = node._rpc;
          const respond = rpc.response.bind(rpc);
          rpc.response = (peer, query, result, nodes) => {
            if (query.q?.toString() === 'get' && result.sig) {
              const ready = first ? Promise.resolve() : observed.promise;
              first = false;
              void ready.then(() => {
                setTimeout(() => {
                  if (!node.destroyed) respond(peer, query, result, nodes);
                }, 450);
              });
            } else respond(peer, query, result, nodes);
          };
        }
      } else {
        magnet = reference!;
        const url = new URL(magnet);
        const key = url.searchParams.get('xs')?.replace(/^urn:btpk:/, '');
        const salt = url.searchParams.get('s') || '';
        expect(key).toMatch(/^[a-f0-9]{64}$/);
        await wait(
          async () => (await reader.call('info')).nodes > 0,
          'Mainline DHT bootstrap',
          45000,
        );
        expected = await reader.lookup({ key, salt });
        expect(expected, 'reference must be obtainable directly from Mainline').toBeTruthy();
      }
      await wait(
        async () => (await provider.call('info')).nodes > 0,
        'provider DHT bootstrap',
        45000,
      );
      await page.route('**/bridge-fixture/**', async (route) => {
        const name = new URL(route.request().url()).pathname.split('/').at(-1)!;
        const path =
          name === 'feedtorrent.wasm'
            ? 'target/wasm32-unknown-unknown/release/feedtorrent_browser.wasm'
            : `dist/browser/browser/${name}`;
        if (
          !['feedtorrent.wasm', 'webtorrent.js', 'dht-bridge.js', 'dht-control.torrent'].includes(
            name,
          )
        )
          return route.abort();
        await route.fulfill({
          path,
          contentType: name.endsWith('.js') ? 'text/javascript' : 'application/octet-stream',
        });
      });
      await page.goto(tracker.page);
      const query = (operation: 'read' | 'put' | 'raw' | 'cancel' = 'read', input?: any) =>
        page.evaluate(
          async ({ signal, key, salt, magnet, operation, input }) => {
            const base = location.origin + '/bridge-fixture/';
            const { default: WebTorrent, bencode } = await import(base + 'webtorrent.js');
            const { attachDhtBridge } = await import(base + 'dht-bridge.js');
            const metainfo = new Uint8Array(
              await fetch(base + 'dht-control.torrent').then((r) => r.arrayBuffer()),
            );
            const wasm = (
              await WebAssembly.instantiate(
                await fetch(base + 'feedtorrent.wasm').then((r) => r.arrayBuffer()),
                {
                  host: {
                    random() {
                      throw Error('Unexpected randomness');
                    },
                    stage_metainfo() {},
                    read_source() {
                      return -1;
                    },
                  },
                },
              )
            ).instance.exports as any;
            class EmptyStore {
              get(_index, _options, callback) {
                (callback || _options)(Error('No control pieces'));
              }
              put(_index, _bytes, callback) {
                callback(Error('Unexpected control piece'));
              }
              close(callback) {
                callback?.();
              }
              destroy(callback) {
                callback?.();
              }
            }
            const client = new WebTorrent({
              dht: false,
              lsd: false,
              webSeeds: false,
              tracker: { rtcConfig: { iceServers: [] } },
            });
            const torrent = client.add(metainfo, {
              announce: [signal],
              deselect: true,
              store: EmptyStore,
            });
            const unhex = (value) =>
              Uint8Array.from(value.match(/../g) || [], (byte) => parseInt(byte, 16));
            return await new Promise((resolve, reject) => {
              const deadline = setTimeout(
                () => done(Error('No dht_bridge response after discovery')),
                40000,
              );
              const done = (error, result?) => {
                clearTimeout(deadline);
                client.destroy(() => (error ? reject(error) : resolve(result)));
              };
              torrent.once('error', done);
              torrent.on('wire', (wire) =>
                attachDhtBridge(wire, async (bridge) => {
                  try {
                    await new Promise((r) => setTimeout(r, 2500));
                    const started = performance.now();
                    if (operation === 'put' || operation === 'raw') {
                      const decode = (input) => ({
                        key: unhex(input.key),
                        salt: unhex(input.salt),
                        sequence: input.sequence,
                        signature: unhex(input.signature),
                        value: unhex(input.value),
                      });
                      if (operation === 'put') {
                        if (!bridge.put) throw Error('Bridge did not advertise write permission');
                        let ack;
                        for (const value of [input].flat()) {
                          // Respect the native limit of four requests per second.
                          if (ack) await new Promise((resolve) => setTimeout(resolve, 260));
                          ack = await bridge.put(decode(value));
                          if (!ack.acknowledged_nodes) throw Error('Missing DHT acknowledgement');
                        }
                        done(null, ack);
                      } else {
                        const signed = decode(input);
                        wire.on('extended', (name, payload) => {
                          if (name !== 'dht_bridge') return;
                          const response = bencode.decode(payload);
                          if (response.id === 91)
                            done(null, new TextDecoder().decode(response.status));
                        });
                        wire.extended('dht_bridge', {
                          id: 91,
                          op: 'put',
                          key: signed.key,
                          salt: signed.salt,
                          seq: signed.sequence,
                          sig: signed.signature,
                          value: signed.value,
                        });
                      }
                      return;
                    }
                    if (operation === 'cancel') {
                      const controller = new AbortController();
                      const cancelled = bridge
                        .read({ key: unhex(key), salt: unhex(salt) }, { signal: controller.signal })
                        .then(
                          () => false,
                          (error) => error.message === 'test cancellation',
                        );
                      const unrelated = bridge.read({ key: unhex(key), salt: Uint8Array.of(0, 3) });
                      setTimeout(() => controller.abort(Error('test cancellation')), 100);
                      done(null, { cancelled: await cancelled, unrelated: await unrelated });
                      return;
                    }
                    const record = await bridge.read(
                      { key: unhex(key), salt: unhex(salt) },
                      { onRecord: (window as any).bridgeObservation },
                    );
                    const lookupMs = performance.now() - started;
                    if (!record) throw Error('Record absent');
                    const verification = new TextEncoder().encode(
                      JSON.stringify({ op: 'verify', record, magnet }),
                    );
                    const ptr = wasm.ft_alloc(verification.length);
                    new Uint8Array(wasm.memory.buffer, ptr, verification.length).set(verification);
                    const out = wasm.ft_call(ptr, verification.length);
                    const output = JSON.parse(
                      new TextDecoder().decode(
                        new Uint8Array(wasm.memory.buffer, out, wasm.ft_len()),
                      ),
                    );
                    if (!output.ok) throw Error(output.error);
                    done(null, {
                      ...output.value,
                      bytes: wire.downloaded + wire.uploaded,
                      transport: wire.type,
                      replica: 'ft_replica' in wire.peerExtendedMapping,
                      lookupMs,
                      record,
                    });
                  } catch (error) {
                    done(error);
                  }
                }),
              );
            });
          },
          { signal: tracker.url, key: expected.key, salt: expected.salt, magnet, operation, input },
        );
      const pointer = bencode.decode(Buffer.from(expected.value, 'hex')).ih;
      const observation = {
        id: Buffer.from(pointer).toString('hex'),
        sequence: expected.sequence,
        bytes: 0,
        transport: 'webrtc',
        replica: false,
      };
      await provider.call('enable_bridge', { tracker: tracker.url });
      await wait(
        () => tracker.announces.some((message) => message.event === 'started'),
        'provider joined the control swarm before the browser',
      );
      expect(tracker.announces.find((message) => message.event === 'started')?.hash).toBe(
        controlHash,
      );
      const firstResult = (await query()) as typeof observation & {
        lookupMs: number;
        record: unknown;
      };
      expect(firstResult).toMatchObject(observation);
      if (!mainline) {
        expect(firstResult.lookupMs).toBeGreaterThanOrEqual(400);
        expect(observations).toEqual([firstResult.record]);
      }
      console.log(mode, 'verified first lookup (ms)', Math.round(firstResult.lookupMs));
      await provider.call('disable_bridge');
      const prior = tracker.announces.length;
      const second = query();
      void second.catch(() => {});
      await wait(
        () => tracker.announces.slice(prior).some((message) => message.event === 'started'),
        'browser rejoined the control swarm',
      );
      await provider.call('enable_bridge', { tracker: tracker.url });
      const secondResult = (await second) as typeof observation & { lookupMs: number };
      expect(secondResult).toMatchObject(observation);
      if (!mainline) expect(secondResult.lookupMs).toBeGreaterThanOrEqual(400);
      console.log(mode, 'verified after rediscovery (ms)', Math.round(secondResult.lookupMs));
      if (!mainline) {
        const next = await reader.call('sign', {
          seed: '17'.repeat(32),
          sequence: '8',
          salt: expected.salt,
          value: Buffer.from(bencode.encode({ ih: Buffer.alloc(20, 43) })).toString('hex'),
        });
        const exchange = async (
          write: boolean,
          operation: 'put' | 'raw' | 'cancel',
          record?: any,
        ) => {
          await provider.call('disable_bridge');
          const position = tracker.announces.length;
          const result = query(operation, record);
          void result.catch(() => {});
          await wait(
            () => tracker.announces.slice(position).some((message) => message.event === 'started'),
            'browser joins before provider',
          );
          await provider.call('enable_bridge', { tracker: tracker.url, write });
          return result;
        };
        expect(await exchange(false, 'raw', next)).toBe('forbidden');
        expect(await exchange(true, 'put', next)).toMatchObject({
          acknowledged_nodes: expect.any(Number),
        });
        let latest;
        await wait(async () => {
          latest = await reader.lookup({ key: expected.key, salt: expected.salt });
          return latest?.sequence === '8';
        }, 'independent DHT reader observes bridge publication');
        expect(latest).toEqual(next);
        expect(await exchange(true, 'raw', { ...next, signature: '00'.repeat(64) })).toBe(
          'invalid',
        );
        const nonPointer = await reader.call('sign', {
          seed: '17'.repeat(32),
          sequence: '9',
          salt: expected.salt,
          value: Buffer.from(bencode.encode('not a pointer')).toString('hex'),
        });
        expect(await exchange(true, 'raw', nonPointer)).toBe('invalid');
        expect(await exchange(false, 'cancel')).toEqual({ cancelled: true, unrelated: null });
        // The normal case is a browser joining a provider that is already
        // announcing. No setup or restart on the provider follows this call.
        const after = {
          announces: tracker.announces.length,
          deliveries: tracker.deliveries.length,
        };
        const late = (await query().catch((error) => {
          console.error('Existing provider signaling', {
            announces: tracker.announces.length - after.announces,
            offers: tracker.deliveries.slice(after.deliveries).filter((message) => message.offer)
              .length,
            answers: tracker.deliveries.slice(after.deliveries).filter((message) => message.answer)
              .length,
          });
          throw error;
        })) as typeof observation & { lookupMs: number };
        expect(late).toMatchObject({ ...observation, id: '2b'.repeat(20), sequence: '8' });
        // A standalone bridge has no follower. More than eight completed writes
        // must not exhaust the eight slots reserved for outstanding requests.
        const revisions = [];
        for (let seq = 9; seq <= 17; seq++) {
          revisions.push(
            await reader.call('sign', {
              seed: '17'.repeat(32),
              sequence: String(seq),
              salt: expected.salt,
              value: Buffer.from(bencode.encode({ ih: Buffer.alloc(20, seq) })).toString('hex'),
            }),
          );
        }
        await exchange(true, 'put', revisions);
        await wait(
          async () =>
            (await reader.lookup({ key: expected.key, salt: expected.salt }))?.sequence === '17',
          'all sequential bridge writes reached the DHT',
        );
      }
    } finally {
      await page.close().catch(() => {});
      await cleanup(root, network, tracker, reader, provider);
    }
  });
}

test('Web keeps verification pending with one bridge and completes it after rediscovery', async ({
  page,
  browserName,
}) => {
  const root = await temporary();
  let tracker, network, writer, verifier;
  let profile: BrowserContext | undefined;
  let httpDhtRequests = 0;
  try {
    // WebKit's ephemeral context cannot open the application's OPFS storage.
    if (browserName === 'webkit') {
      profile = await persistentContext('webkit', join(root, 'profile'), {
        headless: true,
        ignoreHTTPSErrors: true,
      });
      page = profile.pages()[0] ?? (await profile.newPage());
    }
    tracker = await signaling(join(root, 'tls'), { appOrigin: true });
    const origin = tracker.page;
    network = await dhtNetwork({ verify: checkSignature });
    const bootstrap = `${network.bootstrap[0].host}:${network.bootstrap[0].port}`;
    writer = await native(join(root, 'writer'), bootstrap, tracker.env, false);
    verifier = await native(join(root, 'verifier'), bootstrap, tracker.env, false);
    await wait(
      async () => (await writer.call('info')).nodes > 0 && (await verifier.call('info')).nodes > 0,
      'native DHT bootstrap',
    );
    await page.route(origin + '/browser/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (!/^\/browser\/[a-zA-Z0-9._-]+$/.test(path)) return route.abort();
      await route.fulfill({
        path: 'dist/browser' + path,
        contentType: path.endsWith('.js') ? 'text/javascript' : 'application/octet-stream',
      });
    });
    await page.route('**/dht/**', async (route) => {
      ++httpDhtRequests;
      await route.abort();
    });
    const boot = async () => {
      await page.goto(origin);
      return page.evaluate(async () => {
        const { BrowserApp } = await import('/browser/runtime.js' as string);
        const app = new BrowserApp();
        await app.start({ deferBackground: true });
        (window as any).app = app;
        return (await app.snapshot()).settings;
      });
    };
    expect(await boot()).not.toHaveProperty('browser_dht_mode');
    const id = await page.evaluate(
      async ({ signal, origin }) => {
        const app = (window as any).app;
        await app.command({
          type: 'configure',
          settings: {
            ...app.domain.settings,
            webtorrent_trackers: [signal],
            webtorrent_stun_server: '',
          },
        });
        const password = 'controlled dht bridge fixture';
        await app.publishing({ action: 'create_key', password, confirmation: password });
        const { id } = await app.publishing({ action: 'create_post', title: 'DHT bridge fixture' });
        const post = await app.publishing({ action: 'get_post', id });
        post.draft.pages[0].body = 'A catalog for the controlled network.';
        const { revision } = await app.publishing({
          action: 'save_draft',
          id,
          revision: post.revision,
          draft: post.draft,
        });
        await app.publishing({ action: 'publish', id, revision, password });
        return id;
      },
      { signal: tracker.url, origin },
    );
    await wait(
      () =>
        tracker.announces.some(
          (message) => message.event === 'started' && message.hash === controlHash,
        ),
      'Web announces the DHT control swarm on demand',
    );
    await writer.call('enable_bridge', { tracker: tracker.url, write: true });
    const post = () =>
      page.evaluate(
        async (id) =>
          (await (window as any).app.snapshot()).publishing.posts.find((post) => post.id === id),
        id,
      );
    const first = await wait(
      async () => {
        const info = await post();
        if (info?.state === 'Error') throw Error(info.error);
        return info?.published_sequence !== null && info?.verification === 'pending' && info;
      },
      'accepted publication awaiting second bridge',
      60000,
    );
    await page.evaluate(async () => {
      await (window as any).app.close();
    });
    const before = tracker.announces.length;
    expect(await boot()).not.toHaveProperty('browser_dht_mode');
    expect(await post()).toMatchObject({
      verification: 'pending',
      published_sequence: first.published_sequence,
    });
    // A restart should resume independent verification, without an immediate renewal PUT.
    await page.evaluate(() => (window as any).app.pumpPublications());
    expect((await post()).operation).toBeNull();
    await wait(async () => {
      await page.evaluate(() => (window as any).app.verification.tick());
      return tracker.announces.slice(before).some((message) => message.event === 'started');
    }, 'reloaded Web rejoins');
    const magnet = new URL(first.magnet);
    const identity = {
      key: magnet.searchParams.get('xs')!.slice(9),
      salt: magnet.searchParams.get('s') || '',
    };
    expect(await verifier.lookup(identity)).toMatchObject({ sequence: first.published_sequence });
    await verifier.call('enable_bridge', { tracker: tracker.url });
    try {
      await wait(
        async () => {
          await page.evaluate(() => (window as any).app.verification.tick());
          const info = await post();
          return info?.published_sequence === first.published_sequence && !info.verification;
        },
        'independent WebRTC read verifies publication',
        40000,
      );
    } catch (error) {
      console.error(
        'Verification diagnostics',
        await page.evaluate((id) => {
          const app = (window as any).app;
          const check = app.data.publication_checks[id]?.current;
          return {
            providers: [...app.network.discovery.providers.keys()],
            writers: check?.writers,
            attempt: check?.attempt,
            retryInMs: check?.due - Date.now(),
            running: app.verification.running.has(id),
          };
        }, id),
        tracker.deliveries.filter((message) => message.offer || message.answer).slice(-12),
      );
      throw error;
    }
    expect(httpDhtRequests).toBe(0);

    const candidates = [];
    for (const sequence of [7, 8]) {
      candidates.push(
        await writer.call('sign', {
          seed: '21'.repeat(32),
          sequence: String(sequence),
          salt: '11',
          value: Buffer.from(bencode.encode({ ih: Buffer.alloc(20, sequence) })).toString('hex'),
        }),
      );
    }
    const selected = await page.evaluate(async ([older, newer]) => {
      const app = (window as any).app;
      const { Network, publicRecord } = await import('/browser/network.js' as string);
      const network = new Network(app.storage, () => app.domain.settings);
      let release;
      const delayed = new Promise((resolve) => {
        release = resolve;
      });
      const contacted = [];
      network.discovery = {
        use: async (_signal, work) => work(),
        wait: async () => [
          {
            id: 'older',
            read: async () => {
              contacted.push('older');
              return publicRecord(older);
            },
          },
          {
            id: 'newer',
            read: () => {
              contacted.push('newer');
              return delayed;
            },
          },
        ],
      };
      const seen = [];
      let refreshed;
      const updated = new Promise((resolve) => {
        refreshed = resolve;
      });
      const result = await network.lookup(
        {
          key: older.key,
          salt: older.salt,
          magnet: `magnet:?xs=urn:btpk:${older.key}&s=${older.salt}`,
        },
        undefined,
        {
          first: true,
          onRecord: (record) => {
            seen.push(record.sequence);
            if (record.sequence === '8') refreshed(null);
          },
        },
      );
      const first = result.sequence;
      release(publicRecord(newer));
      await updated;
      return { first, seen, contacted };
    }, candidates);
    expect(selected).toEqual({ first: '7', seen: ['7', '8'], contacted: ['older', 'newer'] });

    const idle = await page.evaluate(async () => {
      const { DhtDiscovery } = await import('/browser/dht-discovery.js' as string);
      const discovery = new DhtDiscovery(() => ({}));
      let created = 0,
        closed = 0,
        scheduled;
      discovery.open = async () => {
        if (!discovery.client) {
          ++created;
          discovery.client = {
            destroy: () => {
              ++closed;
            },
          };
        }
      };
      const schedule = window.setTimeout;
      window.setTimeout = (callback, delay, ...args) => {
        scheduled = { callback, delay };
        return schedule(callback, delay, ...args);
      };
      try {
        await discovery.use(undefined, async () => {});
        const first = discovery.client;
        await discovery.use(undefined, async () => {});
        const reused = first === discovery.client;
        const idleMs = scheduled.delay;
        scheduled.callback();
        const released = !discovery.client;
        await discovery.use(undefined, async () => {});
        return { created, closed, reused, released, idleMs };
      } finally {
        window.setTimeout = schedule;
        discovery.reset();
      }
    });
    expect(idle).toEqual({ created: 2, closed: 1, reused: true, released: true, idleMs: 300000 });
  } finally {
    await page.evaluate(() => (window as any).app?.close()).catch(() => {});
    try {
      await profile?.close();
    } finally {
      await cleanup(root, network, tracker, verifier, writer);
    }
  }
});
