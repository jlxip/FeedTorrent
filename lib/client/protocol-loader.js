export async function loadProtocol(url = new URL('./protocol.wasm', import.meta.url), signal) {
  const response = await fetch(url, { signal });
  if (!response.ok)
    throw Object.assign(Error('Client protocol WASM is unavailable'), {
      code: 'PROTOCOL_UNAVAILABLE',
    });
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
  const encoder = new TextEncoder(),
    decoder = new TextDecoder(),
    wasm = instance.exports;
  const call = (value) => {
    const bytes = encoder.encode(JSON.stringify(value)),
      ptr = wasm.ft_alloc(bytes.length);
    new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
    const out = wasm.ft_call(ptr, bytes.length),
      result = JSON.parse(decoder.decode(new Uint8Array(wasm.memory.buffer, out, wasm.ft_len())));
    if (!result.ok) throw Object.assign(Error(result.error), { code: 'INVALID_PUBLICATION' });
    return result.value;
  };
  return {
    call,
    verify: (key, payload, signature) =>
      call({ op: 'verify', key: [...key], payload: [...payload], signature: [...signature] }),
  };
}
