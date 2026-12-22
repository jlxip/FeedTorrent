import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import {
  temporary,
  startApp,
  wait,
  complete,
  hash,
  payload,
  cleanup,
  dhtNetwork,
} from './helpers.mjs';
import { signaling } from './webtorrent-fixture.mjs';
import { evidencePath } from './runtime.mjs';
test.use({ ignoreHTTPSErrors: true });

async function browserClient(page: any, url: string) {
  await page.goto(url);
  expect(await page.evaluate(() => typeof navigator.storage.getDirectory)).toBe('undefined');
  await page.evaluate(() => {
    const w = window as any;
    w.wireTypes = [];
    w.errors = [];
    w.client = new w.WebTorrent({
      dht: false,
      lsd: false,
      webSeeds: false,
      tracker: { rtcConfig: { iceServers: [] } },
    });
    w.client.on('error', (e: any) => w.errors.push(e.message));
  });
}
async function download(page: any, id: string, tracker: string) {
  return page.evaluate(
    ({ id, tracker }: any) =>
      new Promise<any>((resolve, reject) => {
        const w = window as any;
        const t = w.client.add('magnet:?xt=urn:btih:' + id, { announce: [tracker] });
        t.on('error', reject);
        t.on('wire', (wire: any) => w.wireTypes.push(wire.type));
        t.on('done', async () => {
          try {
            resolve({
              files: await Promise.all(
                t.files.map(async (f: any) => ({
                  name: f.path,
                  bytes: Array.from(new Uint8Array(await f.arrayBuffer())),
                })),
              ),
              wires: w.wireTypes,
              errors: w.errors,
            });
          } catch (e) {
            reject(e);
          }
        });
      }),
    { id, tracker },
  );
}
for (const [name, lengths] of [
  ['single file', [65539]],
  ['multiple files', [32769, 19001, 0]],
] as const) {
  test(
    'browser publishes ' + name + ' and restarted native serves an independent WebRTC download',
    async ({ page, browser }) => {
      const root = await temporary();
      let tr: any, app: any, receiverContext: any;
      try {
        tr = await signaling(join(root, 'tls'));
        tr.env.FEEDTORRENT_ICE_PORT_RANGE = '50000-50199';
        app = await startApp(join(root, 'app'), [], { env: tr.env });
        await app.command({
          type: 'configure',
          settings: {
            ...(await app.api()).settings,
            webtorrent_trackers: [tr.url],
            webtorrent_stun_server: '',
          },
        });
        await browserClient(page, tr.page);
        const originals = lengths.map((n, i) => Array.from(payload(n, i)));
        const seeded = await page.evaluate(
          ({ originals, tracker }: any) =>
            new Promise<any>((resolve, reject) => {
              const w = window as any,
                files = originals.map(
                  (b: any, i: number) => new File([new Uint8Array(b)], 'file-' + i + '.bin'),
                );
              w.client.once('error', reject);
              const t = w.client.seed(
                files,
                {
                  name: files.length === 1 ? 'file-0.bin' : 'browser-source',
                  announce: [tracker],
                  pieceLength: 16384,
                },
                (torrent: any) => resolve({ id: torrent.infoHash }),
              );
              t.on('wire', (wire: any) => w.wireTypes.push(wire.type));
            }),
          { originals, tracker: tr.url },
        );
        await app.command({ type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + seeded.id });
        const transfer = await complete(app, seeded.id);
        for (const file of transfer.files) {
          const index = Number(file.name.match(/file-(\d+)\.bin$/)![1]);
          expect(hash(await readFile(join(transfer.save_path, file.name)))).toBe(
            hash(Buffer.from(originals[index])),
          );
        }
        expect(await page.evaluate(() => (window as any).wireTypes)).toContain('webrtc');
        expect(
          await page.evaluate(() => (window as any).wireTypes.every((t: any) => t === 'webrtc')),
        ).toBe(true);
        await app.command({ type: 'pause', id: seeded.id });
        expect((await app.api()).transfers[0].active).toBe(false);
        await app.command({ type: 'resume', id: seeded.id });
        await complete(app, seeded.id);
        await page.context().close();
        await app.stop();
        app = await startApp(join(root, 'app'), [], { env: tr.env });
        await complete(app, seeded.id);
        receiverContext = await browser.newContext({ ignoreHTTPSErrors: true });
        const receiver = await receiverContext.newPage();
        await browserClient(receiver, tr.page);
        const downloaded = await download(receiver, seeded.id, tr.url);
        expect(downloaded.wires.length).toBeGreaterThan(0);
        expect(downloaded.wires.every((t: string) => t === 'webrtc')).toBe(true);
        expect(downloaded.errors).toEqual([]);
        for (const file of downloaded.files) {
          const index = Number(file.name.match(/file-(\d+)\.bin$/)![1]);
          expect(hash(Buffer.from(file.bytes))).toBe(hash(Buffer.from(originals[index])));
        }
      } finally {
        try {
          await receiverContext?.close();
          await page.context().close();
        } finally {
          await cleanup(root, app, tr);
        }
      }
    },
  );
}

