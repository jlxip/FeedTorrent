import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicationVerification } from '../../app/browser/publication-verification.js';

const record = (sequence) => ({
  sequence: String(sequence),
  key: [1],
  salt: [],
  value: [sequence],
  signature: [sequence],
});
const postId = 'post';

// Inspect the request outside the provider. A lookup failure can be
// recoverable, which would also swallow an assertion in the mock.
function assertLookup({ onRecord, onConflict, ...options }, expected) {
  assert.equal(typeof onRecord, 'function');
  assert.equal(typeof onConflict, 'function');
  assert.deepEqual(options, expected);
}

function fixture() {
  const post = { id: postId, published_sequence: '7', active: true };
  const app = {
    data: { publication_checks: {} },
    domain: { publishing: { posts: [post] }, settings: { browser_gateways: [] } },
    network: { manual: () => false, signal: (signal) => signal },
    following: {
      renewing: new Set(),
      async call(request) {
        assert.equal(request.op, 'check_renewal');
        assert.equal(request.id, postId);
      },
    },
    serializeCore: (work) => work(),
    storage: {
      async wasm(request) {
        assert.equal(request.op, 'app_check_send');
        assert.equal(request.id, postId);
        assert.deepEqual(request.record, record(7));
        return request.catalogs ? { external: null, catalogs: ['root'] } : null;
      },
    },
    transfers: {
      async checkCatalogs(ids) {
        assert.deepEqual(ids, ['root']);
        return () => {};
      },
    },
    async save() {},
  };
  return { app, post, verification: new PublicationVerification(app) };
}

test('a retry retains a conflicting record at the same sequence without sending', async (context) => {
  const { app, verification } = fixture();
  const signed = record(7);
  const sending = { record: signed, magnet: 'post-magnet', writers: ['writer'] };
  app.data.publication_checks[postId] = { sending };
  app.network.put = context.mock.fn();
  for (const sequence of [7, 8]) {
    const other = { ...record(sequence), value: [99] };
    app.network.lookup = async () => other;
    await assert.rejects(verification.publish(postId, signed, sending.magnet, 1, null), (error) => {
      assert.match(error.message, sequence === 7 ? /conflict/i : /external revision/i);
      assert.equal(error.external, other);
      return true;
    });
    assert.equal(app.network.put.mock.callCount(), 0);
  }
});

test('a retry checks connected readers before resending the same signed record', async () => {
  const { app, verification } = fixture();
  const signed = record(7);
  const sending = { record: signed, magnet: 'post-magnet', writers: ['writer'] };
  app.data.publication_checks[postId] = { sending };
  const { signal } = new AbortController();
  let lookupSignal, lookupOptions;
  app.network.lookup = async (_identity, requestSignal, options) => {
    lookupSignal = requestSignal;
    lookupOptions = options;
    return null;
  };
  app.network.put = async (secondRecord, magnet, options) => {
    assert.equal(secondRecord, signed);
    assert.equal(options.signal, signal);
    assert.equal(magnet, sending.magnet);
    assert.deepEqual(options.prefer, new Set(['writer']));
    return { acknowledged_nodes: 1 };
  };
  const result = await verification.publish(
    postId,
    signed,
    sending.magnet,
    1,
    structuredClone(signed),
    signal,
  );
  assert.equal(lookupSignal, signal);
  assertLookup(lookupOptions, {
    exclude: new Set(['writer']),
    one: true,
    waitForProvider: false,
  });
  assert.equal(result.acknowledged_nodes, 1);
  assert.equal(result.sending, sending);
});

test('canceling a delayed publication interrupts propagation before its next lookup', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const { app, verification } = fixture();
  const controller = new AbortController(),
    signed = record(7),
    magnet = 'test';
  const sending = { record: signed, magnet, writers: ['a', 'b'], sentAt: Date.now() };
  app.data.publication_checks[postId] = { sending };
  let reads = 0;
  app.network.lookup = async () => {
    reads++;
    return signed;
  };
  const lookup = verification.freshLookup(postId, signed, magnet, controller.signal);
  controller.abort();
  context.mock.timers.tick(15000);
  await assert.rejects(lookup, { name: 'AbortError' });
  assert.equal(reads, 0);
  assert.equal(app.data.publication_checks[postId].sending, sending);
});

