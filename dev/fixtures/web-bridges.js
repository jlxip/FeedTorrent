// Loaded only by the isolated test server. Keep lookup, signing, durable
// storage and verification in the application and substitute the peer wires.
{
  const encode = (a) => Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  const decode = (s) => (s.match(/../g) || []).map((b) => parseInt(b, 16));
  const fields = ['key', 'salt', 'signature', 'value'];
  const map = (r, convert) =>
    Object.fromEntries([
      ...fields.filter((k) => r[k] !== undefined).map((k) => [k, convert(r[k])]),
      ...(r.sequence === undefined ? [] : [['sequence', r.sequence]]),
    ]);
  const exchange = async (id, op, value, signal) => {
    signal.throwIfAborted();
    let abort;
    const pending = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      const result = await Promise.race([
        pending,
        window.bridgeExchange({ id, op, ...map(value, encode) }),
      ]);
      if (result?.error)
        throw Object.assign(Error(result.error), {
          conflict: !!result.conflict,
          transient: !result.conflict,
        });
      return op === 'read' && result ? map(result, decode) : result;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  };
  Object.assign(DhtDiscovery.prototype, {
    async open(signal) {
      signal?.throwIfAborted();
    },
    peers() {
      return ['writer', 'reader'].map((id) => ({
        id,
        read: (identity, { signal }) => exchange(id, 'read', identity, signal),
        put: id === 'writer' ? (record, { signal }) => exchange(id, 'put', record, signal) : null,
      }));
    },
    available(predicate) {
      return this.peers().filter(predicate);
    },
    async wait(predicate, signal) {
      signal.throwIfAborted();
      const peers = this.available(predicate);
      if (!peers.length) throw Object.assign(Error('No DHT bridge available'), { transient: true });
      return peers;
    },
  });
}
