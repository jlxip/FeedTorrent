import {
  compareRecords,
  hex,
  metadataInfoHash,
  unhex,
  verifyRecord as authenticate,
} from './protocol.js';
import { torrentSources } from './sources.js';
let serial = 0;
export function createPublisher({ storage, identity, verify, records }) {
  const recordsService = records;
  const openTorrentDatabase = storage.openDatabase,
    boundedBytes = records.boundedBytes;
  const verifyRecord = (value, key, verifier) =>
    authenticate(value, { key, salt: identity.salt }, verifier);
  const fail = (code, message) => Object.assign(new Error(message), { code });
  const salt = identity.salt;
  // Read both stores in one transaction. A reservation is a verified signature
  // even when a failed PUT has left the reader on the last confirmed edition.
  async function publicationRecords(publicKey, verify, reserve) {
    await recordsService.flushObservation?.();
    const db = await openTorrentDatabase();
    try {
      return await new Promise((resolve, reject) => {
        const key = storage.recordKey(publicKey, salt);
        const tx = db.transaction(['names', 'publishing'], reserve ? 'readwrite' : 'readonly');
        const observed = tx.objectStore('names').get(key);
        const publications = tx.objectStore('publishing');
        const signed = publications.get(key);
        let result, error;
        tx.onabort = () =>
          reject(
            error?.name === 'QuotaExceededError' || tx.error?.name === 'QuotaExceededError'
              ? fail(
                  'STORAGE_FULL',
                  'Not enough browser storage to preserve the signed publication',
                )
              : error || fail('STORAGE_ERROR', 'Could not read or preserve the signed publication'),
          );
        tx.oncomplete = () => resolve(result);
        // IndexedDB delivers requests in order, while the transaction is active.
        signed.onsuccess = () => {
          try {
            const reserved = signed.result ? verifyRecord(signed.result, publicKey, verify) : null;
            const state = observed.result && recordsService.rowState(observed.result);
            // The reader can be behind an unacknowledged signature. Only a
            // strictly newer reservation supersedes an unusable observation.
            const blocked = observed.result?.unreadable ?? (state?.blocked && state.record);
            if (blocked && (!reserved || BigInt(blocked.sequence) >= BigInt(reserved.sequence)))
              throw fail(
                'PUBLICATION_CONFLICT',
                'Conflicting or unsupported signed publications exist',
              );
            const previous = [
              state?.record ? verifyRecord(state.record, publicKey, verify) : null,
              reserved,
            ];
            if (!reserve) {
              result = previous;
              return;
            }
            result = reserve(...previous);
            publications.put({ ...result, publicKey: key });
          } catch (cause) {
            error = cause;
            tx.abort();
          }
        };
      });
    } finally {
      db.close();
    }
  }

  /** Synchronous signing inside the transaction allocates one durable sequence across tabs.
   * Only public signed records are persisted, never the payload or private material. */
  async function reservePublication({
    publicKey,
    infoHash,
    known,
    verify,
    sign,
    now = Date.now(),
    expected,
  }) {
    if (known) known = verifyRecord(known, publicKey, verify);
    if (expected) expected = verifyRecord(expected, publicKey, verify);
    return publicationRecords(publicKey, verify, (observed, reserved) => {
      let max = BigInt(Math.floor(now)) - 1n;
      if (expected)
        for (const value of [observed, known].filter(Boolean))
          if (
            BigInt(value.sequence) > BigInt(expected.sequence) ||
            (value.sequence === expected.sequence && value.value !== expected.value)
          )
            throw fail(
              'PUBLICATION_CONFLICT',
              'The publication changed during preparation. Review it before retrying.',
            );
      // A reservation is already signed even if the PUT went unanswered.
      // Compare at the highest signed sequence before applying the clock.
      const bases = [observed, reserved, known, expected].filter(Boolean);
      let highest;
      for (const value of bases)
        if (!highest || BigInt(value.sequence) > BigInt(highest.sequence)) highest = value;
      for (const value of bases) compareRecords(value, highest);
      if (highest && BigInt(highest.sequence) > max) max = BigInt(highest.sequence);
      if (max >= 9223372036854775807n)
        throw fail('PUBLICATION_CONFLICT', 'Publication sequence exhausted');
      const signed = sign(unhex(infoHash, 20), (max + 1n).toString());
      if (signed && typeof signed.then === 'function') {
        void Promise.resolve(signed).catch(() => {});
        throw fail('INVALID_PUBLICATION', 'Signer must be synchronous inside the Worker');
      }
      const result = verifyRecord(signed, publicKey, verify);
      if (result.sequence !== (max + 1n).toString() || result.infoHash !== infoHash)
        throw fail('INVALID_PUBLICATION', 'Signer returned a different publication');
      return result;
    });
  }

  function checkAnnouncement(record, latest) {
    if (
      latest &&
      (BigInt(latest.sequence) > BigInt(record.sequence) ||
        (latest.sequence === record.sequence && latest.value !== record.value))
    )
      throw fail(
        'PUBLICATION_CONFLICT',
        'A newer or conflicting publication exists. This snapshot will not be reannounced.',
      );
  }
  class PublicationJob {
    constructor({ io, sources, publicKey, verify, sign, onStatus = () => {} }) {
      this.io = io;
      this.sources = torrentSources(sources);
      this.publicKey = publicKey;
      this.verify = verify;
      this.sign = sign;
      if (!this.sources.gateways.length || !this.sources.trackers.length)
        throw fail('INVALID_SOURCE', 'Configure a publishing gateway and WebRTC trackers');
      this.session = 'publication:' + ++serial;
      this.onStatus = onStatus;
      this.state = 'idle';
      this.target = '';
      this.lifetime = new AbortController();
      this.active = true;
      this.sent = false;
    }
    status(state, error) {
      if (!this.active && state !== 'stopped') return this.current();
      this.state = state;
      this.error = error;
      const value = this.current();
      this.onStatus(value);
      return value;
    }
    // An onStatus observer can itself query status() or replicas().
    current() {
      const { state, error } = this;
      return {
        active: this.active,
        state,
        replicas: this.replicas || {
          complete: 0,
          fraction: 0,
          connected: 0,
          unavailable: 0,
          label: '0',
        },
        ...(this.seedError ? { seedError: this.seedError } : {}),
        ...(this.record
          ? {
              sequence: this.record.sequence,
              magnet: `magnet:?xs=urn:btpk:${this.publicKey}${salt ? '&s=' + salt : ''}`,
              catalogMagnet: `magnet:?xt=urn:btih:${this.record.infoHash}`,
            }
          : {}),
        ...(error
          ? { error: { code: error.code || 'PUBLICATION_UNAVAILABLE', message: error.message } }
          : {}),
      };
    }
    signal(outer) {
      const lifetime = this.lifetime.signal;
      return outer && outer !== lifetime ? AbortSignal.any([outer, lifetime]) : lifetime;
    }
    async start(snapshot, signal, { previous, expected } = {}) {
      signal = this.signal(signal);
      try {
        signal.throwIfAborted();
        this.status('preparing');
        signal.throwIfAborted();
        const { parts, infoHash } = snapshot;
        // A prepared catalog may reference the same torrent more than once.
        // Count each hash once, but acquire every part (a later one may have bytes).
        const components = new Map();
        for (const part of parts) {
          const hash = part.infoHash ?? (await metadataInfoHash(part.metadata));
          signal.throwIfAborted();
          components.set(hash, part.kind);
        }
        await this.io.call(
          'create',
          {
            session: this.session,
            sources: this.sources,
            root: infoHash,
            kinds: [...components.values()],
          },
          signal,
        );
        signal.throwIfAborted();
        for (const part of parts) {
          await this.io.call(
            part.blob ? 'seed' : 'reference',
            { session: this.session, ...part },
            signal,
          );
          signal.throwIfAborted();
        }
        if (previous) {
          this.previous = previous;
          await previous.suspend();
          signal.throwIfAborted();
        }
        const known = await records.resolveRecord(this.sources, { signal, publishing: true });
        signal.throwIfAborted();
        if (
          expected &&
          (!known || known.sequence !== expected.sequence || known.value !== expected.value)
        )
          throw fail(
            'PUBLICATION_CONFLICT',
            'The publication changed during preparation. Review it before retrying.',
          );
        const record = await reservePublication({
          publicKey: this.publicKey,
          infoHash,
          known,
          verify: this.verify,
          sign: (hash, sequence) => {
            // The IndexedDB transaction may start after the caller has stopped.
            signal.throwIfAborted();
            return this.sign(hash, sequence);
          },
          expected,
        });
        signal.throwIfAborted();
        // Cancellation can arrive while the signed record is being saved.
        this.record = record;
        this.sent = true;
        return await this.announce(signal, false);
      } catch (error) {
        if (!this.sent) {
          this.previous = undefined;
          previous?.resume();
          await this.stop();
          throw error;
        }
        this.status('unconfirmed', error);
        return this.current();
      }
    }
    replication(value) {
      if (this.active) {
        this.replicas = value;
        this.status(this.state, this.error);
      }
    }
    seedingError(error) {
      if (this.active) {
        this.seedError = error;
        this.status(this.state, this.error);
      }
    }
    announce(signal = this.lifetime.signal, reconcile = true) {
      if (!this.active) return Promise.resolve(this.current());
      if (this.flight) return this.flight;
      // onStatus can call announce synchronously. Publish the shared
      // promise before notifying observers or issuing a request.
      let start;
      this.flight = new Promise((resolve) => {
        start = resolve;
      }).finally(() => {
        this.flight = null;
      });
      start(this.doAnnounce(signal, reconcile));
      return this.flight;
    }
    async doAnnounce(signal, reconcile) {
      clearTimeout(this.timer);
      this.status('announcing');
      if (!this.active) {
        await this.stopping;
        return this.current();
      }
      try {
        signal = this.signal(signal);
        signal.throwIfAborted();
        if (this.pendingAcknowledgement !== this.record) {
          // Reconcile a possibly accepted previous request before sending the SAME record.
          const latest = reconcile
            ? await records.resolveRecord(this.sources, { signal, publishing: true })
            : null;
          checkAnnouncement(this.record, latest);
          let stored = false,
            last;
          for (const gateway of this.sources.gateways) {
            if (!this.active) break;
            // Another tab can sign while we wait for a lookup or a failed PUT.
            const local = await publicationRecords(this.publicKey, this.verify);
            signal.throwIfAborted();
            for (const record of local) checkAnnouncement(this.record, record);
            const timeout = new AbortController(),
              abort = () => timeout.abort(signal.reason);
            signal?.addEventListener('abort', abort, { once: true });
            const timer = setTimeout(
              () => timeout.abort(fail('PUBLICATION_UNAVAILABLE', 'DHT publication timed out')),
              125000,
            );
            if (signal?.aborted) abort();
            try {
              const response = await fetch(
                gateway + '/dht/mutable/' + this.publicKey + '?salt=' + salt,
                {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    sequence: this.record.sequence,
                    signature: this.record.signature,
                    value: this.record.value,
                  }),
                  credentials: 'omit',
                  redirect: 'error',
                  cache: 'no-store',
                  signal: timeout.signal,
                },
              );
              if (!response.ok) {
                // A 409 stops this attempt even if its body is truncated.
                void response.body?.cancel().catch(() => {});
                throw fail(
                  response.status === 409 ? 'PUBLICATION_CONFLICT' : 'PUBLICATION_UNAVAILABLE',
                  response.status === 403
                    ? 'This gateway has signed publication disabled'
                    : 'DHT publication returned ' + response.status,
                );
              }
              const result = JSON.parse(
                new TextDecoder('utf-8', { fatal: true }).decode(
                  await boundedBytes(response, 4096),
                ),
              );
              if (
                !Number.isSafeInteger(result.acknowledged_nodes) ||
                result.acknowledged_nodes < 1 ||
                result.acknowledged_nodes > 0xffffffff ||
                !this.target ||
                result.target !== this.target
              )
                throw fail('INVALID_PUBLICATION', 'Invalid DHT acknowledgement');
              stored = true;
              break;
            } catch (error) {
              last =
                error instanceof TypeError
                  ? fail(
                      'PUBLICATION_UNAVAILABLE',
                      'Could not reach the publishing gateway. Check your connection and gateway support.',
                    )
                  : error;
              if (
                signal?.aborted ||
                error.code === 'PUBLICATION_CONFLICT' ||
                error.code === 'INVALID_PUBLICATION'
              )
                throw error;
            } finally {
              clearTimeout(timer);
              signal?.removeEventListener('abort', abort);
            }
          }
          if (!stored)
            throw last || fail('PUBLICATION_UNAVAILABLE', 'No publishing gateway responded');
          this.pendingAcknowledgement = this.record;
        }
        if (this.active) await records.observeRecord(this.record);
        this.pendingAcknowledgement = undefined;
        if (this.previous) {
          await this.previous.stop();
          this.previous = undefined;
        }
        this.status('seeding');
        this.schedule(20 * 60 * 1000);
      } catch (error) {
        this.status('unconfirmed', error);
        if (
          !signal?.aborted &&
          !this.lifetime.signal.aborted &&
          !['PUBLICATION_CONFLICT', 'INVALID_PUBLICATION'].includes(error.code)
        )
          this.schedule(15000);
      }
      if (!this.active) await this.stopping;
      return this.current();
    }
    schedule(ms) {
      clearTimeout(this.timer);
      if (this.active && !this.suspended)
        this.timer = setTimeout(() => {
          void this.announce().catch((error) => this.status('unconfirmed', error));
        }, ms);
    }
    async suspend() {
      this.suspended = true;
      clearTimeout(this.timer);
      await this.flight;
    }
    resume() {
      this.suspended = false;
      this.schedule(20 * 60 * 1000);
    }
    stop() {
      return (this.stopping ||= (async () => {
        this.active = false;
        clearTimeout(this.timer);
        this.lifetime.abort(fail('CANCELLED', 'Seeding stopped'));
        if (this.previous) {
          await this.previous.stop();
          this.previous = undefined;
        }
        await this.io.call('close', { session: this.session }).catch(() => {});
        this.status('stopped');
      })());
    }
  }

  return { reservePublication, PublicationJob };
}
