import {
  verifyRecord as authenticate,
  gatewayValue,
  verifyMutable,
  hex,
  unhex,
  sequence,
} from './protocol.js';
import { torrentSources } from './sources.js';
export function createRecords({ storage, identity, verify }) {
  const openTorrentDatabase = storage.openDatabase;
  const verifyRecord = (value, key, verifier = verify) =>
    authenticate(value, { key, salt: identity.salt }, verifier);
  const mutable = (value, key, verifier = verify) =>
    verifyMutable(value, { key, salt: identity.salt }, verifier);
  const fail = (code, message) => Object.assign(new Error(message), { code });
  const conflict = () =>
    Object.assign(
      fail('PUBLICATION_CONFLICT', 'Conflicting signed publications have the same sequence'),
      { verifiedConflict: true },
    );
  // A fork can contain one signed value without a torrent pointer. It
  // still disputes the readable value at the same sequence.
  function conflictPair(values, key, verify) {
    if (!Array.isArray(values) || values.length !== 2)
      throw fail('INVALID_PUBLICATION', 'Invalid conflict evidence');
    const pair = values.map((value) => mutable(value, key, verify));
    if (
      !pair.some((record) => record.infoHash) ||
      pair[0].sequence !== pair[1].sequence ||
      pair[0].value === pair[1].value
    )
      throw fail('INVALID_PUBLICATION', 'Invalid conflict evidence');
    return pair;
  }
  function rowState(row, key, verify) {
    if (!row) return { record: null, proof: null, blocked: false };
    const unreadable = row.unreadable && mutable(row.unreadable, key, verify);
    const pointer = unreadable && row.sequence === undefined ? row.lastReadable : row;
    const record = pointer == null ? null : verifyRecord(pointer, key, verify);
    if (
      unreadable &&
      (unreadable.infoHash || (record && sequence(unreadable.sequence) < sequence(record.sequence)))
    )
      throw fail('STORAGE_ERROR', 'Invalid unsupported publication evidence');
    let proof = null;
    const archived = row.previousMixedProof !== undefined;
    if (archived || row.conflictProof !== undefined) {
      proof = conflictPair(archived ? row.previousMixedProof : row.conflictProof, key, verify);
      if (
        !record ||
        sequence(proof[0].sequence) > sequence(record.sequence) ||
        (archived &&
          (row.conflictProof !== undefined ||
            proof[0].sequence === record.sequence ||
            proof.every((branch) => branch.infoHash)))
      )
        throw fail('STORAGE_ERROR', 'Publication conflict evidence is corrupt');
    }
    if (record && unreadable?.sequence === record.sequence) proof = [record, unreadable];
    return { record, proof, unreadable, blocked: !!proof && proof[0].sequence === record.sequence };
  }
  // Keep the full BEP 44 evidence in the database. RecordState.proof
  // is a pair of usable BEP 46 pointers or null, even when blocked.
  function readerState({ record, proof, blocked }) {
    return { record, proof: proof?.every((value) => value.infoHash) ? proof : null, blocked };
  }

  async function cachedState(key, verify) {
    unhex(key, 32);
    const db = await openTorrentDatabase();
    try {
      return await new Promise((resolve, reject) => {
        const request = db
          .transaction(['names'])
          .objectStore('names')
          .get(storage.recordKey(key, identity.salt));
        request.onsuccess = () => {
          try {
            const state = rowState(request.result, key, verify);
            // Only a committed pointer can be delivered. A verified fork in
            // this instance can already disqualify it, even with no space.
            if (state.record && unwritten) {
              const proof = [
                unwritten.cachedProof,
                mergePending(state, unwritten.selection).proof,
              ].find((pair) => pair?.[0].sequence === state.record.sequence);
              if (proof) {
                state.proof = proof;
                state.blocked = true;
              }
            }
            resolve(state);
          } catch {
            reject(
              fail(
                'STORAGE_ERROR',
                'Publication replay protection is corrupt; explicit recovery is required',
              ),
            );
          }
        };
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  }
  const OBSERVATIONS = storage.channel;
  const watchers = new Set();
  function announce(key) {
    if (typeof BroadcastChannel !== 'function') return;
    try {
      const channel = new BroadcastChannel(OBSERVATIONS);
      channel.postMessage({ publicKey: storage.recordKey(key, identity.salt) });
      channel.close();
    } catch {}
  }
  // Notifications contain no trusted data. Re-read and authenticate the
  // committed row before checking it against local evidence.
  function watchRecord(key, verify, onChange, onError = () => {}) {
    let closed = false,
      running = false,
      again = false;
    const refresh = async () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          const state = await cachedState(key, verify);
          if (!closed) onChange(readerState(state));
        } while (again && !closed);
      } catch (error) {
        if (!closed) onError(error);
      } finally {
        running = false;
      }
    };
    let channel = null;
    try {
      if (typeof BroadcastChannel === 'function') channel = new BroadcastChannel(OBSERVATIONS);
    } catch {}
    if (channel)
      channel.onmessage = (event) => {
        if (event.data?.publicKey === storage.recordKey(key, identity.salt)) void refresh();
      };
    const timer = channel ? null : setInterval(() => void refresh(), 1000);
    watchers.add(refresh);
    void refresh();
    return () => {
      closed = true;
      watchers.delete(refresh);
      channel?.close();
      if (timer !== null) clearInterval(timer);
    };
  }
  async function cachedRecord(key, verify) {
    const state = await cachedState(key, verify);
    if (state.blocked) throw conflict();
    return state.record;
  }
  // Apply the same rule to the durable row and to failed writes. Keep the
  // last readable pointer and its fork when a higher value is unsupported.
  function selectRecord(previous, candidate, extraProof) {
    let { record = null, proof = null, unreadable = null } = previous;
    const highest = unreadable ?? record;
    if (!highest || sequence(candidate.sequence) > sequence(highest.sequence)) {
      if (candidate.infoHash) {
        record = candidate;
        unreadable = null;
      } else unreadable = candidate;
    } else if (candidate.infoHash && candidate.sequence === unreadable?.sequence) {
      record = candidate;
      extraProof = [candidate, unreadable];
      unreadable = null;
    }
    if (candidate.sequence === record?.sequence && candidate.value !== record.value)
      extraProof = [record, candidate];
    if (extraProof && record) {
      const pair = conflictPair(extraProof, identity.key, verify);
      if (
        sequence(pair[0].sequence) <= sequence(record.sequence) &&
        (!proof || sequence(pair[0].sequence) >= sequence(proof[0].sequence))
      )
        proof = pair;
    }
    return { record, proof, unreadable, blocked: !!proof && proof[0].sequence === record.sequence };
  }
  // Until commit there can be two relevant forks. The pending selection
  // governs the next write, while cachedProof can stop the current reader.
  let unwritten;
  function mergePending(state, saved) {
    if (saved?.record) state = selectRecord(state, saved.record, saved.proof);
    if (saved?.unreadable) state = selectRecord(state, saved.unreadable);
    return state;
  }
  async function flushObservation() {
    if (unwritten) await acceptRecord(null, identity.key, verify);
  }
  async function remember(candidate, key, verify, options) {
    try {
      return await acceptRecord(candidate, key, verify, options);
    } catch (error) {
      if (error.code !== 'PUBLICATION_CONFLICT') {
        const pointer = options.proof?.find((value) => value.infoHash);
        unwritten = {
          selection: selectRecord(unwritten?.selection ?? {}, pointer ?? candidate, options.proof),
          cachedProof: unwritten?.cachedProof,
        };
        // Only this instance can recheck the committed row against the
        // pending evidence. Other tabs are notified on commit.
        for (const refresh of watchers) void refresh();
      }
      throw error;
    }
  }
  // Selection and the durable high-water mark share one transaction. A stale
  // gateway cannot race another tab into returning an obsolete local candidate.
  async function acceptRecord(candidate, key, verify, { strict = false, proof: extraProof } = {}) {
    const db = await openTorrentDatabase();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['names'], 'readwrite'),
          store = tx.objectStore('names');
        let state,
          saved,
          error,
          logical,
          changed = false;
        tx.onabort = () => {
          const cause = error || tx.error;
          reject(
            cause?.name === 'QuotaExceededError'
              ? fail(
                  'STORAGE_FULL',
                  'Not enough browser storage to preserve the publication sequence',
                )
              : typeof cause?.code === 'string'
                ? cause
                : fail('STORAGE_ERROR', 'Could not preserve publication replay protection'),
          );
        };
        tx.oncomplete = () => {
          if (unwritten === saved) unwritten = null;
          if (changed) announce(key);
          logical ? reject(logical) : resolve(state);
        };
        const request = store.get(storage.recordKey(key, identity.salt));
        request.onsuccess = () => {
          try {
            const previous = rowState(request.result, key, verify);
            // Merge at the time of the read. Another lookup may have run out
            // of space while this transaction was waiting its turn.
            saved = unwritten;
            state = mergePending(previous, saved?.selection);
            const current = previous.record;
            if (
              candidate &&
              current?.sequence === candidate.sequence &&
              current.value !== candidate.value
            )
              extraProof = [current, candidate];
            if (candidate) state = selectRecord(state, candidate, extraProof);
            const { record, proof, unreadable } = state;
            if (strict) {
              const highest = unreadable ?? record;
              if (state.blocked) logical = conflict();
              else if (sequence(candidate.sequence) < sequence(highest.sequence))
                logical = fail(
                  'PUBLICATION_CONFLICT',
                  'Publication is older than the highest observed version',
                );
              else if (unreadable) logical = conflict();
            }
            changed =
              unreadable?.sequence !== previous.unreadable?.sequence ||
              record?.sequence !== previous.record?.sequence ||
              record?.value !== previous.record?.value ||
              proof?.[0].sequence !== previous.proof?.[0].sequence ||
              (!!proof && proof.some((v) => !previous.proof?.some((old) => old.value === v.value)));
            // Older tabs compare the top-level pointer before replacing a row.
            // Never expose a fallback there: replacing it could erase a higher
            // signed value the old reader cannot interpret.
            if (changed) {
              // Until commit, preserve the complete selection, including
              // a fork proved against a pointer that only the database had.
              saved = {
                selection: state,
                cachedProof:
                  extraProof && extraProof[0].sequence === current?.sequence
                    ? extraProof
                    : saved?.cachedProof,
              };
              unwritten = saved;
              const row = {
                ...(unreadable ? { unreadable, lastReadable: record } : record),
                publicKey: storage.recordKey(key, identity.salt),
              };
              // Older readers require two pointers in conflictProof. A mixed
              // fork must stop them only until a newer pointer supersedes it.
              if (proof) {
                if (!state.blocked && proof.some((branch) => !branch.infoHash))
                  row.previousMixedProof = proof;
                else row.conflictProof = proof;
              }
              store.put(row);
            }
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
  async function observeRecord(value, key, verify) {
    return (await remember(verifyRecord(value, key, verify), key, verify, { strict: true })).record;
  }
  async function boundedBytes(response, limit) {
    const length = response.headers.get('Content-Length');
    if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > limit)) {
      await response.body?.cancel().catch(() => {});
      throw fail('INVALID_PUBLICATION', 'Publication response is too large');
    }
    if (!response.body) throw fail('PUBLICATION_UNAVAILABLE', 'Publication response has no body');
    const reader = response.body.getReader(),
      parts = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit)
          throw fail('INVALID_PUBLICATION', 'Publication response exceeds its size limit');
        parts.push(value);
      }
      const result = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        result.set(part, offset);
        offset += part.length;
      }
      return result;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  function unavailable(message) {
    return Object.assign(fail('PUBLICATION_UNAVAILABLE', message), { retryable: true });
  }
  function gatewayError(status) {
    const error = fail(
      status === 409 ? 'GATEWAY_CONFLICT' : 'PUBLICATION_UNAVAILABLE',
      status === 409
        ? 'A gateway reported a conflict without signed evidence'
        : 'Publication source returned ' + status,
    );
    error.retryable = [429, 502, 503, 504].includes(status);
    return error;
  }
  const RETRY_DELAYS = [250, 750];
  function retryDelay(ms, signal) {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, ms);
      const abort = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
    });
  }
  async function streamRecords(response, accept) {
    if (!response.body) throw fail('PUBLICATION_UNAVAILABLE', 'Publication stream has no body');
    const reader = response.body.getReader(),
      decoder = new TextDecoder('utf-8', { fatal: true });
    let buffer = '',
      event = '',
      data = [],
      total = 0,
      count = 0,
      ended = false;
    async function line(value) {
      if (value.endsWith('\r')) value = value.slice(0, -1);
      if (!value) {
        if (!data.length) {
          event = '';
          return;
        }
        if (++count > 128) throw fail('INVALID_PUBLICATION', 'Too many publication observations');
        let message;
        try {
          message = JSON.parse(data.join('\n'));
        } catch {
          throw fail('INVALID_PUBLICATION', 'Invalid publication event');
        }
        if (event === 'record') await accept(message);
        else if (event === 'done') {
          if (!message || !Object.hasOwn(message, 'record') || !Object.hasOwn(message, 'error'))
            throw fail('INVALID_PUBLICATION', 'Invalid terminal publication event');
          if (message.error !== null) {
            const status = message.error?.status;
            if (
              message.record !== null ||
              !Number.isInteger(status) ||
              status < 400 ||
              status > 599
            )
              throw fail('INVALID_PUBLICATION', 'Invalid publication error');
            if (status !== 404) throw gatewayError(status);
          } else if (message.record !== null) await accept(message.record);
          ended = true;
        }
        event = '';
        data = [];
        return;
      }
      if (value.length > 8192) throw fail('INVALID_PUBLICATION', 'Publication event is too large');
      if (value.startsWith(':')) return;
      const colon = value.indexOf(':'),
        name = colon < 0 ? value : value.slice(0, colon);
      let text = colon < 0 ? '' : value.slice(colon + 1);
      if (text.startsWith(' ')) text = text.slice(1);
      if (name === 'event') event = text;
      if (name === 'data') {
        data.push(text);
        if (data.join('\n').length > 8192)
          throw fail('INVALID_PUBLICATION', 'Publication event is too large');
      }
    }
    try {
      while (!ended) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 1024 * 1024)
          throw fail('INVALID_PUBLICATION', 'Publication stream exceeds its limit');
        buffer += decoder.decode(value, { stream: true });
        let newline;
        while (!ended && (newline = buffer.indexOf('\n')) >= 0) {
          const text = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          await line(text);
        }
        if (buffer.length > 8192)
          throw fail('INVALID_PUBLICATION', 'Publication line is too large');
      }
      if (!ended) throw unavailable('Publication stream ended before its final result');
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  async function resolveRecord(
    publicKey,
    sources,
    verifySignature,
    { signal, timeout = 125000, onRecord, onStatus = () => {}, publishing = false } = {},
  ) {
    unhex(publicKey, 32);
    const config = torrentSources(sources);
    if (unwritten) {
      try {
        await flushObservation();
      } catch (error) {
        // Readers can still use an undisputed cached edition when out of space.
        if (publishing || error.code !== 'STORAGE_FULL') throw error;
      }
    }
    const initial = await cachedState(publicKey, verifySignature);
    const cancelled = () => fail('CANCELLED', 'Publication lookup cancelled');
    function checkCancelled(s) {
      if (s?.aborted) throw s.reason ?? cancelled();
    }
    checkCancelled(signal);
    const controller = new AbortController(),
      abort = () => controller.abort(signal.reason || cancelled());
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(
      () => controller.abort(fail('PUBLICATION_UNAVAILABLE', 'Publication lookup timed out')),
      timeout,
    );
    let best = initial.record,
      blocked = initial.blocked,
      delivered = null,
      receivedJSON = false,
      fatal,
      observations = Promise.resolve();
    const seen = new Map();
    if (best) seen.set(best.sequence, best);
    // Conflict can be reported immediately, before the other providers
    // finish aborting. The final rejection must not report it again.
    let finished = false;
    const status = (state, error) => {
      if (finished) return;
      finished = state !== 'checking';
      onStatus({
        state,
        sequence: best?.sequence ?? null,
        infoHash: best?.infoHash ?? null,
        ...(error
          ? {
              error: { code: error.code || 'PUBLICATION_UNAVAILABLE', message: error.message },
              fatal: !!error.verifiedConflict,
            }
          : {}),
      });
    };
    async function deliver(cancel) {
      checkCancelled(cancel);
      if (best && !blocked && delivered !== best.sequence + ':' + best.value) {
        delivered = best.sequence + ':' + best.value;
        await onRecord?.(best);
        status('checking');
      }
    }
    function accept(record) {
      const job = observations.then(async () => {
        // Authentication happened before entering this queue. Cancellation
        // stops delivery, while the verified observation still reaches disk.
        const previous = seen.get(record.sequence);
        const proof =
          previous && previous.value !== record.value && (previous.infoHash || record.infoHash)
            ? [previous, record]
            : undefined;
        if (record.infoHash || !previous) seen.set(record.sequence, record);
        // Only a reader can already be using the disputed edition. A publisher
        // must save the evidence, then compare it with its signed reservation.
        const readerHasRecord = !publishing && delivered !== null;
        let state;
        try {
          state = await remember(record, publicKey, verifySignature, { proof });
        } catch (error) {
          if (proof && readerHasRecord) {
            fatal = conflict();
            fatal.message += '. Could not preserve conflict evidence: ' + error.message;
            status('conflict', fatal);
            controller.abort(fatal);
            throw fatal;
          }
          throw error;
        }
        best = state.record;
        blocked = state.blocked;
        if (blocked) {
          if (readerHasRecord) {
            fatal = conflict();
            status('conflict', fatal);
            controller.abort(fatal);
            throw fatal;
          }
          return;
        }
        await deliver(controller.signal);
      });
      observations = job.catch(() => {});
      return job;
    }
    try {
      status('checking');
      await deliver(controller.signal);
      const responses = await Promise.allSettled(
        config.gateways.map(async (api) => {
          for (let attempt = 0; ; attempt++) {
            try {
              let response;
              try {
                response = await fetch(
                  api + '/dht/mutable/' + publicKey + '?salt=' + identity.salt,
                  {
                    headers: { Accept: 'text/event-stream, application/json' },
                    signal: controller.signal,
                    credentials: 'omit',
                    redirect: 'error',
                    cache: 'no-store',
                  },
                );
              } catch (error) {
                if (controller.signal.aborted) throw controller.signal.reason;
                throw Object.assign(unavailable('Could not reach publication source'), {
                  cause: error,
                });
              }
              if (!response.ok) {
                await response.body?.cancel().catch(() => {});
                if (response.status === 404) return;
                throw gatewayError(response.status);
              }
              // Keep processing the whole stream: an unsupported signed
              // value can still prove a fork or be superseded before done.
              let unsupported = false;
              const observe = (value) => {
                const record = mutable(value, publicKey, verifySignature);
                if (!record.infoHash) unsupported = true;
                return accept(record);
              };
              if (
                response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() ===
                'text/event-stream'
              )
                await streamRecords(response, observe);
              else {
                const value = gatewayValue(
                  new TextDecoder('utf-8', { fatal: true }).decode(
                    await boundedBytes(response, 4096),
                  ),
                );
                receivedJSON = true;
                await observe(value);
              }
              if (unsupported && !publishing)
                throw fail('INVALID_PUBLICATION', 'Invalid BEP46 pointer');
              return;
            } catch (error) {
              if (controller.signal.aborted) throw controller.signal.reason;
              // Recover cold transient failures only. Never replay callbacks,
              // retry verification/storage/conflict errors or extend the deadline.
              if (!error.retryable || delivered || attempt >= RETRY_DELAYS.length) throw error;
              await retryDelay(RETRY_DELAYS[attempt], controller.signal);
            }
          }
        }),
      );
      await observations;
      checkCancelled(signal);
      if (fatal) throw fatal;
      // Re-read the durable winner: another tab may have advanced or proved a
      // fork while every response here was stale, absent or unavailable.
      const latest = await cachedState(publicKey, verifySignature);
      best = latest.record;
      blocked = latest.blocked;
      // Publishers compare any durable obstruction with their signed
      // reservation in the same IndexedDB transaction. Never expose a
      // disputed pointer as the result of a reader lookup.
      if (blocked && !publishing) throw conflict();
      // The deadline stops discovery. A reader can still use the durable
      // winner unless its caller cancelled. Publishing needs a fresh lookup.
      await deliver(!publishing && best ? signal : controller.signal);
      checkCancelled(signal);
      const errors = responses.filter((r) => r.status === 'rejected').map((r) => r.reason);
      const reportedConflict = errors.find((e) => e.code === 'GATEWAY_CONFLICT');
      // A cached record remains readable, but a PUT needs a new, uncontested lookup.
      const storage = errors.find((error) => /^STORAGE_/.test(error.code || ''));
      if (publishing && reportedConflict) throw reportedConflict;
      if (storage && (publishing || !best)) throw storage;
      if (publishing && unwritten)
        throw fail('STORAGE_ERROR', 'Could not save an observed publication');
      // A complete JSON reply with an invalid signature cannot displace
      // the cached pointer. An interrupted lookup supplied no such reply.
      if (
        !responses.some((r) => r.status === 'fulfilled') &&
        ((!blocked && !best) || (publishing && !receivedJSON))
      )
        throw (
          reportedConflict ||
          errors[0] ||
          fail('PUBLICATION_UNAVAILABLE', 'No signed publication source is available')
        );
      status(errors.length ? 'unavailable' : 'complete', reportedConflict || errors[0]);
      return blocked ? null : best;
    } catch (error) {
      status(error.verifiedConflict ? 'conflict' : 'unavailable', error);
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  return {
    flushObservation,
    rowState: (value) => readerState(rowState(value, identity.key, verify)),
    cachedRecord: () => cachedRecord(identity.key, verify),
    observeRecord: (value) => observeRecord(value, identity.key, verify),
    resolveRecord: (sources, options) => resolveRecord(identity.key, sources, verify, options),
    watchRecord: (onChange, onError) => watchRecord(identity.key, verify, onChange, onError),
    boundedBytes,
    verifyRecord: (value) => verifyRecord(value, identity.key, verify),
  };
}
