import { persistentContext } from './browser-profile.mjs';
import { test, expect, webkit, type Browser, type BrowserContext } from '@playwright/test';
import { browserSite, storageWorkerURL } from './browser-site.mjs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { identity, signedRecord } from './client-fixture.mjs';
import { checkSignature } from './dht-gateway-fixture.mjs';
import { png } from './image-fixtures.mjs';
import { createHash } from 'node:crypto';
import bencode from 'bencode';
const hash = '42'.repeat(20),
  pointer = signedRecord(hash, 1);
async function fixture(browser: Browser) {
  let currentPointer = pointer;
  const { base, root, localOnly, close } = await browserSite({
    respond(path: string, res: ServerResponse, req: IncomingMessage) {
      if (path === '/empty') {
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><title>Authorization fixture</title>');
        return;
      }
      if (path.startsWith('/dht/')) {
        const known = path.endsWith(identity.key) && req.method === 'GET';
        res.writeHead(known ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(known ? currentPointer : {}));
      }
    },
  });
  let context: BrowserContext | undefined;
  try {
    context =
      browser.browserType() === webkit
        ? await persistentContext('webkit', join(root, 'profile'), { headless: true })
        : await browser.newContext();
    await localOnly(context);
    const page = context.pages()[0] ?? (await context.newPage());
    return {
      base,
      context,
      page,
      setPointer(value: any) {
        currentPointer = value;
      },
      close: () => close(context),
    };
  } catch (error) {
    await close(context);
    throw error;
  }
}

test('Web checks the root identity before reusing a downloaded child catalog', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const publicPost = (salt: string) => 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + salt;
    const uri = publicPost(identity.salt),
      other = publicPost('ff');
    const info = {
      name: 'Large child',
      bep49: { 'bep46 source': uri },
      'piece length': 1048576,
      pieces: Buffer.alloc(9 * 20, 3),
      files: [{ path: ['child.bin'], length: 8 * 1048576 + 1, sha1: Buffer.alloc(20, 1) }],
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    const result = await f.page.evaluate(
      async ({ uri, other, id, bytes, records }) => {
        const { Storage } = await import('./browser/rpc.js' as string);
        const { PostReading } = await import('./browser/post-read.js' as string);
        const { publicRecord } = await import('./browser/network.js' as string);
        const storage = new Storage();
        const reading = new PostReading(
          storage,
          {
            lookup: async ({ magnet }: { magnet: string }) => publicRecord(records[magnet]),
          },
          () => {
            throw Error('Unexpected download');
          },
        );
        try {
          await storage.call({ op: 'init' });
          const load = (magnet: string, refresh = false) =>
            reading.load({ source: { kind: 'post', uri: magnet }, approved: null, refresh });
          const metainfo = Uint8Array.from(bytes);
          const cache = () =>
            reading.catalogs.set(id, {
              id,
              metainfo,
              meta: { name: 'Large child' },
              cost: 0,
              summary: () => ({ phase: 'ready', id }),
            });
          cache();
          const different = await load(other).then(
            () => '',
            (error: Error) => error.message,
          );
          const first = await load(uri, true);
          const repeat = await load(uri);
          // A second request can finish while the first is awaiting approval.
          reading.catalogs.clear();
          reading.pending.clear();
          reading.roots.clear();
          const target = await reading.lookup(uri, new AbortController().signal);
          reading.keep(uri, { ...target, uri, title: 'Large child', metainfo });
          const missing = await load(uri);
          cache();
          const resumed = await load(uri);
          const retained = reading.pending.size;
          reading.catalogs.clear();
          reading.roots.clear();
          reading.recent.clear();
          reading.keep(uri, { ...target, uri, title: 'Large child', metainfo });
          const waiting = await load(uri, true);
          cache();
          const refreshed = await load(uri, true);
          const repeatApproval = (magnet: string) =>
            reading
              .load({
                source: { kind: 'post', uri: magnet },
                approved: id,
                refresh: false,
              })
              .then(
                (s: { phase: string }) => s.phase,
                (e: Error) => e.message,
              );
          return [
            different,
            first.phase,
            repeat.phase,
            missing.phase,
            resumed.phase,
            retained,
            waiting.phase,
            refreshed.phase,
            reading.pending.size,
            await repeatApproval(uri),
            await repeatApproval(other),
          ];
        } finally {
          await reading.close();
          await storage.close();
        }
      },
      {
        uri,
        other,
        id,
        bytes: Array.from(bencode.encode({ info })),
        records: { [uri]: signedRecord(id, 2), [other]: signedRecord(id, 2, 'ff') },
      },
    );
    expect(result).toEqual([
      'Post catalog identity mismatch',
      'ready',
      'ready',
      'approval',
      'ready',
      0,
      'approval',
      'ready',
      0,
      'ready',
      expect.stringContaining('Approval expired'),
    ]);
  } finally {
    await f.close();
  }
});

test('Web automatic DHT can be saved after rejecting a manual gateway', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    const { page, base } = f,
      dialog = page.locator('#settings-dialog'),
      mode = page.locator('#browser-dht-mode'),
      field = page.locator('#browser-gateways');
    const settings = () =>
      page.evaluate(
        async () =>
          (await (window as any).feedtorrentServices.execute({ kind: 'snapshot' })).settings,
      );
    await page.goto(base);
    await expect(page.locator('#open-button')).toBeEnabled();
    await page.locator('#settings-open').click();
    await mode.selectOption('manual');
    await field.fill(base);
    await field.blur();
    await expect.poll(async () => (await settings()).browser_gateways).toEqual([base]);
    await field.fill('invalid');
    await field.blur();
    await expect(page.locator('#settings-error')).toContainText('Use HTTPS DHT gateway URLs');
    await mode.selectOption('automatic');
    await expect(field).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect
      .poll(settings)
      .toMatchObject({ browser_dht_mode: 'automatic', browser_gateways: [base] });
  } finally {
    await f.close();
  }
});

for (const order of ['before', 'after'] as const) {
  test(
    'Web keeps the initial post when a background save runs ' + order + ' a failed take',
    async ({ browser }) => {
      const f = await fixture(browser);
      try {
        await f.page.goto(f.base + '/empty');
        const result = await f.page.evaluate(async (order) => {
          const { BrowserApp } = await import('./browser/runtime.js' as string);
          const app = await new BrowserApp().start({ deferBackground: true });
          const id = app.data.initial_post;
          const gate = Promise.withResolvers<void>();
          const queued = Promise.withResolvers<void>();
          const take = { kind: 'command', command: { type: 'take_initial_post' } };
          try {
            // Hold the writer until both operations have entered the queue.
            const hold = app.queueSave(() => gate.promise);
            const save = app.queueSave.bind(app);
            const call = app.storage.call.bind(app.storage);
            let writes = 0;
            app.storage.call = async (q: any) => {
              if (q.op === 'save' && ++writes === (order === 'before' ? 2 : 1))
                throw Error('Rejected take');
              return call(q);
            };
            const before = order === 'before' && app.save();
            app.queueSave = (write: () => Promise<unknown>) => {
              const result = save(write);
              queued.resolve();
              return result;
            };
            const failed = app.execute(take).catch((error: Error) => error.message);
            await queued.promise;
            const after = order === 'after' && app.save();
            gate.resolve();
            await Promise.all([hold, before, after]);
            if ((await failed) !== 'Rejected take') throw Error('Expected the take to fail');
          } finally {
            gate.resolve();
            await app.close();
          }
          const again = await new BrowserApp().start({ deferBackground: true });
          try {
            if (again.data.storage_namespace !== app.data.storage_namespace)
              throw Error('Expected to reopen the same storage');
            return [!!id, (await again.execute(take)).id === id, (await again.execute(take)).id];
          } finally {
            await again.close();
          }
        }, order);
        expect(result).toEqual([true, true, null]);
      } finally {
        await f.close();
      }
    },
  );
}

test('Web orders notifications and explicit snapshots at the read, before replies arrive', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ id, key }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        const release = Promise.withResolvers<void>(),
          ready = Promise.withResolvers<void>();
        const events = app.events();
        try {
          const pushes: any[] = [];
          events.addEventListener('snapshot', (e: MessageEvent) => pushes.push(JSON.parse(e.data)));
          const before = await app.snapshot();
          const wasm = app.storage.wasm.bind(app.storage);
          app.storage.wasm = async (q: any) => {
            if (q.op !== 'app_snapshot') return wasm(q);
            app.storage.wasm = wasm;
            const state = await wasm(q);
            ready.resolve();
            await release.promise;
            return state;
          };
          const pending = app.emit();
          await ready.promise;
          await app.execute({
            kind: 'command',
            command: {
              type: 'set_image_preferences',
              update: { scope: 'post', id, policy: 'always' },
            },
          });
          const current = await app.execute({ kind: 'snapshot' });
          release.resolve();
          await pending;
          const installed = app.domain.image_preferences.posts[id];
          const older = pushes.find(
            (s) =>
              s.snapshot_serial > before.snapshot_serial &&
              s.snapshot_serial < current.snapshot_serial,
          );
          const sub = await app.command({
            type: 'follow_post',
            uri: 'magnet:?xs=urn:btpk:' + key,
            config: { name: 'Reader', mode: 'current_catalog', automatic_limit: 1 },
          });
          const target = { kind: 'post', post_kind: 'followed', id: sub.id };
          const { revision } = await app.command({ type: 'preview_removal', target });
          const subscribed = await app.snapshot();
          const removed = await app.command({
            type: 'delete_post',
            post_kind: 'followed',
            id: sub.id,
            revision,
          });
          const after = await app.snapshot();
          return {
            ordered:
              !!subscribed.snapshot_epoch &&
              subscribed.snapshot_epoch === removed.snapshot_epoch &&
              removed.snapshot_epoch === after.snapshot_epoch &&
              subscribed.snapshot_serial < removed.snapshot_serial &&
              removed.snapshot_serial < after.snapshot_serial,
            subscribed: [subscribed, after].map((s) => s.posts.some((p: any) => p.id === sub.id)),
            found: !!older,
            installed,
            policies: [before, older, current].map(
              (s) => s?.image_preferences.posts[id] ?? 'inherit',
            ),
          };
        } finally {
          release.resolve();
          events.close();
          await app.close();
        }
      },
      { id: hash, key: identity.key },
    );
    expect(result).toEqual({
      ordered: true,
      subscribed: [true, false],
      found: true,
      installed: 'always',
      policies: ['inherit', 'inherit', 'always'],
    });
  } finally {
    await f.close();
  }
});

test('Web commits draft cleanup only for the expected result', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      let app = await new BrowserApp().start({ deferBackground: true });
      const creation = (command: object) => app.execute({ kind: 'creation', command });
      try {
        const { id, revision } = await creation({ action: 'create_draft' });
        const cleanup = (expected_result: string) =>
          creation({ action: 'delete_draft', id, revision, expected_result });
        const unfinished = await cleanup('ab'.repeat(20)).then(() => '', String);
        const password = 'Web test draft password';
        const post = await creation({
          action: 'bind_post',
          id,
          revision,
          password,
          confirmation: password,
        });
        const wrong = await cleanup('cd'.repeat(20)).then(() => '', String);
        await app.close();
        app = await new BrowserApp().start({ deferBackground: true });
        const retained = await creation({ action: 'get_draft', id });
        await cleanup(post.id);
        const removed = await creation({ action: 'list' });
        return { unfinished, wrong, retained: retained.result === post.id, drafts: removed.drafts };
      } finally {
        await app.close();
      }
    });
    expect(result).toEqual({
      unfinished: expect.stringMatching(/Draft changed/),
      wrong: expect.stringMatching(/Draft changed/),
      retained: true,
      drafts: [],
    });
  } finally {
    await f.close();
  }
});

test('Web returns committed author revisions when the Library update fails', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    await f.context.route(storageWorkerURL, async (route) => {
      const response = await route.fetch();
      // Abort the first bind itself, then one derived Library write per revision.
      const inject = `
       const put = IDBObjectStore.prototype.put;
       let refused = false;
       const delayed = new Set();
       IDBObjectStore.prototype.put = function (state,...args) {
         const result = put.call(this,state,...args);
         const {library,organization} = JSON.parse(state.application);
         const [id] = Object.keys(library.posts);
         if (id) {
           const stamp = organization.stamps['own:' + id];
           if (!refused) {
             refused = true;
             this.transaction.abort();
           } else if (stamp && !delayed.has(stamp)) {
             delayed.add(stamp);
             this.transaction.abort();
           }
         }
         return result;
       };
     `;
      await route.fulfill({ response, body: inject + (await response.text()) });
    });
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      const create = (command: object) => app.execute({ kind: 'creation', command });
      const publish = (command: object) => app.execute({ kind: 'publishing', command });
      const saved = async () => JSON.parse((await app.storage.call({ op: 'load' })).application);
      try {
        const { id: draft, revision } = await create({ action: 'create_draft' });
        const password = 'Local draft fixture';
        const bind = () =>
          create({ action: 'bind_post', id: draft, revision, password, confirmation: password });
        const refused = await bind().then(() => '', String);
        const unbound = Object.keys((await saved()).library.posts).length;
        app.lastWarning = '';
        const { id } = await bind();
        const stamp = async () => (await saved()).organization.stamps['own:' + id] ?? null;
        const bound = await create({ action: 'get_draft', id: draft });
        const first = {
          bound: bound.result === id,
          warning: app.lastWarning,
          stamp: await stamp(),
        };
        await app.reconcile();
        const before = await stamp();
        const post = await publish({ action: 'get_post', id });
        post.draft.pages[0].title = 'First edit';
        app.lastWarning = '';
        const savedEdit = await publish({
          action: 'save_draft',
          id,
          revision: post.revision,
          draft: post.draft,
        });
        const edit = {
          accepted: savedEdit.revision === post.revision + 1,
          warning: app.lastWarning,
          unchanged: (await stamp()) === before,
        };
        await app.reconcile();
        const updated = await stamp();
        post.draft.pages[0].title = 'Next edit';
        const next = await publish({
          action: 'save_draft',
          id,
          revision: savedEdit.revision,
          draft: post.draft,
        });
        await app.reconcile();
        const final = (await saved()).library.posts[id];
        await app.close();
        const reopened = await new BrowserApp().start({ deferBackground: true });
        try {
          const restored = await reopened.execute({
            kind: 'publishing',
            command: { action: 'get_post', id },
          });
          return {
            reopened:
              restored.revision === next.revision && restored.draft.pages[0].title === final.title,
            refused,
            unbound,
            first,
            registered: !!before,
            edit,
            updated: !!updated && updated !== before,
            current: final.revision === next.revision && next.revision === savedEdit.revision + 1,
            title: final.title,
          };
        } finally {
          await reopened.close();
        }
      } finally {
        if (!app.closed) await app.close();
      }
    });
    const aborted = expect.stringContaining('Storage transaction aborted');
    expect(result).toEqual({
      reopened: true,
      refused: aborted,
      unbound: 0,
      first: { bound: true, warning: aborted, stamp: null },
      registered: true,
      edit: { accepted: true, warning: aborted, unchanged: true },
      updated: true,
      current: true,
      title: 'Next edit',
    });
  } finally {
    await f.close();
  }
});

test('Web reports the Worker failure that interrupted a save', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        const worker = app.storage.worker;
        const send = worker.postMessage.bind(worker);
        worker.postMessage = (request: any) => {
          if (request.value.op === 'save') worker.dispatchEvent(new Event('error'));
          else send(request);
        };
        return await app.execute({ kind: 'creation', command: { action: 'create_draft' } }).then(
          () => '',
          (error: Error) => error.message,
        );
      } finally {
        await app.close();
      }
    });
    expect(result).toBe('Browser storage worker failed');
  } finally {
    await f.close();
  }
});

test('Web reports committed image settings even when a later view fails', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async (id) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      const run = (policy: string) =>
        app.execute({
          kind: 'command',
          command: { type: 'set_image_preferences', update: { scope: 'post', id, policy } },
        });
      try {
        let prepares = 0,
          commits = 0,
          failed = false;
        const wasm = app.storage.wasm.bind(app.storage);
        app.storage.wasm = async (q: any) => {
          if (q.op === 'app_prepare' && q.request?.kind === 'preferences') prepares++;
          if (q.op === 'app_snapshot' && commits && !failed) {
            failed = true;
            throw Error('Could not reload view');
          }
          const reply = await wasm(q);
          if (q.op === 'app_commit') commits++;
          return reply;
        };
        const status = await run('always').then(() => 'ok', String);
        const immediate = app.domain.image_preferences.posts[id];
        const unavailable = await app.execute({ kind: 'snapshot' }).then(
          () => 'ok',
          (e: any) => e.message,
        );
        const first = await app.snapshot();
        const write = app.writeState.bind(app);
        app.writeState = async () => {
          throw Error('Could not write settings');
        };
        const rejected = await run('ask').then(
          () => 'ok',
          (e: any) => e.message,
        );
        app.writeState = write;
        const second = await app.snapshot();
        const stats = {
          status,
          immediate,
          unavailable,
          prepares,
          commits,
          failed,
          rejected,
          policies: [first, second].map((s) => s.image_preferences.posts[id]),
        };
        await app.close();
        const reopened = await new BrowserApp().start({ deferBackground: true });
        try {
          return { ...stats, stored: (await reopened.snapshot()).image_preferences.posts[id] };
        } finally {
          await reopened.close();
        }
      } finally {
        if (!app.closed) await app.close();
      }
    }, hash);
    expect(result).toEqual({
      status: 'ok',
      immediate: 'always',
      unavailable: 'Could not reload view',
      prepares: 2,
      commits: 1,
      failed: true,
      rejected: 'Could not write settings',
      policies: ['always', 'always'],
      stored: 'always',
    });
  } finally {
    await f.close();
  }
});
test('Web keeps temporary child approvals separate for each file of a catalog', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const info = {
      name: 'Large',
      bep49: {},
      'piece length': 1048576,
      pieces: Buffer.alloc(9 * 20, 3),
      files: [{ path: ['child.bin'], length: 8 * 1048576 + 1, sha1: Buffer.alloc(20, 1) }],
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    const bytes = ['first', 'second'].map((comment) =>
      Array.from(bencode.encode({ comment, info })),
    );
    const result = await f.page.evaluate(
      async ({ id, bytes }) => {
        const { Storage } = await import('./browser/rpc.js' as string);
        const { PostReading } = await import('./browser/post-read.js' as string);
        const storage = new Storage();
        const catalog = 'ab'.repeat(20);
        const seen: number[] = [];
        const reading = new PostReading(storage, null, () => {
          throw Error('Unexpected download');
        });
        try {
          await storage.call({ op: 'init' });
          reading.catalogs.set(catalog, {
            cost: 0,
            references: new Map([[id, 1]]),
            query: async (q: { id: string; index?: number }) => {
              if (q.id !== id || q.index === undefined || !bytes[q.index])
                throw Error('Wrong source');
              seen.push(q.index);
              return bytes[q.index];
            },
          });
          const load = (index: number, approved?: string) =>
            reading.load({
              source: { kind: 'entry', parent: catalog, id, index },
              approved: approved ?? null,
              refresh: false,
            });
          const first = await load(0);
          const mismatch = await load(1, id).then(
            () => '',
            (e: Error) => e.message,
          );
          const second = await load(1);
          await load(0);
          const retained = [...reading.pending.values()].map((item: any) =>
            Array.from(item.metainfo),
          );
          // The second path finishes downloading while the first approval is pending.
          reading.catalogs.set(id, { id, cost: 0, summary: () => ({ phase: 'ready' }) });
          const approved = await load(1, id);
          const again = await load(0);
          const repeatApproval = (index: number) =>
            load(index, id).then(
              (s: { phase: string }) => s.phase,
              (e: Error) => e.message,
            );
          const repeated = await repeatApproval(0);
          const invalid = await repeatApproval(2);
          const bad = await load(2).then(
            () => '',
            (e: Error) => e.message,
          );
          const cancel = new AbortController();
          const parent = reading.catalogs.get(catalog);
          parent.query = async () => {
            cancel.abort(Error('Reader canceled'));
            return bytes[0];
          };
          const canceled = await reading
            .load(
              {
                source: { kind: 'entry', parent: catalog, id, index: 0 },
                approved: null,
                refresh: false,
              },
              cancel.signal,
            )
            .then(
              (s: { phase: string }) => s.phase,
              (e: Error) => e.message,
            );
          return {
            repeated,
            invalid,
            canceled,
            first: first.phase,
            second: second.phase,
            mismatch,
            seen,
            retained,
            bad,
            approved: approved.phase,
            again: again.phase,
          };
        } finally {
          await reading.close();
          await storage.close();
        }
      },
      { id, bytes },
    );
    expect(result).toEqual({
      first: 'approval',
      second: 'approval',
      mismatch: expect.stringContaining('Approval expired'),
      seen: [0, 1, 0],
      repeated: 'ready',
      invalid: expect.stringContaining('Approval expired'),
      canceled: 'Reader canceled',
      retained: bytes,
      approved: 'ready',
      again: 'ready',
      bad: 'Wrong source',
    });
  } finally {
    await f.close();
  }
});
test('Web publication stops on a gateway conflict until the next lookup', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const attempts = await f.page.evaluate(async (known) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const { publicRecord } = await import('./browser/network.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      const { network, verification } = app;
      const record = publicRecord(known);
      const magnet = 'magnet:?xs=urn:btpk:' + known.key + '&s=' + known.salt;
      const { id } = await app.storage.wasm({ op: 'identity', key: known.key, salt: known.salt });
      network.settings = () => ({ browser_dht_mode: 'manual', browser_gateways: ['/a', '/b'] });
      // A standalone network record has no author catalogs in this fixture.
      verification.checkSend = async () => ({ catalogs: [], legacy_replay: false });
      const results = [];
      try {
        for (const conflict of ['GET', 'PUT', 'unavailable']) {
          delete verification.entries()[id];
          const sent: string[] = [];
          network.request = async (url: string, init: RequestInit) => {
            const first = url.startsWith('/a/');
            if (init.method !== 'PUT') return { status: first && conflict === 'GET' ? 409 : 404 };
            sent.push(first ? 'a' : 'b');
            if (first) return { status: conflict === 'PUT' ? 409 : 503 };
            return { ok: true, body: { target: id, acknowledged_nodes: 1 } };
          };
          try {
            const latest = await verification.freshLookup(id, record, magnet);
            await verification.publish(id, record, magnet, '1', latest);
            results.push(['accepted', sent]);
          } catch (error: any) {
            results.push([error.conflict && !error.external ? 'conflict' : String(error), sent]);
          }
        }
        return results;
      } finally {
        await app.close();
      }
    }, pointer);
    expect(attempts).toEqual([
      ['conflict', []],
      ['conflict', ['a']],
      ['accepted', ['a', 'b']],
    ]);
  } finally {
    await f.close();
  }
});

test('Web retains signed renewal observations across gateway conflicts and interrupted reads', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const seen = await f.page.evaluate(
      async (cases) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const { publicRecord } = await import('./browser/network.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        const { following, network } = app;
        const run = following.perform.bind(following),
          actions: any[] = [];
        following.perform = async (action: any) => {
          actions.push(action);
        };
        network.settings = () => ({ browser_dht_mode: 'manual', browser_gateways: ['/a', '/b'] });
        const result = [];
        try {
          for (const { prior, update, fork, scenario } of cases) {
            const { id } = await app.updateSubscription({
              op: 'follow',
              uri: 'magnet:?xs=urn:btpk:' + prior.key + '&s=' + prior.salt,
              record: scenario === 'reader fork' ? undefined : publicRecord(prior),
              config: { name: 'Reader', mode: 'current_catalog', automatic_limit: 1 },
            });
            network.request = async (url: string) =>
              url.startsWith(scenario === 'conflict first' ? '/a/' : '/b/')
                ? { status: 409 }
                : { ok: true, body: update };
            if (scenario.startsWith('higher')) {
              network.request = async (url: string) => ({
                ok: true,
                body: url.startsWith('/a/') === (scenario === 'higher A') ? update : fork,
              });
            }
            if (
              scenario === 'interrupted' ||
              scenario === 'reader fork' ||
              scenario === 'superseded fork'
            ) {
              network.httpProviders = () => [
                {
                  id: 'bridge',
                  async read(_key: any, { onRecord }: any) {
                    if (scenario === 'reader fork' || scenario === 'superseded fork') {
                      onRecord(publicRecord(prior));
                      onRecord(publicRecord(fork));
                      return publicRecord(update);
                    }
                    onRecord(publicRecord(update));
                    throw Error('Bridge disconnected');
                  },
                },
              ];
            }
            const get = actions.find(
              (a) =>
                a.post === id &&
                a.type === 'lookup' &&
                !!a.renewal === (scenario !== 'reader fork'),
            );
            if (!get) throw Error('Missing lookup for ' + scenario);
            await run(get);
            const checkpoint = JSON.parse((await app.storage.call({ op: 'load' })).checkpoint);
            result.push([
              scenario,
              checkpoint.posts[id].records.at(-1).sequence,
              actions.some((a) => a.post === id && a.type === 'renew'),
            ]);
          }
          return result;
        } finally {
          await app.close();
        }
      },
      [
        'conflict first',
        'conflict last',
        'higher A',
        'higher B',
        'interrupted',
        'reader fork',
        'superseded fork',
      ].map((scenario, i) => {
        const salt = identity.salt + '0' + i;
        return {
          scenario,
          prior: signedRecord(hash, 1, salt),
          fork: signedRecord('ba'.repeat(20), scenario.startsWith('higher') ? 9 : 1, salt),
          update: signedRecord(scenario.startsWith('higher') ? 'cc'.repeat(20) : '', 9, salt),
        };
      }),
    );
    expect(seen).toEqual([
      ['conflict first', 9, false],
      ['conflict last', 9, false],
      ['higher A', 1, false],
      ['higher B', 1, false],
      ['interrupted', 9, false],
      ['reader fork', 9, false],
      ['superseded fork', 9, false],
    ]);
  } finally {
    await f.close();
  }
});

for (const source of [
  'http',
  'reversed',
  'bridge',
  'superseded',
  'separate',
  'storage',
  'renewal',
  'preflight',
] as const) {
  test(
    'Web compares an author subscription before adopting an edition from ' + source,
    async ({ browser }) => {
      const f = await fixture(browser);
      const password = 'Author subscription';
      try {
        const post = await publishFirstEdition(f, password, true, true);
        await expect.poll(async () => (await post()).published_sequence).toBe('0');
        const result = await f.page.evaluate(
          async ({ password, source }) => {
            const { BrowserApp } = await import('./browser/runtime.js' as string);
            const first = (window as any).testApp;
            await Promise.all([...first.jobs.values()].map((job: any) => job.promise));
            await first.reconcile();
            await first.close();
            const app = await new BrowserApp().start({ deferBackground: true });
            const { id } = app.domain.publishing.posts[0];
            const archive = await app.storage.wasm({ op: 'app_backup', full: false });
            const { vault } = JSON.parse(
              await app.storage.wasm({ op: 'app_read_backup', archive }),
            );
            const sign = (hash: string, sequence: string) =>
              app.storage.wasm({
                op: 'sign',
                vault,
                password,
                sequence,
                salt: '',
                hash: hash.repeat(20),
              });
            const left = await sign('87', '9007199254740993'),
              right = await sign('89', '9007199254740993');
            const above = await sign('8a', '9007199254740994');
            const actions: any[] = [];
            const { following, network } = app;
            const perform = following.perform.bind(following);
            following.perform = async (action: any) => actions.push(action);
            app.verification.tick = () => {};
            network.settings = () => ({
              browser_dht_mode: 'manual',
              browser_gateways: ['/a', '/b'],
            });
            const provider = (id: string, v: any) => ({
              id,
              async read() {
                return v;
              },
            });
            network.httpProviders = () => [provider('empty', null)];
            network.put = async (_r: any, _m: any, options: any) => {
              await options.beforeSend?.('empty');
              return { target: id, acknowledged_nodes: 1 };
            };
            await app.reconcile();
            await following.pump();
            await following.tick();
            const findLookup = (renewal: boolean) =>
              actions.find((a) => a.post === id && a.type === 'lookup' && !!a.renewal === renewal);
            let get = findLookup(true);
            if (source !== 'renewal' && source !== 'preflight') {
              // Let startup renewal finish before requesting an ordinary lookup.
              if (get) await perform(get);
              const send = actions.find((a) => a.post === id && a.type === 'renew');
              if (send) await perform(send);
              await following.call({ op: 'refresh', id });
              await following.tick();
              get = findLookup(false);
            }
            let disputedObservations = 0;
            if (source === 'separate') {
              if (!get) throw Error('Missing initial lookup');
              network.httpProviders = () => [provider('first', left)];
              actions.length = 0;
              await perform(get);
              await app.reconcile();
              if (app.domain.publishing.posts[0].synchronization?.sequence !== left.sequence)
                throw Error('Missing synchronization target');
              await following.call({ op: 'refresh', id });
              await following.tick();
              get = findLookup(false);
              const call = following.call.bind(following);
              following.call = (request: any) => {
                if (request.op === 'lookup_observation') disputedObservations++;
                return call(request);
              };
            }
            network.httpProviders = () =>
              source === 'bridge' || source === 'superseded'
                ? [
                    {
                      id: 'p',
                      async read(_k: any, { onRecord }: any) {
                        onRecord(left);
                        onRecord(right);
                        return source === 'superseded' ? above : null;
                      },
                    },
                  ]
                : source === 'separate'
                  ? [provider('second', right)]
                  : source === 'reversed'
                    ? [provider('b', right), provider('a', left)]
                    : [provider('a', left), provider('b', right)];
            let failed = false;
            if (source === 'storage') {
              const save = app.storage.call.bind(app.storage);
              const wasm = app.storage.wasm.bind(app.storage);
              let comparing = false;
              app.storage.wasm = (request: any) => {
                if (request.op === 'app_prepare' && request.request?.event?.other) comparing = true;
                return wasm(request);
              };
              app.storage.call = (request: any) => {
                if (comparing && request.op === 'save' && !failed) {
                  failed = true;
                  throw Error('Storage unavailable');
                }
                return save(request);
              };
            }
            const local = app.verification.entries()[id].current.record;
            if (source === 'preflight') {
              const { magnet } = app.domain.publishing.posts[0];
              const rejected = await app.verification.freshLookup(id, local, magnet).then(
                () => false,
                (error: any) => error.conflict,
              );
              if (!rejected) throw Error('Expected a conflicting publication lookup');
            } else {
              if (!get) throw Error('Missing author lookup for ' + source);
              await perform(get);
            }
            let blocked = false;
            if (source === 'storage') {
              try {
                await app.verification.checkSend(id, local);
              } catch (error: any) {
                blocked = !!error.transient;
              }
            }
            await app.reconcile();
            const state = async (current: any) => {
              const owner = current.domain.publishing.posts[0];
              const job = await current.storage.wasm({ op: 'app_restore_job', id });
              return {
                update: owner.synchronization?.sequence,
                published: owner.published_sequence,
                automatic: job?.automatic ?? false,
                error: owner.error,
              };
            };
            const before = await state(app);
            await app.close();
            const reopened = await new BrowserApp().start({ deferBackground: true });
            try {
              await reopened.reconcile();
              return {
                before,
                after: await state(reopened),
                failed,
                blocked,
                disputedObservations,
              };
            } finally {
              await reopened.close();
            }
          },
          { password, source },
        );
        expect(result.disputedObservations).toBe(0);
        expect(result.failed).toBe(source === 'storage');
        expect(result.blocked).toBe(source === 'storage');
        expect(result.before.published).toBe('0');
        for (const row of source === 'storage' ? [result.after] : [result.before, result.after]) {
          expect(row.published).toBe('0');
          if (source === 'superseded') {
            expect(row.update).toBe('9007199254740994');
            expect(row.automatic).toBe(true);
          } else {
            expect(row.update).toBeUndefined();
            expect(row.automatic).toBe(false);
            expect(row.error).toContain('Conflict');
          }
        }
      } finally {
        await f.close();
      }
    },
  );
}

test('Web checks a followed record for conflict and rechecks its subscription before each renewal PUT', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const sent = await f.page.evaluate(
      async ({ known: initial, fork, newer, unsupported, separate }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const { publicRecord } = await import('./browser/network.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        const { following, network } = app;
        const perform = following.perform.bind(following);
        const work: any[] = [];
        following.perform = async (action: any) => {
          work.push(action);
        };
        const primary = location.origin,
          secondary = 'http://127.0.0.1:38791';
        const configure = (gateways: string[]) =>
          app.command({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              browser_dht_mode: 'manual',
              browser_gateways: gateways,
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          });
        await configure([primary, secondary]);
        const run = async (scenario: string) => {
          work.length = 0;
          const known = scenario === 'reconfigured' ? separate : initial;
          const uri = 'magnet:?xs=urn:btpk:' + known.key + '&s=' + known.salt;
          const { id } = await app.updateSubscription({
            op: 'follow',
            uri,
            record: publicRecord(known),
            config: { name: 'Reader', mode: 'current_catalog', automatic_limit: 1 },
          });
          const remove = async () => {
            const target = { kind: 'post', post_kind: 'followed', id };
            const { revision } = await app.command({ type: 'preview_removal', target });
            await app.command({ type: 'delete_post', post_kind: 'followed', id, revision });
          };
          const sends: string[] = [];
          network.request = async (url: string, init: RequestInit) => {
            const index = url.startsWith(primary + '/') ? 0 : 1;
            if (init.method !== 'PUT') {
              if (scenario === 'removed before GET') {
                sends.push('unexpected GET');
                return { status: 404 };
              }
              if (scenario === 'reset') {
                if (index) network.reset();
                return { status: index ? 503 : 409 };
              }
              if (scenario === 'offline') throw Error('Temporary lookup failure');
              if (scenario === 'missing') return { status: 404 };
              if (!index && scenario === 'GET conflict') return { status: 409 };
              if (index && scenario === 'conflict') return { ok: true, body: fork };
              if (index && scenario === 'newer') return { ok: true, body: newer };
              if (index && scenario === 'unsupported') return { ok: true, body: unsupported };
              if (index && scenario === 'invalid signature')
                return { ok: true, body: { ...unsupported, sequence: '10' } };
              return { ok: true, body: known };
            }
            sends.push(index + ':' + JSON.parse(String(init.body)).sequence);
            if (scenario === 'oversized acknowledgement')
              return { ok: true, body: { target: id, acknowledged_nodes: 0x100000001 } };
            if (!index && scenario === 'PUT conflict') return { status: 409 };
            if (!index && (scenario === 'fallback' || scenario === 'remove before fallback')) {
              if (scenario === 'remove before fallback') await remove();
              return { status: 503 };
            }
            return { ok: true, body: { target: id, acknowledged_nodes: 1 } };
          };
          const lookup = work.find((a) => a.post === id && a.renewal);
          if (!lookup) throw Error('Expected renewal lookup');
          if (scenario === 'removed before GET') {
            await remove();
            await perform(lookup);
            return sends;
          }
          await perform(lookup);
          const put = work.find((a) => a.post === id && a.type === 'renew');
          if (scenario === 'unsupported') {
            const saved = await app.storage.call({ op: 'load' });
            if (JSON.parse(saved.checkpoint).posts[id].records.at(-1).sequence !== 9)
              throw Error('Missing signed sequence for unsupported update');
          }
          if (['removed', 'committing'].includes(scenario) && !put)
            throw Error('Expected renewal before ' + scenario);
          if (scenario === 'committing') {
            // Start the queued send after IndexedDB commits, before the manager gets the reply.
            const call = app.storage.call.bind(app.storage),
              send = network.put;
            let pending: Promise<void> | undefined;
            network.put = async (_record: unknown, _magnet: string, options: any) => {
              await options.beforeSend?.('gateway');
              sends.push('unexpected PUT');
              return { target: id, acknowledged_nodes: 1 };
            };
            app.storage.call = async (q: any) => {
              const result = await call(q);
              if (
                !pending &&
                q.op === 'save' &&
                !JSON.parse(q.state.checkpoint).posts[id]?.followed
              )
                pending = perform(put);
              return result;
            };
            try {
              await remove();
              if (!pending) throw Error('Unsubscribe was not saved');
              await pending;
              return sends;
            } finally {
              app.storage.call = call;
              network.put = send;
            }
          }
          if (scenario === 'reconfigured') {
            if (!put) throw Error('Expected renewal before reconfiguration');
            await configure([secondary]);
            await perform(put);
            if (sends.length) throw Error('Sent a renewal without checking the new network');
            work.length = 0;
            await following.tick();
            const fresh = work.find((a) => a.post === id && a.renewal);
            if (!fresh) throw Error('Missing new renewal lookup');
            await perform(fresh);
            const next = work.find((a) => a.post === id && a.type === 'renew');
            if (!next) throw Error('Missing renewal after fresh lookup');
            await perform(next);
            await remove();
            return sends;
          }
          if (scenario === 'removed') await remove();
          if (put) await perform(put);
          if (scenario === 'oversized acknowledgement') {
            const post = (await following.call({ op: 'state' })).posts.find(
              (p: any) => p.id === id,
            );
            if (!post?.error.includes('Invalid DHT acknowledgement'))
              throw Error('Out-of-range acknowledgement accepted');
          }
          if (scenario !== 'removed' && scenario !== 'remove before fallback') await remove();
          return sends;
        };
        try {
          return {
            conflict: await run('conflict'),
            getConflict: await run('GET conflict'),
            putConflict: await run('PUT conflict'),
            oversized: await run('oversized acknowledgement'),
            offline: await run('offline'),
            missing: await run('missing'),
            removed: await run('removed'),
            fallback: await run('fallback'),
            canceled: await run('remove before fallback'),
            interrupted: await run('reset'),
            beforeRead: await run('removed before GET'),
            committing: await run('committing'),
            invalid: await run('invalid signature'),
            newer: await run('newer'),
            unsupported: await run('unsupported'),
            reconfigured: await run('reconfigured'),
          };
        } finally {
          await app.close();
        }
      },
      {
        separate: signedRecord(hash, 1, identity.salt + '01'),
        known: pointer,
        fork: signedRecord('43'.repeat(20), 1),
        newer: signedRecord('43'.repeat(20), 2),
        unsupported: signedRecord('', 9),
      },
    );
    expect(sent).toEqual({
      conflict: [],
      getConflict: [],
      putConflict: ['0:1'],
      oversized: ['0:1', '1:1'],
      offline: ['0:1'],
      missing: ['0:1'],
      removed: [],
      fallback: ['0:1', '1:1'],
      canceled: ['0:1'],
      interrupted: [],
      beforeRead: [],
      committing: [],
      invalid: ['0:1'],
      newer: ['0:2'],
      unsupported: [],
      reconfigured: ['1:1'],
    });
  } finally {
    await f.close();
  }
});

