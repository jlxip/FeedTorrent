import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from '@playwright/test';
import { postFixture } from './post-fixtures.mjs';
import { temporary, startApp, wait, cleanup } from './helpers.mjs';
import { signaling } from './webtorrent-fixture.mjs';
import { clientServer, stunServer } from './client-fixture.mjs';
import { signed, jsonRecord, hex, target } from '../fixtures/bep50-node.mjs';
test.use({ ignoreHTTPSErrors: true });
test('a confirmed WebRTC PUT updates a follower and its BEP50 peer without polling', async ({
  page,
}, info) => {
  const root = await temporary(),
    report = { checks: [], status: 'running' };
  let fx, bridge, receiver, tracker, stun, server;
  const renewed = new Set(),
    observers = [];
  const pass = (name) => {
    report.checks.push(name);
    console.log('PASS', name);
  };
  const post = async (app) => (await app.api()).posts.find((p) => p.id === fx.postId);
  try {
    fx = await postFixture(root);
    const initial = signed(
      Buffer.alloc(32, 77),
      1,
      { ih: Buffer.from(fx.head.id, 'hex') },
      Buffer.from([1, 255]),
    );
    // A first Follow also renews the signed record. Its lookup updates
    // last_checked_ms independently of the 15-minute polling interval.
    for (const node of fx.nodes) {
      const observe = (query, peer) => {
        const a = query.a;
        if (
          query.q?.toString() === 'put' &&
          a?.k &&
          hex(a.k) === hex(initial.k) &&
          hex(a.salt || []) === hex(initial.salt)
        )
          renewed.add(peer.port);
      };
      node._rpc.on('query', observe);
      observers.push([node._rpc, observe]);
    }
    const args = ['--dht-bootstrap', fx.bootstrap];
    tracker = await signaling(join(root, 'tls'));
    stun = await stunServer();
    server = await clientServer();
    bridge = await startApp(join(root, 'bridge'), args, { env: tracker.env });
    receiver = await startApp(join(root, 'receiver'), args);
    await bridge.command({
      type: 'configure',
      settings: {
        ...(await bridge.api()).settings,
        webtorrent_trackers: [tracker.url],
        webtorrent_stun_server: stun.address,
        dht_bridge: 'read_write',
      },
    });
    const config = {
      name: 'Bridge notifications',
      mode: 'mirror_all',
      automatic_limit: 8 * 1024 * 1024,
    };
    for (const app of [bridge, receiver])
      await app.command({ type: 'follow_post', uri: fx.postMagnet, config });
    await wait(async () => {
      const a = await post(bridge),
        b = await post(receiver);
      return a?.sequence === '1' && b?.sequence === '1' && a.update_peers > 0 && b.update_peers > 0;
    }, 'initial records and real BEP50 contacts');
    const ports = [(await bridge.api()).listen_port, (await receiver.api()).listen_port];
    await wait(
      () => ports.every((port) => renewed.has(port)),
      'both initial signed-record renewals reach independent DHT nodes',
    );
    // A PUT on the wire can precede its terminal ACK. A setup refresh queues
    // behind that renewal; its completed lookup is the barrier before seq 2
    // exists. No refresh is issued during the live-update measurement below.
    for (const app of [bridge, receiver]) {
      const snapshotTime = (await app.api()).post_time_ms;
      await wait(
        async () => (await app.api()).post_time_ms > snapshotTime,
        'fresh snapshot after the renewal PUT',
      );
      const before = (await post(app)).last_checked_ms;
      await app.command({ type: 'refresh_post', id: fx.postId });
      await wait(async () => {
        const p = await post(app);
        return p?.last_checked_ms > before && p.sequence === '1' && !p.error;
      }, 'setup lookup completes after the initial renewal');
    }
    pass(
      'both initial follower renewals and setup lookups complete before measuring live adoption',
    );
    const next = await fx.catalog('Bridge update', [
      {
        path: ['note.txt'],
        data: Buffer.from('Published through WebRTC, delivered through BEP50'),
      },
    ]);
    const record = signed(
      Buffer.alloc(32, 77),
      2,
      { ih: Buffer.from(next.id, 'hex') },
      Buffer.from([1, 255]),
    );
    await page.goto(server.url);
    await page.evaluate(
      async ({ tracker, stun }) => {
        const { DhtTransport } = await import('/client/dht-transport.js');
        const transport = new DhtTransport([{ urls: stun }]);
        const sources = { trackers: [tracker] };
        const signal = new AbortController().signal;
        window.put = async ({ record, target }) => {
          const [provider] = await transport.execute('dhtWriters', { sources }, signal);
          return transport.execute('dhtPut', { record, target, provider, sources }, signal);
        };
      },
      { tracker: tracker.url, stun: stun.url },
    );
    const put = async (r) => {
      const result = await page.evaluate((args) => window.put(args), {
        record: jsonRecord(r),
        target: hex(target(r.k, r.salt)),
      });
      assert(result.acknowledged_nodes > 0);
    };
    const checked = [(await post(bridge)).last_checked_ms, (await post(receiver)).last_checked_ms];
    report.initial_renewal_ports = ports;
    report.checked_before = checked;
    const started = performance.now();
    await put(record);
    await wait(
      async () =>
        (await post(bridge))?.sequence === '2' && (await post(receiver))?.sequence === '2',
      'bridge and BEP50 receiver adopt without polling',
    );
    report.adoption_ms = performance.now() - started;
    report.checked_after = [
      (await post(bridge)).last_checked_ms,
      (await post(receiver)).last_checked_ms,
    ];
    assert.deepEqual(
      report.checked_after,
      checked,
      'no periodic lookup or manual refresh may explain adoption',
    );
    pass(
      'WebRTC signed PUT immediately updates followed bridge and remote BEP50 receiver without another DHT check',
    );
    for (const app of [bridge, receiver])
      await wait(
        async () =>
          (await app.api()).transfers.some((t) => t.id === next.id && t.state === 'Seeding'),
        'new catalog replicated',
      );
    pass('both followed nodes acquire and verify the newly announced catalog');
    await put(record);
    assert.equal((await post(bridge)).sequence, '2');
    assert.equal((await post(receiver)).sequence, '2');
    pass('idempotent PUT preserves the accepted version');
    await bridge.deletePost('followed', fx.postId);
    const unknown = signed(
      Buffer.alloc(32, 78),
      1,
      { ih: Buffer.alloc(20, 29) },
      Buffer.from('unfollowed'),
    );
    await put(unknown);
    await put(record);
    const state = await bridge.api();
    assert.deepEqual(state.posts, []);
    assert(!state.transfers.some((t) => t.id === hex(unknown.v.ih)));
    pass(
      'unknown and unfollowed publications keep WebRTC semantics without automatic follows or payload',
    );
    report.status = 'PASS';
  } catch (error) {
    report.trace = {
      announces: tracker?.announces,
      deliveries: tracker?.deliveries,
      tls: tracker?.tlsErrors,
      settings: bridge && (await bridge.api()).settings,
      logs: bridge?.logs,
    };
    report.status = 'FAIL';
    report.error = String(error.stack);
    throw error;
  } finally {
    for (const [rpc, observe] of observers) rpc.off('query', observe);
    await page.close();
    await receiver?.stop();
    await bridge?.stop();
    await tracker?.stop();
    await stun?.stop();
    await server?.stop();
    await fx?.stop();
    await cleanup(root);
    await info.attach('adoption', {
      body: JSON.stringify(report, null, 2),
      contentType: 'application/json',
    });
  }
});