// Native-offer/browser-answer makes the native TLS stack the DTLS server.
// This direction reproduces LibreSSL's rejection of modern supported_versions.
for (const offerer of ['native', 'browser'] as const) {
  test(
    'exact browser download with ' + offerer + ' offering and both DTLS roles',
    async ({ page }) => {
      const root = await temporary();
      let tr: any, app: any;
      try {
        tr = await signaling(join(root, 'tls'));
        tr.env.FEEDTORRENT_ICE_PORT_RANGE = '50000-50199';
        app = await startApp(join(root, 'app'), [], { env: tr.env });
        await app.command({
          type: 'configure',
          settings: {
            ...(await app.api()).settings,
            webtorrent_trackers: [tr.url],
            webtorrent_stun_server: '',
          },
        });
        await browserClient(page, tr.page);
        const original = Array.from(payload(65539, 7));
        const id = await page.evaluate(
          ({ bytes, tracker }: any) =>
            new Promise<string>((resolve, reject) => {
              const w = window as any;
              w.client.once('error', reject);
              w.client.seed(
                new File([new Uint8Array(bytes)], 'dtls.bin'),
                { announce: [tracker] },
                (t: any) => resolve(t.infoHash),
              );
            }),
          { bytes: original, tracker: tr.url },
        );
        await app.command({ type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + id });
        await complete(app, id);
        await page.evaluate(
          () => new Promise<void>((resolve) => (window as any).client.destroy(resolve)),
        );
        if (process.env.FEEDTORRENT_DTLS_DEBUG)
          console.log(
            'DTLS seeded',
            offerer,
            tr.announces.map((m: any) => ({
              peer: Buffer.from(m.peer, 'hex').subarray(0, 8).toString(),
              offers: m.offers,
              answer: m.answer,
              event: m.event,
            })),
          );
        tr.setOfferer(offerer);
        await page.addInitScript(() => {
          const w = window as any;
          w.rtcPeers = [];
          w.dtlsRoles = [];
          const RTC = w.RTCPeerConnection;
          w.RTCPeerConnection = new Proxy(RTC, {
            construct(Target: any, args: any[]) {
              const peer = new Target(...args);
              w.rtcPeers.push(peer);
              peer.addEventListener('connectionstatechange', () => {
                if (peer.connectionState !== 'connected') return;
                const local = peer.localDescription?.sdp.match(/a=setup:(active|passive)/)?.[1];
                const remote = peer.remoteDescription?.sdp.match(/a=setup:(active|passive)/)?.[1];
                const role =
                  local ||
                  (remote === 'active' ? 'passive' : remote === 'passive' ? 'active' : undefined);
                if (role) w.dtlsRoles.push(role === 'active' ? 'client' : 'server');
              });
              return peer;
            },
          });
        });
        await browserClient(page, tr.page);
        const announceStart = tr.announces.length;
        const pending = download(page, id, tr.url);
        void pending.catch(() => {});
        if (offerer === 'native') {
          // Restart after the receiver joins: periodic native announces may wait
          // several minutes, and must not decide which DTLS role this test covers.
          await wait(
            () =>
              tr.announces
                .slice(announceStart)
                .some((m: any) => m.event === 'started' && m.hash === id),
            'browser joins before native offers',
          );
          if (process.env.FEEDTORRENT_DTLS_DEBUG)
            console.log('DTLS receiver joined', tr.announces.slice(-3));
          await app.stop();
          app = await startApp(join(root, 'app'), [], { env: tr.env });
          if (process.env.FEEDTORRENT_DTLS_DEBUG) console.log('DTLS native restarted');
        }
        const downloaded = await pending;
        const nativePorts = tr.announces
          .filter((m: any) => Buffer.from(m.peer, 'hex').toString().startsWith('-LT'))
          .flatMap((m: any) => m.icePorts);
        expect(nativePorts.length).toBeGreaterThan(0);
        expect(nativePorts.every((port: number) => port >= 50000 && port <= 50199)).toBe(true);
        expect(downloaded.wires.length).toBeGreaterThan(0);
        expect(downloaded.wires.every((type: string) => type === 'webrtc')).toBe(true);
        expect(hash(Buffer.from(downloaded.files[0].bytes))).toBe(hash(Buffer.from(original)));
        const roles = await page.evaluate(async () => {
          const roles: string[] = [...(window as any).dtlsRoles];
          for (const peer of (window as any).rtcPeers) {
            if (peer.connectionState !== 'connected') continue;
            const local = peer.localDescription?.sdp.match(/a=setup:(active|passive)/)?.[1];
            const remote = peer.remoteDescription?.sdp.match(/a=setup:(active|passive)/)?.[1];
            const role =
              local ||
              (remote === 'active' ? 'passive' : remote === 'passive' ? 'active' : undefined);
            if (role) roles.push(role === 'active' ? 'client' : 'server');
            const stats = await peer.getStats();
            stats.forEach((row: any) => {
              if (row.type === 'transport' && row.dtlsState === 'connected' && row.dtlsRole)
                roles.push(row.dtlsRole);
            });
          }
          return roles;
        });
        expect([...new Set(roles)]).toEqual([offerer === 'native' ? 'client' : 'server']);
      } finally {
        await page
          .evaluate(
            () =>
              new Promise<void>((resolve) => {
                const client = (window as any).client;
                if (client && !client.destroyed) client.destroy(resolve);
                else resolve();
              }),
          )
          .catch(() => {});
        await cleanup(root, app, tr);
      }
    },
  );
}