test('Web Open, pending approval, Download once and Follow reuse verified metadata', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const info = {
      name: 'Large catalog',
      files: [{ path: ['model.bin'], length: 9 * 1048576, sha1: Buffer.alloc(20, 1) }],
      'piece length': 1048576,
      pieces: Buffer.alloc(9 * 20, 2),
      bep49: {},
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    f.setPointer(signedRecord(id, 1));
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ base, identity, bytes, id, newer, conflict, extended }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const { default: WebTorrent, Buffer } = await import('./browser/webtorrent.js' as string);
        const { publicRecord } = await import('./browser/network.js' as string);
        const app = new BrowserApp(),
          add = WebTorrent.prototype.add;
        const sources: string[] = [],
          phases: string[] = [];
        try {
          await app.start({ deferBackground: true });
          await app.command({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              browser_dht_mode: 'manual',
              browser_gateways: [base],
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          });
          let lookups = 0;
          const lookup = app.network.lookup.bind(app.network);
          app.network.lookup = (...args: any[]) => {
            if (args[0].key !== identity.key) return null;
            lookups++;
            return lookup(...args);
          };
          WebTorrent.prototype.add = function (input: any, ...args: any[]) {
            sources.push(typeof input === 'string' ? 'magnet' : 'metainfo');
            return add.call(this, typeof input === 'string' ? Buffer.from(bytes) : input, ...args);
          };
          const source = {
            kind: 'post',
            uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
          };
          const request = { source, refresh: false, approved: null };
          const title = await app.previews.resolve(source.uri);
          const approval = await app.reading.load(request);
          const reopened = await app.reading.load(request);
          const beforeRefresh = { lookups, sources: [...sources] };
          const original = app.reading.record(source.uri);
          let next = publicRecord(newer);
          app.network.lookup = async ({ key }: any) => (key === identity.key ? next : null);
          const updated = await app.reading.load({ ...request, refresh: true });
          next = publicRecord(extended);
          const extensionError = await app.reading
            .load({ ...request, refresh: true })
            .catch(String);
          const kept = app.reading.record(source.uri).value;
          let lateError = '';
          try {
            app.reading.checkedRoot(id, { uri: source.uri, sequence: next.sequence, record: next });
          } catch (error) {
            lateError = String(error);
          }
          next = publicRecord(conflict);
          const conflictError = await app.reading.load({ ...request, refresh: true }).catch(String);
          next = original;
          const unchanged = await app.reading.load({ ...request, refresh: true });
          const sequence = app.reading.record(source.uri).sequence;
          const wrong = await app.reading
            .load({ ...request, approved: '0'.repeat(40) })
            .catch(String);
          const controller = new AbortController();
          const stopped = await app.reading
            .load({ ...request, approved: id }, controller.signal, (p: any) => {
              phases.push(p.phase);
              if (p.phase === 'downloading') controller.abort(Error('Download started'));
            })
            .catch(String);
          next = publicRecord(newer);
          const command = {
            type: 'follow_post',
            uri: source.uri,
            config: { name: 'Large', mode: 'current_catalog', automatic_limit: 8 * 1048576 },
          };
          await app.command(command);
          const deadline = performance.now() + 8000;
          let transfer;
          while (performance.now() < deadline) {
            transfer = (await app.snapshot()).transfers.find((t: any) => t.id === id);
            if (transfer?.state === 'Awaiting approval' || transfer?.error) break;
            await new Promise((resolve) => setTimeout(resolve, 30));
          }
          const enabled = app.data.transfers[id]?.payload_enabled;
          await app.command({ type: 'pause', id });
          const paused = (await app.snapshot()).transfers.find((t: any) => t.id === id);
          const resume = await app
            .execute({ kind: 'command', command: { type: 'resume', id } })
            .then(() => '', String);
          const held = (await app.snapshot()).transfers.find((t: any) => t.id === id);
          return {
            resume,
            held,
            paused,
            approval,
            title,
            reopened,
            beforeRefresh,
            updated,
            extensionError,
            lateError,
            kept,
            conflictError,
            unchanged,
            sequence,
            wrong,
            stopped,
            phases,
            lookups,
            sources,
            transfer,
            enabled,
          };
        } finally {
          WebTorrent.prototype.add = add;
          await app.close();
        }
      },
      {
        base: f.base,
        identity,
        bytes: Array.from(bencode.encode({ info })),
        id,
        newer: signedRecord(id, 2),
        extended: signedRecord(id, 2, identity.salt, { x: 1 }),
        conflict: signedRecord('f'.repeat(40), 2),
      },
    );
    expect(result.title).toEqual({ title: 'Large catalog' });
    expect(result.reopened).toEqual(result.approval);
    expect(result.beforeRefresh).toEqual({ lookups: 1, sources: ['magnet'] });
    expect(result.updated).toEqual(result.approval);
    expect(result.extensionError).toEqual(expect.stringContaining('Conflicting'));
    expect(result.lateError).toContain('Conflicting');
    expect(Buffer.from(result.kept).toString('hex')).toBe(signedRecord(id, 2).value);
    expect(result.conflictError).toContain('Conflicting');
    expect(result.unchanged).toEqual(result.approval);
    expect(result.sequence).toBe('2');
    expect(result.approval).toMatchObject({ phase: 'approval', id, total: 9 * 1048576 });
    expect(result.wrong).toContain('Approval expired');
    expect(result.stopped).toContain('Download started');
    expect(result.phases).toEqual(['downloading']);
    expect(result.lookups).toBe(1);
    expect(result.transfer).toMatchObject({
      name: 'Large catalog',
      held: true,
      verified: 0,
      state: 'Awaiting approval',
      error: '',
    });
    expect(result.enabled).toBe(false);
    expect(result.paused).toMatchObject({ active: false, held: true });
    expect(result.paused.can_resume).toBeFalsy();
    expect(result.resume).toContain('Download once');
    expect(result.held).toMatchObject({ active: false, held: true });
    expect(result.sources).toEqual(['magnet', 'metainfo', 'metainfo']);
    await f.page.goto(f.base + '/#/library/' + id);
    const toggle = f.page.locator('#torrent-toggle');
    const status = f.page.locator('#library-reader .content-totals [role=status]');
    const once = f.page.locator('#torrent-approve');
    await expect(status).toHaveText('Paused');
    await expect(toggle).toBeDisabled();
    const snapshot = () =>
      f.page.evaluate(async (id) => {
        const s = await window.feedtorrentServices!.execute<any>({ kind: 'snapshot' });
        const { active, held } = s.transfers.find((t: any) => t.id === id);
        return {
          active,
          held,
          limit: s.posts.find((p: any) => p.local_name === 'Large')?.automatic_limit,
        };
      }, id);
    await expect(once).toBeVisible();
    await once.click();
    await expect.poll(snapshot).toMatchObject({ active: true, held: false, limit: 8 * 1048576 });
    await expect(once).toBeHidden();
  } finally {
    await f.close();
  }
});

test('Web Markdown preview stays available when saving is unavailable', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        app.writeState = async () => {
          throw Error('Storage write refused');
        };
        const preview = (body: string) =>
          app.execute({ kind: 'publishing', command: { action: 'preview', body } });
        const invalid = await preview('x'.repeat(1024 * 1024 + 1)).catch((e: Error) => e.message);
        const { body } = await preview('Still readable');
        return { invalid, body };
      } finally {
        await app.close();
      }
    });
    expect(result.invalid).toContain('Markdown exceeds 1 MiB');
    expect(JSON.stringify(result.body)).toContain('Still readable');
  } finally {
    await f.close();
  }
});

test('Web recovery gives late posts a turn when retries are already due', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const batches = await f.page.evaluate(async () => {
      const { Restorations } = await import('./browser/restoration.js' as string);
      const posts = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({
        id,
        restoration: { retry_at: id === 'c' ? Number.MAX_SAFE_INTEGER : 0 },
      }));
      const queue = new Restorations({ domain: { publishing: { posts } }, changed() {} });
      // Simulate slow lookups. The previous pair is due again before a slot opens.
      queue.perform = async () => {};
      const batches = [];
      for (let i = 0; i < 3; i++) {
        queue.pump();
        batches.push([...queue.running.keys()]);
        await Promise.all(queue.running.values());
      }
      return batches;
    });
    expect(batches).toEqual([
      ['a', 'b'],
      ['d', 'e'],
      ['f', 'a'],
    ]);
  } finally {
    await f.close();
  }
});

test('Web automatic updates waiting after reload leave slots for ready catalogs', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { Restorations } = await import('./browser/restoration.js' as string);
      const posts = ['a', 'b', 'c'].map((id, i) => ({
        id,
        restoration: { operation: i + 1, retry_at: 0 },
      }));
      const records: Record<string, any> = {},
        live = new Map<string, any>(),
        reserved: string[] = [],
        finished: string[] = [];
      const available = (id: string, enabled: boolean) => {
        records[id] = {
          id,
          active: true,
          payload_enabled: enabled,
          meta: { catalog: true },
          metainfo: new Uint8Array([9]),
        };
        live.set(id, { ready: true, done: true });
      };
      available('a', false);
      available('c', true);
      const queue = new Restorations({
        domain: { publishing: { posts } },
        async discardSources(files: string[]) {
          if (files.length) throw Error('Unexpected discarded file');
        },
        transfers: { records, live, opening: new Set() },
        changed() {},
        warning(e: Error) {
          throw e;
        },
        storage: { call: async () => ({ files: [], created: [] }) },
        reserveSource: async ({ id }: { id: string }) => reserved.push(id),
        reconcile: async () => {},
      });
      queue.job = async (id: string) => {
        const { operation } = posts.find((p) => p.id === id)!.restoration;
        return {
          id,
          operation,
          synchronization: true,
          automatic: true,
          error: 'Download update to continue',
          next: { hash: operation === 4 ? 'replacement' : id },
        };
      };
      queue.change = async ({ id }: { id: string }, action: string, extra?: { error: string }) => {
        if (action !== 'catalog') throw Error('Unexpected write: ' + action + ': ' + extra?.error);
        finished.push(id);
        posts.splice(
          posts.findIndex((p) => p.id === id),
          1,
        );
        return { complete: true };
      };
      const tick = async () => {
        queue.pump();
        await Promise.all(queue.running.values());
      };
      await tick();
      await tick();
      const first = finished.slice();
      available('a', true);
      posts.find((p) => p.id === 'b')!.restoration.operation = 4;
      available('replacement', true);
      await tick();
      return { first, finished: finished.sort(), reserved: reserved.sort() };
    });
    expect(result).toEqual({
      first: ['c'],
      finished: ['a', 'b', 'c'],
      reserved: ['a', 'c', 'replacement'],
    });
  } finally {
    await f.close();
  }
});

test('Web recovery keeps the backup available on gateway reports but forwards signed updates', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ unsupported, other, lower, otherLower }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        const { network, restorations } = app;
        const magnet = 'magnet:?xs=urn:btpk:' + unsupported.key + '&s=' + unsupported.salt;
        network.settings = () => ({ browser_dht_mode: 'manual', browser_gateways: ['/a', '/b'] });
        const actions: (string | null)[] = [];
        app.verification.observeFork = async (id: string, pair: any[]) => {
          if (
            id !== 'restoring' ||
            pair.length !== 2 ||
            pair[0].sequence !== pair[1].sequence ||
            String(pair[0].value) === String(pair[1].value)
          )
            throw Error('Wrong recovery evidence');
          actions.push('saved fork');
        };
        app.verification.preserve = async () => {};
        app.verification.flushObservation = async () => {};
        restorations.job = async () => ({ operation: undefined });
        restorations.change = async (_job: any, _action: string, { record }: any) =>
          actions.push(record?.sequence ?? null);
        try {
          for (const second of [null, unsupported, other]) {
            network.request = async (url: string) => {
              if (url.startsWith('/a/'))
                return second === other ? { ok: true, body: unsupported } : { status: 409 };
              return second ? { ok: true, body: second } : { status: 404 };
            };
            try {
              await restorations.begin({ id: 'restoring', magnet });
            } catch (error: any) {
              if (!error.conflict) throw error;
              actions.push('conflict');
            }
          }
          const { publicRecord } = await import('./browser/network.js' as string);
          // A bridge can disconnect after a signed frame. An empty reply
          // from a second provider must not erase the observation.
          for (const [frame, empty] of [
            [other, false],
            [unsupported, true],
            [{ ...other, signature: '00'.repeat(64) }, false],
          ] as const) {
            network.httpProviders = () => [
              {
                id: 'bridge',
                async read(_: unknown, { onRecord }: any) {
                  onRecord?.(publicRecord(frame));
                  throw Error('Bridge disconnected');
                },
              },
              ...(empty ? [{ id: 'empty', read: async () => null }] : []),
            ];
            await restorations.begin({ magnet });
          }
          // A higher signed value may have no usable catalog. Both
          // halves of a lower fork still matter to a pending download.
          network.httpProviders = () => [
            {
              id: 'bridge',
              async read(_: unknown, { onRecord }: any) {
                onRecord(publicRecord(lower));
                onRecord(publicRecord(otherLower));
                return publicRecord(unsupported);
              },
            },
          ];
          try {
            await restorations.begin({ id: 'restoring', magnet });
          } catch (error: any) {
            if (!error.conflict) throw error;
          }
          return actions;
        } finally {
          await app.close();
        }
      },
      {
        unsupported: signedRecord('00', '9007199254740993'),
        lower: signedRecord(hash, '9'),
        otherLower: signedRecord('85'.repeat(20), '9'),
        other: signedRecord(hash, '9007199254740993'),
      },
    );
    expect(result).toEqual([
      null,
      '9007199254740993',
      'saved fork',
      'conflict',
      '9007199254740993',
      '9007199254740993',
      null,
      'saved fork',
      '9007199254740993',
    ]);
  } finally {
    await f.close();
  }
});

test('Web recovery lets other posts progress while peers or metadata are missing', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { Restorations } = await import('./browser/restoration.js' as string);
      const posts = ['a', 'b', 'c', 'd'].map((id, i) => ({
        id,
        restoration: { operation: i + 1 },
      }));
      const records: Record<string, any> = {},
        opening = new Set<string>(),
        live = new Map<string, any>();
      const started: string[] = [],
        finished: string[] = [],
        errors: string[] = [],
        enabled: string[] = [];
      const transfers = {
        records,
        opening,
        live,
        add: async (_: string, { owner }: { owner: string }) => {
          const id = owner.split(':')[1];
          opening.add(id);
          return (records[id] = { id, active: true, metainfo: new Uint8Array([1]) });
        },
        enablePayload: async (record: any) => {
          enabled.push(record.id);
          record.payload_enabled = true;
        },
      };
      const queue = new Restorations({
        domain: { publishing: { posts } },
        async discardSources(files: string[]) {
          if (files.length) throw Error('Unexpected discarded file');
        },
        transfers,
        changed() {},
        warning(e: Error) {
          throw e;
        },
        network: { lookup: async () => null },
        verification: { flushObservation: async () => {} },
        storage: { call: async () => ({ files: [], created: [] }) },
        reconcile: async () => {},
      });
      queue.job = async (id: string) => ({
        id,
        operation: posts.find((p) => p.id === id)!.restoration.operation,
        magnet: 'magnet:?xs=urn:btpk:test',
        next: { hash: id },
      });
      queue.change = async ({ id }: { id: string }, action: string, extra?: { error: string }) => {
        if (action === 'begin') started.push(id);
        else if (action === 'catalog' || action === 'error') {
          if (action === 'catalog') finished.push(id);
          else errors.push(id + ': ' + extra?.error);
          posts.splice(
            posts.findIndex((p) => p.id === id),
            1,
          );
        } else throw Error(action);
        return { complete: action === 'catalog' };
      };
      const tick = async () => {
        queue.pump();
        await Promise.all(queue.running.values());
      };
      const ready = (id: string, done: boolean) => {
        opening.delete(id);
        records[id].meta = { catalog: true };
        live.set(id, { ready: true, done });
      };
      await tick();
      const first = started.slice();
      ready('a', false);
      await tick();
      await tick();
      ready('c', true);
      // A file already downloading for a different owner is not a catalog.
      ready('d', false);
      records.d.meta.catalog = false;
      records.d.payload_enabled = true;
      await tick();
      const whileWaiting = finished.slice();
      posts.splice(
        posts.findIndex((p) => p.id === 'b'),
        1,
      );
      live.get('a').done = true;
      await tick();
      return {
        first,
        started,
        enabled,
        whileWaiting,
        finished,
        errors,
        pending: queue.waiting.size,
      };
    });
    expect(result).toEqual({
      first: ['a', 'b'],
      started: ['a', 'b', 'c', 'd'],
      errors: ['d: Invalid post catalog'],
      enabled: ['a', 'c'],
      whileWaiting: ['c'],
      finished: ['c', 'a'],
      pending: 0,
    });
  } finally {
    await f.close();
  }
});

test('Web exposes a torrent download when metadata arrives on the open Library page', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const { page, base } = f;
    const info = {
      name: 'Delayed.txt',
      length: 4,
      'piece length': 16384,
      pieces: createHash('sha1').update('data').digest(),
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex'),
      data = Array.from(bencode.encode({ info }));
    await page.goto(base);
    await page.waitForFunction(() => !!(window as any).feedtorrentServices);
    const command = (command: unknown) =>
      page.evaluate(
        (command) => (window as any).feedtorrentServices.execute({ kind: 'command', command }),
        command,
      );
    await command({ type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + id });
    const route = base + '/#/library/' + id;
    await page.goto(route);
    const link = page.locator('#creation-download');
    await expect(page.locator('#creation-copy-magnet')).toBeVisible();
    await expect(link).not.toHaveAttribute('href', /.+/);
    // Supply matching metadata locally, without requiring a reachable peer.
    await command({ type: 'pause', id });
    await command({ type: 'add_torrent', data });
    await expect(link).toHaveAttribute('href', /^blob:/);
    await expect(page).toHaveURL(route);
    await expect(page.locator('#creation-error')).toBeEmpty();
    const download = page.waitForEvent('download');
    await link.click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('torrent.torrent');
    expect(await readFile(await file.path())).toEqual(Buffer.from(data));
    await page.goto(base + '/#/library');
    await expect(link).not.toHaveAttribute('href', /.+/);
  } finally {
    await f.close();
  }
});

test('Web can pause and resume an explicit magnet before metadata arrives', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    const { page, base } = f;
    await page.routeWebSocket(/.*/, (socket) => socket.close());
    await page.goto(base);
    await page.waitForFunction(() => !!window.feedtorrentServices);
    await page.evaluate(async (id) => {
      const services = window.feedtorrentServices!;
      const { settings } = await services.execute<any>({ kind: 'snapshot' });
      await services.execute({
        kind: 'command',
        command: {
          type: 'configure',
          settings: { ...settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        },
      });
      await services.execute({
        kind: 'command',
        command: { type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + id },
      });
    }, hash);
    await page.goto(base + '/#/library/' + hash);
    const toggle = page.locator('#torrent-toggle'),
      status = page.locator('#library-reader .content-totals [role=status]');
    const paused = async () => {
      await expect(status).toHaveText('Paused');
      await expect(toggle).toHaveAttribute('aria-label', 'Resume');
      await expect(toggle).toBeEnabled();
      await expect(page.locator('#torrent-approve')).toBeHidden();
      await expect(page.locator('#torrent-error')).toBeHidden();
    };
    await expect(status).toHaveText('Waiting for metadata');
    await toggle.click();
    await paused();
    await page.reload();
    await paused();
    await toggle.click();
    await expect(status).toHaveText('Waiting for metadata');
    await expect(toggle).toHaveAttribute('aria-label', 'Pause');
    await expect(toggle).toBeEnabled();
    await toggle.click();
    await paused();
  } finally {
    await f.close();
  }
});

function transferSample() {
  const info = {
    name: 'Delayed.txt',
    length: 4,
    'piece length': 16384,
    pieces: createHash('sha1').update('data').digest(),
  };
  return Array.from(bencode.encode({ info }));
}

test('Web resume starts a new transfer before an old metadata check returns', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async (data) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      const { transfers, storage } = app;
      const checking = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      try {
        const run = (command: object) => app.execute({ kind: 'command', command });
        await run({
          type: 'configure',
          settings: {
            ...app.domain.settings,
            webtorrent_trackers: [],
            webtorrent_stun_server: '',
          },
        });
        const wasm = storage.wasm.bind(storage);
        let held = false;
        storage.wasm = async (request: any) => {
          const value = await wasm(request);
          if (!held && request.op === 'inspect_torrent' && transfers.live.has(value.id)) {
            held = true;
            checking.resolve();
            await release.promise;
          }
          return value;
        };
        const { id } = await run({ type: 'add_torrent', data });
        await checking.promise;
        const record = transfers.record(id),
          first = transfers.open(record).catch(() => null);
        await run({ type: 'pause', id });
        const paused = transfers.view(record);
        if (transfers.opening.has(id)) throw Error('Paused transfer still blocks restoration');
        await run({ type: 'resume', id });
        release.resolve();
        await first;
        return { paused, current: transfers.view(record), live: transfers.live.has(id) };
      } finally {
        release.resolve();
        await app.close();
      }
    }, transferSample());
    expect(result.paused).toMatchObject({ active: false, state: 'Paused', error: '' });
    expect(result.current).toMatchObject({
      active: true,
      held: false,
      state: 'Downloading',
      error: '',
    });
    expect(result.live).toBe(true);
  } finally {
    await f.close();
  }
});

test('Web pairs Resume with the verification result of the same notification', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async ({ id, metainfo }) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      const { transfers, storage } = app;
      const finish = Promise.withResolvers<void>(),
        reading = Promise.withResolvers<void>(),
        reply = Promise.withResolvers<void>(),
        delayed = Promise.withResolvers<any>();
      try {
        const run = (command: object) => app.execute({ kind: 'command', command });
        await run({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        const record = await transfers.add(new Uint8Array(metainfo), { permission: 'policy' });
        await transfers.open(record);
        const view = (s: any) => s.transfers.find((t: any) => t.id === id);
        const checking = (s: any) => view(s)?.state === 'Checking' && !view(s).active;
        app.events().addEventListener('snapshot', (e: MessageEvent) => {
          const snapshot = JSON.parse(e.data);
          if (checking(snapshot)) delayed.resolve(snapshot);
        });
        const call = storage.call.bind(storage),
          wasm = storage.wasm.bind(storage);
        storage.call = async (req: any) => {
          if (req.op !== 'cached') return call(req);
          await finish.promise;
          throw Error('Paused verification interrupted');
        };
        // The periodic notification captures Checking while pause awaits the cache.
        // Only its reply to the UI is delayed, not the next read.
        storage.wasm = async (q: any) => {
          if (q.op !== 'app_snapshot' || !checking(q)) return wasm(q);
          storage.wasm = wasm;
          const value = await wasm(q);
          reading.resolve();
          await reply.promise;
          return value;
        };
        const pause = run({ type: 'pause', id }).then(() => '', String);
        await reading.promise;
        const before = transfers.canResume(id);
        finish.resolve();
        const failure = await pause;
        const latest = await app.execute({ kind: 'snapshot' });
        reply.resolve();
        const initial = await delayed.promise;
        const detail = (s: any) => {
          const t = view(s);
          return [t.state, t.error, !!t.can_resume, t.held, t.active];
        };
        return {
          failure,
          before,
          after: transfers.canResume(id),
          initial: detail(initial),
          latest: detail(latest),
          older: initial.snapshot_serial < latest.snapshot_serial,
        };
      } finally {
        finish.resolve();
        reply.resolve();
        await app.close();
      }
    }, textCatalog());
    expect(result).toEqual({
      failure: 'Error: Paused verification interrupted',
      before: false,
      after: true,
      initial: ['Checking', '', false, true, false],
      latest: ['Error', 'Paused verification interrupted', true, true, false],
      older: true,
    });
  } finally {
    await f.close();
  }
});

test('Web commits a running transfer approval before using it', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async (data) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        const run = (command: object) => app.execute({ kind: 'command', command });
        const { transfers, storage, following } = app;
        const { id } = await run({ type: 'add_torrent', data });
        await transfers.open(transfers.record(id));
        // A manual download can already be running when the post requests approval.
        const call = storage.call.bind(storage);
        const approved = (checkpoint: string) => JSON.parse(checkpoint).approvals.includes(id);
        const state = async () => [
          approved(await following.call({ op: 'checkpoint' })),
          approved((await call({ op: 'load' })).checkpoint),
        ];
        const initial = await state();
        storage.call = async (request: any) => {
          if (request.op === 'save') throw Error('Cannot save approval');
          return call(request);
        };
        const error = await run({ type: 'approve_transfer', id }).catch(String);
        storage.call = call;
        await following.flush();
        const rejected = await state();
        await run({ type: 'approve_transfer', id });
        return { initial, error, rejected, retried: await state() };
      } finally {
        await app.close();
      }
    }, transferSample());
    expect(result).toEqual({
      initial: [false, false],
      error: 'Error: Cannot save approval',
      rejected: [false, false],
      retried: [true, true],
    });
  } finally {
    await f.close();
  }
});

test('Web keeps successful transfer commands when a later library refresh fails', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async (id) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        const run = (command: object) => app.execute({ kind: 'command', command });
        await run({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        await run({ type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + id });
        const call = app.storage.call.bind(app.storage);
        const wasm = app.storage.wasm.bind(app.storage);
        const writes: boolean[] = [];
        app.storage.call = (request: any) => {
          if (request.op === 'save') writes.push(request.state.transfers[id].active);
          return call(request);
        };
        app.storage.wasm = async (request: any) => {
          if (request.op === 'app_reconcile') throw Error('Library refresh failed');
          return wasm(request);
        };
        const paused = await run({ type: 'pause', id }).catch(String);
        const resumed = await run({ type: 'resume', id }).catch(String);
        return { paused, resumed, writes, warning: app.lastWarning };
      } finally {
        await app.close();
      }
    }, hash);
    expect(result).toEqual({
      paused: { ok: true },
      resumed: { ok: true },
      writes: [false, true],
      warning: 'Library refresh failed',
    });
  } finally {
    await f.close();
  }
});

test('Web saves late metadata before a paused file scan even with a concurrent flush', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const sample = textCatalog();
    const saved = await f.page.evaluate(async ({ id, metainfo }) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      let app = await new BrowserApp().start({ deferBackground: true });
      try {
        const run = (command: object) => app.execute({ kind: 'command', command });
        await run({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        await run({ type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + id });
        const call = app.storage.call.bind(app.storage);
        let flushed: Promise<boolean> | undefined;
        let commits = 0,
          beforeCheck = 0;
        app.storage.call = async (request: any) => {
          const pending = call(request);
          if (request.op === 'cached') {
            beforeCheck = commits;
            void app.close();
          }
          const result = await pending;
          if (request.op === 'save' && ++commits === 1) {
            // The first save was dispatched before the opening verified this catalog.
            flushed = app.following.flush().then(
              () => true,
              () => false,
            );
            Object.assign(app.data.transfers[id], {
              kind: 'catalog',
              metainfo: new Uint8Array(metainfo),
            });
          }
          return result;
        };
        await run({ type: 'pause', id });
        if (!app.closed || !(await flushed))
          throw Error('Expected a flush before closing during verification');
        await app.close();
        app = await new BrowserApp().start({ deferBackground: true });
        const record = app.data.transfers[id];
        return {
          beforeCheck,
          active: record.active,
          paused: record.user_paused,
          kind: record.kind,
          bytes: Array.from(record.metainfo || []),
        };
      } finally {
        await app.close();
      }
    }, sample);
    expect(saved).toEqual({
      beforeCheck: 2,
      active: false,
      paused: true,
      kind: 'catalog',
      bytes: sample.metainfo,
    });
  } finally {
    await f.close();
  }
});

test('Web keeps transfers consistent when pause and resume fail to save', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async (data) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        const run = (command: object) => app.execute({ kind: 'command', command });
        await run({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        const { transfers, storage } = app;
        const { id } = await run({ type: 'add_torrent', data });
        const record = transfers.record(id),
          torrent = await transfers.open(record);
        const call = storage.call.bind(storage);
        const fail = async (type: 'pause' | 'resume') => {
          storage.call = async (request: any) => {
            if (
              request.op === 'save' &&
              request.state.transfers[id]?.active === (type === 'resume')
            ) {
              storage.call = call;
              throw Error('Quota on ' + type);
            }
            return call(request);
          };
          const error = await run({ type, id }).catch(String);
          const { active, state } = transfers.view(record);
          return { error, active, state, live: transfers.live.has(id) };
        };
        const pause = await fail('pause');
        await run({ type: 'pause', id });
        const saved = await call({ op: 'load' });
        const resume = await fail('resume');
        const checkpoint = JSON.parse(await app.following.call({ op: 'checkpoint' }));
        await run({ type: 'resume', id });
        const retried = transfers.live.has(id);
        storage.call = async (request: any) => {
          if (request.op === 'wasm' && request.value.op === 'checkpoint')
            throw Error('Post checkpoint exceeds 32 MiB');
          return call(request);
        };
        const blocked = [
          await run({ type: 'pause', id }).catch(String),
          await app.save().catch(String),
          await app.core({ kind: 'pin', id }).catch(String),
        ];
        const during = await call({ op: 'load' });
        storage.call = call;
        await app.save();
        const after = await call({ op: 'load' });
        const flags = (state: any) => [
          state.transfers[id].active,
          JSON.parse(state.checkpoint).suppressed.includes(id),
        ];
        return {
          blocked,
          during: flags(during),
          after: flags(after),
          pause,
          resume,
          suppressed: checkpoint.suppressed.includes(id),
          approved: checkpoint.approvals.includes(id),
          stopped: torrent.destroyed,
          saved: saved.transfers[id].active,
          retried,
        };
      } finally {
        await app.close();
      }
    }, transferSample());
    for (const type of ['pause', 'resume'] as const) {
      expect(result[type]).toEqual({
        error: 'Error: Quota on ' + type,
        active: false,
        state: 'Paused',
        live: false,
      });
    }
    expect(result.suppressed).toBe(true);
    expect(result.approved).toBe(false);
    expect(result.stopped).toBe(true);
    expect(result.saved).toBe(false);
    expect(result.retried).toBe(true);
    expect(result.blocked).toEqual(Array(3).fill('Error: Post checkpoint exceeds 32 MiB'));
    expect(result.during).toEqual([true, false]);
    expect(result.after).toEqual([false, true]);
  } finally {
    await f.close();
  }
});

test('Web retries metadata under policy after pausing a failed transfer', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async ({ id, metainfo }) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const start = () => new BrowserApp().start({ deferBackground: true });
      let app = await start();
      try {
        await app.command({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        const call = app.storage.call.bind(app.storage);
        app.storage.call = async (req: any) => {
          if (req.op === 'save' && app.transfers.live.has(id) && app.data.transfers[id]?.meta) {
            app.storage.call = call;
            throw Error('Metadata save interrupted');
          }
          return call(req);
        };
        const record = await app.transfers.add(new Uint8Array(metainfo), { permission: 'policy' });
        const error = await app.transfers.open(record).then(() => '', String);
        await app.command({ type: 'pause', id });
        await app.close();
        app = await start();
        await app.transfers.verifyPaused();
        const view = async () => (await app.snapshot()).transfers.find((t: any) => t.id === id);
        const paused = await view();
        const resume = await app.command({ type: 'resume', id }).then(() => '', String);
        const current = await view();
        const saved = await app.storage.call({ op: 'load' });
        // A later Pause can fail in OPFS even though the transfer itself is healthy.
        const read = app.storage.call.bind(app.storage);
        app.storage.call = async (q: any) => {
          if (q.op === 'cached') throw Error('Paused verification interrupted');
          return read(q);
        };
        const pauseError = await app.command({ type: 'pause', id }).then(() => '', String);
        app.storage.call = read;
        const failed = await view();
        await app.command({ type: 'resume', id });
        const retried = await view();
        const after = await read({ op: 'load' });
        return {
          pauseError,
          canRetry: failed.can_resume,
          filesOnFailure: failed.files.length,
          recovered: retried.active && retried.held && !retried.error,
          approvedAfterRetry: JSON.parse(after.checkpoint).approvals.includes(id),
          error,
          resume,
          state: paused.state,
          paused: !paused.active,
          files: paused.files.length,
          canResume: paused.can_resume,
          active: current.active,
          enabled: saved.transfers[id].payload_enabled,
          approved: JSON.parse(saved.checkpoint).approvals.includes(id),
          retryError: current.error,
        };
      } finally {
        await app.close();
      }
    }, textCatalog());
    expect(result).toEqual({
      pauseError: 'Error: Paused verification interrupted',
      canRetry: true,
      filesOnFailure: 0,
      recovered: true,
      approvedAfterRetry: false,
      error: 'Error: Metadata save interrupted',
      resume: '',
      state: 'Error',
      paused: true,
      files: 1,
      canResume: true,
      active: true,
      enabled: false,
      approved: false,
      retryError: '',
    });
  } finally {
    await f.close();
  }
});

test('Web marks a followed catalog received before the next news refresh', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ uri, hash, signed }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const { publicRecord } = await import('./browser/network.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        const run = (command: object) => app.execute({ kind: 'command', command });
        try {
          const reply = Promise.withResolvers<any>();
          app.network.lookup = () => reply.promise;
          const { id } = await run({
            type: 'follow_post',
            uri,
            config: { name: 'Reader', mode: 'current_catalog', automatic_limit: 1 },
          });
          reply.resolve(publicRecord(signed));
          await Promise.all([...app.following.lookups]);
          const before = await app.snapshot();
          await run({ type: 'mark_catalog_read', post: id, catalog: hash, sequence: '1' });
          await app.following.tick();
          await app.following.flush();
          const saved = JSON.parse((await app.storage.call({ op: 'load' })).checkpoint);
          return {
            head: before.posts.find((p: any) => p.id === id)?.head,
            entries: saved.news.entries,
            unread: (await app.snapshot()).news_unread,
          };
        } finally {
          await app.close();
        }
      },
      { uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt, hash, signed: pointer },
    );
    expect(result).toMatchObject({
      head: hash,
      entries: [{ catalog: hash, sequence: 1, read: true }],
      unread: 0,
    });
  } finally {
    await f.close();
  }
});

