export class Storage {
  constructor() {
    this.worker = new Worker(new URL(import.meta.storageWorker ?? './worker.js', import.meta.url), {
      type: 'module',
    });
    this.pending = new Map();
    this.next = 0;
    this.closed = false;
    this.worker.onmessage = ({ data }) => {
      const p = this.pending.get(data.id);
      if (!p) return;
      this.pending.delete(data.id);
      if (!data.error) return p.resolve(data.value);
      const error = Error(data.error);
      if (data.external) error.external = data.external;
      if (data.settings_conflict) error.settings_conflict = data.settings_conflict;
      p.reject(error);
    };
    this.worker.onerror = () => this.fail(Error('Browser storage worker failed'));
    this.worker.onmessageerror = () => this.fail(Error('Browser storage message failed'));
  }
  fail(error) {
    this.closed = true;
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
  }
  call(value) {
    if (this.closed) return Promise.reject(Error('Browser storage is closed'));
    return this.send(value);
  }
  send(value) {
    if (value.op === 'source') return this.source(value.name, value.file, value.signal);
    if (value.op === 'source_blob') return this.sourceBlob(value.name);
    if (this.closed) return Promise.reject(Error('Browser storage is closed'));
    return new Promise((resolve, reject) => {
      const id = ++this.next;
      this.pending.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ id, value });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  async source(name, file, signal) {
    if (!(file instanceof Blob)) throw Error('Select a file');
    let offset = 0;
    do {
      if (signal?.aborted) throw signal.reason || Error('Import cancelled');
      const bytes = new Uint8Array(await file.slice(offset, offset + 1024 * 1024).arrayBuffer());
      if (signal?.aborted) throw signal.reason || Error('Import cancelled');
      if (!bytes.length && offset < file.size) throw Error('Selected file became unavailable');
      await this.call({ op: 'source_write', name, offset, data: bytes, total: file.size });
      offset += bytes.length;
    } while (offset < file.size);
    return { source: name, length: file.size };
  }
  async sourceBlob(name) {
    const size = await this.call({ op: 'source_size', name });
    if (size > 32 * 1024 * 1024) throw Error('Content metadata exceeds 32 MiB');
    const parts = [];
    for (let offset = 0; offset < size; offset += 1024 * 1024)
      parts.push(
        await this.call({
          op: 'source_read',
          name,
          offset,
          length: Math.min(1024 * 1024, size - offset),
        }),
      );
    return new Blob(parts);
  }
  wasm(value) {
    return this.call({ op: 'wasm', value });
  }
  close(drain) {
    if (this.closing) return this.closing;
    const failed = this.closed;
    this.closed = true;
    this.closing = (async () => {
      try {
        if (!failed) await this.sendClose(await drain?.());
      } finally {
        this.fail(Error('Browser storage is closed'));
        this.worker.terminate();
      }
    })();
    return this.closing;
  }
  sendClose(entries) {
    return new Promise((resolve, reject) => {
      const id = ++this.next;
      this.pending.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ id, value: { op: 'close', entries } });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
}