test('after two lost acknowledgements a fresh matching preflight completes the saved publication', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const { app, post, verification } = fixture();
  const signed = record(7);
  const magnet = 'post-magnet';
  const sending = { record: signed, magnet, writers: ['one', 'two'] };
  app.data.publication_checks[postId] = { sending }; // Legacy checkpoint without a timestamp.
  const reads = [];
  app.network.lookup = async (identity, _signal, options) => {
    reads.push({ identity, options });
    return structuredClone(signed);
  };
  app.network.put = () => assert.fail('must not resend an already observed publication');
  const lookup = verification.freshLookup(postId, signed, magnet);
  context.mock.timers.tick(14_999);
  await Promise.resolve();
  assert.equal(reads.length, 0);
  context.mock.timers.tick(1);
  const fresh = await lookup;
  const receipt = await verification.publish(postId, signed, magnet, 1, fresh);
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0].identity, { key: '01', salt: '', magnet, publication: true });
  assertLookup(reads[0].options, {});
  assert.equal(receipt.acknowledged_nodes, 0);
  assert.equal(receipt.observed, fresh);
  verification.accept(postId, receipt);
  assert.equal(app.data.publication_checks[postId].current.verified, true);
  assert.equal(verification.status(post), undefined);
});

for (const persisted of [false, true])
  test(
    'a timed out two-provider write survives restart without a third PUT ' +
      (persisted ? 'with the send time' : 'before persisting the send time'),
    async (context) => {
      context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
      const { app, verification } = fixture();
      const signed = record(7),
        magnet = 'post-magnet';
      let saved;
      app.save = async () => {
        saved = structuredClone(app.data);
      };
      app.network.put = async (record, _magnet, { beforeSend, assertCanSend }) => {
        assert.equal(record, signed);
        await beforeSend('one');
        assertCanSend();
        context.mock.timers.tick(2_000);
        await beforeSend('two');
        assertCanSend();
        if (persisted) await app.save();
        throw Error('DHT bridge timed out');
      };
      await assert.rejects(verification.publish(postId, signed, magnet, 1), /timed out/);
      const sending = saved.publication_checks[postId].sending;
      assert.deepEqual(sending.writers, ['one', 'two']);
      assert.equal(sending.sentAt, 102_000);
      assert.equal(sending.acceptedAt, undefined);

      context.mock.timers.tick(10_000);
      app.data = saved;
      const restarted = new PublicationVerification(app);
      app.network.lookup = async () => {
        assert.equal(Date.now(), persisted ? 117_000 : 127_000);
        return signed;
      };
      app.network.put = () => assert.fail('unexpected third PUT');
      const lookup = restarted.freshLookup(postId, sending.record, magnet);
      context.mock.timers.tick(persisted ? 5_000 : 15_000);
      const receipt = await restarted.publish(postId, sending.record, magnet, 1, await lookup);
      restarted.accept(postId, receipt);
      assert.equal(app.data.publication_checks[postId].current.verified, true);
    },
  );

test('a failed asset recovery prevents a new write but still accepts a late observation', async () => {
  const { app, verification } = fixture();
  const signed = record(7);
  const sending = { record: signed, magnet: 'post-magnet', writers: ['one'] };
  app.data.publication_checks[postId] = { sending };
  const retry = () =>
    verification.publish(
      postId,
      signed,
      sending.magnet,
      1,
      null,
      undefined,
      Error('Missing files'),
    );
  app.network.put = () => assert.fail('must not resend without assets');
  app.network.lookup = async () => null;
  await assert.rejects(retry(), /Missing files/);
  app.network.lookup = async () => structuredClone(signed);
  verification.accept(postId, await retry());
  assert.equal(verification.entries()[postId].current.verified, true);
});

test('a publication acknowledgement does not count as an independent observation', async () => {
  const { app, post, verification } = fixture();
  app.network.put = async () => ({ acknowledged_nodes: 1, observed: true });
  const result = await verification.publish(postId, record(7), 'post-magnet', 1, null);
  verification.accept(postId, result);
  assert.equal(verification.status(post), 'pending');
});