test('Web rejects post decisions without queuing them for a later save', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    await f.context.route(storageWorkerURL, async (route) => {
      const response = await route.fetch();
      const inject = `
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (state, ...args) {
          const result = put.call(this, state, ...args);
          const posts = Object.values(JSON.parse(state.checkpoint).posts);
          if (posts.some(p => p.config.name === 'Refused' || p.manual_catalogs.length))
            this.transaction.abort();
          return result;
        };
      `;
      await route.fulfill({ response, body: inject + (await response.text()) });
    });
    const result = await f.page.evaluate(
      async ({ signed, uri, hash }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const { publicRecord } = await import('./browser/network.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        const run = (command: object) => app.execute({ kind: 'command', command });
        try {
          app.network.lookup = async () => null;
          app.reading.record = () => publicRecord(signed);
          await run({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          });
          const policy = { name: 'Refused', mode: 'current_catalog', automatic_limit: 8388608 };
          const changes = [];
          const permissions = (value: string) => {
            const { posts, suppressed } = JSON.parse(value);
            return [
              Object.values(posts).map((p: any) => [p.followed, p.config, p.manual_catalogs]),
              suppressed,
            ];
          };
          const current = async () => permissions(await app.following.call({ op: 'checkpoint' }));
          const reject = async (command: object) => {
            const before = await current();
            const error = await run(command).then(() => '', String);
            await app.following.tick();
            await app.following.flush();
            changes.push({
              before,
              error,
              live: await current(),
              saved: permissions((await app.storage.call({ op: 'load' })).checkpoint),
            });
          };
          await reject({ type: 'follow_post', uri, config: policy });
          // A failure updating the Library after Follow must still report
          // the saved subscription. Its Library entry is retried separately.
          const call = app.storage.call.bind(app.storage);
          const revision = () => JSON.parse(app.data.application).organization.revision;
          const previous = revision();
          app.storage.call = (request: any) => {
            if (request.op === 'save' && request.state.application !== app.data.application)
              throw Error('Library write failed');
            return call(request);
          };
          const { id } = await run({
            type: 'follow_post',
            uri,
            config: { ...policy, name: 'Limited', automatic_limit: 1 },
          });
          const warning = app.lastWarning;
          app.storage.call = call;
          await app.reconcile();
          const repaired = revision() > previous;
          const followed = JSON.parse((await call({ op: 'load' })).checkpoint).posts[id].followed;
          await reject({ type: 'configure_post', id, config: policy });
          await app.following.call({ op: 'suppress', id: hash });
          await app.following.flush();
          await reject({ type: 'open_catalog', post: id, id: hash });
          return { changes, warning, followed, repaired };
        } finally {
          await app.close();
        }
      },
      { signed: pointer, uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt, hash },
    );
    expect(result).toMatchObject({
      warning: 'Library write failed',
      followed: true,
      repaired: true,
    });
    for (const { before, error, live, saved } of result.changes) {
      expect(error).toContain('Storage transaction aborted');
      expect(live).toEqual(before);
      expect(saved).toEqual(before);
    }
  } finally {
    await f.close();
  }
});

test('Web rechecks an automatic download after a queued limit reduction', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const { pack, catalog } = linkedCatalog();
    const result = await f.page.evaluate(
      async ({ signed, uri, pack, catalog }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const { publicRecord } = await import('./browser/network.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        const run = (command: object) => app.execute({ kind: 'command', command });
        const gate = Promise.withResolvers<void>();
        try {
          app.network.lookup = async () => null;
          app.reading.record = () => publicRecord(signed);
          await run({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          });
          const config = { name: 'Checked', mode: 'current_catalog', automatic_limit: 8388608 };
          const perform = app.following.perform.bind(app.following);
          const stages: any[] = [],
            grants: any[] = [];
          app.following.perform = async (action: any) => {
            if (action.type === 'stage' && action.id === catalog) stages.push(action);
            else if (action.type === 'approve' && action.id === catalog) grants.push(action);
            else await perform(action);
          };
          const { id } = await run({ type: 'follow_post', uri, config });
          await app.following.tick();
          await perform({ ...stages.shift(), source: { data: pack.metainfo } });
          await app.following.tick();
          const transfer = app.transfers.live.get(catalog),
            grant = grants.shift();
          if (!grant || !transfer || app.data.transfers[catalog].payload_enabled)
            throw Error('Expected pending approval');
          let selections = 0;
          transfer.select = () => selections++;
          // Keep the write for Configure in the queue while metadata is ready.
          // Wait for the competing action to reach either queue before unblocking it.
          const save = app.queueSave.bind(app);
          const held = save(() => gate.promise);
          const pending = Promise.withResolvers<void>();
          app.queueSave = (write: any) => {
            pending.resolve();
            return save(write);
          };
          const configure = run({
            type: 'configure_post',
            id,
            config: { ...config, automatic_limit: 1 },
          });
          await pending.promise;
          const competing = Promise.withResolvers<void>();
          const core = app.serializeCore.bind(app);
          app.queueSave = (write: any) => {
            competing.resolve();
            return save(write);
          };
          app.serializeCore = (work: any) => {
            competing.resolve();
            return core(work);
          };
          const approve = perform(grant);
          await Promise.race([competing.promise, approve]);
          gate.resolve();
          await Promise.all([held, configure, approve]);
          const saved = await app.storage.call({ op: 'load' });
          return {
            selections,
            enabled: saved.transfers[catalog].payload_enabled,
            limit: JSON.parse(saved.checkpoint).posts[id].config.automatic_limit,
          };
        } finally {
          gate.resolve();
          await app.close();
        }
      },
      {
        signed: signedRecord(catalog, 1),
        uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
        pack,
        catalog,
      },
    );
    expect(result).toEqual({ selections: 0, enabled: false, limit: 1 });
  } finally {
    await f.close();
  }
});

test('Web policy can resume metadata while still holding payload', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ signed, uri, id }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const { publicRecord } = await import('./browser/network.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        try {
          app.network.lookup = async () => null;
          app.reading.record = () => publicRecord(signed);
          await app.command({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          });
          await app.command({
            type: 'follow_post',
            uri,
            config: { name: 'Checked', mode: 'current_catalog', automatic_limit: 8388608 },
          });
          await app.following.tick();
          const until = performance.now() + 8000;
          while (!app.data.transfers[id] && performance.now() < until)
            await new Promise((r) => setTimeout(r, 30));
          const view = async () => (await app.snapshot()).transfers.find((t: any) => t.id === id);
          const waiting = await view();
          await app.command({ type: 'pause', id });
          const paused = await view();
          const approval = await app
            .command({ type: 'approve_transfer', id })
            .then(() => '', String);
          await app.command({ type: 'resume', id });
          const resumed = await view();
          const saved = JSON.parse((await app.storage.call({ op: 'load' })).checkpoint);
          return {
            waiting: waiting.state,
            paused: paused.state,
            canResume: paused.can_resume,
            approval,
            active: resumed.active,
            held: resumed.held,
            suppressed: saved.suppressed.includes(id),
            approved: saved.approvals.includes(id),
          };
        } finally {
          await app.close();
        }
      },
      {
        signed: signedRecord(hash, 1),
        uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
        id: hash,
      },
    );
    expect(result).toMatchObject({
      waiting: 'Waiting for metadata',
      paused: 'Paused',
      canResume: true,
      approval: expect.stringContaining('metadata'),
      active: true,
      held: true,
      suppressed: false,
      approved: false,
    });
  } finally {
    await f.close();
  }
});

test('Web clears a pause on manual re-add only after the torrent was removed', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async (data) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        const run = (command: object) => app.execute({ kind: 'command', command });
        await run({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        const add = () => run({ type: 'add_torrent', data });
        const { id } = await add();
        const saved = async () => {
          const state = await app.storage.call({ op: 'load' });
          const { suppressed, approvals } = JSON.parse(state.checkpoint);
          return {
            active: state.transfers[id]?.active ?? null,
            suppressed: suppressed.includes(id),
            approved: approvals.includes(id),
          };
        };
        await app.transfers.open(app.transfers.record(id));
        await run({ type: 'pause', id });
        await add();
        const duplicate = await saved();
        const { revision } = await run({ type: 'preview_removal', target: { kind: 'unpin', id } });
        await run({ type: 'set_pin', id, pinned: false, revision });
        const removed = await saved();
        const call = app.storage.call.bind(app.storage);
        const before = (await call({ op: 'load' })).application;
        app.storage.call = async (request: any) => {
          if (request.op === 'save' && request.state.transfers[id]) {
            app.storage.call = call;
            throw Error('Transfer storage full');
          }
          return call(request);
        };
        const failed = await add().catch(String);
        await app.save();
        const unchanged = (await call({ op: 'load' })).application === before;
        const retriedSave = await saved();
        await add();
        await app.transfers.open(app.transfers.record(id));
        const restored = await saved();
        await run({ type: 'approve_transfer', id });
        return {
          duplicate,
          removed,
          failed,
          unchanged,
          retriedSave,
          restored,
          approved: await saved(),
        };
      } finally {
        await app.close();
      }
    }, transferSample());
    expect(result).toEqual({
      duplicate: { active: false, suppressed: true, approved: false },
      removed: { active: null, suppressed: true, approved: false },
      failed: 'Error: Transfer storage full',
      unchanged: true,
      retriedSave: { active: null, suppressed: true, approved: false },
      restored: { active: true, suppressed: false, approved: false },
      approved: { active: true, suppressed: false, approved: true },
    });
  } finally {
    await f.close();
  }
});

test('Web preserves an authorized file shared with a failed catalog recovery', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async (data) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const start = () => new BrowserApp().start({ deferBackground: true });
      let app = await start();
      try {
        await app.command({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        const bytes = new Uint8Array(data);
        const record = await app.transfers.add(bytes, { permission: 'policy' });
        await app.transfers.enablePayload(record, await app.transfers.open(record));
        await app.transfers.add(bytes, { permission: 'recovery' });
        const permission = record.permission;
        // Older profiles kept the recovery label even for an authorized file.
        record.permission = 'recovery';
        await app.save();
        await app.close();
        app = await start();
        const reopened = app.transfers.record(record.id);
        await app.transfers.open(reopened);
        return {
          permission,
          enabled: reopened.payload_enabled,
          catalog: reopened.meta.catalog,
          error: reopened.error,
        };
      } finally {
        await app.close();
      }
    }, transferSample());
    expect(result).toEqual({ permission: 'policy', enabled: true, catalog: false, error: '' });
  } finally {
    await f.close();
  }
});

function textCatalog() {
  const body = Buffer.from('Verified catalog');
  const digest = createHash('sha1').update(body).digest();
  const info = {
    name: 'Catalog',
    'piece length': 16384,
    pieces: digest,
    bep49: {},
    files: [{ path: ['metadata', 'body.md'], length: body.length, sha1: digest }],
  };
  const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
  return { id, metainfo: Array.from(bencode.encode({ info })), body: Array.from(body) };
}

test('Web retries failed inspection and selection on a fresh torrent handle', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async ({ id, metainfo }) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      const { storage, transfers } = app;
      try {
        await app.command({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        const call = storage.call.bind(storage);
        let inspections = 0,
          selections = 0;
        storage.call = async (request: any) => {
          if (
            request.op === 'wasm' &&
            request.value.op === 'inspect_torrent' &&
            transfers.live.has(id) &&
            ++inspections === 1
          )
            throw Error('Inspection failed');
          if (
            request.op === 'save' &&
            request.state.transfers[id]?.payload_enabled &&
            ++selections === 1
          )
            throw Error('Selection failed');
          return call(request);
        };
        const record = await transfers.add(new Uint8Array(metainfo));
        const retry = () => app.command({ type: 'resume', id });
        const errors = [await transfers.open(record).catch(String), await retry().catch(String)];
        await app.command({ type: 'pause', id });
        const paused = { active: record.active, error: record.error };
        await retry();
        const saved = (await call({ op: 'load' })).transfers[id];
        return {
          errors,
          paused,
          inspections,
          state: transfers.view(record).state,
          enabled: saved.payload_enabled,
          error: saved.error,
        };
      } finally {
        await app.close();
      }
    }, textCatalog());
    expect(result).toEqual({
      errors: ['Error: Inspection failed', 'Error: Selection failed'],
      paused: { active: false, error: 'Selection failed' },
      inspections: 3,
      state: 'Downloading',
      enabled: true,
      error: '',
    });
  } finally {
    await f.close();
  }
});

test('Web keeps a failed selection out of earlier saves and retries it once', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async ({ id, metainfo }) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        await app.command({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        const { transfers, storage } = app;
        const record = await transfers.add(new Uint8Array(metainfo), { permission: 'policy' });
        const torrent = await transfers.open(record);
        const call = storage.call.bind(storage);
        const writes: boolean[] = [];
        storage.call = async (request: any) => {
          if (request.op === 'save') {
            writes.push(request.state.transfers[id].payload_enabled);
            if (writes.length === 2) throw Error('Selection quota');
          }
          return call(request);
        };
        const enable = () => transfers.enablePayload(record, torrent);
        const earlier = app.save();
        const errors = await Promise.all([enable().catch(String), enable().catch(String)]);
        await earlier;
        const persisted = async () => (await call({ op: 'load' })).transfers[id].payload_enabled;
        const failed = [record.payload_enabled, await persisted()];
        await Promise.all([enable(), enable()]);
        return { writes, errors, failed, retried: [record.payload_enabled, await persisted()] };
      } finally {
        await app.close();
      }
    }, textCatalog());
    expect(result).toEqual({
      writes: [false, true, true],
      errors: ['Error: Selection quota', 'Error: Selection quota'],
      failed: [false, false],
      retried: [true, true],
    });
  } finally {
    await f.close();
  }
});

test('Web keeps queued saves consistent with pause and resume', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async ({ id, metainfo }) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        await app.command({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        const { transfers, storage, following } = app;
        const record = await transfers.add(new Uint8Array(metainfo), { permission: 'recovery' });
        await transfers.open(record);
        const call = storage.call.bind(storage);
        const mixed: boolean[] = [];
        let flush: Promise<unknown> | undefined;
        storage.call = (request: any) => {
          if (request.op === 'save') {
            const active = request.state.transfers[id].active;
            const suppressed = JSON.parse(request.state.checkpoint).suppressed.includes(id);
            if (active === suppressed) mixed.push(active);
          }
          const work = call(request);
          // Another post asks to flush between previewing and committing the resume.
          if (request.op === 'wasm' && request.value.op === 'resume_checkpoint')
            flush = following.flush();
          return work;
        };
        // A save already in the queue must see the old pair or the new pair.
        await Promise.all([app.save(), app.command({ type: 'pause', id })]);
        const paused = await call({ op: 'load' });
        await following.call({ op: 'suppress', id: 'ba'.repeat(20) });
        await app.command({ type: 'resume', id });
        await flush;
        const resumed = await call({ op: 'load' });
        return {
          mixed,
          flushed: !!flush,
          paused: !paused.transfers[id].active,
          resumed: resumed.transfers[id].active,
        };
      } finally {
        await app.close();
      }
    }, textCatalog());
    expect(result).toEqual({ mixed: [], flushed: true, paused: true, resumed: true });
  } finally {
    await f.close();
  }
});

test('Web commits the transfer and its permission together before reopening a catalog', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async ({ id, metainfo }) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const start = () => new BrowserApp().start({ deferBackground: true });
      let app = await start();
      try {
        const run = (type: string) => app.execute({ kind: 'command', command: { type, id } });
        await app.command({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        const record = await app.transfers.add(new Uint8Array(metainfo), {
          permission: 'recovery',
        });
        await app.transfers.open(record);
        await run('pause');
        const status = (transfer: any, checkpoint: string) => {
          const state = JSON.parse(checkpoint);
          return {
            active: transfer.active,
            enabled: transfer.payload_enabled,
            suppressed: state.suppressed.includes(id),
            approved: state.approvals.includes(id),
          };
        };
        const current = async () =>
          status(app.transfers.record(id), await app.following.call({ op: 'checkpoint' }));
        const call = app.storage.call.bind(app.storage);
        let writes = 0;
        app.storage.call = async (request: any) => {
          if (request.op === 'save' && request.state.transfers[id]?.active && ++writes === 2) {
            app.storage.call = call;
            throw Error('Metadata write failed');
          }
          return call(request);
        };
        const error = await run('resume').catch(String);
        const live = await current();
        const saved = await call({ op: 'load' });
        const persisted = status(saved.transfers[id], saved.checkpoint);
        await app.close();
        app = await start();
        return { error, live, persisted, reopened: await current() };
      } finally {
        await app.close();
      }
    }, textCatalog());
    const resumed = { active: true, enabled: false, suppressed: false, approved: false };
    expect(result).toEqual({
      error: 'Error: Metadata write failed',
      live: resumed,
      persisted: resumed,
      reopened: resumed,
    });
  } finally {
    await f.close();
  }
});

test('Web indexes a resumed recovery before and after reload without granting Download once', async ({
  browser,
}) => {
  await checkRecoveryIndex(browser, 'resume');
});

test('Web indexes a recovered catalog even if an earlier transfer was paused and removed', async ({
  browser,
}) => {
  await checkRecoveryIndex(browser, 'removed');
});

test('Web retries recovery after a restored source fails to close', async ({ browser }) => {
  await checkRecoveryIndex(browser, 'close');
});

async function checkRecoveryIndex(browser: Browser, scenario: 'resume' | 'removed' | 'close') {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    if (scenario === 'close') {
      await f.context.route(storageWorkerURL, async (route) => {
        const response = await route.fetch();
        // Fail after the worker reads the source to prepare the new checkpoint.
        const inject = `
          const files = FileSystemFileHandle.prototype;
          const open = files.createSyncAccessHandle;
          files.createSyncAccessHandle = async function (...args) {
            const h = await open.apply(this, args);
            if (this.name.startsWith('restored-')) {
              const read = h.read;
              h.read = function (...args) {
                files.createSyncAccessHandle = open;
                h.read = read;
                const close = h.close;
                h.close = function () {
                  h.close = close;
                  close.call(h);
                  throw Error('Restore close interrupted');
                };
                return read.apply(h, args);
              };
            }
            return h;
          };
        `;
        await route.fulfill({ response, body: inject + (await response.text()) });
      });
    }
    const input = { ...textCatalog(), scenario };
    const result = await f.page.evaluate(async ({ id: hash, metainfo, body, scenario }) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const start = () => new BrowserApp().start({ deferBackground: true });
      let app = await start();
      try {
        await app.command({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        const password = 'Recovery fixture password';
        await app.core({
          kind: 'publishing',
          command: { action: 'create_key', password, confirmation: password },
        });
        const key = app.domain.publishing.public_key;
        const pointer = await app.storage.wasm({
          op: 'sign',
          vault: JSON.parse(app.data.application).library.vault,
          password,
          hash,
          sequence: '1',
          salt: '',
        });
        const lookup = async (q: any) => (q.key === key ? pointer : null);
        app.network.lookup = lookup;
        const add = app.transfers.add.bind(app.transfers);
        app.transfers.add = (value: any, options: any) =>
          add(
            typeof value === 'string' && value.includes(hash) ? new Uint8Array(metainfo) : value,
            options,
          );
        if (scenario === 'removed') {
          await app.command({ type: 'add_torrent', data: metainfo });
          await app.transfers.open(app.transfers.record(hash));
          await app.command({ type: 'pause', id: hash });
          const target = { kind: 'unpin', id: hash };
          const { revision } = await app.command({ type: 'preview_removal', target });
          await app.command({ type: 'set_pin', id: hash, pinned: false, revision });
        }
        const { id } = await app.recoverProfile();
        const settle = () => Promise.all(app.restorations.running.values());
        await settle();
        const record = app.transfers.record(hash);
        await app.transfers.open(record);
        if (scenario === 'resume') {
          await app.command({ type: 'pause', id: hash });
          await app.command({ type: 'resume', id: hash });
        }
        const held = !record.payload_enabled;
        const torrent = app.transfers.live.get(hash);
        await app.storage.call({ op: 'put', hash, index: 0, data: new Uint8Array(body) });
        await new Promise<void>((ok, fail) =>
          torrent.rescanFiles((err: Error | null) => (err ? fail(err) : ok())),
        );
        app.restorations.pump();
        await settle();
        if (scenario === 'close') {
          // Recovery must record the failure and leave the worker free to retry.
          if ((await app.restorations.job(id))?.error !== 'Restore close interrupted')
            throw Error('Recovery did not persist the close failure');
          await app.restorations.perform(id);
          await app.transfers.open(app.transfers.record(hash));
          app.restorations.pump();
          await settle();
          if (await app.restorations.job(id)) throw Error('Recovery did not finish');
        }
        const catalog = async () => {
          const until = performance.now() + 5000;
          let view;
          do {
            await app.following.tick();
            const page = await app.command({
              type: 'catalog_page',
              post: id,
              catalog: hash,
              offset: 0,
            });
            view = page.catalog;
            if (view.ready && view.name === 'Catalog') break;
            await new Promise((r) => setTimeout(r, 30));
          } while (performance.now() < until);
          return { ready: view.ready, name: view.name, total: view.total };
        };
        const before = await catalog();
        await app.close();
        app = await start();
        app.network.lookup = lookup;
        await app.transfers.open(app.transfers.record(hash));
        const after = await catalog();
        const checkpoint = JSON.parse(await app.following.call({ op: 'checkpoint' }));
        return {
          held,
          before,
          after,
          approved: checkpoint.approvals.includes(hash),
          suppressed: checkpoint.suppressed.includes(hash),
        };
      } finally {
        await app.close();
      }
    }, input);
    const expected = { ready: true, name: 'Catalog', total: Buffer.byteLength('Verified catalog') };
    expect(result).toEqual({
      held: true,
      before: expected,
      after: expected,
      approved: false,
      suppressed: false,
    });
  } finally {
    await f.close();
  }
}

test('Web keeps recovery permission pending until the catalog is validated', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const states = await f.page.evaluate(async (data) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        await app.command({
          type: 'configure',
          settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
        });
        const record = await app.transfers.add(new Uint8Array(data), { permission: 'recovery' });
        const { id } = record;
        await app.transfers.open(record);
        const view = async () => (await app.snapshot()).transfers.find((t: any) => t.id === id);
        await app.command({ type: 'pause', id });
        const paused = await view();
        await app.command({ type: 'resume', id });
        return {
          paused,
          resumed: await view(),
          permission: record.permission,
          catalog: record.meta.catalog,
        };
      } finally {
        await app.close();
      }
    }, transferSample());
    expect(states.paused).toMatchObject({ active: false, held: true, can_resume: true });
    expect(states.resumed).toMatchObject({ active: true, held: true });
    expect(states.permission).toBe('recovery');
    expect(states.catalog).toBe(false);
  } finally {
    await f.close();
  }
});

test('Web transfer permission and payload release are independent of metadata', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { Transfers } = await import('./browser/transfers.js' as string),
        engine: any = Object.create(Transfers.prototype);
      engine.live = new Map();
      engine.pendingPaused = new Map();
      engine.authorizations = {};
      engine.closed = false;
      const record: any = {
        id: 'a'.repeat(40),
        active: true,
        payload_enabled: false,
        permission: 'policy',
        owners: [],
        warning: 'Tracker unavailable',
      };
      const before = engine.view(record);
      engine.authorizations[record.id] = 'not_requested';
      const unsolicited = engine.view(record);
      engine.authorizations[record.id] = 'required';
      const unknown = engine.view(record);
      const torrent: any = {
        ready: true,
        files: [{ path: 'body.md', length: 10, downloaded: 0 }],
        pieces: [1],
        length: 10,
        done: false,
        select() {
          selections++;
        },
      };
      let selections = 0;
      engine.live.set(record.id, torrent);
      record.meta = { total: 10 };
      const required = engine.view(record);
      record.permission = 'explicit';
      const explicit = engine.view(record);
      record.permission = 'recovery';
      const recovery = engine.view(record);
      record.permission = 'policy';
      engine.authorizations[record.id] = 'granted';
      const automatic = engine.view(record);
      let release: () => void;
      const holdSelection = () =>
        new Promise<void>((resolve) => {
          release = () => {
            record.payload_enabled = true;
            resolve();
          };
        });
      engine.saveSelection = holdSelection;
      const pending = engine.enablePayload(record, torrent),
        beforeCommit = selections;
      release!();
      await pending;
      const afterCommit = selections;
      record.payload_enabled = false;
      const retryTorrent = { ...torrent };
      engine.saveSelection = async () => {
        throw Error('quota');
      };
      let failure = '';
      try {
        await engine.enablePayload(record, retryTorrent);
      } catch (e) {
        failure = String(e);
      }
      const rolledBack = record.payload_enabled;
      record.payload_enabled = false;
      engine.saveSelection = holdSelection;
      const pausing = engine.enablePayload(record, retryTorrent).catch((e: any) => String(e));
      record.active = false;
      release!();
      const pausedFailure = await pausing;
      const paused = engine.view(record);
      record.error = 'Invalid metadata';
      const invalid = engine.view(record);
      return {
        before,
        unsolicited,
        unknown,
        required,
        explicit,
        recovery,
        automatic,
        beforeCommit,
        afterCommit,
        failure,
        rolledBack,
        pausedFailure,
        selections,
        paused,
        invalid,
      };
    });
    expect(result.unsolicited.state).toBe('Not downloaded');
    expect(result.before.state).toBe('Waiting for metadata');
    expect(result.unknown.state).toBe('Waiting for metadata');
    expect(result.before.warning).toBe('Tracker unavailable');
    expect(result.before.approval_size).toBeNull();
    expect(result.required.state).toBe('Awaiting approval');
    expect(result.explicit.state).toBe('Checking');
    expect(result.recovery.state).toBe('Checking');
    expect(result.automatic.state).toBe('Checking');
    expect(result.beforeCommit).toBe(0);
    expect(result.afterCommit).toBe(1);
    expect(result.failure).toContain('quota');
    expect(result.rolledBack).toBe(false);
    expect(result.selections).toBe(1);
    expect(result.pausedFailure).toContain('paused');
    expect(result.paused.state).toBe('Paused');
    expect(result.invalid.state).toBe('Error');
  } finally {
    await f.close();
  }
});

test('Web approval commits and selects once, deletion never checks the discarded pieces', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { Transfers } = await import('./browser/transfers.js' as string);
      const id = 'a'.repeat(40),
        calls: string[] = [];
      const record = {
        id,
        active: true,
        permission: 'policy',
        payload_enabled: false,
        meta: { total: 8388608 },
        metainfo: new Uint8Array([1]),
      };
      const torrent = {
        ready: true,
        pieces: Array(512),
        select() {
          calls.push('select');
        },
        destroy(_: any, done: () => void) {
          calls.push('stop');
          done();
        },
      };
      const engine = new Transfers({
        records: { [id]: record },
        settings: () => ({ webtorrent_stun_server: '' }),
        changed() {},
        async save() {
          calls.push('save');
        },
        storage: {
          async call({ op }: any) {
            calls.push(op);
          },
        },
      });
      engine.live.set(id, torrent);
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = Object.assign(Object.create(BrowserApp.prototype), {
        transfers: engine,
        data: { transfers: engine.records },
        saving: Promise.resolve(),
        following: {
          async call({ op }: any) {
            return op === 'resume_checkpoint' ? 'checkpoint' : null;
          },
        },
        storage: engine.storage,
      });
      const commit = (changes: object | null) => app.updateTransfer(record, changes, 'approve');
      try {
        await engine.resume(id, true, commit);
        await engine.resume(id, true, commit);
        await engine.enablePayload(record, torrent);
        const resume = calls.splice(0);
        await engine.remove(id, true);
        return { resume, remove: calls, checkpoint: app.data.checkpoint };
      } finally {
        await engine.close();
      }
    });
    expect(result.resume).toEqual(['save', 'select']);
    expect(result.checkpoint).toBe('checkpoint');
    expect(result.remove).toEqual(['stop', 'save', 'delete']);
  } finally {
    await f.close();
  }
});

test('Web Settings saves an edited value once and ignores omitted empty gateways', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const { page, base } = f;
    await page.goto(base);
    await page.waitForFunction(() => !!(window as any).feedtorrentServices);
    await page.evaluate(() => {
      const services = (window as any).feedtorrentServices;
      const execute = services.execute;
      (window as any).configurations = 0;
      services.execute = (op: any, ...args: unknown[]) => {
        if (op.command?.type === 'configure') ++(window as any).configurations;
        return execute(op, ...args);
      };
    });
    const open = page.locator('#settings-open'),
      dialog = page.locator('#settings-dialog'),
      close = dialog.locator('[data-close]');
    await open.click();
    await close.click();
    await expect(dialog).toBeHidden();
    expect(await page.evaluate(() => (window as any).configurations)).toBe(0);
    await open.click();
    await page.locator('#webtorrent-stun-server').fill('');
    await close.click();
    await expect(dialog).toBeHidden();
    expect(await page.evaluate(() => (window as any).configurations)).toBe(1);
    await open.click();
    await expect(page.locator('#webtorrent-stun-server')).toHaveValue('');
  } finally {
    await f.close();
  }
});

test('Web retains accepted settings while the next snapshot is unavailable', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const { page, base } = f;
    await page.addInitScript(() => {
      Object.defineProperty(window, 'feedtorrentServices', {
        configurable: true,
        set(value) {
          value.events = () => Object.assign(new EventTarget(), { close() {} });
          Object.defineProperty(window, 'feedtorrentServices', { value, configurable: true });
        },
      });
    });
    await page.goto(base);
    const open = page.locator('#settings-open'),
      dialog = page.locator('#settings-dialog'),
      close = dialog.locator('[data-close]');
    await open.click();
    await page.evaluate(() => {
      const w = window as any,
        service = w.feedtorrentServices;
      const execute = service.execute;
      // WebKit can report a different time origin within the same page.
      Object.defineProperty(performance, 'timeOrigin', { value: performance.timeOrigin + 1 });
      w.observed = { writes: [], reads: 0 };
      w.current = async () => (await execute({ kind: 'snapshot' })).settings;
      service.execute = (op: any, ...args: unknown[]) => {
        if (op.command?.type === 'configure')
          w.observed.writes.push(op.command.settings.webtorrent_stun_server);
        if (op.kind === 'snapshot' && w.observed.writes.length) {
          ++w.observed.reads;
          return Promise.reject(Error('No browser snapshot'));
        }
        return execute(op, ...args);
      };
    });
    const stun = page.locator('#webtorrent-stun-server');
    const original = await stun.inputValue();
    expect(original).not.toBe('');
    await stun.fill('');
    await stun.blur();
    await expect.poll(() => page.evaluate(() => (window as any).observed.reads)).toBeGreaterThan(0);
    await expect(page.locator('#settings-save-status')).not.toHaveText('Saving…');
    expect((await page.evaluate(() => (window as any).current())).webtorrent_stun_server).toBe('');
    expect(await page.locator('#settings-error').textContent()).toBe('');
    await close.click();
    await expect(dialog).toBeHidden();
    await open.click();
    await expect(stun).toHaveValue('');
    await page.locator('#webtorrent-trackers').fill('');
    await close.click();
    await expect(dialog).toBeHidden();
    await open.click();
    await expect(stun).toHaveValue('');
    await expect(page.locator('#webtorrent-trackers')).toHaveValue('');
    await stun.fill(original);
    await close.click();
    await expect(dialog).toBeHidden();
    expect(await page.evaluate(() => (window as any).observed.writes)).toEqual(['', '', original]);
    const current = await page.evaluate(() => (window as any).current());
    expect(current.webtorrent_stun_server).toBe(original);
    expect(current.webtorrent_trackers).toEqual([]);
  } finally {
    await f.close();
  }
});

test('Web restores only source trackers after global trackers are cleared', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    const source = 'wss://source.test/announce',
      global = 'wss://global.test/announce';
    const info = {
      name: 'tiny.bin',
      length: 1,
      'piece length': 16384,
      pieces: Buffer.alloc(20, 1),
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    await f.page.routeWebSocket(/.*/, (socket) => socket.close());
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ bytes, id, global }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        let app = new BrowserApp();
        const configure = (urls: string[]) =>
          app.execute({
            kind: 'command',
            command: {
              type: 'configure',
              settings: {
                ...app.domain.settings,
                webtorrent_trackers: urls,
                webtorrent_stun_server: '',
              },
            },
          });
        try {
          await app.start({ deferBackground: true });
          await configure([global]);
          await app.execute({ kind: 'command', command: { type: 'add_torrent', data: bytes } });
          const torrent = await app.transfers.open(app.data.transfers[id]);
          const initial = torrent.announce;
          const original = Array.from(app.data.transfers[id].metainfo);
          app.data.transfers[id].metainfo = new Uint8Array(torrent.torrentFile);
          await configure([]);
          const current = torrent.discovery._announce;
          await app.close();
          app = new BrowserApp();
          await app.start({ deferBackground: true });
          const restored = await app.transfers.open(app.data.transfers[id]);
          return { original, initial, current, restored: restored.announce };
        } finally {
          await app.close();
        }
      },
      { bytes: Array.from(bencode.encode({ announce: source, info })), id, global },
    );
    expect(result).toEqual({
      original: Array.from(bencode.encode({ announce: source, info })),
      initial: [source, global],
      current: [source],
      restored: [source],
    });
  } finally {
    await f.close();
  }
});

test('Web cached reads reuse the file layout, verify pieces again and omit derived records on disk', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const payload = Buffer.from('cached file');
    const info = {
      name: 'tiny.bin',
      length: payload.length,
      'piece length': 16384,
      pieces: createHash('sha1').update(payload).digest(),
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ id, bytes, payload }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        let app = new BrowserApp();
        try {
          await app.start({ deferBackground: true });
          const legacy = {
            id,
            kind: 'torrent',
            active: false,
            owners: [],
            name: 'tiny.bin',
            pinned: true,
            permission: 'policy',
            payload_enabled: false,
            metainfo: new Uint8Array(bytes),
            meta: { pieces: [42], info: [42] },
            cachedFiles: [{ ready: true }],
          };
          const old = await app.storage.call({ op: 'load' });
          old.transfers[id] = legacy;
          const retainedId = 'b'.repeat(40);
          old.retained[retainedId] = { ...legacy, id: retainedId };
          await app.storage.call({ op: 'put', hash: id, index: 0, data: new Uint8Array(payload) });
          await app.storage.call({ op: 'save', state: old });
          await app.close();
          app = new BrowserApp();
          await app.start({ deferBackground: true });
          await app.transfers.verifyPaused();
          const check = await app.storage.call({ op: 'read_cached', id, index: 0 });
          const record = app.data.transfers[id];
          const ready = record.cachedFiles[0].ready;
          await app.save();
          const compact = await app.storage.call({ op: 'load' });
          await app.storage.call({
            op: 'put',
            hash: id,
            index: 0,
            data: new Uint8Array(payload.length),
          });
          const error = await app.transfers.file(id, 0).catch(String);
          return {
            text: await check.text(),
            ready,
            error,
            metainfo: Array.from(compact.transfers[id].metainfo),
            derived: [compact.transfers[id], compact.retained[retainedId]].some(
              (r) => 'meta' in r || 'cachedFiles' in r,
            ),
          };
        } finally {
          await app.close();
        }
      },
      { id, bytes: Array.from(bencode.encode({ info })), payload: Array.from(payload) },
    );
    expect(result.text).toBe('cached file');
    expect(result.ready).toBe(true);
    expect(result.metainfo).toEqual(Array.from(bencode.encode({ info })));
    expect(result.derived).toBe(false);
    expect(result.error).toContain('Piece verification failed');
  } finally {
    await f.close();
  }
});

for (const kind of ['torrent', 'catalog'])
  test(`Web shows only real files and keeps their physical indices after padding in a ${kind}`, async ({
    browser,
  }) => {
    const f = await fixture(browser);
    try {
      const first = Buffer.alloc(16384);
      first.write('abc');
      const photo = png();
      const last = Buffer.concat([Buffer.from('xyz'), photo, Buffer.from('# Body')]);
      const info = {
        name: 'mixed',
        ...(kind === 'catalog' ? { bep49: {} } : {}),
        'piece length': first.length,
        files: [
          { path: ['.pad', 'real'], length: 3 },
          { path: ['photo.png'], length: first.length - 3, attr: 'p' },
          { path: ['last.txt'], length: 3, sha1: createHash('sha1').update('xyz').digest() },
          {
            path: ['photo.png'],
            length: photo.length,
            sha1: createHash('sha1').update(photo).digest(),
          },
          { path: ['metadata', 'body.md'], length: 6 },
        ],
        pieces: Buffer.concat([first, last].map((p) => createHash('sha1').update(p).digest())),
      };
      const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
      await f.page.goto(f.base + '/empty');
      const result = await f.page.evaluate(
        async ({ id, metainfo, parts }) => {
          const { BrowserApp } = await import('./browser/runtime.js' as string);
          const app = new BrowserApp();
          try {
            await app.start({ deferBackground: true });
            const transfers = app.transfers;
            for (const [index, bytes] of parts.entries())
              await app.storage.call({ op: 'put', hash: id, index, data: Uint8Array.from(bytes) });
            const record = {
              id,
              name: 'mixed',
              metainfo: Uint8Array.from(metainfo),
              active: false,
              owners: [],
              pinned: true,
              kind: 'torrent',
            };
            transfers.records[id] = record;
            await transfers.cached(record);
            const content = await app.execute({
              kind: 'command',
              command: { type: 'read_content', id, offset: 0 },
            });
            const files = [];
            for (const { index, name, ready } of content.files) {
              const blob = await transfers.file(id, index);
              files.push([index, name, ready, blob.size === 3 ? await blob.text() : blob.size]);
            }
            const photo = await app.image({ context: 'torrent', id, path: 'photo.png' }, false);
            return {
              kind: content.kind,
              files,
              count: content.count,
              entries: content.entries.map((entry) => [entry.index, entry.source_name]),
              photo: Array.from(new Uint8Array(await photo.arrayBuffer())),
              body: content.body_state,
              text: content.body?.children[0]?.children[0]?.text,
            };
          } finally {
            await app.close();
          }
        },
        {
          id,
          metainfo: Array.from(bencode.encode({ info })),
          parts: [Array.from(first), Array.from(last)],
        },
      );
      expect(result).toEqual({
        kind,
        files: [
          [0, 'mixed/.pad/real', true, 'abc'],
          [2, 'mixed/last.txt', true, 'xyz'],
          [3, 'mixed/photo.png', true, photo.length],
        ],
        count: kind === 'catalog' ? 2 : 0,
        entries:
          kind === 'catalog'
            ? [
                [2, 'last.txt'],
                [3, 'photo.png'],
              ]
            : [],
        photo: Array.from(photo),
        body: 'ready',
        text: 'Body',
      });
    } finally {
      await f.close();
    }
  });

