import { attachTransport, createStorage } from '/client/window.js';
window.clientHarness = async ({ namespace, iceServers = [], ...options }) => {
  const worker = new Worker(new URL('./client-worker.js', import.meta.url), { type: 'module' }),
    channel = new MessageChannel(),
    pending = new Map();
  let serial = 0;
  const audit = { payloadBytes: 0, metadataPackets: 0, wires: 0 };
  const clientFactory = async () => {
    const { default: WebTorrent } = await import('/client/webtorrent.js');
    return class extends WebTorrent {
      add(...args) {
        const torrent = super.add(...args);
        torrent.on('wire', (wire) => {
          audit.wires++;
          wire.on('upload', (bytes) => {
            audit.payloadBytes += bytes;
          });
          const extended = wire.extended.bind(wire);
          wire.extended = (name, bytes, ...rest) => {
            if (
              name === 'ut_metadata' &&
              bytes instanceof Uint8Array &&
              new TextDecoder().decode(bytes.subarray(0, 32)).includes('8:msg_typei1e')
            )
              audit.metadataPackets++;
            return extended(name, bytes, ...rest);
          };
        });
        return torrent;
      }
    };
  };
  const host = attachTransport(channel.port1, {
    storage: createStorage({ name: namespace }),
    iceServers,
    clientFactory,
  });
  const call = (op, args = {}, transfer = []) =>
    new Promise((resolve, reject) => {
      const id = ++serial;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, op, args }, transfer);
    });
  const progress = [];
  worker.onmessage = ({ data }) => {
    if (data.type) {
      progress.push(data);
      return;
    }
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    data.ok
      ? p.resolve(data.value)
      : p.reject(Object.assign(Error(data.error.message), data.error));
  };
  worker.onerror = (event) => {
    for (const p of pending.values()) p.reject(Error(event.message));
    pending.clear();
  };
  await call('init', { ...options, namespace, port: channel.port2 }, [channel.port2]);
  return {
    call,
    host,
    progress,
    audit,
    async close() {
      try {
        await call('close');
      } finally {
        await host.close();
        worker.terminate();
      }
    },
  };
};

// Inject the Window port contract for tests of the Worker policy in isolation.
window.testSources = { trackers: ['ws://127.0.0.1'] };
window.testBridge = (read, put) => {
  let accepted;
  return {
    async call(op, args, signal, progress) {
      if (op === 'dhtWriters') return ['writer'];
      if (op === 'dhtPut') {
        const ack = await put(args);
        accepted = args.record;
        return ack;
      }
      if (op !== 'dhtRead') return;
      if (args.one && accepted && args.exclude.includes('writer'))
        return [{ provider: 'reader', record: accepted }];
      const record = await read((value) => progress({ provider: 'peer', record: value }), signal);
      return [{ provider: 'peer', record }];
    },
  };
};