test('a gateway conflict allows independent verification after a clean renewal', async () => {
  const { app, post, verification } = fixture();
  const signed = record(7),
    magnet = 'post-magnet';
  app.network.manual = () => true;
  app.domain.settings.browser_gateways = ['writer', 'reader'];
  const signal = new AbortController().signal;
  const calls = [];
  app.network.put = async (_record, _magnet, options) => {
    await options.beforeSend('writer');
    calls.push('put');
    return { acknowledged_nodes: 1 };
  };
  const publish = async (operation, latest) => {
    const receipt = await verification.publish(postId, signed, magnet, operation, latest, signal);
    verification.accept(postId, receipt);
  };
  await publish(1, null);
  const check = verification.entries()[postId].current;
  app.network.lookup = async () => {
    calls.push('409');
    throw Object.assign(Error('Conflicting DHT records'), { conflict: true });
  };
  await verification.verify(postId, check, signal);
  assert.equal(verification.status(post), 'conflict');
  app.network.lookup = async (_request, _signal, options) => {
    calls.push(options?.exclude?.has('writer') ? 'independent' : 'fresh');
    return signed;
  };
  await publish(2, await verification.freshLookup(postId, signed, magnet, signal));
  assert.equal(verification.status(post), 'pending');
  await verification.verify(postId, verification.entries()[postId].current, signal);
  assert.equal(verification.status(post), undefined);
  assert.deepEqual(calls, ['put', '409', 'fresh', 'put', 'independent']);
  // A legacy checkpoint did not distinguish an HTTP 409 from signed
  // evidence. Only a new accepted renewal can restart that check.
  delete check.verified;
  check.conflict = true;
  assert.equal(verification.status(post), 'conflict');
  await publish(3, await verification.freshLookup(postId, signed, magnet, signal));
  assert.equal(verification.status(post), 'pending');
  await verification.verify(postId, check, signal);
  assert.equal(verification.status(post), undefined);
});

test('a late fallback cannot mark a renewed receipt as conflicting', async () => {
  const { app, post, verification } = fixture();
  const controller = new AbortController();
  const check = {
    record: record(7),
    writers: ['first', 'second'],
    republishedAt: Date.now() - 60000,
    due: 0,
  };
  app.data.publication_checks[postId] = { current: check };
  app.network.lookup = async (_request, _signal, { only }) => {
    if (!only) throw Error('Independent provider unavailable');
    controller.abort();
    throw Object.assign(Error('Gateway conflict'), { conflict: true });
  };
  await verification.verify(postId, check, controller.signal);
  assert.equal(controller.signal.aborted, true);
  assert.equal(verification.status(post), 'pending');
  assert.equal(check.due, 0);
});

test('a different record cannot confirm a retry after two attempted writes', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const { app, verification } = fixture();
  const signed = record(7);
  const sending = {
    record: signed,
    magnet: 'post-magnet',
    writers: ['one', 'two'],
    sentAt: 90_000,
  };
  app.data.publication_checks[postId] = { sending };
  const times = [];
  app.network.lookup = async () => {
    times.push(Date.now());
    return record(6);
  };
  app.network.put = async () => ({ acknowledged_nodes: 1 });
  const lookup = verification.freshLookup(postId, signed, sending.magnet);
  context.mock.timers.tick(5_000);
  const fresh = await lookup;
  assert.deepEqual(times, [105_000]);
  const receipt = await verification.publish(postId, signed, sending.magnet, 1, fresh);
  assert.equal(receipt.acknowledged_nodes, 1);
  assert.equal(receipt.observed, undefined);
});

test('verification uses the current post identity for a saved receipt', async () => {
  const { app, post, verification } = fixture();
  post.magnet = 'current';
  const check = { record: record(7), writers: ['writer'], magnet: 'stale' };
  app.data.publication_checks[postId] = { current: check };
  app.network.lookup = async (identity) => {
    assert.equal(identity.magnet, 'current');
    return record(7);
  };
  await verification.verify(postId, check, new AbortController().signal);
  assert.equal(check.verified, true);
});