test('Web metadata reads use bytes directly and verify every intersecting piece of a paused file', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const piece = 16384,
      start = 13,
      length = 2 * piece + 37;
    const payload = Buffer.from(
      Array.from({ length: start + length + 11 }, (_, i) => (i * 31 + 17) & 255),
    );
    const parts = [0, piece, 2 * piece].map((offset) => payload.subarray(offset, offset + piece));
    const files = [start, length, 11, 0].map((length, i) => ({ path: ['file' + i], length }));
    const info = {
      name: 'multi',
      'piece length': piece,
      files,
      pieces: Buffer.concat(parts.map((p) => createHash('sha1').update(p).digest())),
    };
    const id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ id, piece, start, length, metainfo }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = new BrowserApp();
        try {
          await app.start({ deferBackground: true });
          const transfers = app.transfers;
          const payload = Uint8Array.from(
            { length: start + length + 11 },
            (_, i) => (i * 31 + 17) & 255,
          );
          const matches = (bytes: Uint8Array) =>
            bytes instanceof Uint8Array &&
            bytes.length === length &&
            bytes.every((b, i) => b === payload[start + i]);
          let reads = 0;
          const file = {
            length,
            downloaded: length,
            async arrayBuffer() {
              reads++;
              return payload.slice(start, start + length).buffer;
            },
            blob() {
              throw Error('An internal read must not create a Blob');
            },
          };
          transfers.live.set(id, { ready: true, files: [null, file] });
          const active = matches(await transfers.bytes(id, 1, length));
          const over = await transfers.bytes(id, 1, length - 1).catch(String);
          file.downloaded--;
          const incomplete = await transfers.bytes(id, 1, length).catch(String);
          transfers.live.delete(id);
          transfers.records[id] = { id, metainfo: Uint8Array.from(metainfo), active: false };
          // The trailing empty file starts inside a piece which has not arrived.
          const empty = await transfers.file(id, 3);
          const emptyBytes = await transfers.bytes(id, 3, 0);
          for (let i = 0; i < 3; i++)
            await app.storage.call({
              op: 'put',
              hash: id,
              index: i,
              data: payload.slice(i * piece, (i + 1) * piece),
            });
          const paused = matches(await transfers.bytes(id, 1, length));
          const tooBig = await transfers.bytes(id, 1, length - 1).catch(String);
          const download = await transfers.file(id, 1);
          const delivered =
            download instanceof Blob && matches(new Uint8Array(await download.arrayBuffer()));
          const last = payload.slice(2 * piece);
          last[0] ^= 1;
          await app.storage.call({ op: 'put', hash: id, index: 2, data: last });
          const changed = await transfers.bytes(id, 1, length).catch(String);
          return {
            active,
            reads,
            over,
            incomplete,
            paused,
            tooBig,
            delivered,
            changed,
            empty: empty.size,
            emptyBytes: emptyBytes.length,
          };
        } finally {
          await app.close();
        }
      },
      { id, piece, start, length, metainfo: Array.from(bencode.encode({ info })) },
    );
    expect(result).toMatchObject({
      active: true,
      reads: 1,
      paused: true,
      delivered: true,
      empty: 0,
      emptyBytes: 0,
    });
    expect(result.over).toContain('exceeds limit');
    expect(result.incomplete).toContain('not downloaded and verified');
    expect(result.tooBig).toContain('exceeds limit');
    expect(result.changed).toContain('Piece verification failed');
  } finally {
    await f.close();
  }
});

test('Web signed post waits for metadata without requesting approval, including after reload', async ({
  browser,
}) => {
  const f = await fixture(browser),
    { page, base } = f;
  try {
    await page.goto(base);
    await expect(page.locator('#open-button')).toBeEnabled();
    const id = await page.evaluate(
      async ({ base, identity }) => {
        const service = (window as any).feedtorrentServices,
          s = await service.execute({ kind: 'snapshot' });
        await service.execute({
          kind: 'command',
          command: {
            type: 'configure',
            settings: {
              ...s.settings,
              browser_dht_mode: 'manual',
              browser_gateways: [base],
              webtorrent_trackers: [base.replace('http:', 'ws:') + '/unavailable'],
              webtorrent_stun_server: '',
            },
          },
        });
        return (
          await service.execute({
            kind: 'command',
            command: {
              type: 'follow_post',
              uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
              config: {
                name: 'Genesis fixture',
                mode: 'current_catalog',
                automatic_limit: 8 * 1048576,
              },
            },
          })
        ).id;
      },
      { base, identity },
    );
    const count = page.locator('#new-count'),
      row = page.locator(`#news-list [data-post="${id}"]`);
    await expect(count).toHaveText('1');
    await page.locator('#new-nav').click();
    await expect(row.locator('.news-dot')).toBeVisible();
    await page.locator(`#post-tree .post-link[data-post="${id}"]`).click();
    await expect(page).toHaveURL(base + '/#/posts/' + id);
    await expect(count).toBeHidden();
    await page.locator('#new-nav').click();
    await page.reload();
    await expect(row.locator('.news-read')).toBeVisible();
    await page.locator('#news-unread').click();
    await expect(row).toHaveCount(0);
    await page.locator(`#post-tree .post-link[data-post="${id}"]`).click();
    await expect(page.locator('#post-reader .content-totals [role=status]')).toHaveText(
      'Waiting for metadata',
    );
    await expect(page.getByText('Waiting for metadata', { exact: true })).toHaveCount(1);
    await expect(page.locator('#post-approve')).toBeHidden();
    await page.reload();
    await expect(page.locator('#open-button')).toBeEnabled();
    await expect(page.locator('#post-reader .state')).toHaveText('Waiting for metadata');
    await expect(page.locator('#post-approve')).toBeHidden();
    const actual = await page.evaluate(async (hash: string) => {
      const s = await (window as any).feedtorrentServices.execute({ kind: 'snapshot' });
      return s.transfers.find((t: any) => t.id === hash);
    }, hash);
    expect(actual.state).toBe('Waiting for metadata');
    expect(actual.total).toBe(0);
    expect(actual.files).toEqual([]);
    expect(actual.held).toBe(true);
    const toolbar = page.locator('#post-reader .reader-action-icons'),
      pin = toolbar.getByRole('button', { name: 'Pin', exact: true });
    await expect(toolbar.getByRole('button', { name: 'Show in Folder' })).toHaveCount(0);
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await expect(toolbar.getByRole('button', { name: 'Remove', exact: true })).toBeDisabled();
  } finally {
    await f.close();
  }
});

test('Web builds and reuses catalogs at the maximum page depth', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async (magnet) => {
        const { Storage } = await import('./browser/rpc.js' as string);
        const storage = new Storage();
        try {
          await storage.call({ op: 'init' });
          const source = 'sources/leaf';
          const length = 65537;
          await storage.source(source, new Blob([new Uint8Array(length)]));
          const leaf = {
            kind: 'files',
            name: 'leaf',
            copy: true,
            linked: false,
            files: [{ path: ['leaf'], source, length, modified: 'browser' }],
          };
          const build = (depth: number, previous = {}, page_refs = false) =>
            storage.wasm({
              op: 'build',
              magnet,
              previous,
              page_refs,
              time: 1700000000,
              draft: {
                root: 1,
                pages: Array.from({ length: depth }, (_, index) => ({
                  id: index + 1,
                  title: 'Page ' + (index + 1),
                  body: 'Text',
                  entries: index + 1 < depth ? [{ kind: 'page', page: index + 2 }] : [leaf],
                })),
              },
            });
          const first = await build(64);
          const again = await build(64, first.previous);
          const created = await build(64, {}, true);
          const compact = await build(64, first.previous, true);
          const error = await build(65).then(
            () => '',
            (err: Error) => err.message,
          );
          return {
            count: first.catalogs.length,
            leaf: first.catalogs[0].files.some(
              (file: { source?: string }) => file.source === source,
            ),
            reused: !again.catalogs.length && first.root === again.root,
            references:
              !created.previous &&
              created.root === first.root &&
              !created.reused.length &&
              Object.keys(created.pages).length === 64 &&
              first.catalogs.every(
                ({ id, page }: { id: string; page: number }) =>
                  created.pages[page].hash === id &&
                  created.pages[page].fingerprint === first.previous[page].fingerprint,
              ),
            reusedPages:
              !compact.previous &&
              !compact.catalogs.length &&
              compact.root === first.root &&
              !Object.keys(compact.pages).length &&
              compact.reused,
            error,
          };
        } finally {
          await storage.close();
        }
      },
      'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
    );
    expect(result.count).toBe(64);
    expect(result.leaf).toBe(true);
    expect(result.reused).toBe(true);
    expect(result.references).toBe(true);
    expect(result.reusedPages).toEqual(Array.from({ length: 64 }, (_, i) => String(i + 1)));
    expect(result.error).toContain('beyond 64 levels');
  } finally {
    await f.close();
  }
});

test('Web WASM cannot send source requests to a worker that treats them as checkpoints', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const refused = await f.page.evaluate(async () => {
      const bytes = await fetch('./browser/feedtorrent.wasm').then((r) => r.arrayBuffer());
      // The old worker saved any app_prepare reply without a read_only marker.
      const host = {
        random() {},
        stage_metainfo() {},
        read_file() {
          return -1;
        },
      };
      return WebAssembly.instantiate(bytes, { host }).then(
        () => false,
        (error) => error instanceof WebAssembly.LinkError,
      );
    });
    expect(refused).toBe(true);
  } finally {
    await f.close();
  }
});

test('Web rejects changed sources and preserves verified pieces when seeding', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async (magnet) => {
        const { Storage } = await import('./browser/rpc.js' as string);
        const storage = new Storage();
        try {
          await storage.call({ op: 'init' });
          const source = 'sources/item';
          const files = [{ path: ['a.txt'], source, length: 3, modified: 'browser' }];
          const entries = [{ kind: 'files', files, linked: false, copy: true, name: 'a.txt' }];
          const draft = { root: 1, pages: [{ id: 1, title: 'Root', body: '', entries }] };
          const build = () => storage.wasm({ op: 'build_torrent', name: 'Root', draft });
          const report = (operation: Promise<unknown>) =>
            operation.then(
              () => '',
              (err: Error) => err.message,
            );
          await storage.source(source, new Blob(['abc']));
          const pack = await build();
          const prepare = () =>
            storage.call({
              op: 'prepare',
              metainfo: pack.metainfo,
              files: pack.files,
              pieceLength: 16384,
            });
          await prepare();
          await storage.source(source, new Blob(['abcd']));
          const grew = [
            await report(build()),
            await report(storage.wasm({ op: 'build', magnet, draft, previous: {}, time: 1000 })),
            await report(prepare()),
          ];
          await storage.source(source, new Blob(['xyz']));
          const changed = await report(prepare());
          const bytes = await storage.call({ op: 'get', hash: pack.id, index: 0, length: 3 });
          return { grew, changed, payload: new TextDecoder().decode(bytes) };
        } finally {
          await storage.close();
        }
      },
      'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
    );
    expect(result.grew).toEqual(Array(3).fill('Source file changed'));
    expect(result.changed).toBe('Piece verification failed');
    expect(result.payload).toBe('abc');
  } finally {
    await f.close();
  }
});

test('Web keeps an earlier restoration intact if rechecking the same catalog fails', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async ({ id, metainfo, body }) => {
      const { Storage } = await import('./browser/rpc.js' as string);
      const storage = new Storage();
      try {
        await storage.call({ op: 'init' });
        const namespace = 'c'.repeat(32);
        await storage.call({ op: 'namespace', value: namespace });
        const restore = () =>
          storage.call({
            op: 'restore_sources',
            owner: 'a'.repeat(40),
            metainfo: new Uint8Array(metainfo),
          });
        const data = new Uint8Array(body);
        await storage.call({ op: 'put', hash: id, index: 0, data });
        const {
          files: [saved],
        } = await restore();
        const repeated = await restore();
        data[0] ^= 1;
        await storage.call({ op: 'put', hash: id, index: 0, data });
        const error = await restore().then(() => '', String);
        const original = await storage.call({ op: 'source_blob', name: saved.source });
        const root = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle('feedtorrent-' + namespace);
        const sources = await root.getDirectoryHandle('sources');
        const names = [];
        for await (const name of (sources as any).keys()) names.push('sources/' + name);
        return {
          error,
          text: await original.text(),
          same: repeated.files[0].source === saved.source && !repeated.created.length,
          extra: names.filter((name) => name !== saved.source),
        };
      } finally {
        await storage.close();
      }
    }, textCatalog());
    expect(result.error).toContain('Piece verification failed');
    expect(result.text).toBe('Verified catalog');
    expect(result.same).toBe(true);
    expect(result.extra).toEqual([]);
  } finally {
    await f.close();
  }
});

test('Web releases a cancelled import without touching another unfinished upload', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        const draft = await app.creation({ action: 'create_draft' });
        const start = () =>
          app.execute({
            kind: 'import_start',
            owner: { kind: 'creation', id: draft.id },
            revision: draft.revision,
            page: draft.draft.root,
            files: [{ path: ['note'], size: 3 }],
          });
        const kept = await start(),
          cancelled = await start();
        for (const { id } of [kept, cancelled])
          await app.upload(id, 0, new Blob(['abc']), new AbortController().signal, () => {});
        await app.execute({ kind: 'import_cancel', id: cancelled.id });
        const root = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle('feedtorrent-' + app.data.storage_namespace);
        const sources = await root.getDirectoryHandle('sources');
        const names = [];
        for await (const name of (sources as any).keys()) names.push('sources/' + name);
        await app.execute({ kind: 'import_commit', id: kept.id });
        const { draft: saved } = await app.creation({ action: 'get_draft', id: draft.id });
        const name = saved.pages[0].entries[0].files[0].source;
        const data = await app.storage.call({ op: 'source_blob', name });
        return { text: await data.text(), onlySaved: names.length === 1 && names[0] === name };
      } finally {
        await app.close();
      }
    });
    expect(result).toEqual({ text: 'abc', onlySaved: true });
  } finally {
    await f.close();
  }
});

test('Web retries the same import after failing to close a source', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    await f.context.route(storageWorkerURL, async (route) => {
      const response = await route.fetch();
      const fault = `
        const reader = FileSystemSyncAccessHandle.prototype;
        const closeSource = reader.close;
        reader.close = function () {
          reader.close = closeSource;
          throw Error('Close interrupted');
        };
      `;
      await route.fulfill({ response, body: fault + (await response.text()) });
    });
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        const draft = await app.creation({ action: 'create_draft' });
        const { id } = await app.execute({
          kind: 'import_start',
          owner: { kind: 'creation', id: draft.id },
          revision: draft.revision,
          page: draft.draft.root,
          files: [{ path: ['note'], size: 3 }],
        });
        await app.upload(id, 0, new File(['abc'], 'note'), new AbortController().signal, () => {});
        const commit = () => app.execute({ kind: 'import_commit', id });
        const error = await commit().catch((e: Error) => e.message);
        const before = await app.creation({ action: 'get_draft', id: draft.id });
        const retry = await commit();
        const after = await app.creation({ action: 'get_draft', id: draft.id });
        return { error, before: before.revision, retry: retry.revision, after: after.revision };
      } finally {
        await app.close();
      }
    });
    expect(result).toEqual({ error: 'Close interrupted', before: 1, retry: 2, after: 2 });
  } finally {
    await f.close();
  }
});

test('Web imports the manifest supplied at start even if the caller reuses it', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        const draft = await app.creation({ action: 'create_draft' });
        const files = [{ path: ['note'], size: 3 }];
        const start = app.execute({
          kind: 'import_start',
          owner: { kind: 'creation', id: draft.id },
          revision: draft.revision,
          page: draft.draft.root,
          files,
        });
        files[0].path[0] = 'other';
        const { id } = await start;
        await app.upload(id, 0, new File(['abc'], 'note'), new AbortController().signal, () => {});
        files[0].size = 4;
        const saved = await app.execute({ kind: 'import_commit', id });
        const file = saved.draft.pages[0].entries[0].files[0];
        const size = await app.storage.call({ op: 'source_size', name: file.source });
        return { path: file.path, length: file.length, size };
      } finally {
        await app.close();
      }
    });
    expect(result).toEqual({ path: ['note'], length: 3, size: 3 });
  } finally {
    await f.close();
  }
});

test('Web bounds open files when OPFS repeatedly refuses eviction', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    await f.context.route(storageWorkerURL, async (route) => {
      const response = await route.fetch();
      const fault = `
        const files = FileSystemFileHandle.prototype;
        const open = files.createSyncAccessHandle;
        const reader = FileSystemSyncAccessHandle.prototype;
        const closeSource = reader.close;
        let opened = 0, failures = 2;
        files.createSyncAccessHandle = async function (...args) {
          const handle = await open.apply(this, args);
          opened++;
          return handle;
        };
        reader.close = function () {
          if (failures-- > 0) throw Error('Busy with ' + opened + ' handles');
          closeSource.call(this);
          opened--;
        };
      `;
      await route.fulfill({ response, body: fault + (await response.text()) });
    });
    const result = await f.page.evaluate(async () => {
      const { Storage } = await import('./browser/rpc.js' as string);
      const storage = new Storage();
      try {
        await storage.call({ op: 'init' });
        const write = (i: number) => storage.source('sources/item' + i, new Blob(['ok']));
        for (let i = 0; i < 48; i++) await write(i);
        const first = await write(48).catch(String);
        const second = await write(49).catch(String);
        await write(49);
        return { first, second, oldest: await (await storage.sourceBlob('sources/item0')).text() };
      } finally {
        await storage.close();
      }
    });
    expect(result).toEqual({
      first: 'Error: Busy with 48 handles',
      second: 'Error: Busy with 48 handles',
      oldest: 'ok',
    });
  } finally {
    await f.close();
  }
});

test('Web retries an inaccessible piece instead of treating it as missing', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    await f.context.route(storageWorkerURL, async (route) => {
      const response = await route.fetch();
      const busy = `
        const reader = FileSystemSyncAccessHandle.prototype;
        const read = reader.read;
        reader.read = function() {
          reader.read = read;
          throw new DOMException('File busy', 'NotReadableError');
        };
      `;
      await route.fulfill({ response, body: busy + (await response.text()) });
    });
    const result = await f.page.evaluate(async ({ id, body, metainfo }) => {
      const { Storage } = await import('./browser/rpc.js' as string);
      const storage = new Storage();
      try {
        await storage.call({ op: 'init' });
        const verify = () => storage.call({ op: 'cached', id, metainfo: new Uint8Array(metainfo) });
        const missing = await verify();
        await storage.call({ op: 'put', hash: id, index: 0, data: new Uint8Array(body) });
        const error = await verify().catch(String);
        const available = await verify();
        return { missing: missing.files[0].ready, error, ready: available.files[0].ready };
      } finally {
        await storage.close();
      }
    }, textCatalog());
    expect(result).toEqual({ missing: false, error: 'Error: File busy', ready: true });
  } finally {
    await f.close();
  }
});

test('Web handles partial OPFS reads without accepting incomplete sources', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    await f.context.route(storageWorkerURL, async (route) => {
      const response = await route.fetch();
      const partial = `
        const read = FileSystemSyncAccessHandle.prototype.read;
        FileSystemSyncAccessHandle.prototype.read = function (bytes, options) {
          return read.call(this, bytes.subarray(0, 7), options);
        };
      `;
      await route.fulfill({ response, body: partial + (await response.text()) });
    });
    const data = Array.from(
      bencode.encode({
        info: {
          name: 'leaf',
          length: 3,
          'piece length': 16384,
          pieces: createHash('sha1').update('abc').digest(),
        },
      }),
    );
    const result = await f.page.evaluate(async (data) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      const { storage } = app;
      try {
        const source = 'sources/item';
        const bytes = Uint8Array.from(data);
        await storage.source(source, new Blob([bytes]));
        const read = (length: number) =>
          storage.call({ op: 'source_read', name: source, offset: 2, length });
        const part = Array.from(await read(14));
        const eof = await read(data.length).then(
          () => '',
          (e: Error) => e.message,
        );
        const recover = async (name: string, entries: object[]) => {
          const { id, revision, draft } = await app.creation({ action: 'create_draft' });
          draft.pages[0].entries = entries;
          const saved = await app.creation({
            action: 'save_draft',
            id,
            revision,
            draft,
            post: true,
            copy_files: true,
          });
          const result = await app.core({
            kind: 'import_files',
            owner_kind: 'creation',
            id,
            revision: saved.revision,
            page: draft.root,
            files: [{ path: [name], source, length: data.length, modified: 'browser' }],
          });
          return result.draft.pages[0].entries[0];
        };
        const imported = await recover('new.torrent', []);
        const saved = await recover('note.txt', [{ kind: 'torrent', name: 'old.torrent', data }]);
        await storage.source(source, new Blob([bytes, 'x']));
        const changed = await recover('new.torrent', []).then(
          () => '',
          (e: Error) => e.message,
        );
        return { part, eof, imported, saved, changed };
      } finally {
        await app.close();
      }
    }, data);
    expect(result.part).toEqual(data.slice(2, 16));
    expect(result.eof).toContain('Source file is incomplete');
    expect(result.imported.data.source).toBe('sources/item');
    expect(result.saved.kind).toBe('stored_torrent');
    expect(result.saved.data.sha256).toBe(result.imported.data.sha256);
    expect(result.changed).toContain('Source file changed');
  } finally {
    await f.close();
  }
});

test('Web reports import failures in draft order when a source has changed', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const errors = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = new BrowserApp();
      try {
        await app.start({ deferBackground: true });
        await app.storage.source('sources/bad', new Blob(['bad']));
        await app.storage.source('sources/short', new Blob(['ab']));
        const { id, revision, draft } = await app.creation({ action: 'create_draft' });
        const attempt = (first: string, second: string, secondLength = 3) =>
          app
            .core({
              kind: 'import_files',
              owner_kind: 'creation',
              id,
              revision,
              page: draft.root,
              files: [first, second].map((source, i) => ({
                source: 'sources/' + source,
                path: [i + '.torrent'],
                length: i === 0 ? 3 : secondLength,
                modified: 'browser',
              })),
            })
            .then(
              () => '',
              (e: Error) => e.message,
            );
        return [
          await attempt('bad', 'short'),
          await attempt('short', 'bad'),
          await attempt('bad', 'bad', 4),
        ];
      } finally {
        await app.close();
      }
    });
    expect(errors).toEqual([
      'Invalid .torrent: 0.torrent',
      'Source file changed',
      'Invalid .torrent: 0.torrent',
    ]);
  } finally {
    await f.close();
  }
});

test('Web checks unconverted files before binding a saved post without edits', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const info = {
      name: 'note',
      length: 3,
      'piece length': 16384,
      pieces: createHash('sha1').update('abc').digest(),
    };
    const result = await f.page.evaluate(
      async (files) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const old = new BrowserApp(),
          app = new BrowserApp();
        const ids: string[] = [];
        try {
          await old.start({ deferBackground: true });
          for (const _ of files) ids.push((await old.creation({ action: 'create_draft' })).id);
          const row = await old.storage.call({ op: 'load' });
          const saved = JSON.parse(row.application);
          // Earlier Web versions could leave an ordinary .torrent in a Post draft.
          for (const [i, bytes] of files.entries()) {
            const source = 'sources/saved-' + i;
            await old.storage.source(source, new Blob([new Uint8Array(bytes)]));
            saved.creation.drafts[ids[i]].draft.pages[0].entries = [
              {
                kind: 'files',
                name: 'saved.torrent',
                linked: false,
                copy: true,
                files: [
                  { path: ['saved.torrent'], source, length: bytes.length, modified: 'browser' },
                ],
              },
            ];
          }
          await old.storage.call({
            op: 'save',
            state: { ...row, application: JSON.stringify(saved) },
          });
        } finally {
          await old.close();
        }
        try {
          await app.start({ deferBackground: true });
          const get = (id: string) => app.creation({ action: 'get_draft', id });
          const password = 'local test password';
          const bind = async (id: string, revision: number) =>
            app.creation({ action: 'bind_post', id, revision, password, confirmation: password });
          const before = await get(ids[0]);
          const error = await bind(ids[0], before.revision).then(
            () => '',
            (e: Error) => e.message,
          );
          const after = await get(ids[0]);
          // A title edit still needs to save before switching back to Regular.
          const save = (revision: number, post: boolean, draft: typeof after.draft) =>
            app.creation({
              action: 'save_draft',
              id: ids[0],
              revision,
              copy_files: true,
              post,
              draft,
            });
          const changed = structuredClone(after.draft);
          changed.pages[0].title = 'Edited';
          const edited = await save(after.revision, true, changed);
          const regular = await save(edited.revision, false, edited.draft);
          const next = await bind(ids[1], (await get(ids[1])).revision);
          const post = await app.publishing({ action: 'get_post', id: next.id });
          return { error, before, after, regular, entry: post.draft.pages[0].entries[0] };
        } finally {
          await app.close();
        }
      },
      [
        Array.from(bencode.encode({ info: { ...info, private: 1 } })),
        Array.from(bencode.encode({ info })),
      ],
    );
    expect(result.error).toContain('Private torrents');
    expect(result.after).toEqual(result.before);
    expect(result.regular.post).toBe(false);
    expect(result.regular.draft.pages[0].title).toBe('Edited');
    expect(result.regular.draft.pages[0].entries).toEqual(result.before.draft.pages[0].entries);
    expect(result.entry.kind).toBe('stored_torrent');
    expect(result.entry.data.source).toBe('sources/saved-1');
  } finally {
    await f.close();
  }
});

test('Web switching a regular draft to Post validates saved torrent files before committing', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const { page, base } = f;
    const info = {
      name: 'file.txt',
      length: 3,
      'piece length': 16384,
      pieces: createHash('sha1').update('abc').digest(),
    };
    await page.goto(base + '/#/library');
    await expect(page.locator('#open-button')).toBeEnabled();
    const regular = page.locator('#creation-regular');
    const entries = page.locator('#creation-entries');
    const upload = async (name: string, buffer: Buffer) => {
      await page.locator('#creation-add-files-files').setInputFiles({
        name,
        buffer,
        mimeType: 'application/octet-stream',
      });
      await expect(entries).toContainText(name);
      await expect(page.locator('#creation-add-files')).toBeEnabled();
    };
    const draft = () =>
      page.evaluate(() =>
        (window as any).feedtorrentServices.execute({
          kind: 'creation',
          command: { action: 'get_draft', id: location.hash.split('/')[2] },
        }),
      );
    for (const [file, error] of [
      [Buffer.from('bad'), 'Invalid .torrent'],
      [Buffer.from(bencode.encode({ info: { ...info, private: 1 } })), 'Private torrents'],
      [Buffer.from(bencode.encode({ info })), ''],
    ] as const) {
      const previous = page.url();
      await page.locator('#post-add').click();
      await expect(page).toHaveURL(
        (url) => url.hash.startsWith('#/create/') && url.href !== previous,
      );
      await regular.check();
      await expect(page.locator('#creation-add-files')).toBeEnabled();
      await upload('saved.ToRrEnT', file);
      const before = await draft();
      expect(before.post).toBe(false);
      await page.reload();
      await expect(entries).toContainText('saved.ToRrEnT');
      await page.locator('#creation-post').click();
      await expect(page.locator('#creation-add-files')).toBeEnabled();
      if (error) {
        expect(await draft()).toEqual(before);
        await expect(page.locator('#creation-error')).toContainText(error);
        await expect(regular).toBeChecked();
      } else {
        const after = await draft();
        expect(after.post).toBe(true);
        const entry = after.draft.pages[0].entries[0];
        expect(entry.kind).toBe('stored_torrent');
        expect(entry.data.source).toBe(before.draft.pages[0].entries[0].files[0].source);
        expect(entry.data.sha256).toBe(createHash('sha256').update(file).digest('hex'));
      }
      await upload('more.txt', Buffer.from('ok'));
      await page.reload();
      await expect(entries).toContainText('more.txt');
      expect((await draft()).draft.pages[0].entries).toHaveLength(2);
    }
  } finally {
    await f.close();
  }
});

for (const timing of ['before', 'after']) {
  test(
    'Web legacy draft alias resolves ' + timing + ' import completion without losing the revision',
    async ({ browser }) => {
      const f = await fixture(browser),
        { page, base } = f;
      try {
        const { state, draft: id } = JSON.parse(await readFile('dev/fixtures/web-v1.json', 'utf8')),
          canonical = base + '/#/create/' + id + '00000000';
        await page.goto(base + '/empty');
        await page.evaluate(async (drafts) => {
          const { Storage } = await import('./browser/rpc.js' as string),
            storage = new Storage();
          try {
            await storage.call({ op: 'init' });
            await storage.call({
              op: 'save',
              state: {
                version: 1,
                drafts,
                transfers: {},
                retained: {},
                storage_namespace: crypto.randomUUID().replaceAll('-', ''),
              },
            });
          } finally {
            await storage.close();
          }
        }, state.drafts);
        const alias = base + '/#/create/' + id;
        await page.goto(alias);
        const body = page.locator('#creation-body');
        await expect(body).toHaveValue(/Unfinished legacy draft/);
        await expect(page).toHaveURL(canonical);
        // Hold the real upload and the read reply independently, before the next list can repair the editor.
        await page.evaluate((id) => {
          const w = window as any,
            service = w.feedtorrentServices,
            { upload, execute } = service,
            uploading = new Promise<void>((resolve) => (w.resumeUpload = resolve)),
            reading = new Promise<void>((resolve) => (w.resumeRead = resolve));
          service.upload = async (...args: any[]) => {
            w.uploading = true;
            await uploading;
            return upload(...args);
          };
          service.execute = async (op: any, ...args: any[]) => {
            if (w.reading && op.kind === 'creation' && op.command.action === 'list')
              return new Promise(() => {});
            const reply = await execute(op, ...args);
            if (
              op.kind === 'creation' &&
              op.command.action === 'get_draft' &&
              op.command.id === id
            ) {
              w.reading = true;
              await reading;
            }
            if (op.kind === 'import_commit') w.committed = true;
            return reply;
          };
        }, id);
        await page.locator('#creation-add-files-files').setInputFiles({
          name: 'file.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('file'),
        });
        await page.waitForFunction(() => (window as any).uploading);
        await page.locator('#post-add').click();
        await expect(body).toHaveValue('');
        await page.goto(alias);
        await page.waitForFunction(() => (window as any).reading);
        if (timing === 'before') {
          await page.evaluate(() => (window as any).resumeRead());
          await expect(page).toHaveURL(canonical);
          await expect(page.locator('#creation-submit')).toHaveAttribute('aria-label', 'Cancel');
        }
        await page.evaluate(() => (window as any).resumeUpload());
        await page.waitForFunction(() => (window as any).committed);
        if (timing === 'after') await page.evaluate(() => (window as any).resumeRead());
        await expect(page).toHaveURL(canonical);
        await expect(page.locator('#creation-entries')).toContainText('file.txt');
        await body.fill('After import');
        await expect(page.locator('#creation-status')).toHaveText('Draft saved');
        await page.reload();
        await expect(body).toHaveValue('After import');
        await expect(page.locator('#creation-entries')).toContainText('file.txt');
      } finally {
        await f.close();
      }
    },
  );
}

test('Web v2 permission migration commits atomically and preserves namespace, bytes, keys and drafts', async ({
  browser,
}) => {
  const f = await fixture(browser),
    { page, context, base } = f;
  try {
    await page.goto(base + '/empty');
    const original = await page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string),
        app = new BrowserApp();
      await app.start();
      const password = 'authorization migration';
      await app.execute({
        kind: 'publishing',
        command: { action: 'create_key', password, confirmation: password },
      });
      await app.execute({
        kind: 'publishing',
        command: { action: 'create_post', title: 'Keep this draft' },
      });
      await app.close();
      const { Storage } = await import('./browser/rpc.js' as string),
        storage = new Storage();
      try {
        await storage.call({ op: 'init' });
        const state = await storage.call({ op: 'load' });
        state.version = 2;
        state.retained = {};
        await storage.call({ op: 'namespace', value: state.storage_namespace });
        await storage.call({
          op: 'put',
          hash: '9'.repeat(40),
          index: 0,
          data: new Uint8Array([9, 8, 7]),
        });
        await storage.call({ op: 'save', state });
        return state;
      } finally {
        await storage.close();
      }
    });
    const fault = async (route: any) => {
      const response = await route.fetch(),
        source = await response.text();
      await route.fulfill({
        response,
        body: source.replace(
          "case 'save':",
          "case 'save':if(v.state.version===4)throw new DOMException('Migration quota','QuotaExceededError');",
        ),
      });
    };
    await context.route(storageWorkerURL, fault);
    const failure = await page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string),
        app = new BrowserApp();
      try {
        await app.start();
        return '';
      } catch (e) {
        return String(e);
      } finally {
        await app.close();
      }
    });
    expect(failure).toMatch(/storage|quota|space/i);
    const preserved = await page.evaluate(async () => {
      const { Storage } = await import('./browser/rpc.js' as string),
        storage = new Storage();
      try {
        await storage.call({ op: 'init' });
        return await storage.call({ op: 'load' });
      } finally {
        await storage.close();
      }
    });
    expect(preserved).toEqual(original);
    await context.unroute(storageWorkerURL, fault);
    const migrated = await page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string),
        app = new BrowserApp();
      try {
        await app.start();
        const snapshot = await app.snapshot(),
          state = await app.storage.call({ op: 'load' }),
          bytes = await app.storage.call({
            op: 'get',
            hash: '9'.repeat(40),
            index: 0,
            offset: 0,
            length: 3,
          });
        return { state, bytes: Array.from(bytes), snapshot };
      } finally {
        await app.close();
      }
    });
    expect(migrated.state.version).toBe(4);
    expect(migrated.state.storage_namespace).toBe(original.storage_namespace);
    expect(migrated.bytes).toEqual([9, 8, 7]);
    expect(migrated.snapshot.publishing.has_key).toBe(true);
    expect(migrated.snapshot.publishing.posts.some((p: any) => p.title === 'Keep this draft')).toBe(
      true,
    );
    const permissions = await page.evaluate(async () => {
      const { migrateStorage } = await import('./browser/storage-state.js' as string);
      const old = {
        version: 2,
        transfers: {
          a: { authorized: true, active: false, owners: [] },
          b: { authorized: false, active: true, owners: [] },
        },
        retained: { c: { authorized: false, active: false, owners: ['restoring:own'] } },
        storage_namespace: 'a'.repeat(32),
      };
      const next = migrateStorage(old, 'b'.repeat(32));
      return { old, next };
    });
    expect(permissions.old.transfers.a.authorized).toBe(true);
    expect(permissions.next.transfers.a.payload_enabled).toBe(true);
    expect(permissions.next.transfers.a.permission).toBe('policy');
    expect(permissions.next.transfers.a.active).toBe(false);
    expect(permissions.next.transfers.b.payload_enabled).toBe(false);
    expect(permissions.next.retained.c.permission).toBe('recovery');
    expect(permissions.next.retained.c.active).toBe(false);
    expect(permissions.next.transfers.a).not.toHaveProperty('authorized');
  } finally {
    await f.close();
  }
});

test('Web invalid post metadata reports Error without releasing its payload', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const info = {
        length: 3,
        name: 'invalid-post',
        'piece length': 16384,
        pieces: createHash('sha1').update('abc').digest(),
      },
      metainfo = Array.from(bencode.encode({ info })),
      id = createHash('sha1').update(bencode.encode(info)).digest('hex');
    f.setPointer(signedRecord(id, 1));
    await f.page.goto(f.base + '/empty');
    await f.page.evaluate(
      async ({ base, identity, metainfo }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string),
          app = ((window as any).testApp = new BrowserApp());
        await app.start();
        await app.execute({
          kind: 'command',
          command: {
            type: 'configure',
            settings: {
              ...app.domain.settings,
              browser_dht_mode: 'manual',
              browser_gateways: [base],
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          },
        });
        // Supply the exact received metainfo at the transport boundary; validation stays real.
        const add = app.transfers.add.bind(app.transfers);
        app.transfers.add = (_input: any, options: any) => add(new Uint8Array(metainfo), options);
        await app.execute({
          kind: 'command',
          command: {
            type: 'follow_post',
            uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
            config: {
              name: 'Invalid post fixture',
              mode: 'current_catalog',
              automatic_limit: 8 * 1048576,
            },
          },
        });
      },
      { base: f.base, identity, metainfo },
    );
    await expect
      .poll(() =>
        f.page.evaluate(async (id: string) => {
          const s = await (window as any).testApp.snapshot();
          return s.transfers.find((t: any) => t.id === id)?.state;
        }, id),
      )
      .toBe('Error');
    const actual = await f.page.evaluate(async (id: string) => {
      const app = (window as any).testApp,
        s = await app.snapshot();
      return {
        transfer: s.transfers.find((t: any) => t.id === id),
        enabled: app.data.transfers[id].payload_enabled,
      };
    }, id);
    expect(actual.enabled).toBe(false);
    expect(actual.transfer.held).toBe(true);
    expect(actual.transfer.error).not.toBe('');
    await f.page.evaluate(() => (window as any).testApp.close());
  } finally {
    await f.close();
  }
});

