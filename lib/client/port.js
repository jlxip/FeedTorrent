import { metadataInfoHash } from './protocol.js';
import { PublicationReplicas } from './replicas.js';
import { waitFor } from './wait.js';
const fail = (code, message) => Object.assign(new Error(message), { code });
const errorValue = (error) => ({
  code:
    typeof error?.code === 'string'
      ? error.code
      : error?.name === 'AbortError'
        ? 'CANCELLED'
        : 'TRANSPORT_ERROR',
  message: String(error?.message || error),
  ...(error?.conflict ? { conflict: true } : {}),
  ...(error?.transient ? { transient: true } : {}),
});

/** Worker-side ciphertext/control RPC. Replies bypass the serialized Vault queue. */
export class TorrentPort {
  constructor(port, onProgress = () => {}, onClose) {
    this.onClose = onClose;
    this.port = port;
    this.pending = new Map();
    this.next = 0;
    this.closed = false;
    port.onmessage = ({ data }) => {
      if (this.closed) return;
      if (data.type === 'closed') return this.close(undefined, false);
      if (data.type === 'progress') {
        onProgress(data.session, data.value);
        return;
      }
      const pending = this.pending.get(data.id);
      if (!pending) return;
      if (data.type === 'dhtRecord') {
        pending.onRecord?.(data.value);
        return;
      }
      this.pending.delete(data.id);
      pending.cleanup();
      data.ok
        ? pending.resolve(data.result)
        : pending.reject(Object.assign(new Error(data.error.message), data.error));
    };
    port.onmessageerror = () =>
      this.close(fail('TRANSPORT_ERROR', 'Invalid ciphertext bridge response'));
    port.start();
  }
  call(op, args = {}, signal, onRecord) {
    if (this.closed) return Promise.reject(fail('TRANSPORT_ERROR', 'Ciphertext bridge is closed'));
    if (signal?.aborted)
      return Promise.reject(signal.reason || fail('CANCELLED', 'Torrent operation cancelled'));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.pending.delete(id);
        cleanup();
        this.port.postMessage({ op: 'abort', id });
        reject(signal.reason || fail('CANCELLED', 'Torrent operation cancelled'));
      };
      const cleanup = () => signal?.removeEventListener('abort', abort);
      this.pending.set(id, { resolve, reject, cleanup, onRecord });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.port.postMessage({ id, op, args });
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        reject(error);
      }
    });
  }
  notify(op, args) {
    if (!this.closed) this.port.postMessage({ op, args });
  }
  close(error = fail('CANCELLED', 'Ciphertext bridge closed'), notify = true) {
    if (this.closed) return;
    if (notify) this.port.postMessage({ op: 'closed' });
    this.closed = true;
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.pending.clear();
    this.port.onmessage = this.port.onmessageerror = null;
    this.port.close();
    this.onClose?.();
    this.onClose = undefined;
  }
}

