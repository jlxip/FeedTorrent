import { DhtDiscovery } from '../../lib/client/dht-discovery.js';
import { hex, unhex, networkError, readBridges, putRecord } from '../../lib/client/dht-access.js';
export { publicRecord } from '../../lib/client/dht-access.js';

export class Network {
  constructor(storage, settings) {
    this.storage = storage;
    this.settings = settings;
    this.discovery = new DhtDiscovery(settings);
    this.generation = new AbortController();
  }

  signal(signal) {
    if (this.closed) throw Error('FeedTorrent is closed');
    return signal ? AbortSignal.any([signal, this.generation.signal]) : this.generation.signal;
  }

  configure(previous) {
    const current = this.settings();
    const fields = ['webtorrent_trackers', 'webtorrent_stun_server'];
    if (
      !previous ||
      fields.some((key) => JSON.stringify(previous[key]) !== JSON.stringify(current[key]))
    ) {
      this.reset();
      return true;
    }
    return false;
  }

  reset() {
    this.generation.abort(networkError('DHT access changed'));
    this.generation = new AbortController();
    this.discovery.reset();
  }

  lookup(identity, signal, options) {
    signal = this.signal(signal);
    if (!options?.first) return this.resolve(identity, signal, options);
    return new Promise((resolve, reject) => {
      this.resolve(identity, signal, {
        ...options,
        onRecord: (record) => {
          resolve(record);
          return options.onRecord?.(record);
        },
      }).then(resolve, reject);
    });
  }