test('Web inspects only the requested torrent variant on the selected draft page', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const info = { length: 1, name: 'x', 'piece length': 16384, pieces: Buffer.alloc(20, 7) };
    const infohash = createHash('sha1').update(bencode.encode(info)).digest('hex');
    const files = ['first', 'second', 'child'].map((comment) =>
      Array.from(bencode.encode({ info, comment })),
    );
    const result = await f.page.evaluate(
      async ({ infohash, files }) => {
        Object.defineProperty(String.prototype, 'toWellFormed', {
          value: undefined,
          configurable: true,
        });
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        const publish = (command: object) => app.execute({ kind: 'publishing', command });
        try {
          const password = 'reader test passphrase';
          await publish({ action: 'create_key', password, confirmation: password });
          const { id } = await publish({ action: 'create_post', title: 'Mine' });
          const entry = (i: number) => ({ kind: 'torrent', name: i + '.torrent', data: files[i] });
          await publish({
            action: 'save_draft',
            id,
            revision: 1,
            draft: {
              root: 1,
              pages: [
                {
                  id: 1,
                  title: 'Mine',
                  body: '',
                  entries: [entry(0), entry(1), { kind: 'page', page: 2 }],
                },
                { id: 2, title: 'Child', body: '', entries: [entry(2)] },
              ],
            },
          });
          const { draft } = await publish({ action: 'get_post', id });
          const before = await app.storage.call({ op: 'load' });
          const inspect = (page: number, sha256?: string) =>
            publish({ action: 'inspect_entry', id, page, infohash, sha256 });
          const second = draft.pages[0].entries[1].data.sha256;
          const first = await inspect(1);
          const exact = await inspect(1, second);
          const mismatch = await Promise.all(
            [
              inspect(2, second),
              inspect(1, ''),
              publish({ action: 'inspect_entry', id, page: 1, infohash, sha256: NaN }),
              inspect(1, '\ud800'),
              publish({ action: 'inspect_entry', id, page: 1, infohash, sha256: Infinity }),
            ].map((request) =>
              request.then(
                () => null,
                (e) => e.message,
              ),
            ),
          );
          return {
            first: first.source,
            exact: exact.source,
            mismatch,
            unchanged: before.application === (await app.storage.call({ op: 'load' })).application,
            transfers: (await app.snapshot()).transfers.length,
          };
        } finally {
          await app.close();
        }
      },
      { infohash, files },
    );
    expect(result).toEqual({
      first: files[0],
      exact: files[1],
      mismatch: Array(5).fill('Torrent reference unavailable'),
      unchanged: true,
      transfers: 0,
    });
  } finally {
    await f.close();
  }
});

test('Web moves v3 metainfo to OPFS atomically and reads only on use', async ({ browser }) => {
  const f = await fixture(browser),
    { page, context, base } = f;
  const info = { length: 1, name: 'x', 'piece length': 16384, pieces: Buffer.alloc(20, 7) };
  const bytes = Array.from(bencode.encode({ info }));
  const infohash = createHash('sha1').update(bencode.encode(info)).digest('hex');
  const sha256 = createHash('sha256').update(Buffer.from(bytes)).digest('hex');
  try {
    await page.goto(base + '/empty');
    const id = await page.evaluate(async (bytes) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string),
        app = new BrowserApp();
      try {
        await app.start({ deferBackground: true });
        const password = 'migration test';
        await app.core({
          kind: 'publishing',
          command: { action: 'create_key', password, confirmation: password },
        });
        await app.core({ kind: 'publishing', command: { action: 'create_post', title: 'Local' } });
        const state = await app.storage.call({ op: 'load' }),
          saved = JSON.parse(state.application);
        const id = Object.keys(saved.library.posts)[0];
        saved.library.posts[id].draft.pages[0].entries = [
          { kind: 'torrent', name: 'one.torrent', data: bytes },
          {
            kind: 'torrent',
            name: 'two.torrent',
            data: bytes,
            original: {
              source: 'sources/missing',
              path: ['two.torrent'],
              modified: 'browser',
              length: bytes.length,
            },
          },
        ];
        await app.storage.call({
          op: 'save',
          state: { ...state, version: 3, application: JSON.stringify(saved) },
        });
        return id;
      } finally {
        await app.close();
      }
    }, bytes);
    const fault = async (route: any) => {
      const response = await route.fetch(),
        source = await response.text();
      await route.fulfill({
        response,
        body: source.replace("case 'save':", "case 'save':throw Error('migration aborted');"),
      });
    };
    await context.route(storageWorkerURL, fault);
    const failed = await page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string),
        app = new BrowserApp();
      try {
        await app.start({ deferBackground: true });
        return '';
      } catch (error) {
        return String(error);
      } finally {
        await app.close();
      }
    });
    expect(failed).toContain('migration aborted');
    await context.unroute(storageWorkerURL, fault);
    const result = await page.evaluate(
      async ({ id, infohash, bytes }) => {
        const { Storage } = await import('./browser/rpc.js' as string),
          storage = new Storage();
        await storage.call({ op: 'init' });
        const previous = await storage.call({ op: 'load' });
        await storage.close();
        const { BrowserApp } = await import('./browser/runtime.js' as string),
          app = new BrowserApp();
        try {
          await app.start({ deferBackground: true });
          const row = await app.storage.call({ op: 'load' });
          const post = await app.publishing({ action: 'get_post', id });
          const entries = post.draft.pages[0].entries;
          const source = entries[0].data.source;
          const preview = await app.publishing({ action: 'inspect_entry', id, page: 1, infohash });
          const built = await app.storage.wasm({
            op: 'build',
            draft: post.draft,
            magnet: app.domain.publishing.posts.find((p: any) => p.id === id).magnet,
            previous: {},
            time: 1700000000,
          });
          const task = await app.execute({
            kind: 'import_start',
            owner: { kind: 'own', id },
            page: 1,
            revision: post.revision,
            files: [{ path: ['three.torrent'], size: bytes.length }],
          });
          await app.upload(
            task.id,
            0,
            new Blob([new Uint8Array(bytes)]),
            new AbortController().signal,
            () => {},
          );
          const imported = await app.execute({ kind: 'import_commit', id: task.id });
          const damaged = Uint8Array.from(bytes);
          damaged[damaged.length - 3] ^= 1;
          await app.storage.call({
            op: 'source_write',
            name: source,
            offset: 0,
            data: damaged,
            total: damaged.length,
          });
          return {
            previous: previous.version,
            old: JSON.parse(previous.application).library.posts[id].draft.pages[0].entries[0].data,
            version: row.version,
            entries: JSON.parse(row.application).library.posts[id].draft.pages[0].entries,
            keep: app.domain.sources,
            ids: post.torrent_ids,
            preview: preview.source,
            root: built.root,
            imported: imported.draft.pages[0].entries[2],
          };
        } finally {
          await app.close();
        }
      },
      { id, infohash, bytes },
    );
    expect(result.previous).toBe(3);
    expect(result.old).toEqual(bytes);
    expect(result.version).toBe(4);
    expect(result.entries[0]).toMatchObject({
      kind: 'stored_torrent',
      data: { length: bytes.length, sha256, infohash },
    });
    expect(result.entries[1].data).toEqual(result.entries[0].data);
    expect(result.keep).toContain(result.entries[0].data.source);
    expect(result.ids.map((v: any) => v.infohash)).toEqual([infohash, infohash]);
    expect(result.preview).toEqual(bytes);
    expect(result.root).toMatch(/^[a-f0-9]{40}$/);
    expect(result.imported.kind).toBe('stored_torrent');
    expect(result.imported.data.source).toBe(result.imported.original.source);
    const after = await page.evaluate(
      async ({ id, infohash }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string),
          app = new BrowserApp();
        try {
          await app.start({ deferBackground: true });
          const post = await app.publishing({ action: 'get_post', id });
          const errors = [];
          for (const run of [
            () => app.publishing({ action: 'inspect_entry', id, page: 1, infohash }),
            () =>
              app.storage.wasm({ op: 'build', draft: post.draft, previous: {}, time: 1700000000 }),
          ])
            try {
              await run();
            } catch (e) {
              errors.push(String(e));
            }
          // Release open OPFS handles, then simulate losing the source directory
          // while the application is open. An inspection must not recreate it.
          await app.storage.call({ op: 'prune_sources', keep: [] });
          const root = await (
            await navigator.storage.getDirectory()
          ).getDirectoryHandle('feedtorrent-' + app.data.storage_namespace);
          await root.removeEntry('sources', { recursive: true });
          const missing = await app
            .publishing({ action: 'inspect_entry', id, page: 1, infohash })
            .then(
              () => false,
              () => true,
            );
          const absent = await root.getDirectoryHandle('sources').then(
            () => false,
            (error) => error.name === 'NotFoundError',
          );
          return { count: post.torrent_ids.length, errors, missing, absent };
        } finally {
          await app.close();
        }
      },
      { id, infohash },
    );
    expect(after.count).toBe(3);
    expect(after.errors).toHaveLength(2);
    for (const error of after.errors) expect(error).toMatch(/metadata does not match/);
    expect(after.missing).toBe(true);
    expect(after.absent).toBe(true);
  } finally {
    await f.close();
  }
});

function linkedCatalog() {
  const sha = (bytes: Uint8Array) => createHash('sha1').update(bytes).digest();
  const childData = Buffer.from('Model payload');
  const child = {
    name: 'model.bin',
    length: childData.length,
    'piece length': 16384,
    pieces: sha(childData),
  };
  const childId = sha(bencode.encode(child)).toString('hex');
  const childBytes = Buffer.from(bencode.encode({ info: child }));
  const files = [
    {
      path: ['metadata', 'body.md'],
      bytes: Buffer.from(`[Model](model.torrent) · [Magnet](magnet:?xt=urn:btih:${childId})`),
    },
    { path: ['model.torrent'], bytes: childBytes },
  ];
  const info = {
    name: 'Local catalog',
    'piece length': 16384,
    pieces: sha(Buffer.concat(files.map((f) => f.bytes))),
    files: files.map((f) => ({ path: f.path, length: f.bytes.length, sha1: sha(f.bytes) })),
    bep49: {},
  };
  const catalog = sha(bencode.encode(info)).toString('hex');
  const pack = {
    metainfo: Array.from(bencode.encode({ info })),
    files: files.map((f) => ({ path: f.path, data: Array.from(f.bytes) })),
  };
  return { pack, catalog, childId, bytes: Array.from(childBytes), payload: Array.from(childData) };
}

test('Web keeps files referenced by a paused catalog when saving and verification fail', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const { catalog, pack, childId, bytes } = linkedCatalog();
    const result = await f.page.evaluate(
      async ({ catalog, pack, childId, bytes }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        try {
          await app.command({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          });
          const { transfers, storage } = app;
          const record = await transfers.seed(pack, null);
          await app.core({ kind: 'pin', id: catalog });
          const child = await transfers.add(new Uint8Array(bytes));
          await transfers.open(child);
          const preview = (id = childId) =>
            app.command({ type: 'preview_removal', target: { kind: 'unpin', id } });
          const call = storage.call.bind(storage);
          let failSave = true;
          storage.call = async (request: any) => {
            if (
              failSave &&
              request.op === 'save' &&
              request.state.transfers[catalog]?.active === false
            ) {
              failSave = false;
              throw Error('Pause quota');
            }
            if (request.op === 'cached' || request.op === 'cached_step')
              throw Error('Check unavailable');
            return call(request);
          };
          const pause = await app.command({ type: 'pause', id: catalog }).catch(String);
          const unavailable = await preview().catch(String);
          const own = await preview(catalog);
          storage.call = call;
          await app.save();
          const removal = await preview();
          return {
            pause,
            unavailable,
            own,
            removal,
            view: transfers.view(record),
            live: transfers.live.has(catalog),
          };
        } finally {
          await app.close();
        }
      },
      { catalog, pack, childId, bytes },
    );
    expect(result).toMatchObject({
      pause: 'Error: Pause quota',
      unavailable: expect.stringContaining('Check unavailable'),
      own: { deleting: [catalog] },
      live: false,
      view: { state: 'Paused', active: false, progress: 1 },
      removal: { deleting: [], protected: [childId] },
    });
  } finally {
    await f.close();
  }
});

for (const checkpoint of ['current', 'old reverted', 'old edited', 'old unavailable'])
  test(
    'Web accepts the next update after undoing an edit to a restored torrent entry ' + checkpoint,
    async ({ browser }) => {
      const f = await fixture(browser);
      try {
        await f.page.goto(f.base + '/empty');
        const result = await f.page.evaluate(
          async ({ first, second, checkpoint }) => {
            const { BrowserApp } = await import('./browser/runtime.js' as string);
            let app = await new BrowserApp().start({ deferBackground: true });
            try {
              app.restorations.pump = () => {};
              app.following.pump = async () => {};
              await app.command({
                type: 'configure',
                settings: {
                  ...app.domain.settings,
                  webtorrent_trackers: [],
                  webtorrent_stun_server: '',
                },
              });
              const password = 'Restore and synchronize';
              await app.core({
                kind: 'publishing',
                command: { action: 'create_key', password, confirmation: password },
              });
              const vault = JSON.parse(app.data.application).library.vault;
              const sign = (hash: string, sequence: string) =>
                app.storage.wasm({ op: 'sign', vault, password, sequence, salt: '', hash });
              const firstRecord = await sign(first.id, '1');
              app.network.lookup = async () => firstRecord;
              await app.transfers.seed({
                metainfo: first.metainfo,
                files: [{ path: ['metadata', 'body.md'], data: first.body }],
              });
              await app.core({ kind: 'pin', id: first.id });
              const { id } = await app.recoverProfile();
              const restore = async () => {
                await app.restorations.perform(id);
                const wait = app.restorations.waiting.get(id);
                if (wait?.record) {
                  app.restorations.waiting.delete(id);
                  await app.transfers.open(wait.record);
                  await app.restorations.perform(id, wait, wait.operation);
                }
              };
              const observe = async (hash: string, seq: string) => {
                const external = await sign(hash, seq);
                app.network.lookup = async () => external;
                await app.verification.preserve(id, null, { external, transient: true });
                await app.verification.flushObservation(id);
              };
              await restore();
              await app.transfers.seed(second.pack);
              await app.core({ kind: 'pin', id: second.catalog });
              await observe(second.catalog, '2');
              await restore();
              const post = () => app.domain.publishing.posts.find((p: any) => p.id === id);
              const get = () => app.publishing({ action: 'get_post', id });
              const { draft } = await get();
              const original = draft.pages[0].body;

              const save = async (body: string) => {
                const { draft, revision } = await get();
                draft.pages[0].body = body;
                await app.publishing({ action: 'save_draft', id, revision, draft });
              };
              await save('Temporary edit');
              if (checkpoint === 'current') await save(original);
              await observe('88'.repeat(20), '3');
              let held = false;
              if (checkpoint !== 'current') {
                // Previous Web versions saved a stored_torrent with the baseline
                // of its original bytes. An update may already have been observed.
                const archive = JSON.parse(app.data.application),
                  postData = archive.library.posts[id];
                const entry = postData.draft.pages[0].entries[0];
                const source = 'sources/restored-' + id + '-' + second.catalog + '-1';
                const bytes = second.pack.files[1].data;
                const copy = () =>
                  app.storage.call({
                    op: 'source',
                    name: source,
                    file: new Blob([new Uint8Array(bytes)]),
                  });
                if (checkpoint !== 'old unavailable') await copy();
                entry.data.source = entry.original.source = source;
                const old = structuredClone(postData.draft);
                old.pages[0].body = original;
                old.pages[0].entries[0] = {
                  kind: 'torrent',
                  name: entry.name,
                  data: bytes,
                  original: entry.original,
                };
                const hash = await crypto.subtle.digest(
                  'SHA-1',
                  new TextEncoder().encode(JSON.stringify(old)),
                );
                postData.synchronization.baseline = Array.from(new Uint8Array(hash), (b) =>
                  b.toString(16).padStart(2, '0'),
                ).join('');
                if (checkpoint !== 'old edited') postData.draft.pages[0].body = original;
                app.data.application = JSON.stringify(archive);
                await app.save();
                await app.close();
                app = await new BrowserApp().start({ deferBackground: true });
                held = !!post().synchronization?.conflict && !(await app.restorations.job(id));
                if (checkpoint === 'old unavailable') await copy();
                if (checkpoint !== 'old reverted') await save(original);
              }
              return {
                held,
                sequence: post().published_sequence,
                kind: draft.pages[0].entries[0].kind,
                conflict: post().synchronization?.conflict,
                automatic: (await app.restorations.job(id))?.automatic,
              };
            } finally {
              await app.close();
            }
          },
          { first: textCatalog(), second: linkedCatalog(), checkpoint },
        );
        expect(result).toEqual({
          held: checkpoint === 'old edited' || checkpoint === 'old unavailable',
          sequence: '2',
          kind: 'stored_torrent',
          conflict: false,
          automatic: true,
        });
      } finally {
        await f.close();
      }
    },
  );

test('Web retains a verified child during recovery', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const { pack, catalog, childId, bytes, payload } = linkedCatalog();
    const result = await f.page.evaluate(
      async ({ pack, childId, bytes, payload }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        try {
          await app.command({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          });
          await app.transfers.seed({
            metainfo: bytes,
            files: [{ path: ['model.bin'], data: payload }],
          });
          await app.command({ type: 'set_pin', id: childId, pinned: true });
          await app.storage.call({
            op: 'prepare',
            metainfo: new Uint8Array(pack.metainfo),
            pieceLength: 16384,
            files: pack.files,
          });
          const record = await app.transfers.add(new Uint8Array(pack.metainfo), {
            permission: 'recovery',
          });
          await app.transfers.open(record);
          const t = app.transfers.view(record);
          const target = { kind: 'unpin', id: childId };
          const preview = await app.command({ type: 'preview_removal', target });
          await app.command({
            type: 'set_pin',
            id: childId,
            pinned: false,
            revision: preview.revision,
          });
          const child = (await app.snapshot()).transfers.find((t: any) => t.id === childId);
          return {
            verified: t.files.every((x: any) => x.ready),
            held: t.held,
            protectedBy: child?.protected_by,
          };
        } finally {
          await app.close();
        }
      },
      { pack, childId, bytes, payload },
    );

    expect(result).toMatchObject({ verified: true, held: true, protectedBy: [catalog] });
  } finally {
    await f.close();
  }
});

test('Web retries a superseded catalog if a newer record points back to it', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const { id, metainfo } = textCatalog();
    const result = await f.page.evaluate(
      async ({ id, metainfo, uri, records }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const { publicRecord } = await import('./browser/network.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        try {
          await app.command({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          });
          // Keep the real Stage work pending while more signed records arrive in this lookup.
          const actions: any[] = [];
          const perform = app.following.perform.bind(app.following);
          app.following.perform = async (action: any) => {
            actions.push(action);
          };
          app.reading.metainfo = () => metainfo;
          const { id: post } = await app.command({
            type: 'follow_post',
            uri,
            config: { name: 'Reader', mode: 'current_catalog', automatic_limit: 1 },
          });
          const { work } = actions.find((a) => a.type === 'lookup' && a.post === post);
          const observe = async (record: any) => {
            await app.following.call({
              op: 'lookup_observation',
              work,
              record: publicRecord(record),
            });
            await app.following.pump();
          };
          const requests = () => actions.filter((a) => a.type === 'stage' && a.id === id);
          const state = async () =>
            (await app.snapshot()).posts
              .find((p: any) => p.id === post)
              .catalogs.find((c: any) => c.id === id);
          await observe(records[0]);
          const [first] = requests();
          await observe(records[1]);
          await perform(first);
          const previous = await state();
          const transferred = !!app.data.transfers[id];
          await observe(records[2]);
          const current = await state();
          const second = requests()[1];
          if (second) await perform(second);
          const transfer = (await app.snapshot()).transfers.find((t: any) => t.id === id);
          return { previous, transferred, requested: requests().length, current, transfer };
        } finally {
          await app.close();
        }
      },
      {
        id,
        metainfo,
        uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
        records: [signedRecord(id, 1), signedRecord(hash, 2), signedRecord(id, 3)],
      },
    );
    expect(result).toMatchObject({
      previous: { state: 'Not downloaded', error: '' },
      transferred: false,
      requested: 2,
      current: { state: 'Waiting for metadata', error: '' },
      transfer: { id, active: true, held: true, state: 'Awaiting approval' },
    });
  } finally {
    await f.close();
  }
});

for (const mode of [
  'keep files',
  'delete files',
  'delayed stage',
  'interrupted acknowledgment',
  'redownload after keeping files',
  'redownload after deleting files',
]) {
  test(
    'Web Remove stays effective for an active followed catalog with ' + mode,
    async ({ browser }) => {
      const f = await fixture(browser);
      try {
        await f.page.goto(f.base + '/empty');
        const { id, metainfo, body } = textCatalog();
        const result = await f.page.evaluate(
          async ({ id, metainfo, body, uri, signed, mode }) => {
            const { BrowserApp } = await import('./browser/runtime.js' as string);
            const { publicRecord } = await import('./browser/network.js' as string);
            const stages: any[] = [];
            const start = async () => {
              const app = await new BrowserApp().start({ deferBackground: true });
              app.network.lookup = async () => null;
              app.reading.record = () => publicRecord(signed);
              // Capture real requests so a previously dispatched Stage can arrive late.
              const perform = app.following.perform.bind(app.following);
              app.following.perform = async (action: any) => {
                if (action.type === 'stage' && action.id === id) stages.push(action);
                else await perform(action);
              };
              return { app, perform };
            };
            const first = await start();
            let { app } = first;
            try {
              await app.command({
                type: 'configure',
                settings: {
                  ...app.domain.settings,
                  webtorrent_trackers: [],
                  webtorrent_stun_server: '',
                },
              });
              const config = { name: 'Checked', mode: 'current_catalog', automatic_limit: 8388608 };
              const { id: post } = await app.command({ type: 'follow_post', uri, config });
              const rename = (name: string) =>
                app.command({ type: 'configure_post', id: post, config: { ...config, name } });
              await app.following.tick();
              const stage = stages.shift();
              if (!stage) throw Error('Missing Stage');
              await app.transfers.seed(
                { metainfo, files: [{ path: ['metadata', 'body.md'], data: body }] },
                'followed:' + post,
              );
              if (mode !== 'delayed stage') await first.perform(stage);
              await app.following.tick();
              const before = await app.snapshot();
              const redownload = mode.startsWith('redownload');
              const target = {
                kind: 'torrent',
                id,
                delete_files: mode === 'delete files' || mode === 'redownload after deleting files',
              };
              const { revision } = await app.command({ type: 'preview_removal', target });
              if (mode === 'interrupted acknowledgment' || redownload) {
                const wasm = app.storage.wasm.bind(app.storage);
                app.storage.wasm = async (req: any) => {
                  if (req.op === 'app_prepare' && req.request.kind === 'acknowledge_removal') {
                    app.storage.wasm = wasm;
                    throw Error('Confirmation interrupted');
                  }
                  return wasm(req);
                };
              }
              const error = await app
                .command({ type: 'remove', id, delete_files: target.delete_files, revision })
                .then(() => '', String);
              if (mode === 'delayed stage') await first.perform(stage);
              await rename('Renamed');
              const removed = !app.data.transfers[id];
              if (redownload) {
                // A new Download can finish before the old cleanup is retried.
                // Supply the same verified metainfo and piece as the reading cache.
                app.reading.metainfo = () => metainfo;
                app.reading.reusable = () => ({
                  store: { pieces: new Map([[0, new Uint8Array(body)]]) },
                });
                await app.command({ type: 'open_catalog', id, post });
                const current = stages.shift();
                if (!current) throw Error('Missing new download');
                await first.perform(current);
                await app.following.tick();
                const transfer = async () =>
                  (await app.snapshot()).transfers.find((t: any) => t.id === id);
                const reopened = await transfer();
                await app.close();
                app = (await start()).app;
                await app.collect();
                const bytes = await app.storage.call({
                  op: 'get',
                  hash: id,
                  index: 0,
                  offset: 0,
                  length: body.length,
                });
                return {
                  error,
                  removed,
                  reopened,
                  after: await transfer(),
                  bytes: Array.from(bytes),
                  cleanup: (await app.snapshot()).cleanup,
                };
              }
              await app.close();
              app = (await start()).app;
              await app.collect();
              await rename('After reload');
              const automatic = stages.length;
              const cleanup = (await app.snapshot()).cleanup;
              const retained = !!app.data.retained[id];
              await app.command({ type: 'open_catalog', id, post });
              return {
                active: before.transfers.find((t: any) => t.id === id).active,
                available: before.posts.find((p: any) => p.id === post).available,
                error,
                removed,
                automatic,
                cleanup,
                retained,
                requests: stages.length,
              };
            } finally {
              await app.close();
            }
          },
          {
            id,
            metainfo,
            body,
            uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
            signed: signedRecord(id, 1),
            mode,
          },
        );
        expect(result.error).toEqual(
          mode === 'interrupted acknowledgment' || mode.startsWith('redownload')
            ? expect.stringContaining('Confirmation interrupted')
            : '',
        );
        if (mode.startsWith('redownload')) {
          expect(result).toMatchObject({
            removed: true,
            reopened: { active: true, pinned: false, progress: 1 },
            after: { active: true, pinned: false },
            bytes: body,
            cleanup: [],
          });
          return;
        }
        if (mode !== 'delayed stage') expect(result.available).toBe(id);
        expect(result).toMatchObject({
          active: true,
          removed: true,
          automatic: 0,
          cleanup: [],
          retained: mode !== 'delete files',
          requests: 1,
        });
      } finally {
        await f.close();
      }
    },
  );
}

for (const scenario of [
  'independent Remove',
  'interrupted post deletion',
  'refollow before cleanup retry',
  'retry cleanup before catalog staging',
  'Remove keeping files',
  'late Pin',
  'new catalog',
]) {
  const refollow =
    scenario === 'refollow before cleanup retry' ||
    scenario === 'retry cleanup before catalog staging';
  test('Web catalog cleanup respects ' + scenario, async ({ browser }) => {
    const f = await fixture(browser);
    try {
      await f.page.goto(f.base + '/empty');
      const { pack, catalog, childId, bytes, payload } = linkedCatalog();
      const result = await f.page.evaluate(
        async ({
          pack,
          catalog,
          childId,
          bytes,
          payload,
          scenario,
          refollow,
          uri,
          other,
          signed,
        }) => {
          const { BrowserApp } = await import('./browser/runtime.js' as string);
          const start = () => new BrowserApp().start({ deferBackground: true });
          let app = await start();
          const command = (command: any) => app.execute({ kind: 'command', command });
          const blockRead = () => {
            const call = app.storage.call.bind(app.storage);
            app.storage.call = async (request: any) => {
              if (request.op === 'read_cached' && request.id === catalog) throw Error('File busy');
              return call(request);
            };
            return call;
          };
          try {
            await command({
              type: 'configure',
              settings: {
                ...app.domain.settings,
                webtorrent_trackers: [],
                webtorrent_stun_server: '',
              },
            });
            app.network.lookup = async () => null;
            const stages: any[] = [];
            const perform = app.following.perform.bind(app.following);
            if (refollow) {
              const { publicRecord } = await import('./browser/network.js' as string);
              app.reading.record = () => publicRecord(signed);
              app.reading.metainfo = () => pack.metainfo;
              app.following.perform = async (action: any) => {
                if (action.type === 'stage' && action.id === catalog) stages.push(action);
                else await perform(action);
              };
            }
            const { id } = await command({
              type: 'follow_post',
              uri,
              config: { name: 'Reader', mode: 'current_catalog', automatic_limit: 8388608 },
            });
            const owner = 'followed:' + id;
            const addParent = async () => {
              await app.transfers.seed(pack, owner);
              await command({ type: 'pause', id: catalog });
            };
            if (scenario !== 'new catalog') await addParent();
            const preview = (target: any) => command({ type: 'preview_removal', target });
            if (refollow) {
              const target = { kind: 'post', post_kind: 'followed', id };
              const { revision } = await preview(target);
              const call = app.storage.call.bind(app.storage);
              app.storage.call = async (request: any) => {
                if (request.op === 'delete' && request.hash === catalog) throw Error('File busy');
                return call(request);
              };
              const error = await command({
                type: 'delete_post',
                post_kind: 'followed',
                id,
                revision,
              }).then(() => '', String);
              app.storage.call = call;
              const followed = async () =>
                (await app.snapshot()).posts.some((p: any) => p.id === id);
              const before = await followed();
              const job = (await app.snapshot()).cleanup.find((j: any) =>
                j.error.includes('File busy'),
              );
              if (!job) throw Error('Missing cleanup after ' + error);
              stages.length = 0;
              const again = await command({
                type: 'follow_post',
                uri,
                config: { name: 'New reader', mode: 'current_catalog', automatic_limit: 1 },
              });
              const visible = await followed();
              await app.following.tick();
              const stage = stages.shift();
              if (!stage) throw Error('Missing new catalog request');
              const retry = () => command({ type: 'retry_cleanup', id: job.id });
              const late = scenario === 'retry cleanup before catalog staging';
              if (late) await retry();
              await perform(stage);
              await app.following.tick();
              if (!late) await retry();
              const after = await followed();
              const transfer = async () =>
                (await app.snapshot()).transfers.find((t: any) => t.id === catalog);
              const restored = await transfer();
              await app.close();
              app = await start();
              return {
                error,
                before,
                matched: again.id === id,
                visible,
                after,
                restored,
                reloaded: await transfer(),
                payload: Array.from(
                  await app.storage
                    .call({
                      op: 'get',
                      hash: catalog,
                      index: 0,
                      offset: 0,
                      length: pack.files.reduce((sum, f) => sum + f.data.length, 0),
                    })
                    .catch(() => []),
                ),
                followed: await followed(),
                cleanup: (await app.snapshot()).cleanup,
              };
            } else if (scenario === 'interrupted post deletion') {
              blockRead();
              const target = { kind: 'post', post_kind: 'followed', id };
              const { revision } = await preview(target);
              await app.core({ kind: 'begin_removal', target, revision });
              await app.close();
              app = await start();
              blockRead();
              await app.collect();
            } else if (scenario === 'Remove keeping files') {
              const call = blockRead();
              const target = { kind: 'torrent', id: catalog, delete_files: false };
              const { revision } = await preview(target);
              await command({ type: 'remove', id: catalog, delete_files: false, revision });
              const saved = app.data.retained[catalog];
              const data = await call({
                op: 'read_cached',
                id: catalog,
                metainfo: saved.metainfo,
                index: 1,
                asBytes: true,
                limit: bytes.length,
              });
              return {
                bytes: Array.from(data),
                removed: !app.data.transfers[catalog],
                followed: (await app.snapshot()).posts.some((post: any) => post.id === id),
                cleanup: app.domain.cleanup,
              };
            } else {
              await app.transfers.seed(
                { metainfo: bytes, files: [{ path: ['model.bin'], data: payload }] },
                owner,
              );
              await command({ type: 'pause', id: childId });
              if (scenario === 'independent Remove') {
                await app.transfers.seed({
                  metainfo: other.metainfo,
                  files: [{ path: ['metadata', 'body.md'], data: other.body }],
                });
                await command({ type: 'set_pin', id: other.id, pinned: true });
                const unpin = { kind: 'unpin', id: other.id };
                const { job } = await app.core({
                  kind: 'begin_removal',
                  target: unpin,
                  revision: (await preview(unpin)).revision,
                });
                const call = blockRead();
                const remove = { kind: 'torrent', id: childId, delete_files: true };
                await command({
                  type: 'remove',
                  id: childId,
                  delete_files: true,
                  revision: (await preview(remove)).revision,
                });
                const pending = (await app.snapshot()).cleanup.map((j: any) => j.id);
                const removed = !app.data.transfers[childId];
                const safe = !!app.data.transfers[other.id];
                app.storage.call = call;
                await app.collect();
                return {
                  blocked: pending.length === 1 && pending[0] === job,
                  removed,
                  safe,
                  cleanup: (await app.snapshot()).cleanup,
                };
              }
              const call = blockRead();
              const target = { kind: 'torrent', id: childId, delete_files: true };
              const { revision } = await preview(target);
              const { job } = await app.core({ kind: 'begin_removal', target, revision });
              await app.core({ kind: 'detach_removal', job });
              // A background collection can overlap a command after the scan has committed.
              const core = app.core.bind(app);
              app.core = async (request: any, extra: any) => {
                const reply = await core(request, extra);
                if (request.kind === 'catalog_edges') {
                  app.core = core;
                  if (scenario === 'new catalog') await addParent();
                  await command({ type: 'set_pin', id: catalog, pinned: true });
                }
                return reply;
              };
              let reconciliations = 0;
              const wasm = app.storage.wasm.bind(app.storage);
              app.storage.wasm = (request: any) => {
                if (request.op === 'app_reconcile' && !request.skip_unchanged) reconciliations++;
                return wasm(request);
              };
              await app.collect();
              app.storage.wasm = wasm;
              const pending = app.domain.cleanup.length;
              app.storage.call = call;
              await app.collect();
              const snap = await app.snapshot();
              const child = snap.transfers.find((t: any) => t.id === childId);
              return {
                pending,
                reconciliations,
                protectedBy: child?.protected_by,
                cleanup: snap.cleanup,
                payload: Array.from(await app.transfers.bytes(childId, 0)),
              };
            }
            const snap = await app.snapshot();
            return {
              removed: !app.data.transfers[catalog],
              followed: snap.posts.some((post: any) => post.id === id),
              cleanup: snap.cleanup,
            };
          } finally {
            await app.close();
          }
        },
        {
          pack,
          catalog,
          childId,
          bytes,
          payload,
          other: textCatalog(),
          signed: signedRecord(catalog, 1),
          scenario,
          refollow,
          uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
        },
      );
      expect(result.cleanup).toEqual([]);
      if (refollow)
        expect(result).toMatchObject({
          error: expect.stringContaining('File busy'),
          before: false,
          matched: true,
          visible: true,
          after: true,
          restored: { active: true, held: true, progress: 1, pinned: false },
          reloaded: { active: true, held: true, pinned: false },
          payload: pack.files.flatMap((f) => f.data),
          followed: true,
        });
      else if (scenario === 'interrupted post deletion')
        expect(result).toMatchObject({ removed: true, followed: false });
      else if (scenario === 'independent Remove')
        expect(result).toMatchObject({ blocked: true, removed: true, safe: true });
      else if (scenario === 'Remove keeping files')
        expect(result).toMatchObject({ removed: true, followed: true, bytes });
      else {
        expect(result).toMatchObject({ pending: 1, protectedBy: [catalog], payload });
        if (scenario === 'late Pin') expect(result.reconciliations).toBe(0);
      }
    } finally {
      await f.close();
    }
  });
}

test('Web resolves the selected history pointer even when both point to the same torrent', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const { pack, childId } = linkedCatalog();
    const previous = 'magnet:?xt=urn:btih:' + childId + '&dn=Previous',
      archive = 'magnet:?xt=urn:btih:' + childId + '&dn=Archive';
    const { info } = bencode.decode(Buffer.from(pack.metainfo));
    info.bep49 = { prev: previous, 'archive next': archive };
    pack.metainfo = Array.from(bencode.encode({ info }));
    const catalog = createHash('sha1').update(bencode.encode(info)).digest('hex');
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ pack, catalog, id }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = new BrowserApp();
        try {
          await app.start({ deferBackground: true });
          await app.transfers.seed(pack, null);
          await app.core({ kind: 'pin', id: catalog });
          const read = (options: object) =>
            app.execute({
              kind: 'command',
              command: { type: 'read_content', parent: catalog, id, offset: 0, ...options },
            });
          const plain = await read({}),
            prior = await read({ pointer: 'previous' }),
            next = await read({ pointer: 'archive' }),
            entry = await read({ index: 1 });
          const bad = await Promise.all(
            [
              { pointer: 'archive', index: 1 },
              { pointer: 'archive', id: 'ab'.repeat(20) },
              { pointer: 'archive', parent: null },
            ].map((o) =>
              read(o).then(
                () => false,
                () => true,
              ),
            ),
          );
          return {
            plain: plain.source_uri,
            prior: prior.source_uri,
            next: next.source_uri,
            source: entry.source_index,
            bad,
          };
        } finally {
          await app.close();
        }
      },
      { pack, catalog, id: childId },
    );
    expect(result).toEqual({
      plain: previous,
      prior: previous,
      next: archive,
      source: 1,
      bad: [true, true, true],
    });
  } finally {
    await f.close();
  }
});