test('native-generated published catalog downloads by magnet over WebRTC', async ({ page }) => {
  const root = await temporary();
  let tr: any, app: any, network: any;
  try {
    tr = await signaling(join(root, 'tls'));
    network = await dhtNetwork();
    app = await startApp(
      join(root, 'app'),
      ['--dht-bootstrap', network.bootstrap.map((n: any) => n.host + ':' + n.port).join(',')],
      { env: tr.env },
    );
    await app.command({
      type: 'configure',
      settings: {
        ...(await app.api()).settings,
        webtorrent_trackers: [tr.url],
        webtorrent_stun_server: '',
      },
    });
    const password = 'private catalog WebRTC fixture';
    await app.api('/api/publishing', { action: 'create_key', password, confirmation: password });
    const { id } = await app.api('/api/publishing', {
      action: 'create_post',
      title: 'WebRTC catalog',
    });
    const post = await app.api('/api/publishing', { action: 'get_post', id });
    post.draft.pages[0].body = 'Catalog shared from the native client over WebRTC.';
    const { revision } = await app.api('/api/publishing', {
      action: 'save_draft',
      id,
      revision: post.revision,
      draft: post.draft,
    });
    await app.api('/api/publishing', { action: 'publish', id, revision, password });
    const catalog = await wait(async () => {
      const t = (await app.api()).transfers.find(
        (t: any) => t.kind === 'owned_catalog' && t.progress === 1,
      );
      return t;
    }, 'native catalog seeding');
    await browserClient(page, tr.page);
    const downloaded = await download(page, catalog.id, tr.url);
    expect(downloaded.wires.length).toBeGreaterThan(0);
    expect(downloaded.wires.every((t: string) => t === 'webrtc')).toBe(true);
    for (const file of catalog.files) {
      const result = downloaded.files.find((f: any) => f.name === file.name);
      expect(result).toBeTruthy();
      expect(hash(Buffer.from(result.bytes))).toBe(
        hash(await readFile(join(catalog.save_path, file.name))),
      );
    }
    expect(downloaded.files.some((f: any) => f.name.endsWith('/body.md'))).toBe(true);
  } finally {
    await page
      .evaluate(
        () =>
          new Promise<void>((resolve) => {
            const c = (window as any).client;
            if (c && !c.destroyed) c.destroy(resolve);
            else resolve();
          }),
      )
      .catch(() => {});
    await cleanup(root, app, tr);
    if (network) await network.stop();
  }
});