  async resolve(
    { key, salt, magnet, publication = false, recovery = false },
    signal,
    {
      onRecord,
      onConflict,
      exclude = new Set(),
      only,
      one = false,
      waitForProvider = true,
      prepareCatalog = false,
      subscription,
    } = {},
  ) {
    const identity = { key: unhex(key), salt: unhex(salt) };
    let found = null,
      available = false,
      failure,
      conflict,
      fork;
    // An empty reply from another source cannot complete a provisional
    // bridge record. Equal sequences with different values conflict below.
    const author = publication || recovery;
    const completed = author ? new Set() : null;
    let selection = Promise.resolve();
    const allowed = (provider) => !exclude.has(provider.id) && (!only || only.has(provider.id));
    const accept = async (record) => {
      // Preserve an observation already being verified, but never start
      // another queued validation after this lookup has been canceled.
      if (signal.aborted) return;
      if (hex(record.key) !== key || hex(record.salt) !== salt)
        throw Error('DHT source returned a different identity');
      const known = await this.storage.wasm({
        op: subscription || author ? 'verify_mutable' : 'verify',
        record,
        magnet,
      });
      selection = selection
        .then(async () => {
          // A conflict still rejects the lookup. Keep later, higher signed
          // observations for the subscriber and the author.
          if (!author && !subscription?.compare && (signal.aborted || (conflict && !subscription)))
            return;
          const previous = found;
          // Both inputs have already passed signature verification in WASM.
          // Compare their exact sequence and bytes without another storage RPC.
          const disputed = (current) =>
            current &&
            BigInt(current.sequence) === BigInt(record.sequence) &&
            (current.value.length !== record.value.length ||
              current.value.some((byte, index) => byte !== record.value[index]));
          const retainFork = (current) => {
            if (!fork || BigInt(record.sequence) > BigInt(fork[0].sequence))
              fork = [current, record];
            conflict = Object.assign(Error('Conflicting DHT records'), { conflict: true });
            subscription?.compare?.(previous ?? record, fork);
            onConflict?.(fork);
          };
          if ((author || subscription?.compare) && disputed(known)) retainFork(known);
          if (disputed(previous)) {
            retainFork(previous);
            return;
          }
          if (!found || BigInt(record.sequence) > BigInt(found.sequence)) found = record;
          // An interactive read can start immediately. For an author,
          // a provisional reply may block a PUT but cannot choose an edition.
          if (!previous || found.sequence !== previous.sequence) {
            if (subscription?.compare) subscription.compare(found, fork);
            else if (!subscription?.renewal) await onRecord?.(found);
          }
        })
        .catch((error) => {
          failure = error;
        });
      await selection;
    };
    const get = async (provider) => {
      let provisional = Promise.resolve();
      try {
        if (subscription && !(await subscription.current())) return;
        signal.throwIfAborted();
        const record = await provider.read(identity, {
          signal,
          onRecord:
            onRecord || author
              ? (record) => {
                  if (signal.aborted) return;
                  provisional = provisional
                    .then(() => accept(record))
                    .catch((error) => {
                      failure = error;
                    });
                }
              : undefined,
        });
        await provisional;
        if (record) {
          await accept(record);
          completed?.add(String(record.sequence));
        }
        available = true;
      } catch (error) {
        await provisional;
        if (error.conflict) {
          conflict = error;
          onConflict?.();
        }
        failure = error;
      }
    };
    await readBridges(this.discovery, signal, allowed, get, {
      one,
      waitForProvider,
      prepareCatalog: () => prepareCatalog && !found,
    });
    // A reply disputing the local download is no more usable than a
    // fork between two providers. Only a higher observation survives.
    const observation =
      fork && found && BigInt(found.sequence) <= BigInt(fork[0].sequence) ? null : found;
    if ((subscription?.renewal || subscription?.compare) && observation)
      await onRecord?.(observation);
    // A later maximum cannot erase two authenticated, conflicting values.
    if ((author || subscription?.compare) && conflict && fork) conflict.fork = fork;
    // A settings change ends this lookup, not the lifetime of a verified
    // signature. The generation's abort reason is shared by other posts.
    if (signal.aborted && (author || subscription?.compare) && (observation || fork)) {
      const error = conflict || networkError(signal.reason?.message || 'DHT access changed');
      if (observation) error.external = observation;
      throw error;
    }
    signal.throwIfAborted();
    const provisional = completed && observation && !completed.has(String(observation.sequence));
    if (conflict || provisional || (!available && !(subscription?.renewal && found))) {
      // A signed observation survives a disconnected bridge. It cannot
      // turn a failed lookup into permission to publish or confirm a PUT.
      const error = conflict || failure || networkError('DHT sources unavailable');
      if (author && observation) error.external = observation;
      throw error;
    }
    return found;
  }

  async put(record, magnet, options = {}) {
    const signal = this.signal(options.signal);
    const verified = await this.storage.wasm({ op: 'verify', record, magnet });
    const expected = await this.storage.wasm({
      op: 'identity',
      key: hex(record.key),
      salt: hex(record.salt),
    });
    const allowed = (provider) => provider.put && !options.exclude?.has(provider.id);
    const write = async (providers) => {
      let failure;
      const eligible = providers.filter(allowed);
      if (options.prefer)
        eligible.sort(
          (a, b) => Number(options.prefer.has(b.id)) - Number(options.prefer.has(a.id)),
        );
      for (const provider of eligible) {
        signal.throwIfAborted();
        const discard = await options.beforeSend?.(provider.id);
        try {
          signal.throwIfAborted();
          // Keep the last local check and the provider call in one turn.
          options.assertCanSend?.();
        } catch (error) {
          // Only a local veto proves the write never reached this provider.
          await discard?.();
          throw error;
        }
        try {
          const result = await putRecord(provider, record, expected.id, signal);
          return {
            ...result,
            sequence: verified.sequence,
            provider: provider.id,
          };
        } catch (error) {
          failure = error;
          if (error.conflict || options.one) throw error;
        }
      }
      throw failure || networkError('No DHT publication provider available');
    };
    return this.discovery.use(signal, async () =>
      write(await this.discovery.wait(allowed, signal)),
    );
  }

  close() {
    this.closed = true;
    this.reset();
  }
}