test('Web colors local catalog references from WASM and Library state', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    const { pack, catalog, childId, bytes } = linkedCatalog();
    await f.page.goto(f.base + '/empty');
    await f.page.evaluate(
      async ({ pack, catalog }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = new BrowserApp();
        try {
          await app.start({ deferBackground: true });
          await app.transfers.seed(pack, null);
          await app.core({ kind: 'pin', id: catalog });
        } finally {
          await app.close();
        }
      },
      { pack, catalog },
    );
    await f.page.goto(f.base + '/#/library/' + catalog);
    const reader = f.page.locator('#library-reader');
    const links = ['Model', 'Magnet', 'model.bin'].map((name) =>
      reader.getByRole('link', { name, exact: true }),
    );
    for (const link of links) await expect(link).toHaveAccessibleDescription('Not in Library');

    await f.page.evaluate(
      async ({ childId, bytes }) => {
        const call = (command: object) =>
          (window as any).feedtorrentServices.execute({ kind: 'command', command });
        await call({ type: 'add_torrent', data: bytes });
        await call({ type: 'pause', id: childId });
      },
      { childId, bytes },
    );
    for (const link of links) await expect(link).toHaveAccessibleDescription('In Library');
  } finally {
    await f.close();
  }
});

async function openPublisher(f: Awaited<ReturnType<typeof fixture>>, password: string) {
  await f.page.goto(f.base + '/#/library');
  await f.page.waitForFunction(() => !!(window as any).feedtorrentServices);
  const call = (kind: string, command?: object) =>
    f.page.evaluate(
      ({ kind, command }) => (window as any).feedtorrentServices.execute({ kind, command }),
      { kind, command },
    );
  const snapshot = await call('snapshot');
  await call('command', {
    type: 'configure',
    settings: {
      ...snapshot.settings,
      browser_dht_mode: 'manual',
      browser_gateways: [f.base],
      webtorrent_trackers: [],
    },
  });
  await call('publishing', { action: 'create_key', password, confirmation: password });
  return call;
}

test('canceling a Web publication stops waiting for a shared torrent without stopping it', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { Transfers } = await import('./browser/transfers.js' as string);
      const opening = Promise.withResolvers<void>(),
        ready = Promise.withResolvers<any>(),
        waiting = Promise.withResolvers<void>();
      const listeners = new Map<string, () => void>();
      const record = { active: true };
      const engine = Object.assign(Object.create(Transfers.prototype), {
        records: {},
        storage: {
          async wasm() {
            return { id: 'catalog' };
          },
          async call() {},
        },
        async add() {
          return record;
        },
        open() {
          opening.resolve();
          return ready.promise;
        },
      });
      const publish = (controller: AbortController) =>
        engine.seed({ metainfo: [] }, 'own:post', 1, controller.signal).catch((e: Error) => e.name);
      const first = new AbortController(),
        a = publish(first);
      await opening.promise;
      first.abort();
      const beforeReady = await a;
      ready.resolve({
        done: false,
        once(event: string, listener: () => void) {
          listeners.set(event, listener);
          if (event === 'done') waiting.resolve();
        },
        off(event: string) {
          listeners.delete(event);
        },
      });
      const second = new AbortController(),
        b = publish(second);
      await waiting.promise;
      second.abort();
      const beforeDone = await b;
      return { beforeReady, beforeDone, listeners: listeners.size, active: record.active };
    });
    expect(result).toEqual({
      beforeReady: 'AbortError',
      beforeDone: 'AbortError',
      listeners: 0,
      active: true,
    });
  } finally {
    await f.close();
  }
});

test('Web shares DHT discovery until the last waiting request is canceled', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { DhtDiscovery } = await import('./browser/dht-discovery.js' as string);
      const discovery = new DhtDiscovery(() => ({
        webtorrent_trackers: ['wss://tracker.invalid'],
      }));
      const requests: (AbortSignal | undefined)[] = [];
      const pending = Promise.withResolvers<Response>();
      window.fetch = (_url, init) => {
        requests.push(init?.signal ?? undefined);
        return pending.promise;
      };
      const use = (signal: AbortSignal) =>
        discovery.use(signal, () => {}).catch((error: Error) => error.name);
      const first = new AbortController(),
        second = new AbortController();
      const a = use(first.signal),
        b = use(second.signal);
      first.abort();
      const one = await a;
      const shared = requests.length === 1 && requests[0]?.aborted === false;
      second.abort();
      const two = await b;
      const stopped = requests[0]?.aborted === true;
      const retry = use(new AbortController().signal);
      pending.resolve(new Response('Missing', { status: 404 }));
      const unavailable = await retry;
      return { one, two, shared, stopped, unavailable, attempts: requests.length };
    });
    expect(result).toEqual({
      one: 'AbortError',
      two: 'AbortError',
      shared: true,
      stopped: true,
      unavailable: 'Error',
      attempts: 2,
    });
  } finally {
    await f.close();
  }
});

test('Web sends a newly signed post without saving the same publication twice', async ({
  browser,
}) => {
  const f = await fixture(browser);
  const password = 'Web publication fixture password';
  try {
    const first = await prepareFirstEdition(f, password, false);
    const result = await f.page.evaluate(
      async ({ id, revision, password }) => {
        const app = (window as any).testApp;
        const finished = Promise.withResolvers<void>();
        const run = app.runPublication.bind(app);
        app.runPublication = (...args: any[]) => run(...args).finally(finished.resolve);
        let puts = 0,
          duplicates = 0;
        const write = app.writeApplication.bind(app);
        app.writeApplication = (checkpoint: string, options: object) => {
          if (
            checkpoint === app.data.application &&
            JSON.parse(checkpoint).library.posts[id].pending?.phase === 'Publishing'
          ) {
            duplicates++;
            throw Error('Duplicate publication write');
          }
          return write(checkpoint, options);
        };
        app.network.lookup = async () => null;
        app.network.put = async () => {
          puts++;
          return { acknowledged_nodes: 1, trustedByConfiguration: true };
        };
        try {
          await app.publishing({ action: 'publish', id, revision, password });
          await finished.promise;
          const saved = await app.storage.call({ op: 'load' });
          return { puts, duplicates, state: JSON.parse(saved.application).library.posts[id].state };
        } finally {
          await app.close();
        }
      },
      { ...first, password },
    );
    expect(result).toEqual({ puts: 1, duplicates: 0, state: 'Published' });
  } finally {
    await f.close();
  }
});

test('Web cancels a held gateway lookup and lets the same post publish again', async ({
  browser,
}) => {
  const f = await fixture(browser);
  const password = 'Web publication fixture password';
  try {
    const call = await openPublisher(f, password);
    const publish = (command: object) => call('publishing', command);
    const { id } = await publish({ action: 'create_post', title: 'Post' });
    const { draft, revision } = await publish({ action: 'get_post', id });
    draft.pages[0].body = 'Page text';
    await publish({ action: 'save_draft', id, revision, draft });
    const post = async () => (await call('snapshot')).publishing.posts[0];
    const start = async () =>
      publish({ action: 'publish', id, password, revision: (await post()).revision });
    let reads = 0;
    await f.page.route('**/dht/mutable/**', async (route) => {
      if (route.request().method() === 'PUT')
        await route.fulfill({ json: { target: id, acknowledged_nodes: 1 } });
      else if (++reads > 1) await route.fulfill({ status: 404, body: 'Missing' });
      // Leave the first lookup unanswered. Only cancellation can release that publication.
    });
    await start();
    await expect.poll(() => reads).toBe(1);
    await publish({ action: 'cancel_publication', id, operation: (await post()).operation });
    expect((await post()).state).toBe('Canceled');
    await start();
    await expect.poll(async () => (await post()).state).toBe('Published');
  } finally {
    await f.close();
  }
});

test('Web retains the profile revision first observed just before signing is committed', async ({
  browser,
}) => {
  await checkObservedRevision(browser, 'profile');
});
test('Web retains the observed revision before storing a competing update to a regular post', async ({
  browser,
}) => {
  await checkObservedRevision(browser, 'regular');
});
test('Web publication rejects a different value at the same sequence after signing', async ({
  browser,
}) => {
  await checkObservedRevision(browser, 'late');
});

test('Web retries saving a conflicting revision without another publication', async ({
  browser,
}) => {
  await checkObservedRevision(browser, 'save');
});
test('Web retries saving an acknowledgement without another publication', async ({ browser }) => {
  await checkObservedRevision(browser, 'ack');
});

test('Web closes with an observation that arrived after the previous save reached storage', async ({
  browser,
}) => {
  const f = await fixture(browser);
  const password = 'Publisher and reader fixture';
  try {
    const post = await publishFirstEdition(f, password, true, true);
    await expect.poll(async () => (await post()).published_sequence).toBe('0');
    const result = await f.page.evaluate(async (password) => {
      const app = (window as any).testApp;
      await Promise.all([...app.jobs.values()].map((job: any) => job.promise));
      await app.reconcile();
      const { id } = app.domain.publishing.posts[0];
      const { storage, verification } = app;
      const { vault } = JSON.parse(app.data.application).library;
      const sign = (sequence: string, byte: string) =>
        storage.wasm({ op: 'sign', vault, password, sequence, salt: '', hash: byte.repeat(20) });
      const first = await sign('3', '87'),
        later = await sign('9', '89');
      const keep = (external: any) =>
        verification.preserve(id, null, { external, transient: true });
      const call = storage.call.bind(storage);
      let second: Promise<void> | undefined;
      storage.call = async (q: any) => {
        const response = await call(q);
        if (q.op === 'save' && !second) {
          // The first row is already durable. Closing fences the queued second save.
          second = keep(later);
          void app.close();
        }
        return response;
      };
      await keep(first);
      await second;
      await app.close();
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const reopened = ((window as any).testApp = await new BrowserApp().start({
        deferBackground: true,
      }));
      await reopened.reconcile();
      const saved = await reopened.storage.call({ op: 'load' });
      const { synchronization } = JSON.parse(saved.application).library.posts[id];
      await reopened.close();
      return { interrupted: !!second, sequence: String(synchronization?.target?.sequence) };
    }, password);
    expect(result).toEqual({ interrupted: true, sequence: '9' });
  } finally {
    await f.close();
  }
});

test('Web retains the observed revision after acknowledgement even if committing it fails', async ({
  browser,
}) => {
  const f = await fixture(browser);
  const password = 'Profile verification fixture';
  try {
    const post = await publishFirstEdition(f, password, true, true);
    await expect.poll(async () => (await post()).published_sequence).toEqual('0');
    await expect.poll(() => f.page.evaluate(() => (window as any).testApp.jobs.size)).toBe(0);
    const sequence = '9007199254740993';
    const result = await f.page.evaluate(
      async ({ password, sequence }) => {
        const initial = (window as any).testApp;
        await initial.reconcile();
        await initial.close();
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = ((window as any).testApp = await new BrowserApp().start({
          deferBackground: true,
        }));
        const { id } = app.domain.publishing.posts[0];
        const check = app.verification.entries()[id].current;
        const archive = await app.storage.wasm({ op: 'app_backup', full: false });
        const { vault } = JSON.parse(await app.storage.wasm({ op: 'app_read_backup', archive }));
        const newer = await app.storage.wasm({
          op: 'sign',
          vault,
          password,
          sequence,
          salt: '',
          hash: '87'.repeat(20),
        });
        // The reader has already selected a renewal, but the author learns
        // about a newer revision before the network admits that PUT.
        const actions: any[] = [];
        const perform = app.following.perform.bind(app.following);
        app.following.perform = async (action: any) => actions.push(action);
        app.verification.tick = () => {};
        await app.reconcile();
        await app.following.pump();
        app.network.lookup = async () => null;
        const lookup = actions.find((a) => a.post === id && a.renewal);
        if (!lookup) throw Error('Expected renewal lookup');
        await perform(lookup);
        const renewal = actions.find((a) => a.post === id && a.type === 'renew');
        if (renewal?.record.sequence !== '0') throw Error('Expected renewal of the first edition');
        app.network.lookup = async () => newer;
        const call = app.storage.call.bind(app.storage);
        let failed = false;
        app.storage.call = async (q: any) => {
          if (!failed && q.op === 'save') {
            failed = true;
            throw Error('Interrupted observation write');
          }
          return call(q);
        };
        const error = await app.verification.verify(id, check, new AbortController().signal).then(
          () => '',
          (e: Error) => e.message,
        );
        const sent: string[] = [];
        app.network.put = async (record: any, _: string, options: any) => {
          await options.beforeSend('reader');
          sent.push(record.sequence);
          return { target: id, acknowledged_nodes: 1 };
        };
        await perform(renewal);
        await app.close();
        const restored = ((window as any).testApp = await new BrowserApp().start({
          deferBackground: true,
        }));
        return { error, sent, conflict: restored.verification.entries()[id].current.conflict };
      },
      { password, sequence },
    );
    expect(result).toEqual({ error: 'Interrupted observation write', sent: [], conflict: true });
    expect(await post()).toMatchObject({
      active: false,
      published_sequence: '0',
      synchronization: { sequence },
    });
  } finally {
    await f.close();
  }
});

test('Web retains a first profile conflict across a restart after a failed result write', async ({
  browser,
}) => {
  const f = await fixture(browser);
  const password = 'First profile fixture';
  try {
    const first = await prepareFirstEdition(f, password, true);
    await f.page.evaluate(
      async ({ id, revision, password }) => {
        const app = (window as any).testApp;
        const archive = await app.storage.wasm({ op: 'app_backup', full: false });
        const { vault } = JSON.parse(await app.storage.wasm({ op: 'app_read_backup', archive }));
        const remote = await app.storage.wasm({
          op: 'sign',
          vault,
          password,
          sequence: '9',
          salt: '',
          hash: 'ab'.repeat(20),
        });
        // Only the last lookup, after the local signature is durable, sees the other profile.
        let reads = 0;
        app.network.lookup = async () => (++reads === 3 ? remote : null);
        const call = app.storage.call.bind(app.storage);
        let failed = false;
        app.storage.call = async (q: any) => {
          if (!failed && reads === 3 && q.op === 'save') {
            failed = true;
            throw Error('Interrupted first profile result');
          }
          return call(q);
        };
        await app.publishing({ action: 'publish', id, revision, password });
      },
      { ...first, password },
    );
    await expect
      .poll(() => f.page.evaluate(() => (window as any).testApp.lastWarning))
      .toBe('Interrupted first profile result');
    const result = await f.page.evaluate(async () => {
      const app = (window as any).testApp;
      await Promise.all([...app.jobs.values()].map((job: any) => job.promise));
      await app.close();
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const next = ((window as any).testApp = await new BrowserApp().start({
        deferBackground: true,
      }));
      let puts = 0;
      next.network.lookup = async () => null;
      next.network.put = async () => {
        puts++;
        return { acknowledged_nodes: 1, trustedByConfiguration: true };
      };
      await next.pumpPublications();
      await Promise.all([...next.jobs.values()].map((job: any) => job.promise));
      return { puts, post: next.domain.publishing.posts[0] };
    });
    expect(result.puts).toBe(0);
    expect(result.post).toMatchObject({
      active: false,
      operation: null,
      profile_conflict: true,
      published_sequence: null,
    });
  } finally {
    await f.close();
  }
});

async function prepareFirstEdition(
  f: Awaited<ReturnType<typeof fixture>>,
  password: string,
  profile: boolean,
) {
  await f.page.goto(f.base + '/empty');
  return f.page.evaluate(
    async ({ password, profile }) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = ((window as any).testApp = new BrowserApp());
      await app.start({ deferBackground: true });
      await app.command({
        type: 'configure',
        settings: { ...app.domain.settings, webtorrent_trackers: [], webtorrent_stun_server: '' },
      });
      const d = await app.creation({ action: 'create_draft', profile });
      if (!profile) d.draft.pages[0].title = 'Regular';
      d.draft.pages[0].body = 'First version';
      const saved = await app.creation({
        action: 'save_draft',
        id: d.id,
        revision: d.revision,
        post: true,
        copy_files: true,
        draft: d.draft,
      });
      const { id, revision } = await app.creation({
        action: 'bind_post',
        id: d.id,
        revision: saved.revision,
        password,
        confirmation: password,
      });
      return { id, revision };
    },
    { password, profile },
  );
}

async function publishFirstEdition(
  f: Awaited<ReturnType<typeof fixture>>,
  password: string,
  profile: boolean,
  verify = false,
) {
  const first = await prepareFirstEdition(f, password, profile);
  await f.page.evaluate(
    async ({ id, revision, password, verify }) => {
      const app = (window as any).testApp;
      app.network.lookup = async () => null;
      if (verify) app.verification.tick = () => {};
      app.network.put = async (_record: unknown, _magnet: string, options: any) => {
        if (verify) await options.beforeSend('first');
        return { acknowledged_nodes: 1, trustedByConfiguration: !verify };
      };
      await app.publishing({ action: 'publish', id, revision, password });
    },
    { ...first, password, verify },
  );
  const post = () =>
    f.page.evaluate(async () => (await (window as any).testApp.snapshot()).publishing.posts[0]);
  return post;
}

for (const stage of [
  'paused child',
  'missing child',
  'swapped child',
  'signed retry',
  'between providers',
  'queued pause',
  'late receipt',
] as const) {
  test('Web checks publication catalogs through ' + stage, async ({ browser }) => {
    const f = await fixture(browser);
    const password = 'Catalog availability';
    try {
      const { id } = await prepareFirstEdition(f, password, true);
      const result = await f.page.evaluate(
        async ({ id, password, stage }) => {
          const app = (window as any).testApp;
          const puts: string[] = [],
            built: number[][] = [];
          let signs = 0,
            child = '',
            root = '';
          const wasm = app.storage.wasm.bind(app.storage);
          app.storage.wasm = async (v: any) => {
            if (v.op === 'app_sign') signs++;
            const result = await wasm(v);
            if (v.op === 'build') {
              root = result.root;
              if (!child) child = result.catalogs.find((p: any) => p.page === 2).id;
              built.push(result.catalogs.map((p: any) => p.page));
            }
            return result;
          };
          app.verification.tick = () => {};
          app.network.lookup = async () => null;
          const pause = (id: string) => app.command({ type: 'pause', id });
          const release = Promise.withResolvers<void>();
          let queued: Promise<void> | undefined;
          let paused = false;
          const receipt = { target: id, acknowledged_nodes: 1 };
          const providers = [
            {
              id: 'first',
              async put(record: any) {
                puts.push(String(record.signature));
                if (puts.length === 1) {
                  if (stage === 'signed retry')
                    throw Object.assign(Error('Missing acknowledgement'), { transient: true });
                  if (stage === 'queued pause') {
                    // Simulate an earlier command still waiting for storage.
                    void app.commands.run(() => release.promise);
                    queued = app
                      .execute({
                        kind: 'command',
                        command: { type: 'pause', id: child },
                      })
                      .then(() => {
                        paused = true;
                      });
                    throw Error('Use the other provider');
                  }
                  if (stage === 'between providers' || stage === 'late receipt') {
                    await pause(child);
                    if (stage === 'between providers') throw Error('Use the other provider');
                  }
                }
                return receipt;
              },
            },
          ];
          if (stage === 'between providers' || stage === 'queued pause')
            providers.push({
              id: 'next',
              async put(record: any) {
                puts.push(String(record.signature));
                return receipt;
              },
            });
          app.network.manual = () => true;
          app.network.httpProviders = () => providers;
          const pump = app.pumpPublications.bind(app);
          const pending: Promise<void>[] = [];
          app.pumpPublications = () => {
            const work = pump();
            pending.push(work);
            return work;
          };
          const wait = async () => {
            await Promise.all(pending);
            await pump();
            await Promise.all([...app.jobs.values()].map((job: any) => job.promise));
          };
          const publish = async (first: boolean) => {
            const { draft, revision } = await app.publishing({ action: 'get_post', id });
            if (first) {
              draft.pages[0].entries.push({ kind: 'page', page: 2 });
              draft.pages.push({ id: 2, title: 'Child', body: 'Child contents', entries: [] });
            } else draft.pages[0].body = 'Only the root changed';
            const saved = await app.publishing({ action: 'save_draft', id, revision, draft });
            await app.publishing({ action: 'publish', id, revision: saved.revision, password });
            await wait();
          };
          try {
            await publish(true);
            const waiting = queued && {
              active: app.transfers.record(child).active,
              calls: puts.length,
              paused,
            };
            release.resolve();
            await queued;
            if (stage === 'signed retry') {
              const at = app.domain.publishing.posts[0].next_retry_at;
              if (!at) throw Error('Expected a signed retry');
              await pause(root);
              const now = Date.now;
              try {
                Date.now = () => at + 1;
                await wait();
              } finally {
                Date.now = now;
              }
            } else if (stage.endsWith('child')) {
              if (stage === 'paused child') await pause(child);
              else if (stage === 'swapped child')
                app.transfers.record(child).metainfo = app.transfers.record(root).metainfo.slice();
              else await app.storage.call({ op: 'delete', hash: child });
              await publish(false);
            }
            const target = stage === 'signed retry' ? root : child;
            const state = () => app.domain.publishing.posts.find((p: any) => p.id === id).state;
            const stopped = {
              calls: puts.length,
              active: app.transfers.record(target).active,
              state: state(),
            };
            if (
              (stage === 'signed retry' ||
                stage === 'between providers' ||
                stage === 'queued pause') &&
              stopped.state === 'Error'
            ) {
              await app.command({ type: 'resume', id: target });
              await app.publishing({ action: 'set_active', id, active: true });
              await wait();
            }
            return {
              waiting,
              stopped,
              built,
              signs,
              calls: puts.length,
              signatures: new Set(puts).size,
              final: state(),
            };
          } finally {
            release.resolve();
            await app.close();
          }
        },
        { id, password, stage },
      );
      const late = stage === 'late receipt',
        replay =
          stage === 'signed retry' || stage === 'between providers' || stage === 'queued pause';
      if (stage === 'queued pause')
        expect(result.waiting).toEqual({ active: true, calls: 1, paused: false });
      expect(result.stopped).toEqual({
        calls: 1,
        active: stage === 'missing child' || stage === 'swapped child',
        state: late ? 'Published' : 'Error',
      });
      expect(result.built).toEqual(stage.endsWith('child') ? [[2, 1], [1]] : [[2, 1]]);
      expect(result.signs).toBe(1);
      expect(result.signatures).toBe(1);
      expect(result.calls).toBe(replay ? 2 : 1);
      expect(result.final).toBe(late || replay ? 'Published' : 'Error');
    } finally {
      await f.close();
    }
  });
}

test('Web verification only confirms a lost receipt from a completed matching lookup', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const post = await publishFirstEdition(f, 'Verification after disconnect', true, true);
    await expect.poll(async () => (await post()).published_sequence).toBe('0');
    const result = await f.page.evaluate(async () => {
      const app = (window as any).testApp;
      await Promise.all([...app.jobs.values()].map((job: any) => job.promise));
      const { id } = app.domain.publishing.posts[0];
      const entries = app.verification.entries();
      const { record, magnet } = entries[id].current;
      entries[id] = {
        sending: { record, magnet, writers: ['first', 'second'], sentAt: Date.now() - 60000 },
      };
      app.network.lookup = Object.getPrototypeOf(app.network).lookup;
      app.network.manual = () => true;
      app.verification.requiresVerification = () => true;
      let puts = 0;
      app.network.put = async () => {
        puts++;
        throw Error('Unexpected PUT');
      };
      const attempt = async (complete: boolean) => {
        app.network.httpProviders = () => [
          {
            id: 'first',
            async read(_: unknown, { onRecord }: any) {
              onRecord?.(record);
              throw Error('Bridge disconnected');
            },
          },
          {
            id: 'second',
            async read() {
              return complete ? record : null;
            },
          },
        ];
        const signal = new AbortController().signal;
        try {
          const fresh = await app.verification.freshLookup(id, record, magnet, signal);
          const receipt = await app.verification.publish(id, record, magnet, 1, fresh, signal);
          return { ack: receipt.acknowledged_nodes, observed: receipt.observed?.sequence };
        } catch (error: any) {
          return { external: error.external?.sequence };
        }
      };
      return [await attempt(false), await attempt(true), puts];
    });
    expect(result).toEqual([{ external: '0' }, { ack: 0, observed: '0' }, 0]);
  } finally {
    await f.close();
  }
});

test('Web verification only resends the exact published record from a saved check', async ({
  browser,
}) => {
  const f = await fixture(browser);
  const password = 'Saved verification';
  try {
    const post = await publishFirstEdition(f, password, true, true);
    await expect.poll(async () => (await post()).published_sequence).toBe('0');
    const result = await f.page.evaluate(async (password) => {
      const old = (window as any).testApp;
      await Promise.all([...old.jobs.values()].map((job: any) => job.promise));
      await old.reconcile();
      const { id } = old.domain.publishing.posts[0];
      const { current } = old.verification.entries()[id];
      const archive = await old.storage.wasm({ op: 'app_backup', full: false });
      const { vault } = JSON.parse(await old.storage.wasm({ op: 'app_read_backup', archive }));
      // A stale verification checkpoint can refer to a different edition
      // signed by the same author with exactly the same sequence.
      const fork = await old.storage.wasm({
        op: 'sign',
        vault,
        password,
        sequence: '0',
        salt: '',
        hash: '87'.repeat(20),
      });
      if (String(current.record.value) === String(fork.value))
        throw Error('Expected distinct values');
      const published = current.record;
      current.record = fork;
      await old.save();
      await old.close();
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = ((window as any).testApp = await new BrowserApp().start({
        deferBackground: true,
      }));
      const check = app.verification.entries()[id].current;
      check.attempt = 2;
      let lookups = 0,
        sent = 0;
      app.network.lookup = async () => {
        lookups++;
        return null;
      };
      app.network.put = async (_record: any, _magnet: string, options: any) => {
        await options.beforeSend('another-writer');
        sent++;
        return { target: id, acknowledged_nodes: 1 };
      };
      await app.verification.verify(id, check, new AbortController().signal);
      const states = [];
      for (const result of [published, fork]) {
        app.network.lookup = async () => result;
        await app.verification.verify(id, check, new AbortController().signal);
        states.push(app.verification.status(app.domain.publishing.posts[0]));
      }
      // A newer signed update belongs to this post even if the old
      // receipt cannot confirm which edition was published at sequence 0.
      const higher = await app.storage.wasm({
        op: 'sign',
        vault,
        password,
        sequence: '2',
        salt: '',
        hash: '86'.repeat(20),
      });
      app.network.lookup = async () => higher;
      await app.verification.verify(id, check, new AbortController().signal);
      await app.close();
      const reopened = ((window as any).testApp = await new BrowserApp().start({
        deferBackground: true,
      }));
      const restored = reopened.domain.publishing.posts[0];
      return {
        lookups,
        sent,
        states,
        active: restored.active,
        published: restored.published_sequence,
        update: restored.synchronization?.sequence,
      };
    }, password);
    expect(result).toEqual({
      lookups: 1,
      sent: 0,
      states: ['pending', 'pending'],
      active: false,
      published: '0',
      update: '2',
    });
  } finally {
    await f.close();
  }
});

for (const step of ['lookup', 'admission', 'retry'] as const) {
  test(
    'Web keeps the verified update when renewal is superseded during ' + step,
    async ({ browser }) => {
      const f = await fixture(browser);
      const password = 'Reader and publisher';
      try {
        const get = await publishFirstEdition(f, password, true, true);
        await expect.poll(async () => (await get()).published_sequence).toBe('0');
        const result = await f.page.evaluate(
          async ({ password, step }) => {
            const initial = (window as any).testApp;
            await Promise.all([...initial.jobs.values()].map((job: any) => job.promise));
            await initial.reconcile();
            await initial.close();
            const { BrowserApp } = await import('./browser/runtime.js' as string);
            const open = async () =>
              ((window as any).testApp = await new BrowserApp().start({ deferBackground: true }));
            const app = await open();
            const { following, network, verification } = app;
            const { id, magnet } = app.domain.publishing.posts[0];
            const archive = await app.storage.wasm({ op: 'app_backup', full: false });
            const { vault } = JSON.parse(
              await app.storage.wasm({ op: 'app_read_backup', archive }),
            );
            const higher = await app.storage.wasm({
              op: 'sign',
              vault,
              password,
              sequence: '12',
              salt: '',
              hash: '87'.repeat(20),
            });
            const actions: any[] = [];
            const perform = following.perform.bind(following);
            following.perform = async (a: any) => actions.push(a);
            verification.tick = () => {};
            await app.reconcile();
            await following.pump();
            const query = actions.find((a) => a.post === id && a.renewal);
            if (!query) throw Error('Missing local renewal');
            let checked = false,
              sent = 0;
            network.manual = () => true;
            network.httpProviders = () => [
              {
                id: 'one',
                async read() {
                  if (step === 'admission' || checked) return null;
                  if (step === 'retry') return higher;
                  // An author lookup has invalidated this GET while the reader
                  // is waiting for its own, higher signed response.
                  await following.call({ op: 'check_renewal', id, conflict: true });
                  checked = !(await following.currentWork('work_is_current', query.work));
                  return higher;
                },
                async put() {
                  sent++;
                  return { target: id, acknowledged_nodes: 1 };
                },
              },
            ];
            if (step === 'retry') {
              // Hold delivery after verification. A fresh lookup can now
              // return empty while the old one still owns the higher record.
              const arrived = Promise.withResolvers<void>();
              const release = Promise.withResolvers<void>();
              const lookup = network.lookup.bind(network);
              network.lookup = (request: any, signal: AbortSignal, options: any) =>
                lookup(request, signal, {
                  ...options,
                  onRecord: async (record: any) => {
                    arrived.resolve();
                    await release.promise;
                    return options.onRecord(record);
                  },
                });
              const reading = perform(query);
              await arrived.promise;
              network.lookup = lookup;
              try {
                await following.call({ op: 'cancel_renewals' });
                checked = !(await following.currentWork('work_is_current', query.work));
                await following.tick();
                const retry = actions.find(
                  (a) => a !== query && a.post === id && a.renewal && a.type === 'lookup',
                );
                if (!retry) throw Error('Missing second renewal lookup');
                await perform(retry);
                const renew = actions.find((a) => a.post === id && a.type === 'renew');
                if (renew?.record?.sequence !== '0') throw Error('Missing renewal PUT for 0');
                await perform(renew);
              } finally {
                release.resolve();
                await reading;
              }
            } else await perform(query);
            if (step === 'admission') {
              const renew = actions.find((a) => a.post === id && a.type === 'renew');
              if (renew?.record?.sequence !== '0') throw Error('Missing renewal PUT for 0');
              const check = app.currentRenewal.bind(app);
              app.currentRenewal = async (a: any) => {
                // Let the author's verified reply overtake the Worker's answer.
                const current = await check(a);
                network.httpProviders = () => [
                  {
                    id: 'other',
                    async read() {
                      return higher;
                    },
                  },
                ];
                const update = await verification.lookup(id, {
                  key: query.key,
                  salt: query.salt,
                  magnet,
                  publication: true,
                });
                checked = current && update?.sequence === '12';
                return current;
              };
              await perform(renew);
            }
            await app.close();
            if (step === 'admission') return { checked, sent };
            const restored = await open();
            await restored.reconcile();
            return {
              checked,
              sent,
              sequence: restored.domain.publishing.posts[0].synchronization?.sequence,
            };
          },
          { password, step },
        );
        expect(result).toEqual(
          step !== 'admission'
            ? { checked: true, sent: 0, sequence: '12' }
            : { checked: true, sent: 0 },
        );
      } finally {
        await f.close();
      }
    },
  );
}

test('Web discards a pending renewal if verification disputes the published sequence', async ({
  browser,
}) => {
  const f = await fixture(browser);
  const password = 'Author and reader';
  try {
    const post = await publishFirstEdition(f, password, true, true);
    await expect.poll(async () => (await post()).published_sequence).toBe('0');
    const sent = await f.page.evaluate(async (password) => {
      const old = (window as any).testApp;
      await Promise.all([...old.jobs.values()].map((job: any) => job.promise));
      await old.reconcile();
      await old.close();
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = ((window as any).testApp = await new BrowserApp().start({
        deferBackground: true,
      }));
      const { id } = app.domain.publishing.posts[0];
      const check = app.verification.entries()[id].current;
      const archive = await app.storage.wasm({ op: 'app_backup', full: false });
      const { vault } = JSON.parse(await app.storage.wasm({ op: 'app_read_backup', archive }));
      const record = await app.storage.wasm({
        op: 'sign',
        vault,
        password,
        sequence: '0',
        salt: '',
        hash: '87'.repeat(20),
      });
      const actions: any[] = [];
      const perform = app.following.perform.bind(app.following);
      app.following.perform = async (action: any) => actions.push(action);
      app.verification.tick = () => {};
      await app.reconcile();
      await app.following.pump();
      app.network.lookup = async () => null;
      const get = actions.find((a) => a.post === id && a.renewal);
      if (!get)
        throw Error(
          'Missing renewal lookup ' + JSON.stringify(actions.map((a) => [a.type, a.renewal])),
        );
      await perform(get);
      const put = actions.find((a) => a.post === id && a.type === 'renew');
      if (!put || put.record.sequence !== '0') throw Error('Missing renewal PUT for 0');
      app.network.lookup = async () => record;
      await app.verification.verify(id, check, new AbortController().signal);
      const sent: string[] = [];
      app.network.put = async (r: any, _: any, opts: any) => {
        await opts.beforeSend('writer');
        sent.push(r.sequence);
        return { target: id, acknowledged_nodes: 1 };
      };
      await perform(put);
      return sent;
    }, password);
    expect(sent).toEqual([]);
  } finally {
    await f.close();
  }
});

for (const source of [
  'bridge',
  'verification',
  'verification write failure',
  'interrupted verification',
  'reader',
  'late result',
] as const) {
  test(
    'Web retains the observed revision during publication from ' + source,
    async ({ browser }) => {
      const f = await fixture(browser);
      const password = 'Concurrent publication fixture';
      const sequence = '9007199254740993';
      try {
        const post = await publishFirstEdition(f, password, true, true);
        await expect.poll(async () => (await post()).published_sequence).toBe('0');
        await f.page.evaluate(
          async ({ password, sequence, source }) => {
            const app = (window as any).testApp;
            const { id } = app.domain.publishing.posts[0];
            const check = app.verification.entries()[id].current;
            const archive = await app.storage.wasm({ op: 'app_backup', full: false });
            const { vault } = JSON.parse(
              await app.storage.wasm({ op: 'app_read_backup', archive }),
            );
            const newer = await app.storage.wasm({
              op: 'sign',
              vault,
              password,
              sequence,
              salt: '',
              hash: '87'.repeat(20),
            });
            app.sends = [];
            app.network.put = async (record: any, _magnet: string, options: any) => {
              await options.beforeSend('writer');
              app.sends.push(record.sequence);
              return { acknowledged_nodes: 1 };
            };
            if (source === 'reader') {
              const actions: any[] = [];
              app.following.perform = async (action: any) => actions.push(action);
              await app.reconcile();
              await app.following.pump();
              const lookup = actions.find((a) => a.post === id && a.type === 'lookup');
              if (!lookup) throw Error('Missing local reader lookup');
              // The reader advances while recording the destination of a retry.
              check.attempt = 2;
              const save = app.save.bind(app);
              app.save = async () => {
                app.save = save;
                await app.following.call({
                  op: 'lookup_observation',
                  work: lookup.work,
                  record: newer,
                });
                return save();
              };
              await app.verification.verify(id, check, new AbortController().signal);
              return;
            }
            const { draft, revision } = await app.publishing({ action: 'get_post', id });
            draft.pages[0].body = 'Local change';
            const saved = await app.publishing({ action: 'save_draft', id, revision, draft });
            if (source === 'late result') {
              // The reader retires the job before the worker can return
              // its higher verified response. Neither operation should PUT.
              const earlier = await app.storage.wasm({
                op: 'sign',
                vault,
                password,
                sequence: '2',
                salt: '',
                hash: '86'.repeat(20),
              });
              app.network.lookup = async () => newer;
              const publish = app.publish.bind(app);
              app.publish = async (...args: unknown[]) => {
                const result = await publish(...args);
                if (result?.external?.sequence !== sequence)
                  throw Error('Expected the higher revision');
                await app.core({
                  kind: 'event',
                  event: { type: 'publication_observed', id, record: earlier },
                });
                return result;
              };
            } else if (source === 'bridge') {
              // One source reports no result. The other drops after a signed frame.
              app.network.lookup = Object.getPrototypeOf(app.network).lookup;
              app.network.manual = () => true;
              app.network.httpProviders = () => [
                {
                  id: 'bridge',
                  async read(_: unknown, { onRecord }: any) {
                    onRecord?.(newer);
                    throw Error('Bridge disconnected');
                  },
                },
                { id: 'empty', read: async () => null },
              ];
            } else if (source === 'interrupted verification') {
              // A bridge delivered a verified frame, but its final reply
              // is still pending when the next publication takes over.
              const arrived = Promise.withResolvers<void>();
              let reading = false;
              app.network.manual = () => true;
              app.network.lookup = Object.getPrototypeOf(app.network).lookup;
              app.network.httpProviders = () => [
                {
                  id: 'reader',
                  async read(_: unknown, { signal, onRecord }: any) {
                    if (reading) return null;
                    reading = true;
                    onRecord(newer);
                    arrived.resolve();
                    await new Promise<void>((resolve) =>
                      signal.addEventListener('abort', () => resolve(), { once: true }),
                    );
                    throw Error('Verification interrupted');
                  },
                },
              ];
              Object.getPrototypeOf(app.verification).tick.call(app.verification);
              await arrived.promise;
            } else {
              // A verification already in flight completes during the next GET.
              let release!: () => void;
              app.network.lookup = () =>
                new Promise((resolve) => {
                  release = () => resolve(newer);
                });
              const failedWrite = source === 'verification write failure';
              if (failedWrite) {
                const write = app.writeState.bind(app);
                app.writeState = async (...args: unknown[]) => {
                  if (check.conflict) {
                    app.writeState = write;
                    throw Error('Verification storage unavailable');
                  }
                  return write(...args);
                };
              }
              const previous = app.verification.verify(id, check, new AbortController().signal);
              app.network.lookup = async () => {
                app.network.lookup = async () => null;
                release();
                if (failedWrite) {
                  const failure = await previous.catch((error: Error) => error.message);
                  if (failure !== 'Verification storage unavailable' || !check.observation)
                    throw Error('Expected the interrupted observation to be queued');
                } else await previous;
                return null;
              };
            }
            await app.publishing({ action: 'publish', id, revision: saved.revision, password });
          },
          { password, sequence, source },
        );
        await expect.poll(async () => (await post()).operation).toBeNull();
        const result = await f.page.evaluate(async () => {
          const app = (window as any).testApp;
          await Promise.all([...app.jobs.values()].map((job: any) => job.promise));
          await app.close();
          const { BrowserApp } = await import('./browser/runtime.js' as string);
          const reopened = ((window as any).testApp = await new BrowserApp().start({
            deferBackground: true,
          }));
          const { id } = reopened.domain.publishing.posts[0];
          const { draft } = await reopened.publishing({ action: 'get_post', id });
          return { sends: app.sends, body: draft.pages[0].body };
        });
        expect(result).toEqual({
          sends: [],
          body: source === 'reader' ? 'First version' : 'Local change',
        });
        expect(await post()).toMatchObject({
          active: false,
          published_sequence: '0',
          synchronization: { sequence, conflict: source !== 'reader' },
        });
      } finally {
        await f.close();
      }
    },
  );
}

