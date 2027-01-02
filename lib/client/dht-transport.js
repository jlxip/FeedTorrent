import { DhtDiscovery } from './dht-discovery.js';
import { networkError, readBridges, putRecord, publicRecord, unhex, hex } from './dht-access.js';
import { torrentSources } from './sources.js';

function signed(record) {
  if (!record) return null;
  return {
    key: hex(record.key),
    salt: hex(record.salt),
    sequence: record.sequence,
    value: hex(record.value),
    signature: hex(record.signature),
  };
}

// One control swarm per Window port. The Worker authenticates every observation,
// allocates sequences and signs. Only public wire fields cross this boundary.
export class DhtTransport {
  constructor(iceServers) {
    this.iceServers = iceServers;
  }
  close() {
    this.generation?.abort(networkError('DHT access changed'));
    this.discovery?.reset();
    this.discovery = null;
  }
  async execute(op, args, signal, onRecord = () => {}) {
    const { trackers } = torrentSources(args.sources);
    const key = JSON.stringify(trackers);
    if (!this.discovery || key !== this.key) {
      this.close();
      this.generation = new AbortController();
      this.key = key;
      this.discovery = new DhtDiscovery(() => ({ webtorrent_trackers: trackers }), this.iceServers);
    }
    const discovery = this.discovery;
    signal = AbortSignal.any([signal, this.generation.signal]);
    const exclude = new Set(args.exclude);
    const allowed = (peer) => !exclude.has(peer.id);
    if (op === 'dhtRead') {
      const identity = { key: unhex(args.key, 32, 32), salt: unhex(args.salt, 0, 64) };
      return readBridges(
        discovery,
        signal,
        allowed,
        async (peer) => {
          const provider = peer.id;
          try {
            const record = await peer.read(identity, {
              signal,
              onRecord: (r) => onRecord({ provider, record: signed(r) }),
            });
            const value = signed(record);
            if (value) onRecord({ provider, record: value, final: true });
            return { provider, record: value };
          } catch (error) {
            signal.throwIfAborted();
            return {
              provider,
              error: {
                message: error.message,
                code: error.code,
                transient: !!error.transient,
                conflict: !!error.conflict,
              },
            };
          }
        },
        {
          one: args.one,
          prepareCatalog: () => !args.publishing,
          providerTimeout: args.one ? 3000 : undefined,
        },
      );
    }
    if (op === 'dhtWriters') {
      return discovery.use(signal, async () =>
        (await discovery.wait((p) => p.put && allowed(p), signal)).map((p) => p.id),
      );
    }
    if (op === 'dhtPut') {
      return discovery.use(signal, async () => {
        const [peer] = discovery.available((p) => p.put && p.id === args.provider);
        if (!peer) throw networkError('DHT bridge disconnected');
        return putRecord(peer, publicRecord(args.record), args.target, signal);
      });
    }
    throw Error('Unknown DHT operation');
  }
}