test('WebRTC settings validate, autosave, retain explicit empty values and fit mobile', async ({
  page,
}, testInfo) => {
  const root = await temporary();
  let app: any;
  try {
    app = await startApp(root);
    await page.goto(app.url);
    await page.locator('#settings-open').click();
    const trackers = page.locator('#webtorrent-trackers'),
      stun = page.locator('#webtorrent-stun-server');
    await expect(trackers).toHaveValue(
      'wss://tracker.btorrent.xyz\nwss://tracker.openwebtorrent.com\nwss://tracker.webtorrent.dev\nwss://tracker.feedtorrent.net',
    );
    await expect(stun).toHaveValue('stun.l.google.com:19302');
    await trackers.fill('https://invalid.test');
    await stun.click();
    await expect(trackers).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#webtorrent-trackers-error')).toContainText('wss://');
    await trackers.fill('wss://localhost:8443/announce\nwss://localhost:8443/announce');
    await stun.click();
    await expect
      .poll(async () => (await app.api()).settings.webtorrent_trackers)
      .toEqual(['wss://localhost:8443/announce']);
    await stun.fill('stun://host:3478');
    await trackers.click();
    await expect(stun).toHaveAttribute('aria-invalid', 'true');
    await stun.fill('localhost:3478');
    await trackers.click();
    await expect
      .poll(async () => (await app.api()).settings.webtorrent_stun_server)
      .toBe('localhost:3478');
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const width of [1280, 320]) {
        await page.setViewportSize({ width, height: 900 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        await page.screenshot({
          path: evidencePath(
            'webtorrent-settings-' + testInfo.project.name + '-' + width + '-' + scheme + '.png',
          ),
        });
      }
    }
    await trackers.fill('');
    await stun.fill('');
    await page.locator('#settings-title').click();
    await expect.poll(async () => (await app.api()).settings.webtorrent_trackers).toEqual([]);
    await expect.poll(async () => (await app.api()).settings.webtorrent_stun_server).toBe('');
    await page.locator('#settings-dialog [data-close]').click();
    await expect(page.locator('#settings-dialog')).toBeHidden();
    await app.stop();
    app = await startApp(root);
    await page.goto(app.url);
    await page.locator('#settings-open').click();
    await expect(trackers).toHaveValue('');
    await expect(stun).toHaveValue('');
  } finally {
    await cleanup(root, app);
  }
});

test('WebRTC shares a tracker socket only within the same peer identity', async ({ page }) => {
  const root = await temporary();
  let tr: any;
  try {
    tr = await signaling(join(root, 'tls'));
    const sessions = new Map<object, Set<string>>();
    tr.tracker.ws.on('connection', (socket: any) => {
      const peers = new Set<string>();
      sessions.set(socket, peers);
      socket.on('message', (data: Buffer) => peers.add(JSON.parse(data.toString()).peer_id));
      socket.on('close', () => sessions.delete(socket));
    });
    await page.route(tr.page + '/webtorrent.js', (route) =>
      route.fulfill({ path: 'dist/browser/browser/webtorrent.js', contentType: 'text/javascript' }),
    );
    await page.goto(tr.page);
    await page.evaluate(async (url) => {
      const { default: Client } = await import('/webtorrent.js' as string);
      const clients = ((window as any).clients = [1, 2].map(
        () =>
          new Client({
            dht: false,
            lsd: false,
            webSeeds: false,
            tracker: { rtcConfig: { iceServers: [] }, getAnnounceOpts: () => ({ numwant: 0 }) },
          }),
      ));
      for (const [index, id] of [
        [0, '1'],
        [0, '2'],
        [1, '3'],
      ] as const)
        clients[index].add('magnet:?xt=urn:btih:' + id.repeat(40), {
          announce: [url],
          deselect: true,
        });
    }, tr.url);
    await expect.poll(() => new Set(tr.announces.map((a: any) => a.hash)).size).toBe(3);
    expect(new Set(tr.announces.map((a: any) => a.peer)).size).toBe(2);
    expect([...sessions.values()].map((peers) => peers.size)).toEqual([1, 1]);
    for (const remaining of [1, 0]) {
      await page.evaluate(
        () => new Promise<void>((resolve) => (window as any).clients.pop().destroy(resolve)),
      );
      await expect.poll(() => sessions.size).toBe(remaining);
    }
  } finally {
    await cleanup(root, tr);
  }
});