/** The Window only receives public identities and signed data. Signing stays in the Worker. */
export class WindowTorrentPort {
  constructor(port, createTransport, clearStorage = async () => {}, iceServers = []) {
    this.iceServers = iceServers;
    this.port = port;
    this.createTransport = createTransport;
    this.clearStorage = clearStorage;
    this.sessions = new Map();
    this.requests = new Map();
    this.closed = false;
    this.publicationSeeds = new Map();
    this.startingSeeds = new Map();
    this.retired = new Set();
    port.onmessage = ({ data }) => {
      if (data.op === 'closed') return void this.close(false);
      if (data.op === 'abort') {
        this.requests.get(data.id)?.abort(fail('CANCELLED', 'Ciphertext operation cancelled'));
        return;
      }
      if (!data.id && data.op === 'cancel') {
        this.sessions.get(data.args?.session)?.cancel();
        return;
      }
      if (this.closed) return;
      const controller = new AbortController();
      this.requests.set(data.id, controller);
      this.execute(data.op, data.args, controller.signal, (value) => {
        if (!this.closed && !controller.signal.aborted)
          this.port.postMessage({ type: 'dhtRecord', id: data.id, value });
      })
        .then(
          (result) => {
            if (!this.closed)
              this.port.postMessage(
                { id: data.id, ok: true, result },
                result instanceof Uint8Array ? [result.buffer] : [],
              );
          },
          (error) => {
            if (!this.closed)
              this.port.postMessage({ id: data.id, ok: false, error: errorValue(error) });
          },
        )
        .finally(() => this.requests.delete(data.id));
    };
    port.start();
  }
  async acquireSeed(op, args, transport, signal) {
    const { session } = args;
    const hash = op === 'seed' ? await metadataInfoHash(args.metadata) : args.infoHash;
    const closed = () => this.closed || signal?.aborted || this.sessions.get(session) !== transport;
    const check = () => {
      if (closed()) throw fail('CANCELLED', 'Publication closed');
    };
    check();
    if (op === 'seed') {
      // Only the first Blob starts a torrent. A failed starter leaves the next
      // publisher free to try its own Blob. Unrelated hashes do not wait.
      while (this.startingSeeds.has(hash)) {
        await waitFor(this.startingSeeds.get(hash).done, signal);
        check();
      }
      if (!this.publicationSeeds.has(hash)) {
        let finish;
        const starting = { transport, done: new Promise((resolve) => (finish = resolve)) };
        this.startingSeeds.set(hash, starting);
        try {
          const { infoHash, torrent } = await transport.seedPrepared(args, signal);
          if (closed()) {
            await transport.releaseSeed(hash);
            throw fail('CANCELLED', 'Publication closed');
          }
          if (starting.error) throw fail(starting.error.code, starting.error.message);
          this.publicationSeeds.set(hash, { transport, torrent, owners: new Set([session]) });
          return { infoHash };
        } finally {
          this.startingSeeds.delete(hash);
          finish();
        }
      }
    }

    // Reserve ownership before verification can yield to the previous owner's close.
    const shared = this.publicationSeeds.get(hash);
    const claim = shared && !shared.owners.has(session);
    if (claim) shared.owners.add(session);
    try {
      const result = await transport.referencePublication({ ...args, infoHash: hash }, signal);
      check();
      const current = this.publicationSeeds.get(hash);
      if (op === 'seed' && current !== shared)
        throw fail('TRANSPORT_ERROR', 'Shared torrent stopped during publication');
      if (current?.torrent) transport.replicas.add(current.torrent);
      current?.owners.add(session);
      return op === 'seed' ? { infoHash: hash } : result;
    } catch (error) {
      if (claim && this.sessions.get(session) === transport) await this.releaseSeeds(session, hash);
      throw error;
    }
  }
  async releaseSeeds(session, onlyHash) {
    for (const [hash, seed] of this.publicationSeeds) {
      if (onlyHash !== undefined && hash !== onlyHash) continue;
      if (!seed.owners.delete(session) || seed.owners.size) continue;
      this.publicationSeeds.delete(hash);
      await seed.transport.releaseSeed(hash);
    }
    await this.releaseRetired();
  }
  async releaseRetired() {
    for (const retired of [...this.retired])
      if (![...this.publicationSeeds.values()].some((seed) => seed.transport === retired)) {
        if (this.retired.delete(retired)) await retired.close();
      }
  }
  progress(session, transport, value) {
    if (this.closed) return;
    const send = (id, progress) =>
      this.port.postMessage({ type: 'progress', session: id, value: progress });
    const root = transport.publicationRoot;
    if (root && value.error && value.infoHash) {
      // WebTorrent removes a failed seed. A later Blob must start a new one.
      const hash = value.infoHash;
      const seed = this.publicationSeeds.get(hash);
      if (seed?.transport === transport) {
        this.publicationSeeds.delete(hash);
        for (const owner of seed.owners) send(owner, value);
        void this.releaseRetired();
        return;
      }
      const starting = this.startingSeeds.get(hash);
      if (starting?.transport === transport) starting.error = value.error;
    }
    if (this.sessions.get(session) === transport) send(session, value);
  }
  trackPublication(session, root, kinds) {
    // A catalog and its payloads can be seeded by different transports.
    // Reconcile all observations of a receiver in one registry per live root.
    const shared = [...this.sessions.values()].find((t) => t.publicationRoot === root)?.replicas;
    const report = (id, replicas) =>
      this.port.postMessage({ type: 'progress', session: id, value: { replicas } });
    if (shared) {
      report(session, shared.snapshot());
      return shared;
    }
    return new PublicationReplicas(
      root,
      (replicas) => {
        if (this.closed) return;
        for (const [id, current] of this.sessions)
          if (current.publicationRoot === root) report(id, replicas);
      },
      kinds?.length,
    );
  }
  async execute(op, args, signal, onRecord) {
    if (op === 'dhtRead' || op === 'dhtPut' || op === 'dhtWriters') {
      const { DhtTransport } = await import(new URL('./dht-transport.js', import.meta.url).href);
      signal.throwIfAborted();
      if (this.closed) throw fail('CANCELLED', 'Ciphertext bridge closed');
      this.dht ||= new DhtTransport(this.iceServers);
      return this.dht.execute(op, args, signal, onRecord);
    }
    if (signal?.aborted) throw signal.reason || fail('CANCELLED', 'Ciphertext operation cancelled');
    if (
      !args ||
      typeof args.session !== 'string' ||
      !/^(torrent|publication):[0-9]+$/.test(args.session)
    )
      throw fail('TRANSPORT_ERROR', 'Invalid ciphertext session');
    const session = args.session;
    if (op === 'clearStorage') {
      this.dht?.close();
      for (const [id, transport] of this.sessions)
        if (id.startsWith('torrent:')) {
          this.sessions.delete(id);
          await transport.close();
        }
      await this.clearStorage();
      return null;
    }
    if (op === 'create') {
      if (this.sessions.has(session))
        throw fail('TRANSPORT_ERROR', 'Ciphertext session already exists');
      const transport = this.createTransport(args.sources, (value) =>
        this.progress(session, transport, value),
      );
      transport.publicationRoot = args.root || null;
      if (args.root) {
        transport.seeding = true;
        transport.replicas = this.trackPublication(session, args.root, args.kinds);
      }

      this.sessions.set(session, transport);
      return null;
    }
    const transport = this.sessions.get(session);
    if (!transport) throw fail('TRANSPORT_ERROR', 'Ciphertext session is closed');
    switch (op) {
      case 'seed':
      case 'reference':
        return this.acquireSeed(op, args, transport, signal);
      case 'sources':
        transport.setSources(args.sources);
        return null;
      case 'open':
        return transport.open(args, args.startup ? signal : undefined);
      case 'metadata':
        await transport.open(args, args.startup ? signal : undefined);
        if (signal?.aborted) throw signal.reason || fail('CANCELLED', 'Metadata request cancelled');
        return transport.entry(args.infoHash).metadata.slice();
      case 'read':
        return transport.read(args, signal);
      case 'recover':
        return transport.recover(args, signal);
      case 'prefetchStartup':
        return transport.prefetchStartup(args, signal);
      case 'background':
        transport.setBackground(args.infoHash, args.enabled);
        return null;
      case 'stopPrefetch':
        await transport.stopPrefetch(args.infoHash);
        return null;
      case 'prefetch':
        void transport.prefetch(args.infoHash, args.ranges).catch((error) => {
          if (!this.closed && error.code !== 'CANCELLED')
            this.port.postMessage({
              type: 'progress',
              session,
              value: { infoHash: args.infoHash, prefetchError: errorValue(error) },
            });
        });
        return null;
      case 'stats':
        return transport.describe(transport.entry(args.infoHash));
      case 'clear':
        await transport.clearCaches();
        return null;
      case 'close':
        if (session.startsWith('publication:')) this.lastSeedDebug = transport.seedDebug;
        this.sessions.delete(session);
        if (session.startsWith('publication:')) {
          this.retired.add(transport);
          if (![...this.sessions.values()].some((t) => t.replicas === transport.replicas))
            transport.replicas?.close();
          await this.releaseSeeds(session);
        } else await transport.close();
        return null;
      default:
        throw fail('TRANSPORT_ERROR', 'Unknown ciphertext bridge operation');
    }
  }
  close(notify = true) {
    return (this.closing ||= this.shutdown(notify));
  }
  async shutdown(notify) {
    this.closed = true;
    if (notify) this.port.postMessage({ type: 'closed' });
    this.dht?.close();
    for (const request of this.requests.values())
      request.abort(fail('CANCELLED', 'Ciphertext bridge closed'));
    this.requests.clear();
    this.port.onmessage = this.port.onmessageerror = null;
    this.port.close();
    for (const replicas of new Set([...this.sessions.values()].map((t) => t.replicas)))
      replicas?.close();
    await Promise.allSettled(
      [...new Set([...this.sessions.values(), ...this.retired])].map((transport) =>
        transport.close(),
      ),
    );
    this.sessions.clear();
    this.retired.clear();
    this.publicationSeeds.clear();
  }
}
