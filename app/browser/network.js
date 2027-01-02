import { DhtDiscovery } from './dht-discovery.js';

const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

function unhex(value, min = 0, max = Infinity) {
  if (
    typeof value !== 'string' ||
    value.length < min * 2 ||
    value.length > max * 2 ||
    value.length % 2 ||
    !/^[a-f0-9]*$/i.test(value)
  )
    throw Error('Invalid hexadecimal response');
  return Uint8Array.from(value.match(/../g) || [], (byte) => parseInt(byte, 16));
}

export function publicRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('Invalid DHT record');
  const sequence = value.sequence;
  if (
    (typeof sequence !== 'string' && !(Number.isSafeInteger(sequence) && sequence >= 0)) ||
    !/^(0|[1-9][0-9]{0,18})$/.test(String(sequence)) ||
    BigInt(sequence) > 9223372036854775807n
  )
    throw Error('Invalid DHT sequence');
  return {
    key: Array.from(unhex(value.key, 32, 32)),
    salt: Array.from(unhex(value.salt ?? '', 0, 64)),
    signature: Array.from(unhex(value.signature, 64, 64)),
    sequence: String(sequence),
    value: Array.from(unhex(value.value, 1, 1000)),
  };
}

// A maximal record needs less than 3 KiB of compact JSON. Leave room for
// formatting and extensions, but bound bytes before decoding or parsing.
export async function readGatewayJSON(response, signal, limit = 16 * 1024) {
  signal?.throwIfAborted();
  const reader = response.body?.getReader();
  if (!reader) throw Error('Missing DHT gateway response');
  const cancel = () => void reader.cancel(signal.reason).catch(() => {});
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const declared = response.headers.get('Content-Length');
    if (declared !== null && Number(declared) > limit)
      throw Error('DHT gateway response exceeds limit');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0,
      text = '';
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw Error('DHT gateway response exceeds limit');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

const networkError = (message) => Object.assign(Error(message), { transient: true });

export class Network {
  constructor(storage, settings) {
    this.storage = storage;
    this.settings = settings;
    this.discovery = new DhtDiscovery(settings);
    this.controllers = new Set();
    this.generation = new AbortController();
  }

  manual() {
    return this.settings().browser_dht_mode === 'manual';
  }

  async request(url, init = {}, signal) {
    if (this.closed) throw Error('FeedTorrent is closed');
    const controller = new AbortController();
    const abort = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), 125_000);
    try {
      const response = await fetch(url, {
        ...init,
        signal: abort,
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { ok: false, status: response.status, body: null };
      }
      const body = await readGatewayJSON(response, abort);
      return { ok: true, status: response.status, body };
    } catch (error) {
      if (abort.aborted) throw networkError('DHT gateway request interrupted');
      throw networkError(String(error.message || error));
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }

  signal(signal) {
    return signal ? AbortSignal.any([signal, this.generation.signal]) : this.generation.signal;
  }

  configure(previous) {
    const current = this.settings();
    const fields = [
      'browser_dht_mode',
      'browser_gateways',
      'webtorrent_trackers',
      'webtorrent_stun_server',
    ];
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
    for (const controller of this.controllers) controller.abort();
  }

  httpProviders({ publishing = false } = {}) {
    const request = async (url, init, signal) => {
      const response = await this.request(url, init, signal);
      // A gateway report defers a PUT but is not signed evidence of a fork.
      if (publishing && response.status === 409)
        throw Object.assign(Error('Conflicting DHT records'), { conflict: true });
      return response;
    };
    return (this.settings().browser_gateways || []).map((base) => ({
      id: base,
      read: async ({ key, salt }, { signal }) => {
        const response = await request(
          `${base}/dht/mutable/${hex(key)}?salt=${hex(salt)}`,
          {},
          signal,
        );
        if (response.status === 404) return null;
        if (!response.ok) throw networkError('DHT gateway returned ' + response.status);
        return publicRecord(response.body);
      },
      put: async (record, { signal }) => {
        const response = await request(
          `${base}/dht/mutable/${hex(record.key)}?salt=${hex(record.salt)}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sequence: record.sequence,
              signature: hex(record.signature),
              value: hex(record.value),
            }),
          },
          signal,
        );
        if (!response.ok)
          throw Object.assign(Error('DHT publication returned ' + response.status), {
            transient: response.status >= 500 || response.status === 408 || response.status === 429,
          });
        return response.body;
      },
    }));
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
    if (this.manual()) {
      const providers = this.httpProviders({
        publishing: publication || subscription?.renewal,
      }).filter(allowed);
      if (!providers.length) throw networkError('No matching DHT gateway configured');
      await Promise.all((one ? providers.slice(0, 1) : providers).map(get));
    } else {
      await this.discovery.use(signal, async () => {
        const providers = waitForProvider
          ? await this.discovery.wait(allowed, signal)
          : this.discovery.available(allowed);
        if (!providers.length) throw networkError('No DHT bridge available');
        if (one) await get(providers[0]);
        else {
          const first = providers[0];
          const second = providers[1];
          const initial = get(first);
          const join = (peer) => {
            const pending = get(peer);
            if (prepareCatalog && !found) this.discovery.prepareCatalog(signal);
            return pending;
          };
          if (second) await Promise.all([initial, join(second)]);
          else {
            // Allow another peer that is already connecting to join
            // without delaying a usable result delivered via onRecord.
            const additional = this.discovery
              .wait((p) => p.id !== first.id && allowed(p), signal, 2000)
              .then(
                (peers) => join(peers[0]),
                () => {},
              );
            await Promise.all([initial, additional]);
          }
        }
      });
    }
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
    const manual = this.manual();
    const gateways = manual ? this.httpProviders({ publishing: true }) : [];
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
          const result = await provider.put(
            {
              ...record,
              key: Uint8Array.from(record.key),
              salt: Uint8Array.from(record.salt),
              signature: Uint8Array.from(record.signature),
              value: Uint8Array.from(record.value),
            },
            { signal },
          );
          if (result.target !== expected.id) throw Error('DHT acknowledgement identity mismatch');
          if (!Number.isSafeInteger(result.acknowledged_nodes) || result.acknowledged_nodes < 1)
            throw networkError('No DHT nodes acknowledged publication');
          if (result.acknowledged_nodes > 0xffffffff) throw Error('Invalid DHT acknowledgement');
          return {
            ...result,
            sequence: verified.sequence,
            provider: provider.id,
            trustedByConfiguration: manual && gateways.length === 1,
          };
        } catch (error) {
          failure = error;
          if (error.conflict || options.one) throw error;
        }
      }
      throw failure || networkError('No DHT publication provider available');
    };
    if (manual) return write(gateways);
    return this.discovery.use(signal, async () =>
      write(await this.discovery.wait(allowed, signal)),
    );
  }

  close() {
    this.closed = true;
    this.reset();
  }
}
