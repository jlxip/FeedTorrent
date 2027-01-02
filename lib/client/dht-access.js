export const hex = (bytes) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

export function unhex(value, min = 0, max = Infinity) {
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

export const networkError = (message) => Object.assign(Error(message), { transient: true });

// Start the first lookup immediately. A second peer can still join the
// observation window without delaying delivery of provisional records.
export async function readBridges(
  discovery,
  signal,
  allowed,
  get,
  { one = false, waitForProvider = true, prepareCatalog, providerTimeout } = {},
) {
  return discovery.use(signal, async () => {
    const providers = waitForProvider
      ? await discovery.wait(allowed, signal, providerTimeout)
      : discovery.available(allowed);
    if (!providers.length) throw networkError('No DHT bridge available');
    const [first, second] = providers;
    const initial = get(first);
    if (one) return [await initial];
    const join = (peer) => {
      const pending = get(peer);
      if (prepareCatalog?.()) discovery.prepareCatalog(signal);
      return pending;
    };
    const additional = second
      ? join(second)
      : discovery
          .wait((p) => p.id !== first.id && allowed(p), signal, 2000)
          .then(
            (peers) => join(peers[0]),
            () => undefined,
          );
    const results = await Promise.all([initial, additional]);
    return results.filter((r) => r !== undefined);
  });
}

export function checkAcknowledgement(result, target) {
  if (!target || result?.target !== target) throw Error('DHT acknowledgement identity mismatch');
  if (!Number.isSafeInteger(result.acknowledged_nodes) || result.acknowledged_nodes < 1)
    throw networkError('No DHT nodes acknowledged publication');
  if (result.acknowledged_nodes > 0xffffffff) throw Error('Invalid DHT acknowledgement');
  return result;
}

export async function putRecord(provider, record, target, signal) {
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
  return checkAcknowledgement(result, target);
}