test('prepared WebRTC offers wait for demand and only keep claimed connections', async ({
  page,
}) => {
  const root = await temporary();
  let tr: any;
  try {
    tr = await signaling(join(root, 'tls'));
    // Only the two explicit announces should request connections during this test.
    tr.tracker.intervalMs = 600_000;
    // Use the application transport on the isolated memory-store origin.
    await page.route(tr.page + '/webtorrent.js', (route) =>
      route.fulfill({ path: 'dist/browser/browser/webtorrent.js', contentType: 'text/javascript' }),
    );
    await page.addInitScript(() => {
      const stats = ((window as any).rtc = { created: 0, open: 0, peak: 0 });
      window.RTCPeerConnection = class extends RTCPeerConnection {
        closed = false;
        constructor(config?: RTCConfiguration) {
          super(config);
          stats.created++;
          stats.peak = Math.max(stats.peak, ++stats.open);
        }
        close() {
          if (!this.closed) stats.open--;
          this.closed = true;
          super.close();
        }
      };
    });
    await page.goto(tr.page);
    const open = () => page.evaluate(() => (window as any).rtc.open);
    const initial = await page.evaluate(async () => {
      const w = window as any;
      const { default: Client, prepareOffers } = await import('/webtorrent.js' as string);
      const rtcConfig = { iceServers: [{ urls: 'stun:127.0.0.1:41226' }] };
      w.prepare = (catalog = false) => {
        w.abort = new AbortController();
        prepareOffers(rtcConfig, w.abort.signal, catalog);
      };
      w.clients = [];
      w.request = (url: string, id: string, numwant: number) => {
        w.prepare(w.clients.length > 0);
        const client = new Client({
          dht: false,
          lsd: false,
          webSeeds: false,
          tracker: { rtcConfig, getAnnounceOpts: () => ({ numwant }) },
        });
        w.clients.push(client);
        client.add('magnet:?xt=urn:btih:' + id.repeat(40), { announce: [url], deselect: true });
      };
      w.prepare();
      return w.rtc.open;
    });
    expect(initial).toBe(3);
    await page.evaluate(() => (window as any).abort.abort());
    await expect.poll(open).toBe(0);
    expect(
      await page.evaluate(() => {
        const w = window as any;
        w.prepare();
        return w.rtc.open;
      }),
    ).toBe(3);
    await expect.poll(open).toBe(0);
    expect(tr.announces).toHaveLength(0);
    for (const [id, count, live] of [
      ['1', 2, 2],
      ['2', 5, 7],
    ] as const) {
      await page.evaluate((args) => (window as any).request(...args), [tr.url, id, count]);
      await expect
        .poll(() => tr.announces.find((a: any) => a.hash === id.repeat(40))?.offers)
        .toBe(count);
      await page.evaluate(() => (window as any).abort.abort());
      await expect.poll(open).toBe(live);
    }
    expect(await page.evaluate(() => (window as any).rtc)).toEqual({
      created: 17,
      open: 7,
      peak: 10,
    });
    await page.evaluate(() =>
      Promise.all(
        (window as any).clients.map((client: any) => new Promise<void>((r) => client.destroy(r))),
      ),
    );
    await expect.poll(open).toBe(0);
  } finally {
    await cleanup(root, tr);
  }
});
