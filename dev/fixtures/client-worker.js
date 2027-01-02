import { createClient, createStorage } from '/client/worker.js';
const snapshots = new Map(),
  jobs = new Map(),
  controllers = new Map();
let client,
  serial = 0;
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const content = (args) => ({
  name: args.name || 'Independent consumer',
  entries: [
    {
      path: ['arbitrary.torrent'],
      name: 'arbitrary.bin',
      data: new Blob([new Uint8Array(args.bytes)]),
    },
  ],
});
self.onmessage = async ({ data: { id, op, args } }) => {
  try {
    let value;
    switch (op) {
      case 'init':
        if (args.now !== undefined) Date.now = () => args.now;
        client = await createClient({
          port: args.port,
          identity: args.identity,
          sources: args.sources,
          storage: createStorage({ name: args.namespace }),
          onProgress: (session, value) => self.postMessage({ type: 'progress', session, value }),
        });
        value = true;
        break;
      case 'prepare':
        value = (await client.prepare(content(args))).infoHash;
        break;
      case 'publish': {
        const job = await client.publish({
          ...content(args),
          expected: args.expected,
          previous: jobs.get(args.previous),
          signer: (hash, sequence) => {
            if (hex(hash) !== args.record.infoHash || sequence !== args.record.sequence)
              throw Error('Unexpected signing request');
            return args.record;
          },
          onStatus: (value) => self.postMessage({ type: 'publication', value }),
        });
        const key = ++serial;
        jobs.set(key, job);
        value = { id: key, status: job.status() };
        break;
      }
      case 'jobCount':
        value = client.jobs.size;
        break;
      case 'status':
        value = jobs.get(args.id).status();
        break;
      case 'announce':
        value = await jobs.get(args.id).announce();
        break;
      case 'open': {
        const snapshot = await client.openPublication({
          infoHash: args.infoHash,
          waitForFinal: args.waitForFinal,
          onDiscovery: (value) => self.postMessage({ type: 'discovery', value }),
        });
        const key = ++serial;
        snapshots.set(key, snapshot);
        value = { id: key, infoHash: snapshot.infoHash, record: snapshot.record };
        break;
      }
      case 'entries':
        value = await snapshots.get(args.id).entries();
        break;
      case 'read': {
        const controller = new AbortController();
        if (args.token) controllers.set(args.token, controller);
        try {
          value = await snapshots.get(args.id).readRange(args.file, {
            offset: args.offset,
            length: args.length,
            signal: controller.signal,
          });
        } finally {
          controllers.delete(args.token);
        }
        break;
      }
      case 'cancel':
        controllers
          .get(args.token)
          ?.abort(Object.assign(Error('Caller cancelled'), { code: 'CANCELLED' }));
        value = true;
        break;
      case 'prefetch':
        value = await snapshots.get(args.id).prefetch(args.file, args.ranges);
        break;
      case 'closeSnapshot':
        await snapshots.get(args.id).close();
        snapshots.delete(args.id);
        value = true;
        break;
      case 'closeJob':
        await jobs.get(args.id).close();
        jobs.delete(args.id);
        value = true;
        break;
      case 'close':
        await client.close();
        value = true;
        break;
      default:
        throw Error('Unknown consumer operation');
    }
    self.postMessage({ id, ok: true, value });
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: { code: error.code, message: error.message, stack: error.stack },
    });
  }
};