for (const fault of ['password', 'storage']) {
  test(
    'Web retains a newer signature of the same catalog after a ' + fault + ' failure',
    async ({ browser }) => {
      const f = await fixture(browser);
      const password = 'Initial publication fixture';
      try {
        const post = await publishFirstEdition(f, password, true, true);
        await expect.poll(async () => (await post()).published_sequence).toBe('0');
        await f.page.evaluate(
          async ({ password, fault }) => {
            const app = (window as any).testApp;
            const { id, magnet } = app.domain.publishing.posts[0];
            const record = app.verification.entries()[id].current.record;
            const { id: hash } = await app.storage.wasm({ op: 'verify', record, magnet });
            const archive = await app.storage.wasm({ op: 'app_backup', full: false });
            const { vault } = JSON.parse(
              await app.storage.wasm({ op: 'app_read_backup', archive }),
            );
            const newer = await app.storage.wasm({
              op: 'sign',
              vault,
              password,
              sequence: '9',
              salt: '',
              hash,
            });
            const { draft, revision } = await app.publishing({ action: 'get_post', id });
            draft.pages[0].body = 'Local change';
            const saved = await app.publishing({ action: 'save_draft', id, revision, draft });
            app.trace = { reads: 0, puts: 0, failed: false };
            app.network.lookup = async () => (++app.trace.reads === 1 ? newer : null);
            app.network.put = async () => {
              app.trace.puts++;
              throw Error('Unexpected PUT');
            };
            if (fault === 'storage') {
              const call = app.storage.call.bind(app.storage);
              app.storage.call = async (request: any) => {
                if (request.op === 'save' && app.trace.reads && !app.trace.failed) {
                  app.trace.failed = true;
                  throw Error('Interrupted observation commit');
                }
                return call(request);
              };
            }
            await app.publishing({
              action: 'publish',
              id,
              revision: saved.revision,
              password: fault === 'password' ? 'wrong' : password,
            });
          },
          { password, fault },
        );
        await expect.poll(post).toMatchObject({
          operation: null,
          active: false,
          published_sequence: '0',
          synchronization: { sequence: '9', conflict: true },
        });
        expect(await f.page.evaluate(() => (window as any).testApp.trace)).toEqual({
          reads: 1,
          puts: 0,
          failed: fault === 'storage',
        });
      } finally {
        await f.close();
      }
    },
  );
}

test('Web retains the observed revision across a restart after a failed result write', async ({
  browser,
}) => {
  await checkObservedRevision(browser, 'save', true);
});
test('Web retains the observed revision and its acknowledgement across a restart', async ({
  browser,
}) => {
  await checkObservedRevision(browser, 'ack', true);
});

test('Web checks the new gateway before sending a signature prepared on another network', async ({
  browser,
}) => {
  const f = await fixture(browser);
  const password = 'Changing gateway';
  try {
    const first = await prepareFirstEdition(f, password, true);
    const result = await f.page.evaluate(
      async ({ id, revision, password }) => {
        const app = (window as any).testApp;
        const a = location.origin,
          b = 'http://127.0.0.1:38791';
        const configure = (gateway: string) =>
          app.command({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              browser_dht_mode: 'manual',
              browser_gateways: [gateway],
            },
          });
        await configure(a);
        const requests: string[] = [];
        const wasm = app.storage.wasm.bind(app.storage);
        let change = false;
        app.network.request = async (url: string, init: RequestInit) => {
          const put = init.method === 'PUT';
          requests.push((url.startsWith(a + '/') ? 'a' : 'b') + (put ? ' PUT' : ' GET'));
          return put
            ? { ok: true, status: 200, body: { target: id, acknowledged_nodes: 1 } }
            : { status: 404 };
        };
        app.storage.wasm = async (q: any) => {
          const answer = await wasm(q);
          if (q.op === 'app_job' && !change && requests.length === 3) {
            change = true;
            await configure(b);
          }
          return answer;
        };
        const run = app.runPublication.bind(app);
        let done!: () => void;
        const finished = new Promise<void>((r) => (done = r));
        app.runPublication = async (...args: any[]) => {
          try {
            return await run(...args);
          } finally {
            done();
          }
        };
        await app.publishing({ action: 'publish', id, revision, password });
        await finished;
        const current = app.domain.publishing.posts[0];
        if (current.next_retry_at) {
          const now = Date.now;
          try {
            Date.now = () => current.next_retry_at + 1;
            await app.pumpPublications();
            await Promise.all([...app.jobs.values()].map((job: any) => job.promise));
          } finally {
            Date.now = now;
          }
        }
        return { change, requests, sequence: app.domain.publishing.posts[0].published_sequence };
      },
      { ...first, password },
    );
    expect(result.change).toBe(true);
    const next = result.requests.filter((r) => r.startsWith('b '));
    expect(next[0]).toBe('b GET');
    expect(result.requests.filter((r) => r.includes(' PUT'))).toEqual(['b PUT']);
    expect(result.sequence).toBe('0');
  } finally {
    await f.close();
  }
});

for (const step of [
  'lookup',
  'prepared',
  'signed',
  'same catalog',
  'pending source',
  'reader lookup',
  'reader prepared',
  'reader signed',
  'late receipt',
] as const) {
  test('Web closes with an author check in progress at ' + step, async ({ browser }) => {
    const f = await fixture(browser);
    const password = 'Profile publication fixture';
    const sequence = '9007199254740993';
    try {
      const post = await publishFirstEdition(f, password, true, step === 'same catalog');
      await expect.poll(async () => (await post()).published_sequence).toBe('0');
      const result = await f.page.evaluate(
        async ({ password, step, sequence }) => {
          const { BrowserApp } = await import('./browser/runtime.js' as string);
          const app = (window as any).testApp;
          const { id, magnet } = app.domain.publishing.posts[0];
          const { draft, revision } = await app.publishing({ action: 'get_post', id });
          draft.pages[0].body = 'Updated';
          const saved = await app.publishing({ action: 'save_draft', id, draft, revision });
          const wasm = app.storage.wasm.bind(app.storage);
          const archive = await wasm({ op: 'app_backup', full: false });
          const { vault } = JSON.parse(await wasm({ op: 'app_read_backup', archive }));
          const newer = await wasm({
            op: 'sign',
            vault,
            password,
            sequence,
            salt: '',
            hash:
              step === 'same catalog'
                ? (
                    await wasm({
                      op: 'verify',
                      record: app.verification.entries()[id].current.record,
                      magnet,
                    })
                  ).id
                : '88'.repeat(20),
          });
          let reads = 0;
          const observedAt = {
            lookup: 1,
            prepared: 2,
            signed: 3,
            'same catalog': 1,
            'pending source': 0,
            'reader lookup': 1,
            'reader prepared': 2,
            'reader signed': 3,
            'late receipt': 0,
          }[step];
          app.network.lookup = async () => (++reads === observedAt ? newer : null);
          let closing!: (value: Promise<void>) => void;
          const closed = new Promise<void>((resolve) => (closing = resolve));
          if (step === 'pending source') {
            delete app.network.lookup;
            app.network.manual = () => true;
            app.network.httpProviders = () => [
              { id: 'complete', read: async () => newer },
              {
                id: 'pending',
                read: (_: unknown, { signal }: { signal: AbortSignal }) =>
                  new Promise((_resolve, reject) => {
                    signal.throwIfAborted();
                    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                  }),
              },
            ];
          }
          app.storage.wasm = (q: any) => {
            const pending = wasm(q);
            if (
              step.startsWith('reader ') &&
              q.op === 'check_renewal' &&
              q.record?.sequence === sequence
            )
              closing(app.close());
            if (step === 'pending source' && q.op === 'verify_mutable')
              return pending.then((record: any) => {
                closing(app.close());
                return record;
              });
            if ((q.op === 'app_job' || q.op === 'app_check_prepared') && q.remote)
              closing(app.close());
            return pending;
          };
          app.network.put = async () => {
            if (step !== 'late receipt') throw Error('Unexpected publication');
            closing(app.close());
            return { acknowledged_nodes: 1, trustedByConfiguration: true };
          };
          await app.publishing({ action: 'publish', id, revision: saved.revision, password });
          await closed;
          const reopened = new BrowserApp();
          await reopened.start({ deferBackground: true });
          try {
            const initial = reopened.domain.publishing.posts[0].published_sequence;
            const sent: string[] = [];
            reopened.network.lookup = async () => null;
            reopened.network.put = async (record: any) => {
              sent.push(record.sequence);
              return { acknowledged_nodes: 1, trustedByConfiguration: true };
            };
            await reopened.pumpPublications();
            await Promise.all([...reopened.jobs.values()].map((job: any) => job.promise));
            await reopened.reconcile();
            const current = reopened.domain.publishing.posts[0];
            return {
              initial,
              sent,
              published: current.published_sequence,
              update: current.synchronization?.sequence,
            };
          } finally {
            await reopened.close();
          }
        },
        { password, step, sequence },
      );
      expect(result.initial).toBe('0');
      if (step === 'late receipt') {
        expect(result.sent).toEqual(['1']);
        expect(result.published).toBe('1');
      } else {
        expect(result.sent).toEqual([]);
        expect(result.published).toBe('0');
        expect(result.update).toBe(sequence);
      }
    } finally {
      await f.close();
    }
  });
}

for (const kind of ['ack', 'save'] as const) {
  test('Web closes during a failing result write for ' + kind, async ({ browser }) => {
    await checkObservedRevision(browser, kind, 'during');
  });
  test('Web retries a failed backup write on close for ' + kind, async ({ browser }) => {
    await checkObservedRevision(browser, kind, true, 2);
  });
}

test('Web retains the observed revision when a publication error gains context', async ({
  browser,
}) => {
  await checkObservedRevision(browser, 'context');
});
test('Web ignores a matching error prefix without an observed revision', async ({ browser }) => {
  await checkObservedRevision(browser, 'unrelated');
});

async function checkObservedRevision(
  browser: Browser,
  scenario: 'profile' | 'regular' | 'late' | 'context' | 'unrelated' | 'save' | 'ack',
  restart: boolean | 'during' = false,
  failures = 1,
) {
  const profile = scenario !== 'regular' && scenario !== 'late';
  const sequence = profile ? '9007199254740993' : '1';
  const f = await fixture(browser);
  const password = 'Profile publication fixture';
  try {
    const post = await publishFirstEdition(f, password, profile);
    await expect.poll(async () => (await post()).published_sequence).toBe('0');
    if (scenario === 'context' || scenario === 'unrelated') {
      await f.page.evaluate((scenario) => {
        const { storage } = (window as any).testApp;
        const wasm = storage.wasm.bind(storage);
        storage.wasm = async (q: any) => {
          if (q.op !== 'app_check_prepared' || !q.remote) return wasm(q);
          if (scenario === 'unrelated')
            throw Error('External revision differs only in this diagnostic');
          try {
            return await wasm(q);
          } catch (error) {
            if (error instanceof Error) error.message = 'Checking publication: ' + error.message;
            throw error;
          }
        };
      }, scenario);
    }
    await f.page.evaluate(
      async ({ password, sequence, scenario, failures, during }) => {
        const app = (window as any).testApp;
        const { id, magnet } = app.domain.publishing.posts[0];
        const { draft, revision } = await app.publishing({ action: 'get_post', id });
        draft.pages[0].body = 'Local change';
        const saved = await app.publishing({ action: 'save_draft', id, draft, revision });
        const archive = await app.storage.wasm({ op: 'app_backup', full: false });
        const { vault } = JSON.parse(await app.storage.wasm({ op: 'app_read_backup', archive }));
        const newer = await app.storage.wasm({
          op: 'sign',
          vault,
          password,
          sequence,
          salt: new URL(magnet).searchParams.get('s') || '',
          hash: '88'.repeat(20),
        });
        app.observation = { newer, puts: 0, signed: false, external: null };
        const event = app.publicationEvent.bind(app);
        app.publicationEvent = async (type: string, id: string, operation: string, fields: any) => {
          if (type === 'signed') app.observation.signed = true;
          if (type === 'finished') app.observation.external = fields.external ?? null;
          return event(type, id, operation, fields);
        };
        if (scenario === 'save' || scenario === 'ack') {
          const call = app.storage.call.bind(app.storage);
          app.storage.call = async (request: any) => {
            if (
              failures > 0 &&
              request.op === 'save' &&
              (app.observation.external || app.observation.puts)
            ) {
              failures--;
              if (during) void app.close();
              throw Error('Could not persist publication result');
            }
            return call(request);
          };
        }
        let reads = 0;
        app.network.lookup = async () =>
          scenario !== 'ack' && ++reads === (scenario === 'late' ? 3 : 2) ? newer : null;
        app.network.put = async () => {
          app.observation.puts++;
          if (scenario === 'ack') return { acknowledged_nodes: 1, trustedByConfiguration: true };
          throw Error('Unexpected publication');
        };
        await app.publishing({ action: 'publish', id, revision: saved.revision, password });
      },
      { password, sequence, scenario, failures, during: restart === 'during' },
    );
    if (scenario === 'save' || scenario === 'ack') {
      await expect
        .poll(() => f.page.evaluate(() => (window as any).testApp.lastWarning))
        .toBe('Could not persist publication result');
      await f.page.evaluate(async (restart) => {
        const app = (window as any).testApp;
        await Promise.all([...app.jobs.values()].map((job: any) => job.promise));
        if (!restart) return app.pumpPublications();
        await app.close();
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const reopened = ((window as any).testApp = await new BrowserApp().start({
          deferBackground: true,
        }));
        reopened.observation = app.observation;
        reopened.network.lookup = async () => null;
        reopened.network.put = app.network.put;
        await reopened.pumpPublications();
      }, restart);
    }
    await expect.poll(async () => (await post()).operation).toBeNull();
    const current = await post();
    const observation = await f.page.evaluate(() => (window as any).testApp.observation);
    if (scenario === 'ack') {
      expect(observation.puts).toBe(1);
      expect(current.published_sequence).toBe('1');
      expect(await f.page.evaluate(() => (window as any).testApp.data.publication_checks)).toEqual(
        {},
      );
      return;
    }
    expect(observation.puts).toBe(0);
    expect(current.published_sequence).toBe('0');
    expect(observation.signed).toBe(scenario === 'late');
    if (scenario === 'late') {
      expect(current.error).toContain('Conflict');
      expect(current.synchronization?.conflict).toBeFalsy();
      expect(observation.external).toEqual(observation.newer);
      await f.page.evaluate(async () => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        await (window as any).testApp.close();
        const app = ((window as any).testApp = await new BrowserApp().start({
          deferBackground: true,
        }));
        const { id } = app.domain.publishing.posts[0];
        await app.publishing({ action: 'set_active', id, active: true }).then(
          () => {
            throw Error('Disputed signature was reactivated');
          },
          (error: Error) => {
            if (!error.message.includes('Conflicting')) throw error;
          },
        );
      });
      return;
    }
    if (scenario === 'unrelated') {
      expect(current.error).toContain('only in this diagnostic');
      expect(current.synchronization?.conflict).toBeFalsy();
      expect(observation.external).toBeNull();
      return;
    }
    expect(observation.external).toEqual(observation.newer);
    expect(current.synchronization).toMatchObject({ conflict: true, sequence });
    await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      await (window as any).testApp.close();
      (window as any).testApp = await new BrowserApp().start({ deferBackground: true });
    });
    expect((await post()).synchronization).toMatchObject({ conflict: true, sequence });
  } finally {
    await f.close();
  }
}

test('Web My profile publishes without a salt and recovers the signed pointer after local deletion', async ({
  browser,
}) => {
  const f = await fixture(browser);
  const password = 'Web profile fixture password';
  try {
    const call = await openPublisher(f, password);
    const key = (await call('snapshot')).publishing.public_key;
    const id = createHash('sha1').update(Buffer.from(key, 'hex')).digest('hex');
    let outage = true,
      pointer: any = null,
      puts = 0;
    await f.page.route(
      (url) => url.pathname === '/dht/mutable/' + key,
      async (route: any) => {
        expect(new URL(route.request().url()).searchParams.get('salt')).toBe('');
        if (route.request().method() === 'PUT') {
          const record = route.request().postDataJSON();
          const bytes = Buffer.from(
            bencode.encode({
              seq: Number(record.sequence),
              v: bencode.decode(Buffer.from(record.value, 'hex')),
            }),
          ).subarray(1, -1);
          expect(
            checkSignature(Buffer.from(record.signature, 'hex'), bytes, Buffer.from(key, 'hex')),
          ).toBe(true);
          puts++;
          pointer = { key, salt: '', ...record };
          await route.fulfill({ json: { target: id, acknowledged_nodes: 1 } });
        } else if (outage) {
          await route.fulfill({ status: 503, body: 'Unavailable' });
        } else if (pointer) {
          await route.fulfill({ json: pointer });
        } else {
          await route.fulfill({ status: 404, body: 'Missing' });
        }
      },
    );
    const control = f.page.getByRole('button', { name: 'My profile', exact: true });
    await control.click();
    await expect(f.page.locator('#my-profile-error')).toContainText('503');
    await expect(f.page.locator('#my-profile-create')).toBeHidden();
    outage = false;
    await f.page.locator('#my-profile-retry').click();
    await f.page.locator('#my-profile-create').click();
    await f.page.locator('#creation-body').fill('About this Web publisher');
    await expect(f.page.locator('#creation-status')).toHaveText('Draft saved');
    await f.page.locator('#creation-submit').click();
    await f.page.locator('#creation-password').fill(password);
    await f.page.locator('#creation-password-submit').click();
    await expect
      .poll(async () => (await call('snapshot')).publishing.posts[0]?.published_sequence)
      .toBe('0');
    expect(puts).toBeGreaterThan(0);
    const confirmed = await call('publishing', { action: 'get_post', id });
    expect(confirmed.draft_differs).toBe(false);
    const published = pointer;
    await expect(f.page.locator('#post-tree [data-key="own:' + id + '"]')).toHaveCount(0);
    await control.click();
    await expect(f.page.locator('#own-preview')).toContainText('About this Web publisher');
    await f.page.locator('#own-profile-delete').click();
    await f.page.locator('#post-remove-submit').click();
    await expect(f.page).toHaveURL((url) => url.hash === '#/library');
    await control.click();
    await expect(f.page).toHaveURL(new RegExp('#/own/' + id + '/read'));
    const recovered = (await call('snapshot')).publishing.posts.find((p: any) => p.id === id);
    expect(recovered).toMatchObject({
      magnet: 'magnet:?xs=urn:btpk:' + key,
      sequence: '0',
      active: false,
    });
    expect(pointer).toEqual(published);
  } finally {
    await f.close();
  }
});

test('Web syncs a verified catalog after a busy tick without waiting for the next interval', async ({
  browser,
}) => {
  const f = await fixture(browser),
    { page, base } = f;
  try {
    const { id, metainfo, body } = textCatalog();
    f.setPointer(signedRecord(id, 1));
    await page.goto(base + '/empty');
    const post = await page.evaluate(
      async ({ base, identity, metainfo }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = ((window as any).testApp = new BrowserApp());
        await app.start({ deferBackground: true });
        await app.command({
          type: 'configure',
          settings: {
            ...app.domain.settings,
            browser_dht_mode: 'manual',
            browser_gateways: [base],
            webtorrent_trackers: [],
            webtorrent_stun_server: '',
          },
        });
        const add = app.transfers.add.bind(app.transfers);
        app.transfers.add = (_: unknown, options: unknown) =>
          add(new Uint8Array(metainfo), options);
        const followed = await app.command({
          type: 'follow_post',
          uri: 'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
          config: { name: 'Catalog', mode: 'current_catalog', automatic_limit: 8 * 1048576 },
        });
        app.startBackground();
        clearInterval(app.timer); // Only the completion event can trigger the next pass.
        return followed.id;
      },
      { base, identity, metainfo },
    );
    await expect
      .poll(() =>
        page.evaluate((id) => {
          const app = (window as any).testApp;
          return app.data.transfers[id]?.payload_enabled;
        }, id),
      )
      .toBe(true);
    const before = await page.evaluate(
      async ({ id, post, data }) => {
        const app = (window as any).testApp,
          torrent = app.transfers.live.get(id);
        const sample = app.following.tick.bind(app.following);
        let ready;
        app.following.tick = async () => {
          app.following.tick = sample;
          // The byte count includes the last block even while its hash is pending.
          Object.defineProperty(torrent, 'downloaded', { value: data.length, configurable: true });
          try {
            await sample();
          } finally {
            delete torrent.downloaded;
          }
          ready = (await app.command({ type: 'catalog_page', post, catalog: id, offset: 0 }))
            .catalog.ready;
          // Make the verified piece arrive after sampling, while the cycle is still busy.
          await app.storage.call({ op: 'put', hash: id, index: 0, data: new Uint8Array(data) });
          await new Promise<void>((ok, fail) =>
            torrent.rescanFiles((err: Error | null) => (err ? fail(err) : ok())),
          );
        };
        await app.tick();
        return { ready, done: torrent.done };
      },
      { id, post, data: Array.from(body) },
    );
    expect(before).toEqual({ ready: false, done: true });
    await expect
      .poll(() =>
        page.evaluate(async (post) => {
          const s = await (window as any).testApp.snapshot();
          return s.posts.find((p: any) => p.id === post).available;
        }, post),
      )
      .toBe(id);
    const content = await page.evaluate(
      async ({ id, post }) => {
        const app = (window as any).testApp;
        return app.command({ type: 'read_catalog_body', post, catalog: id });
      },
      { id, post },
    );
    expect(content.body).toMatchObject({
      kind: 'document',
      children: [{ kind: 'p', children: [{ kind: 'text', text: Buffer.from(body).toString() }] }],
    });
    const reads = await page.evaluate(
      async ({ post, id }) => {
        const app = (window as any).testApp;
        const read = (who: string) =>
          app.command({ type: 'read_catalog_body', post: who, catalog: id }).then(
            (r: any) => r.body?.kind ?? null,
            (e: Error) => e.message,
          );
        const other = await read('89'.repeat(20));
        const bytes = app.transfers.bytes;
        app.transfers.bytes = async () => {
          throw Error('Local catalog read interrupted');
        };
        let failed;
        try {
          failed = await read(post);
        } finally {
          app.transfers.bytes = bytes;
        }
        const views = app.transferViews;
        app.transferViews = () =>
          views
            .call(app)
            .map((t: any) => (t.id === id ? { ...t, state: 'Checking', files: [] } : t));
        let checking;
        try {
          checking = await read(post);
        } finally {
          app.transferViews = views;
        }
        return { other, failed, checking, retried: await read(post) };
      },
      { post, id },
    );
    expect(reads).toEqual({
      other: 'Catalog not found',
      failed: 'Local catalog read interrupted',
      checking: 'Catalog has not been verified',
      retried: 'document',
    });
  } finally {
    try {
      await page.evaluate(() => (window as any).testApp?.close());
    } finally {
      await f.close();
    }
  }
});

for (const recovery of ['restart', 'retry', 'before retaining', 'two interruptions']) {
  test(
    'Web keeps files removed after an earlier failed Unpin on ' + recovery,
    async ({ browser }) => {
      const f = await fixture(browser);
      try {
        await f.page.goto(f.base + '/empty');
        const { id, metainfo, body } = textCatalog();
        const result = await f.page.evaluate(
          async ({ id, metainfo, body, recovery }) => {
            const { BrowserApp } = await import('./browser/runtime.js' as string);
            const start = () => new BrowserApp().start({ deferBackground: true });
            let app = await start();
            try {
              const command = (command: any) => app.execute({ kind: 'command', command });
              await command({
                type: 'configure',
                settings: {
                  ...app.domain.settings,
                  webtorrent_trackers: [],
                  webtorrent_stun_server: '',
                },
              });
              await app.transfers.seed({
                metainfo,
                files: [{ path: ['metadata', 'body.md'], data: body }],
              });
              await command({ type: 'set_pin', id, pinned: true });
              const revision = async (target: any) =>
                (await command({ type: 'preview_removal', target })).revision;
              const unpin = await revision({ kind: 'unpin', id });
              const wasm = app.storage.wasm.bind(app.storage),
                call = app.storage.call.bind(app.storage);
              let fail = false;
              app.storage.wasm = async (req: any) => {
                const response = await wasm(req);
                if (req.op === 'app_reconcile' && app.collecting && !req.skip_unchanged)
                  fail = true;
                return response;
              };
              app.storage.call = async (req: any) => {
                if (req.op === 'save' && fail) {
                  app.storage.call = call;
                  app.storage.wasm = wasm;
                  throw Error('Interrupted cleanup');
                }
                return call(req);
              };
              const error = await command({
                type: 'set_pin',
                id,
                pinned: false,
                revision: unpin,
              }).then(() => '', String);
              const first = (await app.snapshot()).cleanup[0];
              if (!first?.error) throw Error('Missing pending cleanup: ' + error);
              const target = { kind: 'torrent', id, delete_files: false };
              if (recovery === 'before retaining') {
                const { job } = await app.core({
                  kind: 'begin_removal',
                  target,
                  revision: await revision(target),
                });
                await app.core({ kind: 'detach_removal', job });
              } else if (recovery === 'two interruptions') {
                app.storage.wasm = async (req: any) => {
                  if (
                    req.op === 'app_prepare' &&
                    req.request.kind === 'acknowledge_removal' &&
                    req.request.job !== first.id
                  )
                    throw Error('Second acknowledgment interrupted');
                  return wasm(req);
                };
                const second = await command({
                  type: 'remove',
                  id,
                  delete_files: false,
                  revision: await revision(target),
                }).then(() => '', String);
                if (!second.includes('Second acknowledgment interrupted'))
                  throw Error('Second fault missing');
                app.storage.wasm = wasm;
              } else
                await command({
                  type: 'remove',
                  id,
                  delete_files: false,
                  revision: await revision(target),
                });
              const kept = !!app.data.retained[id];
              if (recovery !== 'retry') {
                await app.close();
                app = await start();
                await app.collect();
              } else await command({ type: 'retry_cleanup', id: first.id });
              const bytes = await app.storage
                .call({
                  op: 'read_cached',
                  id,
                  metainfo: new Uint8Array(metainfo),
                  index: 0,
                  limit: body.length,
                  asBytes: true,
                })
                .then((data: any) => Array.from(data), String);
              return {
                error: first.error,
                kept,
                retained: !!app.data.retained[id],
                bytes,
                cleanup: (await app.snapshot()).cleanup,
              };
            } finally {
              await app.close();
            }
          },
          { id, metainfo, body, recovery },
        );
        expect(result).toEqual({
          error: expect.stringContaining('Interrupted cleanup'),
          kept: recovery !== 'before retaining',
          retained: true,
          bytes: body,
          cleanup: [],
        });
      } finally {
        await f.close();
      }
    },
  );
}

test('Web checks metadata added to an already paused catalog', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const { pack, catalog, childId, bytes } = linkedCatalog();
    const result = await f.page.evaluate(
      async ({ pack, catalog, childId, bytes }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const app = await new BrowserApp().start({ deferBackground: true });
        try {
          await app.command({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          });
          await app.transfers.verifyPaused();
          await app.command({ type: 'add_magnet', uri: 'magnet:?xt=urn:btih:' + catalog });
          await app.command({ type: 'pause', id: catalog });
          await app.command({ type: 'add_torrent', data: pack.metainfo });
          // The ordinary Library view must finish checking without opening a removal preview.
          const view = async () =>
            (await app.snapshot()).transfers.find((t: any) => t.id === catalog);
          const until = performance.now() + 5000;
          let paused = await view();
          while (paused.state === 'Checking' && performance.now() < until) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            paused = await view();
          }
          await app.command({ type: 'add_torrent', data: bytes });
          const target = { kind: 'unpin', id: childId };
          const preview = await app.command({ type: 'preview_removal', target });
          const t = app.transfers.view(app.transfers.record(catalog));
          return { paused, preview, active: t.active, files: t.files.length };
        } finally {
          await app.close();
        }
      },
      { pack, catalog, childId, bytes },
    );
    expect(result.paused.files.length).toBe(pack.files.length);
    expect(result).toMatchObject({
      paused: { state: 'Paused', active: false, name: 'Local catalog', kind: 'catalog' },
      preview: { deleting: [childId] },
      active: false,
      files: pack.files.length,
    });
  } finally {
    await f.close();
  }
});

test('Web deletion waits for in-flight copies of reading pieces', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        const id = 'aa'.repeat(20);
        const engine = app.transfers;
        const ops: string[] = [];
        const call = app.storage.call.bind(app.storage);
        const hold = Promise.withResolvers<void>();
        app.storage.call = async (q: any) => {
          if (q.hash === id) ops.push(q.op + (q.index ?? ''));
          const value = await call(q);
          if (q.op === 'put' && q.index === 0) await hold.promise;
          return value;
        };
        const pieces = new Map([
          [0, new Uint8Array([5])],
          [1, new Uint8Array([6])],
          [2, new Uint8Array([7])],
        ]);
        engine.open = async () => {};
        await engine.add('magnet:?xt=urn:btih:' + id, { readingPieces: pieces });
        const writing = engine.priming.get(id);
        const stopped = Promise.withResolvers<void>();
        const stop = engine.stop.bind(engine);
        engine.stop = async (hash: string) => {
          await stop(hash);
          stopped.resolve();
        };
        const removal = engine.remove(id, true, async () => {});
        await stopped.promise;
        hold.resolve();
        await removal;
        await writing;
        const left = await call({ op: 'get', hash: id, index: 2 }).then(
          (data: any) => Array.from(data),
          () => null,
        );
        return { ops, left };
      } finally {
        await app.close();
      }
    });
    expect(result).toEqual({ ops: ['put0', 'put1', 'put2', 'delete'], left: null });
  } finally {
    await f.close();
  }
});

for (const mode of [
  'shared download',
  'shared completion',
  'failed save',
  'lost confirmation',
  'pending registration',
])
  test('Web creation resolves the current draft with a ' + mode, async ({ browser }) => {
    const f = await fixture(browser);
    try {
      await f.page.goto(f.base + '/empty');
      const result = await f.page.evaluate(
        async ({ mode, key }) => {
          const { BrowserApp } = await import('./browser/runtime.js' as string);
          const app = await new BrowserApp().start({ deferBackground: true });
          const build = Promise.withResolvers<void>();
          try {
            await app.command({
              type: 'configure',
              settings: {
                ...app.domain.settings,
                webtorrent_trackers: [],
                webtorrent_stun_server: '',
              },
            });
            const { id, revision, draft } = await app.creation({ action: 'create_draft' });
            const upload = await app.startImport({
              owner: { kind: 'creation', id },
              revision,
              page: draft.root,
              files: [{ path: ['note'], size: 3 }],
            });
            await app.upload(
              upload.id,
              0,
              new Blob(['abc']),
              new AbortController().signal,
              () => {},
            );
            await app.commitImport(upload.id);
            const get = () => app.creation({ action: 'get_draft', id });
            const current = await get();
            const saved = await app.creation({
              action: 'save_draft',
              id,
              revision: current.revision,
              draft: current.draft,
              post: false,
              copy_files: true,
            });

            const waiting = Promise.withResolvers<void>();
            const transfers = app.transfers;
            let shared: any;
            if (mode === 'pending registration') {
              // Cancel after parsing the file but before its Pin is reserved.
              const claim = transfers.claim;
              transfers.claim = async (...args: any[]) => {
                await app.creation({
                  action: 'cancel',
                  id,
                  operation: app.creating.get(id).operation,
                });
                return claim(...args);
              };
            }
            if (mode.startsWith('shared ')) {
              const pack = await app.storage.wasm({
                op: 'build_torrent',
                name: current.draft.pages[0].title,
                draft: current.draft,
              });
              app.network.lookup = async () => null;
              const { id: post } = await app.command({
                type: 'follow_post',
                uri: 'magnet:?xs=urn:btpk:' + key,
                config: { name: 'Reader', mode: 'current_catalog', automatic_limit: 8388608 },
              });
              await transfers.add(new Uint8Array(pack.metainfo), {
                owner: 'followed:' + post,
                permission: 'policy',
                pinned: false,
              });
              shared = await transfers.open(transfers.record(pack.id));
              const open = transfers.open.bind(transfers);
              transfers.open = (record: any) => {
                if (record.id === pack.id) waiting.resolve();
                return open(record);
              };
            }
            const wasm = app.storage.wasm.bind(app.storage);
            let token: number | undefined,
              injected = false;
            const call = app.storage.call.bind(app.storage);
            app.storage.call = (q: any) => {
              if (
                mode === 'failed save' &&
                q.op === 'save' &&
                !injected &&
                JSON.parse(q.state.application).creation.drafts[id]?.error === 'Files unavailable'
              ) {
                injected = true;
                throw Error('Could not record the failure');
              }
              return call(q);
            };
            app.storage.wasm = async (q: any) => {
              if (q.op === 'build_torrent') {
                await build.promise;
                if (mode === 'failed save') throw Error('Files unavailable');
              }
              if (
                mode === 'lost confirmation' &&
                q.op === 'app_prepare' &&
                q.request.event?.type === 'created' &&
                q.request.event.hash
              ) {
                const candidate = await wasm(q);
                token = candidate.token;
                return candidate;
              }
              const reply = await wasm(q);
              if (q.op === 'app_commit' && q.token === token) {
                injected = true;
                throw Error('Result reply lost');
              }
              return reply;
            };
            await app.creation({ action: 'create_torrent', id, revision: saved.revision });
            const task = app.creating.get(id);
            build.resolve();
            if (mode !== 'pending registration' && mode !== 'shared completion') {
              if (shared) await waiting.promise;
              else await task.promise;
              await app.creation({ action: 'cancel', id, operation: task.operation });
            }
            await task.promise;
            const after = await get();
            const view = (await app.snapshot()).transfers;
            return {
              pins: view.map((t: any) => t.pinned),
              phase: after.phase,
              created: !!after.result,
              waiting: app.creating.size,
              injected,
              shared: shared ? { live: !shared.destroyed, done: shared.done } : null,
              permission: shared ? transfers.record(shared.infoHash).permission : null,
              enabled: shared ? transfers.record(shared.infoHash).payload_enabled : null,
            };
          } finally {
            build.resolve();
            await app.close();
          }
        },
        { mode, key: identity.key },
      );
      const completed = mode === 'lost confirmation' || mode === 'shared completion';
      expect(result).toEqual({
        pins: completed ? [true] : mode === 'shared download' ? [false] : [],
        phase: completed ? 'Created' : 'Draft',
        created: completed,
        waiting: 0,
        injected: mode === 'failed save' || mode === 'lost confirmation',
        shared: mode.startsWith('shared ') ? { live: true, done: completed } : null,
        permission: mode.startsWith('shared ') ? 'policy' : null,
        enabled: mode.startsWith('shared ') ? false : null,
      });
    } finally {
      await f.close();
    }
  });

test('Web retains the submitted draft and preview while editor commands wait', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      const create = (command: object) => app.execute({ kind: 'creation', command });
      try {
        const { id, revision, draft } = await create({ action: 'create_draft' });
        draft.pages[0].body = 'Submitted';
        const save = create({
          action: 'save_draft',
          id,
          revision,
          draft,
          post: true,
          copy_files: true,
        });
        draft.pages[0].body = 'Later edit';
        await save;
        const saved = await create({ action: 'get_draft', id });
        const command = { action: 'preview', body: 'Submitted' };
        const preview = app.execute({ kind: 'publishing', command });
        command.body = 'Later edit';
        return { saved: saved.draft.pages[0].body, preview: (await preview).body };
      } finally {
        await app.close();
      }
    });
    expect(result.saved).toBe('Submitted');
    expect(JSON.stringify(result.preview)).toContain('Submitted');
  } finally {
    await f.close();
  }
});