test('retries at 0, 15 and 60 seconds, then verifies a new lookup after the same record is resent', async (context) => {
  let now = 100_000;
  context.mock.method(Date, 'now', () => now);
  const { app, post, verification } = fixture();
  const signed = record(7);
  const check = { record: signed, magnet: 'post-magnet', writers: ['writer'] };
  app.data.publication_checks[postId] = { sending: check };
  verification.accept(postId, { sending: check });
  assert.equal(verification.status(post), 'pending');

  const visits = [];
  let newLookups = false;
  app.network.lookup = async (_identity, _signal, options) => {
    if (options.only) {
      assert.deepEqual([...options.only], ['writer', 'reader']);
      assert.equal(now, 175_000);
      return signed;
    }
    if (newLookups) throw Error('A third bridge is unavailable');
    assert.deepEqual([...options.exclude], ['writer']);
    visits.push(now);
    return null;
  };
  app.network.put = async (secondRecord, magnet, options) => {
    assert.equal(secondRecord, signed);
    assert.equal(magnet, 'post-magnet');
    assert.deepEqual([...options.exclude], ['writer']);
    await options.beforeSend('reader');
    newLookups = true;
    return { acknowledged_nodes: 1 };
  };

  for (const tick of [100_000, 115_000, 160_000]) {
    assert.equal(check.due, tick);
    now = tick;
    await verification.verify(postId, check, new AbortController().signal);
  }
  assert.deepEqual(visits, [100_000, 115_000, 160_000]);
  assert.deepEqual(check.writers, ['writer', 'reader']);
  assert.equal(check.due, 175_000);
  now = check.due;
  await verification.verify(postId, check, new AbortController().signal);
  assert.equal(verification.status(post), undefined);
});

test('a late read of an older revision cannot confirm the current publication', async () => {
  const { app, post, verification } = fixture();
  const old = { record: record(7), writers: ['writer'] };
  app.data.publication_checks[postId] = { sending: old };
  verification.accept(postId, { sending: old });
  let resolve;
  app.network.lookup = () =>
    new Promise((resolveLookup) => {
      resolve = resolveLookup;
    });
  const check = verification.verify(postId, old, new AbortController().signal);
  const update = { record: record(8), writers: ['writer'] };
  app.data.publication_checks[postId].sending = update;
  verification.accept(postId, { sending: update });
  post.published_sequence = '8';
  resolve(old.record);
  await check;
  assert.equal(verification.status(post), 'pending');
  assert.equal(update.verified, undefined);
});

test('one manually configured gateway remains sufficient after an acknowledgement', () => {
  const { app, post, verification } = fixture();
  app.domain.settings.browser_gateways = ['https://manual.test'];
  app.network.manual = () => true;
  const check = { record: record(7), writers: ['https://manual.test'] };
  app.data.publication_checks[postId] = { sending: check };
  verification.accept(postId, {
    sending: check,
    acknowledged_nodes: 1,
    trustedByConfiguration: true,
  });
  assert.deepEqual(app.data.publication_checks, {});
  assert.equal(verification.status(post), undefined);
});

test('switching settings after an automatic acknowledgement does not confer manual trust', () => {
  const { app, post, verification } = fixture();
  const check = { record: record(7), writers: ['automatic'] };
  app.data.publication_checks[postId] = { sending: check };
  app.domain.settings.browser_gateways = ['https://manual.test'];
  app.network.manual = () => true;
  verification.accept(postId, {
    sending: check,
    acknowledged_nodes: 1,
    trustedByConfiguration: false,
  });
  assert.equal(verification.status(post), 'pending');
});

test('a late verification cannot republish after pausing or starting another operation', async () => {
  for (const change of [{ active: false }, { operation: 8 }]) {
    for (const when of ['read', 'save']) {
      const { app, post, verification } = fixture();
      const check = { record: record(7), magnet: 'post-magnet', writers: ['writer'], attempt: 2 };
      app.data.publication_checks[postId] = { current: check };
      let resume;
      const gate = new Promise((resolve) => {
        resume = resolve;
      });
      let started;
      const pending = new Promise((resolve) => {
        started = resolve;
      });
      let sent = 0;
      app.network.lookup = async () => {
        if (when === 'read') {
          started();
          await gate;
        }
        return null;
      };
      app.save = async () => {
        if (when === 'save') {
          started();
          await gate;
        }
      };
      app.network.put = async (_record, _magnet, options) => {
        await options.beforeSend('second');
        sent++;
      };
      const run = verification.verify(postId, check, new AbortController().signal);
      await pending;
      Object.assign(post, change);
      resume();
      await run;
      assert.equal(sent, 0, JSON.stringify({ when, change }));
    }
  }
});

