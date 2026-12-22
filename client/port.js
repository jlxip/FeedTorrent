import { metadataInfoHash } from './protocol.js';
const fail = (code, message) => Object.assign(new Error(message), { code });
const errorValue = (error) => ({
  code:
    typeof error?.code === 'string'
      ? error.code
      : error?.name === 'AbortError'
        ? 'CANCELLED'
        : 'TRANSPORT_ERROR',
  message: String(error?.message || error),
});

/** Worker-side ciphertext/control RPC. Replies bypass the serialized Vault queue. */
export class TorrentPort {
  constructor(port, onProgress = () => {}) {
    this.port = port;
    this.pending = new Map();
    this.next = 0;
    this.closed = false;
    port.onmessage = ({ data }) => {
      if (data.type === 'progress') {
        onProgress(data.session, data.value);
        return;
      }
      const pending = this.pending.get(data.id);
      if (!pending) return;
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
  call(op, args = {}, signal) {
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
      this.pending.set(id, { resolve, reject, cleanup });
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
  close(error = fail('CANCELLED', 'Ciphertext bridge closed')) {
    this.closed = true;
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.pending.clear();
    this.port.close();
  }
}

/** Window dispatch has no identity/crypto operations and never receives keys. */
export class WindowTorrentPort {
  constructor(port, createTransport, clearStorage = async () => {}) {
    this.port = port;
    this.createTransport = createTransport;
    this.clearStorage = clearStorage;
    this.sessions = new Map();
    this.requests = new Map();
    this.closed = false;
    this.publicationSeeds = new Map();
    this.retired = new Set();
    port.onmessage = ({ data }) => {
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
      this.execute(data.op, data.args, controller.signal)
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
  async execute(op, args, signal) {
    if (signal?.aborted) throw signal.reason || fail('CANCELLED', 'Ciphertext operation cancelled');
    if (
      !args ||
      typeof args.session !== 'string' ||
      !/^(torrent|publication):[0-9]+$/.test(args.session)
    )
      throw fail('TRANSPORT_ERROR', 'Invalid ciphertext session');
    const session = args.session;
    if (op === 'clearStorage') {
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
      const transport = this.createTransport(args.sources, (value) => {
        if (this.closed) return;
        const shared =
          value.error && value.infoHash ? this.publicationSeeds.get(value.infoHash) : null;
        const destinations = shared
          ? [...shared.owners]
          : args.root
            ? [...this.sessions]
                .filter(([, t]) => t.publicationRoot === args.root)
                .map(([id]) => id)
            : this.sessions.has(session)
              ? [session]
              : [];
        for (const session of destinations)
          this.port.postMessage({ type: 'progress', session, value });
      });
      transport.publicationRoot = args.root || null;
      if (args.root) {
        transport.seeding = true;
        transport.trackPublication(args.root, args.kinds);
      }

      this.sessions.set(session, transport);
      return null;
    }
    const transport = this.sessions.get(session);
    if (!transport) throw fail('TRANSPORT_ERROR', 'Ciphertext session is closed');
    switch (op) {
      case 'seed': {
        const hash = await metadataInfoHash(args.metadata),
          shared = this.publicationSeeds.get(hash);
        if (shared) {
          await transport.referencePublication({ ...args, infoHash: hash }, signal);
          if (signal?.aborted || this.sessions.get(session) !== transport)
            throw fail('CANCELLED', 'Publication closed');
          shared.owners.add(session);
          return { infoHash: hash };
        }
        const result = await transport.seedPrepared(args, signal);
        if (signal?.aborted || this.sessions.get(session) !== transport) {
          await transport.releaseSeed(hash);
          throw fail('CANCELLED', 'Publication closed');
        }
        this.publicationSeeds.set(hash, { transport, owners: new Set([session]) });
        return result;
      }
      case 'reference': {
        const result = await transport.referencePublication(args, signal);
        if (signal?.aborted || this.sessions.get(session) !== transport)
          throw fail('CANCELLED', 'Publication closed');
        this.publicationSeeds.get(args.infoHash)?.owners.add(session);
        return result;
      }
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
          for (const retired of this.retired)
            if (
              ![...this.sessions.values()].some(
                (t) => t.publicationRoot === retired.publicationRoot,
              )
            )
              retired.replicas?.close();
          for (const [hash, seed] of this.publicationSeeds) {
            seed.owners.delete(session);
            if (!seed.owners.size) {
              this.publicationSeeds.delete(hash);
              await seed.transport.releaseSeed(hash);
            }
          }
          for (const retired of [...this.retired])
            if (![...this.publicationSeeds.values()].some((seed) => seed.transport === retired)) {
              this.retired.delete(retired);
              await retired.close();
            }
        } else await transport.close();
        return null;
      default:
        throw fail('TRANSPORT_ERROR', 'Unknown ciphertext bridge operation');
    }
  }
  async close() {
    this.closed = true;
    for (const request of this.requests.values())
      request.abort(fail('CANCELLED', 'Ciphertext bridge closed'));
    this.requests.clear();
    this.port.close();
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