test('Web guards a replacement follow through storage and a reload', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async (uri) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const start = async () => {
          const app = await new BrowserApp().start({ deferBackground: true });
          app.network.lookup = async () => null;
          return app;
        };
        let app = await start();
        try {
          const run = (command: object) => app.execute({ kind: 'command', command });
          const config = { name: 'Initial', mode: 'current_catalog', automatic_limit: 8388608 };
          const { id } = await run({ type: 'follow_post', uri, config });
          const subscription = (await app.snapshot()).subscriptions[id];
          const target = { kind: 'post', post_kind: 'followed', id };
          const preview = { type: 'preview_removal', target, subscription };
          const first = await run(preview);
          const remove = { type: 'delete_post', post_kind: 'followed', id, subscription };
          await run({ ...remove, revision: first.revision });
          await run({ type: 'follow_post', uri, config });
          const current = (await app.snapshot()).subscriptions[id];
          const { revision } = await run({ ...preview, subscription: current });
          const edit = {
            type: 'configure_post',
            id,
            subscription,
            config: { ...config, name: 'Stale' },
          };
          const policy = {
            type: 'set_image_preferences',
            subscription,
            update: { scope: 'post', id: id.toUpperCase(), policy: 'always' },
          };
          const errors = [];
          for (const command of [edit, policy, preview, { ...remove, revision }]) {
            errors.push(
              await run(command).then(
                () => '',
                (error: unknown) => String(error),
              ),
            );
          }
          const unchanged = await app.snapshot();
          await run({ ...edit, subscription: current, config: { ...config, name: 'Current' } });
          await run({
            ...policy,
            subscription: current,
            update: { ...policy.update, policy: 'ask' },
          });
          await app.close();
          app = await start();
          const restored = await app.snapshot();
          const name = (view: any) => view.posts.find((p: any) => p.id === id)?.local_name;
          return {
            replaced: typeof subscription === 'string' && current !== subscription,
            errors,
            unchanged: [name(unchanged), unchanged.image_preferences.posts[id] || null],
            restored: [name(restored), restored.image_preferences.posts[id]],
          };
        } finally {
          await app.close();
        }
      },
      'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
    );
    expect(result.replaced).toBe(true);
    for (const error of result.errors) expect(error).toContain('Subscription changed');
    expect(result.unchanged).toEqual(['Initial', null]);
    expect(result.restored).toEqual(['Current', 'ask']);
  } finally {
    await f.close();
  }
});

test('Web removes only the post selected when the command is submitted', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const start = () => new BrowserApp().start({ deferBackground: true });
      let app = await start();
      try {
        const publish = (command: object) => app.execute({ kind: 'publishing', command });
        const run = (command: object) => app.execute({ kind: 'command', command });
        const password = 'Test deletion target';
        await publish({ action: 'create_key', password, confirmation: password });
        const a = await publish({ action: 'create_post', title: 'Selected' });
        const b = await publish({ action: 'create_post', title: 'Other' });
        const target = { kind: 'post', post_kind: 'own', id: a.id };
        const { revision } = await run({ type: 'preview_removal', target });
        const command = { type: 'delete_post', post_kind: 'own', id: a.id, revision };
        const removal = run(command);
        command.id = b.id;
        await removal;
        await app.close();
        app = await start();
        const posts = (await app.snapshot()).publishing.posts;
        return { count: posts.length, other: posts[0]?.id === b.id };
      } finally {
        await app.close();
      }
    });
    expect(result).toEqual({ count: 1, other: true });
  } finally {
    await f.close();
  }
});

test('Web rejects a new follow until a confirmed owner deletion detaches', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      const run = (command: object) => app.execute({ kind: 'command', command });
      const password = 'local removal password';
      try {
        app.network.lookup = async () => null;
        await app.publishing({ action: 'create_key', password, confirmation: password });
        const { id } = await app.publishing({ action: 'create_post', title: 'Pending deletion' });
        const uri = (await app.snapshot()).publishing.posts.find((p: any) => p.id === id).magnet;
        const follow = () =>
          run({
            type: 'follow_post',
            uri,
            config: { name: 'New subscription', mode: 'current_catalog', automatic_limit: 1 },
          });
        const target = { kind: 'post', post_kind: 'own', id };
        const { revision } = await run({ type: 'preview_removal', target });
        await app.core({ kind: 'begin_removal', target, revision });
        const early = await follow().then(() => '', String);
        await app.collect();
        await follow();
        const state = await app.snapshot();
        return {
          early,
          followed: state.posts.some((p: any) => p.id === id),
          cleanup: state.cleanup,
        };
      } finally {
        await app.close();
      }
    });
    expect(result).toEqual({
      early: expect.stringMatching(/being deleted/i),
      followed: true,
      cleanup: [],
    });
  } finally {
    await f.close();
  }
});

test('Web cannot recreate a deleted post by binding a completed draft again', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      const creation = (command: object) => app.execute({ kind: 'creation', command });
      const run = (command: object) => app.execute({ kind: 'command', command });
      const password = 'Web test draft password';
      try {
        const d = await creation({ action: 'create_draft' });
        d.draft.pages[0].body = 'Keep this draft';
        const saved = await creation({
          action: 'save_draft',
          id: d.id,
          revision: d.revision,
          post: true,
          copy_files: true,
          draft: d.draft,
        });
        const bind = () =>
          creation({
            action: 'bind_post',
            id: d.id,
            revision: saved.revision,
            password,
            confirmation: password,
          });
        const { id } = await bind();
        const target = { kind: 'post', post_kind: 'own', id };
        const { revision } = await run({ type: 'preview_removal', target });
        await run({ type: 'delete_post', post_kind: 'own', id, revision });
        const replay = await bind().then(() => '', String);
        const snapshot = await app.snapshot();
        return {
          replay,
          present: snapshot.publishing.posts.some((p: any) => p.id === id),
          cleanup: snapshot.cleanup,
        };
      } finally {
        await app.close();
      }
    });
    expect(result).toEqual({
      replay: expect.stringMatching(/completed/i),
      present: false,
      cleanup: [],
    });
  } finally {
    await f.close();
  }
});

test('Web rejects obsolete editor commands before they change a saved draft or remove a post', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      const creation = (command: object) => app.execute({ kind: 'creation', command });
      const password = 'Web test draft password';
      try {
        const d = await creation({ action: 'create_draft' });
        const newer = structuredClone(d.draft);
        newer.pages[0].body = 'Saved after loading';
        const saved = await creation({
          action: 'save_draft',
          id: d.id,
          revision: d.revision,
          post: true,
          copy_files: true,
          draft: newer,
        });
        const stale = await app
          .execute({
            kind: 'publishing',
            command: {
              action: 'create_from_draft',
              draft: d.draft,
              token: d.id,
              password,
              confirmation: password,
            },
          })
          .then(() => '', String);
        const { id } = await creation({
          action: 'bind_post',
          id: d.id,
          revision: saved.revision,
          password,
          confirmation: password,
        });
        const followed = (await app.snapshot()).posts[0].id;
        const removed = await app
          .execute({ kind: 'publishing', command: { action: 'remove_post', id } })
          .then(() => '', String);
        const unfollowed = await app
          .execute({ kind: 'command', command: { type: 'unfollow_post', id: followed } })
          .then(() => '', String);
        const own = await app.publishing({ action: 'get_post', id });
        return {
          stale,
          removed,
          unfollowed,
          body: own.draft.pages[0].body,
          following: (await app.snapshot()).posts.some((p: any) => p.id === followed),
        };
      } finally {
        await app.close();
      }
    });
    expect(result).toEqual({
      stale: expect.stringMatching(/Bind post/),
      removed: expect.stringMatching(/deletion preview/),
      unfollowed: expect.stringMatching(/deletion preview/),
      body: 'Saved after loading',
      following: true,
    });
  } finally {
    await f.close();
  }
});

for (const published of [false, true])
  test(
    'Web recovers own and followed post deletion after saving ' +
      (published ? 'a publication' : 'an empty post'),
    async ({ browser }) => {
      const f = await fixture(browser);
      try {
        await f.page.goto(f.base + '/empty');
        const result = await f.page.evaluate(async (published) => {
          const { BrowserApp } = await import('./browser/runtime.js' as string);
          const start = async () => {
            const app = await new BrowserApp().start({ deferBackground: true });
            app.network.lookup = async () => null;
            app.network.put = async () => ({ acknowledged_nodes: 1, trustedByConfiguration: true });
            return app;
          };
          let app = await start();
          try {
            const password = 'Web publication fixture password';
            await app.command({
              type: 'configure',
              settings: {
                ...app.domain.settings,
                webtorrent_trackers: [],
                webtorrent_stun_server: '',
              },
            });
            await app.publishing({ action: 'create_key', password, confirmation: password });
            const { id } = await app.publishing({ action: 'create_post', title: 'Paired' });
            const post = async () =>
              (await app.snapshot()).publishing.posts.find((p: any) => p.id === id);
            if (published) {
              const { draft, revision } = await app.publishing({ action: 'get_post', id });
              draft.pages[0].body = 'Published contents';
              await app.publishing({ action: 'save_draft', id, revision, draft });
              await app.publishing({
                action: 'publish',
                id,
                password,
                revision: (await post()).revision,
              });
              const until = performance.now() + 15000;
              while ((await post()).published_sequence !== '0') {
                if (performance.now() > until) throw Error('Missing published post');
                await new Promise((resolve) => setTimeout(resolve, 25));
              }
            }
            const { magnet } = await post();
            const followed = await app.command({
              type: 'follow_post',
              uri: magnet,
              config: { name: 'Paired', mode: 'current_catalog', automatic_limit: 1 },
            });
            if (followed.id !== id) throw Error('Unpaired post');
            const target = { kind: 'post', post_kind: 'own', id };
            const { revision } = await app.command({ type: 'preview_removal', target });
            const wasm = app.storage.wasm.bind(app.storage);
            let committed = false;
            app.storage.wasm = async (q: any) => {
              const reply = await wasm(q);
              if (q.op === 'app_commit' && reply.effects?.some((e: any) => e.type === 'unfollow')) {
                committed = true;
                throw Error('Interrupted after application commit');
              }
              return reply;
            };
            const error = await app
              .command({ type: 'delete_post', post_kind: 'own', id, revision })
              .then(() => '', String);
            if (!committed) throw Error('Missing interruption ' + error);
            await app.close();
            app = await start();
            await app.collect();
            await app.close();
            app = await start();
            const snapshot = await app.snapshot();
            return {
              error,
              own: !!(await post()),
              followed: snapshot.posts.some((p: any) => p.id === id),
              cleanup: snapshot.cleanup,
              transfers: snapshot.transfers.map((t: any) => t.id),
            };
          } finally {
            await app.close();
          }
        }, published);
        expect(result).toMatchObject({
          error: expect.stringContaining('Interrupted after application commit'),
          own: false,
          followed: false,
          cleanup: [],
          transfers: [],
        });
      } finally {
        await f.close();
      }
    },
  );

test('Web retains linked downloads during an active catalog recheck', async ({ browser }) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const { catalog, pack, childId, bytes, payload } = linkedCatalog();
    const result = await f.page.evaluate(
      async ({ catalog, pack, childId, bytes, payload }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const start = () => new BrowserApp().start({ deferBackground: true });
        const checking = Promise.withResolvers<void>(),
          finish = Promise.withResolvers<void>();
        let app = await start();
        try {
          await app.command({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          });
          await app.transfers.seed(pack, null);
          await app.core({ kind: 'pin', id: catalog });
          await app.transfers.seed({
            metainfo: bytes,
            files: [{ path: ['model.bin'], data: payload }],
          });
          await app.core({ kind: 'pin', id: childId });
          await app.close();
          app = await start();
          const { transfers, storage } = app;
          await transfers.open(transfers.record(childId));
          const call = storage.call.bind(storage);
          storage.call = async (q: any) => {
            if (q.op === 'get' && q.hash === catalog) {
              checking.resolve();
              await finish.promise;
            }
            return call(q);
          };
          const parent = transfers.record(catalog);
          const opening = transfers.open(parent);
          await Promise.race([
            checking.promise,
            opening.then(() => {
              throw Error('Missing recheck');
            }),
          ]);
          const target = { kind: 'unpin', id: childId };
          const preview = () => app.command({ type: 'preview_removal', target });
          const view = transfers.view(parent);
          const during = await preview().catch(String);
          finish.resolve();
          await opening;
          return {
            state: view.state,
            active: view.active,
            files: view.files.length,
            during,
            after: await preview(),
          };
        } finally {
          finish.resolve();
          await app.close();
        }
      },
      { catalog, pack, childId, bytes, payload },
    );
    expect(result).toMatchObject({
      state: 'Checking',
      active: true,
      files: 2,
      during: expect.stringContaining('verification pending'),
      after: { deleting: [], protected: [childId] },
    });
  } finally {
    await f.close();
  }
});

for (const cached of [false, true])
  test(
    'Web replaces a removed transfer source with the chosen magnet ' +
      (cached ? 'with metadata' : 'without metadata'),
    async ({ browser }) => {
      const f = await fixture(browser);
      try {
        const { pack, childId: id, bytes, payload } = linkedCatalog();
        const link = (name: string) =>
          'magnet:?xt=urn:btih:' +
          id +
          '&dn=' +
          name +
          '&tr=' +
          encodeURIComponent('wss://' + name + '.invalid/announce');
        const first = link('first'),
          second = link('second');
        const { info } = bencode.decode(Buffer.from(pack.metainfo));
        info.bep49 = { prev: first, 'archive next': second };
        pack.metainfo = Array.from(bencode.encode({ info }));
        const parent = createHash('sha1').update(bencode.encode(info)).digest('hex');
        await f.page.goto(f.base + '/empty');
        const result = await f.page.evaluate(
          async ({ id, bytes, pack, parent, first, cached, payload }) => {
            const { BrowserApp } = await import('./browser/runtime.js' as string);
            const start = () => new BrowserApp().start({ deferBackground: true });
            let app = await start();
            try {
              const run = (command: any) => app.execute({ kind: 'command', command });
              const publish = (command: any) => app.execute({ kind: 'publishing', command });
              const source = () => {
                const { uri, sourceTrackers } = app.data.transfers[id];
                return [uri, sourceTrackers];
              };
              await run({
                type: 'configure',
                settings: {
                  ...app.domain.settings,
                  webtorrent_trackers: [],
                  webtorrent_stun_server: '',
                },
              });
              const password = 'reader test passphrase';
              await publish({ action: 'create_key', password, confirmation: password });
              const own = await publish({ action: 'create_post', title: 'Mine' });
              await publish({
                action: 'save_draft',
                id: own.id,
                revision: 1,
                draft: {
                  root: 1,
                  pages: [
                    {
                      id: 1,
                      title: 'Mine',
                      body: '',
                      entries: [{ kind: 'torrent', name: 'item.torrent', data: bytes }],
                    },
                  ],
                },
              });
              const originalAdd = app.transfers.client.add.bind(app.transfers.client);
              const piece = { hash: id, index: 0 };
              await app.storage.call({ op: 'put', ...piece, data: new Uint8Array(payload) });
              const attempted = Promise.withResolvers<unknown>();
              let adding = false;
              app.transfers.client.add = (src: any, options: any) => {
                if (adding && (typeof src === 'string' || src.infoHash === id)) {
                  attempted.resolve(typeof src === 'string' ? src : src.announce);
                  throw Error('Stop before network');
                }
                if (typeof src === 'string') throw Error('No peers for this transfer');
                return originalAdd(src, options);
              };
              const origin = { kind: 'own', id: own.id };
              if (cached) {
                await run({ type: 'add_torrent', data: bytes, origin });
                await app.transfers.open(app.transfers.record(id));
              } else await run({ type: 'add_magnet', uri: first, origin });
              const target = { kind: 'torrent', id, delete_files: false };
              const { revision } = await run({ type: 'preview_removal', target });
              await run({ type: 'remove', id, delete_files: false, revision });
              const retained = !!app.data.retained[id] && !app.data.transfers[id];
              await app.transfers.seed(pack, null);
              await app.core({ kind: 'pin', id: parent });
              const { source_uri } = await run({
                type: 'read_content',
                parent,
                id,
                pointer: 'archive',
                offset: 0,
              });
              adding = true;
              await run({
                type: 'add_magnet',
                uri: source_uri,
                origin: { kind: 'catalog', parent },
              });
              const opened = await attempted.promise;
              const chosen = source();
              await app.close();
              app = await start();
              const data = await app.storage.call({ op: 'get', ...piece });
              return {
                retained,
                chosen,
                opened,
                reopened: source(),
                selected: source_uri,
                piece: Array.from(data),
                metainfo: Array.from(app.data.transfers[id].metainfo || []),
              };
            } finally {
              await app.close();
            }
          },
          { id, bytes, pack, parent, first, cached, payload },
        );
        const expected = [second, ['wss://second.invalid/announce']];
        expect(result).toEqual({
          retained: true,
          selected: second,
          chosen: expected,
          opened: cached ? expected[1] : second,
          reopened: expected,
          piece: payload,
          metainfo: cached ? bytes : [],
        });
      } finally {
        await f.close();
      }
    },
  );

test('Web keeps retained pieces but uses the selected torrent when added again', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    const info = {
      name: 'payload.txt',
      length: 3,
      'piece length': 16384,
      pieces: createHash('sha1').update('abc').digest(),
    };
    const infohash = createHash('sha1').update(bencode.encode(info)).digest('hex');
    const files = ['first', 'second'].map((comment) =>
      Array.from(bencode.encode({ info, comment })),
    );
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async ({ files, infohash }) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const start = () => new BrowserApp().start({ deferBackground: true });
        let app = await start();
        const publish = (command: object) => app.execute({ kind: 'publishing', command });
        const run = (command: object) => app.execute({ kind: 'command', command });
        const torrent = async () => {
          const blob = await app.resource({ kind: 'torrent', id: infohash });
          return Array.from(new Uint8Array(await blob.arrayBuffer()));
        };
        try {
          await run({
            type: 'configure',
            settings: {
              ...app.domain.settings,
              webtorrent_trackers: [],
              webtorrent_stun_server: '',
            },
          });
          const password = 'reader test passphrase';
          await publish({ action: 'create_key', password, confirmation: password });
          const { id } = await publish({ action: 'create_post', title: 'Mine' });
          const entries = files.map((data, i) => ({ kind: 'torrent', name: i + '.torrent', data }));
          await publish({
            action: 'save_draft',
            id,
            revision: 1,
            draft: { root: 1, pages: [{ id: 1, title: 'Mine', body: '', entries }] },
          });
          const { draft } = await publish({ action: 'get_post', id });
          const add = async (index: number) => {
            const sha256 = draft.pages[0].entries[index].data.sha256;
            const { source } = await publish({
              action: 'inspect_entry',
              id,
              page: 1,
              infohash,
              sha256,
            });
            await run({ type: 'add_torrent', data: source, origin: { kind: 'own', id } });
          };
          const piece = { hash: infohash, index: 0 };
          await app.storage.call({ op: 'put', ...piece, data: new TextEncoder().encode('abc') });
          await add(0);
          await add(1);
          const duplicate = await torrent();
          const target = { kind: 'torrent', id: infohash, delete_files: false };
          const { revision } = await run({ type: 'preview_removal', target });
          await run({ type: 'remove', id: infohash, delete_files: false, revision });
          const removed = !app.data.transfers[infohash] && !!app.data.retained[infohash];
          await add(1);
          const added = await torrent();
          await app.close();
          app = await start();
          const bytes = await app.storage.call({ op: 'get', ...piece });
          return {
            duplicate,
            removed,
            added,
            reopened: await torrent(),
            piece: new TextDecoder().decode(bytes),
          };
        } finally {
          await app.close();
        }
      },
      { files, infohash },
    );
    expect(result).toEqual({
      duplicate: files[0],
      removed: true,
      added: files[1],
      reopened: files[1],
      piece: 'abc',
    });
  } finally {
    await f.close();
  }
});

for (const step of ['close', 'network', 'replaced'] as const) {
  test('Web retains a verification across interruption ' + step, async ({ browser }) => {
    const f = await fixture(browser),
      password = 'Verification interruption',
      sequence = '9007199254740993';
    try {
      const post = await publishFirstEdition(f, password, true, true);
      await expect.poll(async () => (await post()).published_sequence).toBe('0');
      await expect.poll(() => f.page.evaluate(() => (window as any).testApp.jobs.size)).toBe(0);
      const result = await f.page.evaluate(
        async ({ password, sequence, step }) => {
          const { BrowserApp } = await import('./browser/runtime.js' as string);
          const initial = (window as any).testApp;
          await initial.reconcile();
          await initial.close();
          const app = ((window as any).testApp = await new BrowserApp().start({
            deferBackground: true,
          }));
          const { id } = app.domain.publishing.posts[0],
            check = app.verification.entries()[id].current;
          app.verification.tick = () => {};
          const wasm = app.storage.wasm.bind(app.storage);
          const archive = await wasm({ op: 'app_backup', full: false });
          const { vault } = JSON.parse(await wasm({ op: 'app_read_backup', archive }));
          const sign = (sequence: string, hash: string) =>
            wasm({ op: 'sign', vault, password, sequence, salt: '', hash });
          const newer = await sign(sequence, '87'.repeat(20)),
            earlier = await sign('2', '86'.repeat(20));
          let closing: Promise<void> | undefined,
            hit = false;
          app.network.lookup = async () => newer;
          const sent: string[] = [];
          app.network.put = async (r: any) => {
            sent.push(r.sequence);
            return { acknowledged_nodes: 1, trustedByConfiguration: true };
          };
          if (step === 'replaced') {
            const { draft, revision } = await app.publishing({ action: 'get_post', id });
            draft.pages[0].body = 'Local change';
            const saved = await app.publishing({ action: 'save_draft', id, revision, draft });
            app.storage.wasm = async (q: any) => {
              if (!hit && q.op === 'app_job' && q.remote) {
                hit = true;
                await app.core({
                  kind: 'event',
                  event: { type: 'publication_observed', id, record: earlier },
                });
              }
              return wasm(q);
            };
            await app.publishing({ action: 'publish', id, revision: saved.revision, password });
            await app.pumpPublications();
            while (app.pumping) await new Promise((r) => setTimeout(r, 5));
            await Promise.all([...app.jobs.values()].map((j: any) => j.promise));
          } else {
            app.storage.wasm = async (q: any) => {
              const r = await wasm(q);
              if (!hit && q.op === 'check_renewal' && q.record?.sequence === sequence) {
                hit = true;
                if (step === 'close') closing = app.close();
                else app.network.reset();
              }
              return r;
            };
            // Exercise the scheduled verifier, whose promise must be drained at close.
            check.due = 0;
            delete app.verification.tick;
            app.verification.tick();
            while (!hit) await new Promise((r) => setTimeout(r, 5));
            if (step === 'network')
              while (app.verification.running.size) await new Promise((r) => setTimeout(r, 5));
          }
          await (closing ?? app.close());
          const restored = ((window as any).testApp = await new BrowserApp().start({
            deferBackground: true,
          }));
          const current = restored.domain.publishing.posts[0];
          return {
            hit,
            sent,
            published: current.published_sequence,
            update: current.synchronization?.sequence,
          };
        },
        { password, sequence, step },
      );

      expect(result).toEqual({ hit: true, sent: [], published: '0', update: sequence });
    } finally {
      await f.close();
    }
  });
}

for (const step of ['close', 'network'] as const) {
  test(
    'Web retains a verified network response across interruption ' + step,
    async ({ browser }) => {
      const f = await fixture(browser),
        password = 'Verification interruption',
        sequence = '9007199254740993';
      try {
        const post = await publishFirstEdition(f, password, true, true);
        await expect.poll(async () => (await post()).published_sequence).toBe('0');
        await expect.poll(() => f.page.evaluate(() => (window as any).testApp.jobs.size)).toBe(0);
        const result = await f.page.evaluate(
          async ({ password, sequence, step }) => {
            const { BrowserApp } = await import('./browser/runtime.js' as string);
            const initial = (window as any).testApp;
            await initial.reconcile();
            await initial.close();
            const app = ((window as any).testApp = await new BrowserApp().start({
              deferBackground: true,
            }));
            const { id } = app.domain.publishing.posts[0],
              check = app.verification.entries()[id].current;
            app.verification.tick = () => {};
            const wasm = app.storage.wasm.bind(app.storage);
            const archive = await wasm({ op: 'app_backup', full: false });
            const { vault } = JSON.parse(await wasm({ op: 'app_read_backup', archive }));
            const sign = (sequence: string, hash: string) =>
              wasm({ op: 'sign', vault, password, sequence, salt: '', hash });
            const newer = await sign(sequence, '87'.repeat(20)),
              earlier = await sign('2', '86'.repeat(20));
            let closing: Promise<void> | undefined,
              hit = false;
            app.network.manual = () => true;
            app.network.httpProviders = () => [{ id: 'alternate', read: async () => newer }];
            const sent: string[] = [];
            app.network.put = async (r: any) => {
              sent.push(r.sequence);
              return { acknowledged_nodes: 1, trustedByConfiguration: true };
            };
            if (step === 'replaced') {
              const { draft, revision } = await app.publishing({ action: 'get_post', id });
              draft.pages[0].body = 'Local change';
              const saved = await app.publishing({ action: 'save_draft', id, revision, draft });
              app.storage.wasm = async (q: any) => {
                if (!hit && q.op === 'app_job' && q.remote) {
                  hit = true;
                  await app.core({
                    kind: 'event',
                    event: { type: 'publication_observed', id, record: earlier },
                  });
                }
                return wasm(q);
              };
              await app.publishing({ action: 'publish', id, revision: saved.revision, password });
              await app.pumpPublications();
              while (app.pumping) await new Promise((r) => setTimeout(r, 5));
              await Promise.all([...app.jobs.values()].map((j: any) => j.promise));
            } else {
              app.storage.wasm = async (q: any) => {
                const r = await wasm(q);
                if (!hit && q.op === 'verify_mutable' && q.record?.sequence === sequence) {
                  hit = true;
                  if (step === 'close') closing = app.close();
                  else app.network.reset();
                }
                return r;
              };
              // Exercise the scheduled verifier, whose promise must be drained at close.
              check.due = 0;
              delete app.verification.tick;
              app.verification.tick();
              while (!hit) await new Promise((r) => setTimeout(r, 5));
              if (step === 'network')
                while (app.verification.running.size) await new Promise((r) => setTimeout(r, 5));
            }
            await (closing ?? app.close());
            const restored = ((window as any).testApp = await new BrowserApp().start({
              deferBackground: true,
            }));
            const current = restored.domain.publishing.posts[0];
            return {
              hit,
              sent,
              published: current.published_sequence,
              update: current.synchronization?.sequence,
            };
          },
          { password, sequence, step },
        );

        expect(result).toEqual({ hit: true, sent: [], published: '0', update: sequence });
      } finally {
        await f.close();
      }
    },
  );
}

for (const step of ['close', 'network'] as const) {
  test('Web retains a reader conflict across interruption ' + step, async ({ browser }) => {
    const f = await fixture(browser),
      password = 'Verification interruption',
      sequence = '9007199254740993';
    try {
      const post = await publishFirstEdition(f, password, true, true);
      await expect.poll(async () => (await post()).published_sequence).toBe('0');
      await expect.poll(() => f.page.evaluate(() => (window as any).testApp.jobs.size)).toBe(0);
      const result = await f.page.evaluate(
        async ({ password, sequence, step }) => {
          const { BrowserApp } = await import('./browser/runtime.js' as string);
          const initial = (window as any).testApp;
          await initial.reconcile();
          await initial.close();
          const app = ((window as any).testApp = await new BrowserApp().start({
            deferBackground: true,
          }));
          const { id } = app.domain.publishing.posts[0],
            check = app.verification.entries()[id].current;
          app.verification.tick = () => {};
          const wasm = app.storage.wasm.bind(app.storage);
          const archive = await wasm({ op: 'app_backup', full: false });
          const { vault } = JSON.parse(await wasm({ op: 'app_read_backup', archive }));
          const sign = (sequence: string, hash: string) =>
            wasm({ op: 'sign', vault, password, sequence, salt: '', hash });
          const newer = await sign('0', '87'.repeat(20)),
            earlier = await sign('2', '86'.repeat(20));
          let closing: Promise<void> | undefined,
            hit = false;
          app.network.manual = () => true;
          app.network.httpProviders = () => [{ id: 'alternate', read: async () => newer }];
          const sent: string[] = [];
          app.network.put = async (r: any) => {
            sent.push(r.sequence);
            return { acknowledged_nodes: 1, trustedByConfiguration: true };
          };
          const actions: any[] = [];
          const perform = app.following.perform.bind(app.following);
          app.following.perform = async (a: any) => {
            actions.push(a);
          };
          await app.following.pump();
          const lookup = actions.find((a) => a.type === 'lookup' && a.post === id);
          if (!lookup) throw Error('Missing reader lookup');
          app.storage.wasm = async (q: any) => {
            const r = await wasm(q);
            if (!hit && q.op === 'verify_mutable') {
              hit = true;
              if (step === 'close') closing = app.close();
              else app.network.reset();
            }
            return r;
          };
          await perform(lookup);
          await (closing ?? app.close());
          const restored = ((window as any).testApp = await new BrowserApp().start({
            deferBackground: true,
          }));
          const current = restored.domain.publishing.posts[0];
          const blocked = await restored
            .publishing({ action: 'set_active', id, active: true })
            .then(
              () => false,
              () => true,
            );
          return {
            blocked,
            hit,
            sent,
            published: current.published_sequence,
            update: current.synchronization?.sequence,
          };
        },
        { password, sequence, step },
      );

      expect(result).toEqual({
        hit: true,
        sent: [],
        published: '0',
        update: undefined,
        blocked: true,
      });
    } finally {
      await f.close();
    }
  });
}

test('Web waits for Library reconciliation before starting a recovered profile', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async () => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = await new BrowserApp().start({ deferBackground: true });
      try {
        const password = 'Recovery fixture password';
        await app.core({
          kind: 'publishing',
          command: { action: 'create_key', password, confirmation: password },
        });
        const record = await app.storage.wasm({
          op: 'sign',
          vault: JSON.parse(app.data.application).library.vault,
          password,
          sequence: '1',
          salt: '',
          hash: '87'.repeat(20),
        });
        app.network.lookup = async () => record;
        const started: string[] = [];
        app.restorations.perform = async (id: string) => {
          started.push(id);
        };
        const write = app.writeState.bind(app);
        app.writeState = async (changes: any) => {
          if (changes?.application) {
            const { library, retention } = JSON.parse(changes.application);
            const [id] = Object.keys(library.recoveries);
            if (id && Object.hasOwn(retention.roots, 'own:' + id))
              throw Error('Library unavailable');
          }
          return write(changes);
        };
        // A tick can reconcile the previous state and resume with the new profile.
        const ready = Promise.withResolvers<void>(),
          resume = Promise.withResolvers<void>();
        const pump = app.pumpPublications.bind(app);
        app.pumpPublications = async () => {
          app.pumpPublications = pump;
          ready.resolve();
          await resume.promise;
          return pump();
        };
        const tick = app.tick();
        await Promise.race([
          ready.promise,
          tick.then(() => {
            throw Error('Tick failed before the barrier');
          }),
        ]);
        const { id } = await app
          .execute({ kind: 'command', command: { type: 'recover_profile' } })
          .finally(() => resume.resolve());
        await tick;
        const saved = async () => JSON.parse((await app.storage.call({ op: 'load' })).application);
        const after = await saved();
        const pending = {
          committed: !!after.library.recoveries[id],
          root: Object.hasOwn(after.retention.roots, 'own:' + id),
          started: started.length,
          warning: app.lastWarning,
        };
        app.writeState = write;
        await app.reconcile();
        app.restorations.pump();
        return {
          pending,
          root: Object.hasOwn((await saved()).retention.roots, 'own:' + id),
          started: started.filter((item) => item === id).length,
        };
      } finally {
        await app.close();
      }
    });
    expect(result).toEqual({
      pending: { committed: true, root: false, started: 0, warning: 'Library unavailable' },
      root: true,
      started: 1,
    });
  } finally {
    await f.close();
  }
});

test('Web restoration retains a successful lookup across a rejected checkpoint', async ({
  browser,
}) => {
  await checkRestorationCheckpoint(browser, false);
});

test('Web restoration retains a higher record when saving a conflicting pair fails', async ({
  browser,
}) => {
  await checkRestorationCheckpoint(browser, true);
});

async function checkRestorationCheckpoint(browser: Browser, withFork: boolean) {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(async (withFork) => {
      const { BrowserApp } = await import('./browser/runtime.js' as string);
      const app = ((window as any).testApp = await new BrowserApp().start({
        deferBackground: true,
      }));
      const password = 'Restoration checkpoint';
      await app.core({
        kind: 'publishing',
        command: { action: 'create_key', password, confirmation: password },
      });
      const key = app.domain.publishing.public_key;
      const archive = await app.storage.wasm({ op: 'app_backup', full: false });
      const { vault } = JSON.parse(await app.storage.wasm({ op: 'app_read_backup', archive }));
      const sign = (sequence: string, byte = '87') =>
        app.storage.wasm({
          op: 'sign',
          vault,
          password,
          sequence,
          salt: '',
          hash: byte.repeat(20),
        });
      const one = await sign('1'),
        nine = await sign('9');
      app.restorations.pump = () => {};
      app.network.lookup = async () => one;
      const { id } = await app.recoverProfile();
      const job = await app.restorations.job(id);
      const fork = withFork ? [await sign('3', '85'), await sign('3', '86')] : null;
      app.network.lookup = async () => {
        if (fork)
          throw Object.assign(Error('Conflicting DHT records'), {
            conflict: true,
            fork,
            external: nine,
          });
        return nine;
      };
      const call = app.storage.call.bind(app.storage);
      let failed = false;
      app.storage.call = async (q: any) => {
        if (!failed && q.op === 'save') {
          failed = true;
          throw Error('Checkpoint refused');
        }
        return call(q);
      };
      await app.restorations.begin(job).catch(() => {});
      await app.close();
      const restored = ((window as any).testApp = await new BrowserApp().start({
        deferBackground: true,
      }));
      const state = JSON.parse(restored.data.application);
      const post = restored.domain.publishing.posts.find((p: any) => p.id === id);
      return {
        failed,
        reference: state.library.recoveries[id].record.sequence,
        published: post.published_sequence,
      };
    }, withFork);
    expect(result).toEqual({ failed: true, reference: 9, published: null });
  } finally {
    await f.close();
  }
}

test('Web merges disjoint reader settings and rejects stale edits before persisting', async ({
  browser,
}) => {
  const f = await fixture(browser);
  try {
    await f.page.goto(f.base + '/empty');
    const result = await f.page.evaluate(
      async (uri) => {
        const { BrowserApp } = await import('./browser/runtime.js' as string);
        const start = async () => {
          const app = await new BrowserApp().start({ deferBackground: true });
          app.following.pump = async () => {};
          return app;
        };
        let app = await start();
        try {
          const execute = (command: any) => app.execute({ kind: 'command', command });
          const config = { name: 'A', mode: 'current_catalog', automatic_limit: 8388608 };
          const { id } = await execute({ type: 'follow_post', uri, config });
          const subscription = (await app.snapshot()).subscriptions[id];
          const edit = (
            values: Partial<{ name: string; automatic_limit: number | null }>,
            expected: object,
          ) =>
            execute({
              type: 'configure_post',
              id,
              subscription,
              expected,
              config: { ...config, ...values },
            });
          const image = (policy: string) =>
            execute({
              type: 'set_image_preferences',
              subscription,
              expected: { owned: false, policy: null },
              update: { scope: 'post', id, policy },
            });
          const rename = () => edit({ name: 'B' }, { name: 'A' });
          await Promise.all([
            rename(),
            edit({ automatic_limit: null }, { automatic_limit: config.automatic_limit }),
          ]);
          await rename();
          const conflict = (error: any) => error.settings_conflict;
          const nameConflict = await edit(
            { name: 'C', automatic_limit: 4194304 },
            { name: 'A', automatic_limit: null },
          ).catch(conflict);
          await image('ask');
          await image('ask');
          const policyConflict = await image('always').catch(conflict);
          await app.close();
          app = await start();
          const state = await app.snapshot();
          const post = state.posts.find((p: any) => p.id === id);
          return {
            nameConflict,
            policyConflict,
            name: post.local_name,
            limit: post.automatic_limit,
            policy: state.image_preferences.posts[id],
          };
        } finally {
          await app.close();
        }
      },
      'magnet:?xs=urn:btpk:' + identity.key + '&s=' + identity.salt,
    );
    expect(result).toEqual({
      nameConflict: 'name',
      policyConflict: 'policy',
      name: 'B',
      limit: null,
      policy: 'ask',
    });
  } finally {
    await f.close();
  }
});