test('a locally blocked second writer is still available after resuming', async () => {
  const { app, verification } = fixture();
  const check = { record: record(7), magnet: 'post-magnet', writers: ['one'], attempt: 2 };
  app.data.publication_checks[postId] = { current: check };
  app.network.lookup = async () => null;
  let saved,
    paused = true,
    puts = 0;
  app.save = async () => {
    saved = structuredClone(check);
  };
  app.transfers.checkCatalogs = async () => {
    assert.deepEqual(saved.writers, ['one', 'two']);
    if (paused) throw Error('Published catalog is paused');
    return () => {};
  };
  app.network.put = async (_record, _magnet, options) => {
    await options.beforeSend('two');
    options.assertCanSend();
    puts++;
    throw Error('Lost acknowledgement');
  };
  const verify = () => verification.verify(postId, check, new AbortController().signal);
  await verify();
  assert.equal(puts, 0);
  assert.deepEqual(saved.writers, ['one']);
  assert.equal(saved.republishedAt, undefined);
  paused = false;
  await verify();
  assert.equal(puts, 1);
  assert.deepEqual(saved.writers, ['one', 'two']);
  assert.ok(saved.republishedAt);
});

test('a slow check cannot consume the propagation delay before the second PUT', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const { app, verification } = fixture();
  const check = { record: record(7), magnet: 'post-magnet', writers: ['one'], attempt: 2 };
  app.data.publication_checks[postId] = { current: check };
  app.network.lookup = async () => null;
  app.transfers.checkCatalogs = async () => {
    context.mock.timers.tick(16_000);
    return () => {};
  };
  app.network.put = async (_record, _magnet, options) => {
    await options.beforeSend('two');
    options.assertCanSend();
  };
  await verification.verify(postId, check, new AbortController().signal);
  assert.equal(check.republishedAt, 116_000);
  assert.equal(check.due, 131_000);
});

test('a later terminal result preserves an unwritten higher observation', () => {
  const { app, verification } = fixture();
  const high = record(9);
  verification.remember(postId, null, { external: high, transient: true });
  verification.remember(postId, 3, { error: 'Publication stopped', transient: false });
  assert.equal(app.data.publication_checks[postId].failure.external, high);
  verification.remember(postId, null, { external: record(7), transient: true });
  assert.equal(app.data.publication_checks[postId].failure.external, high);
  const other = { ...record(9), value: [99] };
  verification.remember(postId, null, { external: other, transient: true });
  const entry = app.data.publication_checks[postId];
  assert.deepEqual(entry.fork, [high, other]);
  assert.equal(entry.failure.operation, 3);
  assert.equal(entry.failure.error, 'Publication stopped');
  assert.equal(entry.failure.transient, false);
});

test('a trusted acknowledgement leaves an independent reader conflict pending', async () => {
  const { app, verification } = fixture();
  const sending = { record: record(7), writers: ['manual'] };
  const fork = [record(9), { ...record(9), value: [99] }];
  app.data.publication_checks[postId] = { sending, fork };
  verification.accept(postId, { sending, trustedByConfiguration: true });
  assert.deepEqual(verification.entries()[postId], { fork });
});

test('a failed acknowledgement write restores the receipt alongside later observations', async () => {
  for (const trustedByConfiguration of [true, false]) {
    const { app, verification } = fixture();
    const sending = { record: record(7), writers: ['one'] };
    const receipt = { sending, acknowledged_nodes: 1, trustedByConfiguration };
    app.data.publication_checks[postId] = { sending };
    const rollback = verification.accept(postId, receipt);
    const fork = [record(9), { ...record(9), value: [99] }];
    app.closed = true;
    await verification.observeFork(postId, fork);
    rollback();
    verification.remember(postId, 3, { receipt });
    assert.equal(verification.savedReceipt(postId, 3, record(7)).sending, receipt.sending);
    assert.deepEqual(verification.entries()[postId].fork, fork);
    assert.equal(verification.entries()[postId].current, undefined);
  }
});

test('flushing an observation consumes only the prepared revision', async () => {
  const { app, verification } = fixture();
  const remember = (external) => verification.remember(postId, null, { external, transient: true });
  const first = record(8),
    next = record(9),
    other = { ...record(9), value: [99] };
  remember(first);
  app.reconcile = async () => {};
  app.transition = async ({ event }, { accept }) => {
    assert.equal(event.record, first);
    remember(next);
    accept();
  };
  await verification.flushObservation(postId);
  assert.equal(verification.entries()[postId].failure.external, next);
  app.transition = async ({ event }, { accept }) => {
    assert.equal(event.record, next);
    const rollback = accept();
    remember(other);
    rollback();
    throw Error('Interrupted observation');
  };
  await assert.rejects(verification.flushObservation(postId), /Interrupted observation/);
  assert.deepEqual(verification.entries()[postId].fork, [next, other]);
});

