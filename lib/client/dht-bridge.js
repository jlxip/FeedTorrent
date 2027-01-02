import { bencode } from './webtorrent.js';

const EXTENSION = 'dht_bridge';
const VERSION = 1;
// Several observations can precede the final response. Bound the total
// admitted work, while leaving the final response its own slot.
export const MAX_PROVISIONAL_RECORDS = 32;
const decoder = new TextDecoder('utf-8', { fatal: true });
const bytes = (value, size) => {
  if (!(value instanceof Uint8Array) || (size !== undefined && value.length !== size))
    throw Error('Invalid DHT bridge field');
  return value;
};

export function attachDhtBridge(wire, onReady) {
  let next = 0,
    announced = false;
  const encoder = new TextEncoder();
  const pending = new Map();

  function finish(id, error, result) {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    request.signal?.removeEventListener('abort', request.abort);
    if (error) request.reject(error);
    else request.resolve(result);
  }

  class DhtExtension {
    onExtendedHandshake(handshake) {
      const id = handshake.m?.[EXTENSION];
      const capabilities = handshake[EXTENSION];
      if (wire.type !== 'webrtc' || !Number.isInteger(id) || id < 1 || id > 255) return;
      if (announced || capabilities?.v !== VERSION || capabilities.read !== 1) return;
      announced = true;
      onReady({
        id: wire.peerId,
        read: (identity, options) => request('get', identity, options),
        put: capabilities.write === 1 ? (record, options) => request('put', record, options) : null,
      });
    }

    onMessage(message) {
      if (message.length > 2048) return;
      let response;
      try {
        response = bencode.decode(message);
      } catch {
        return;
      }
      const id = response?.id;
      if (!pending.has(id)) return;
      try {
        const status = decoder.decode(bytes(response.status));
        const request = pending.get(id);
        const { op } = request;
        if (status === 'record' && ++request.records > MAX_PROVISIONAL_RECORDS) {
          request.cancel(
            Object.assign(Error('DHT bridge observation limit exceeded'), {
              code: 'limit',
              transient: true,
            }),
          );
          return;
        }
        if (status === 'stored' && op === 'put') {
          if (
            !Number.isSafeInteger(response.acks) ||
            response.acks < 1 ||
            response.acks > 0xffffffff
          )
            throw Error('Invalid DHT acknowledgement');
          const target = Array.from(bytes(response.target, 20), (n) =>
            n.toString(16).padStart(2, '0'),
          ).join('');
          finish(id, null, { target, acknowledged_nodes: response.acks });
        } else if (status === 'missing' && op === 'get') finish(id, null, null);
        else if ((status === 'ok' || status === 'record') && op === 'get') {
          const value = bytes(response.value);
          if (!value.length || value.length > 1000) throw Error('Invalid DHT value size');
          const sequence = decoder.decode(bytes(response.seq));
          if (!/^(0|[1-9][0-9]{0,18})$/.test(sequence)) throw Error('Invalid DHT sequence');
          const salt = bytes(response.salt);
          if (salt.length > 64) throw Error('Invalid DHT salt');
          const record = {
            key: Array.from(bytes(response.key, 32)),
            salt: Array.from(salt),
            signature: Array.from(bytes(response.sig, 64)),
            sequence,
            value: Array.from(value),
          };
          if (status === 'record') pending.get(id)?.onRecord?.(record);
          else finish(id, null, record);
        } else {
          const code = ['busy', 'timeout', 'conflict', 'forbidden', 'invalid'].includes(status)
            ? status
            : 'error';
          finish(
            id,
            Object.assign(Error('DHT bridge ' + code), {
              code,
              transient: ['busy', 'timeout', 'error'].includes(code),
              conflict: code === 'conflict',
            }),
          );
        }
      } catch (error) {
        finish(id, error);
      }
    }
  }

  function request(op, input, { timeout = 125_000, signal, onRecord } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (pending.size >= 2)
      return Promise.reject(
        Object.assign(Error('DHT bridge connection busy'), { code: 'busy', transient: true }),
      );
    const id = ++next;
    const message = { id, op, key: bytes(input.key, 32), salt: bytes(input.salt) };
    if (message.salt.length > 64) throw Error('Invalid DHT salt');
    if (op === 'put') {
      message.seq = encoder.encode(String(input.sequence));
      message.sig = bytes(input.signature, 64);
      message.value = bytes(input.value);
    }
    return new Promise((resolve, reject) => {
      const cancel = (error) => {
        if (!pending.has(id)) return;
        try {
          wire.extended(EXTENSION, { id, op: 'cancel' });
        } catch {
          /* Wire closed. */
        }
        finish(id, error);
      };
      const abort = () => cancel(signal.reason);
      const timer = setTimeout(
        () =>
          cancel(
            Object.assign(Error('DHT bridge timed out'), {
              code: 'timeout',
              transient: true,
            }),
          ),
        timeout,
      );
      pending.set(id, { op, resolve, reject, timer, signal, abort, onRecord, cancel, records: 0 });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        wire.extended(EXTENSION, message);
      } catch (error) {
        finish(id, error);
      }
    });
  }

  DhtExtension.prototype.name = EXTENSION;
  wire.extendedHandshake[EXTENSION] = { v: VERSION };
  wire.use(DhtExtension);
  wire.once('close', () => {
    for (const id of pending.keys())
      finish(
        id,
        Object.assign(Error('DHT bridge disconnected'), { code: 'disconnected', transient: true }),
      );
  });
}
