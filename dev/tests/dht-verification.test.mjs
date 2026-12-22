import test from 'node:test';
import assert from 'node:assert/strict';
import {PublicationVerification} from '../../browser/publication-verification.js';

const record = sequence => ({sequence: String(sequence), key: [1], salt: [], value: [sequence], signature: [sequence]});
const postId = 'post';

function fixture() {
    const post = {id: postId, published_sequence: '7', active: true};
    const app = {
        data: {publication_checks: {}},
        domain: {publishing: {posts: [post]}, settings: {browser_gateways: []}},
        network: {manual: () => false},
        async save() {},
    };
    return {app, post, verification: new PublicationVerification(app)};
}

test('a retry checks connected readers before resending the same signed record', async () => {
    const {app, verification} = fixture();
    const signed = record(7);
    const sending = {record: signed, magnet: 'post-magnet', writers: ['writer']};
    app.data.publication_checks[postId] = {sending};
    app.network.lookup = async (_identity, _signal, options) => {
        assert.deepEqual(options, {
            exclude: new Set(['writer']), one: true, waitForProvider: false,
        });
        return null;
    };
    app.network.put = async (secondRecord, magnet, options) => {
        assert.equal(secondRecord, signed);
        assert.equal(magnet, sending.magnet);
        assert.deepEqual(options.prefer, new Set(['writer']));
        return {acknowledged_nodes: 1};
    };
    const result = await verification.publish(postId, signed, sending.magnet, 1, structuredClone(signed));
    assert.equal(result.acknowledged_nodes, 1);
    assert.equal(result.sending, sending);
});

test('after two lost acknowledgements a fresh matching preflight completes the saved publication', async context => {
    context.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 100_000});
    const {app, post, verification} = fixture();
    const signed = record(7);
    const magnet = 'post-magnet';
    const sending = {record: signed, magnet, writers: ['one', 'two']};
    app.data.publication_checks[postId] = {sending}; // Legacy checkpoint without a timestamp.
    let reads = 0;
    app.network.lookup = async (identity, _signal, options) => {
        assert.deepEqual(identity, {key: '01', salt: '', magnet});
        assert.equal(options, undefined);
        ++reads;
        return structuredClone(signed);
    };
    app.network.put = () => assert.fail('must not resend an already observed publication');
    const lookup = verification.freshLookup(postId, signed, magnet);
    context.mock.timers.tick(14_999);
    await Promise.resolve();
    assert.equal(reads, 0);
    context.mock.timers.tick(1);
    const fresh = await lookup;
    const receipt = await verification.publish(postId, signed, magnet, 1, fresh);
    assert.equal(reads, 1);
    assert.equal(receipt.acknowledged_nodes, 0);
    assert.equal(receipt.observed, fresh);
    verification.accept(postId, receipt);
    assert.equal(app.data.publication_checks[postId].current.verified, true);
    assert.equal(verification.status(post), undefined);
});

test('a timed out two-provider write survives restart without a third PUT', async context => {
    context.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 100_000});
    const {app, verification} = fixture();
    const signed = record(7), magnet = 'post-magnet';
    let saved;
    app.storage = {async wasm() {}};
    app.save = async () => { saved = structuredClone(app.data); };
    app.network.put = async (record, _magnet, {beforeSend}) => {
        assert.equal(record, signed);
        await beforeSend('one');
        context.mock.timers.tick(2_000);
        await beforeSend('two');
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
        assert.equal(Date.now(), 117_000);
        return signed;
    };
    app.network.put = () => assert.fail('unexpected third PUT');
    const lookup = restarted.freshLookup(postId, sending.record, magnet);
    context.mock.timers.tick(5_000);
    const receipt = await restarted.publish(postId, sending.record, magnet, 1, await lookup);
    restarted.accept(postId, receipt);
    assert.equal(app.data.publication_checks[postId].current.verified, true);
});

test('a different record cannot confirm a retry after two attempted writes', async context => {
    context.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 100_000});
    const {app, verification} = fixture();
    const signed = record(7);
    const sending = {record: signed, magnet: 'post-magnet', writers: ['one', 'two'], sentAt: 90_000};
    app.data.publication_checks[postId] = {sending};
    const times = [];
    app.network.lookup = async () => { times.push(Date.now()); return record(6); };
    app.network.put = async () => ({acknowledged_nodes: 1});
    const lookup = verification.freshLookup(postId, signed, sending.magnet);
    context.mock.timers.tick(5_000);
    const fresh = await lookup;
    assert.deepEqual(times, [105_000]);
    const receipt = await verification.publish(postId, signed, sending.magnet, 1, fresh);
    assert.equal(receipt.acknowledged_nodes, 1);
    assert.equal(receipt.observed, undefined);
});

test('retries at 0, 15 and 60 seconds, then verifies a new lookup after the same record is resent', async context => {
    let now = 100_000;
    context.mock.method(Date, 'now', () => now);
    const {app, post, verification} = fixture();
    const signed = record(7);
    const check = {record: signed, magnet: 'post-magnet', writers: ['writer']};
    app.data.publication_checks[postId] = {sending: check};
    verification.accept(postId, {sending: check});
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
        return {acknowledged_nodes: 1};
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
    const {app, post, verification} = fixture();
    const old = {record: record(7), writers: ['writer']};
    app.data.publication_checks[postId] = {sending: old};
    verification.accept(postId, {sending: old});
    let resolve;
    app.network.lookup = () => new Promise(resolveLookup => { resolve = resolveLookup; });
    const check = verification.verify(postId, old, new AbortController().signal);
    const update = {record: record(8), writers: ['writer']};
    app.data.publication_checks[postId].sending = update;
    verification.accept(postId, {sending: update});
    post.published_sequence = '8';
    resolve(old.record);
    await check;
    assert.equal(verification.status(post), 'pending');
    assert.equal(update.verified, undefined);
});

test('one manually configured gateway remains sufficient after an acknowledgement', () => {
    const {app, post, verification} = fixture();
    app.domain.settings.browser_gateways = ['https://manual.test'];
    app.network.manual = () => true;
    const check = {record: record(7), writers: ['https://manual.test']};
    app.data.publication_checks[postId] = {sending: check};
    verification.accept(postId, {sending: check, acknowledged_nodes: 1, trustedByConfiguration: true});
    assert.deepEqual(app.data.publication_checks, {});
    assert.equal(verification.status(post), undefined);
});

test('switching settings after an automatic acknowledgement does not confer manual trust', () => {
    const {app, post, verification} = fixture();
    const check = {record: record(7), writers: ['automatic']};
    app.data.publication_checks[postId] = {sending: check};
    app.domain.settings.browser_gateways = ['https://manual.test'];
    app.network.manual = () => true;
    verification.accept(postId, {sending: check, acknowledged_nodes: 1, trustedByConfiguration: false});
    assert.equal(verification.status(post), 'pending');
});