test('a later signed pair survives preparation and rollback of its predecessor', async () => {
  for (const duringWrite of [false, true]) {
    const { app, verification } = fixture();
    const pair = (n) => [record(n), { ...record(n), value: [99] }];
    const first = pair(8),
      next = pair(9);
    app.data.publication_checks[postId] = { fork: first };
    app.reconcile = async () => {};
    app.transition = async ({ event }, { accept }) => {
      assert.deepEqual([event.record, event.other], first);
      app.closed = true;
      if (!duringWrite) await verification.observeFork(postId, next);
      const rollback = accept();
      if (duringWrite) {
        await verification.observeFork(postId, next);
        rollback();
        throw Error('Interrupted pair');
      }
    };
    const flush = verification.flushObservation(postId);
    if (duringWrite) await assert.rejects(flush, /Interrupted pair/);
    else await flush;
    assert.deepEqual(verification.entries()[postId].fork, next);
  }
});

test('overlapping lookups release only their own send checks', async () => {
  const { app, verification } = fixture();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const pending = [first, second];
  app.network.lookup = (_request, _signal, options) => {
    const next = pending.shift();
    next.options = options;
    return next.promise;
  };
  const signed = record(7);
  const earlier = verification.lookup(postId, {});
  const later = verification.lookup(postId, {});
  const check = (sequence) => verification.assertCanSend(postId, record(sequence));
  first.options.onRecord(record(8));
  second.options.onRecord(signed);
  assert.throws(() => check(7), /Comparing signed post updates/);
  second.options.onRecord(record(9));
  assert.throws(() => check(8), /Comparing signed post updates/);
  verification.assertCanSend('unrelated', signed);
  second.resolve(record(9));
  await later;
  check(8);
  assert.throws(() => check(7), /Comparing signed post updates/);
  first.resolve(record(8));
  await earlier;
  check(7);
});

test('a provider conflict still revokes a renewal if the last reader is interrupted', async (context) => {
  const { app, verification } = fixture();
  const worker = context.mock.method(app.following, 'call');
  const active = { post: postId, record: record(7) };
  const other = { post: 'unrelated', record: record(7) };
  app.following.renewing.add(active);
  app.following.renewing.add(other);
  const last = Promise.withResolvers();
  app.network.lookup = (_identity, _signal, { onConflict }) => {
    onConflict();
    return last.promise;
  };
  const lookup = verification.lookup(postId, {});
  assert.throws(
    () => verification.assertCanSend(postId, record(8)),
    /Comparing signed post updates/,
  );
  verification.assertCanSend(other.post, other.record);
  last.reject(Error('Interrupted'));
  await assert.rejects(lookup, /Interrupted/);
  assert.equal(worker.mock.callCount(), 1);
  assert.equal(worker.mock.calls[0].arguments[0].conflict, true);
  assert.equal(app.following.renewing.size, 1);
  assert.ok(!app.following.renewing.has(active));
  assert.ok(app.following.renewing.has(other));
  verification.assertCanSend(postId, record(7));
});

test('the last send check sees an external observation from a concurrent save', async () => {
  for (const [external, allowed] of [
    [record(6), true],
    [record(7), true],
    [{ ...record(7), value: [99] }, false],
    [record(9), false],
  ]) {
    const { verification } = fixture();
    const check = verification.checkSend(postId, record(7), 3);
    verification.remember(postId, null, { external, transient: true });
    if (allowed) await check;
    else await assert.rejects(check, (error) => error.external === external);
  }
});

test('waiting for an interrupted verification remains cancelable', async () => {
  const { app, verification } = fixture();
  const previous = new AbortController();
  const lookup = Promise.withResolvers();
  previous.promise = lookup.promise;
  verification.running.set(postId, previous);
  app.network.put = () => assert.fail('unexpected PUT');
  const controller = new AbortController();
  const publishing = verification.publish(postId, record(7), 'magnet', 2, null, controller.signal);
  assert(previous.signal.aborted);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(Error('Publication canceled'));
  try {
    await assert.rejects(publishing, /Publication canceled/);
  } finally {
    lookup.resolve();
  }
});
