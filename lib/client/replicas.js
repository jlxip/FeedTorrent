import { bdecode, hex, unhex, infoHash } from './protocol.js';

/** Receiver observations for one immutable publication, never upload estimates. */
export class PublicationReplicas {
  constructor(root, onChange = () => {}, expected = 1) {
    this.root = infoHash(root);
    this.onChange = onChange;
    this.expected = expected;
    this.components = new Map();
    this.nodes = new Map();
    this.wires = new Map();
    this.cleanups = new Map();
    this.serial = 0;
    this.closed = false;
    this.overflow = false;
  }
  expect({ hash, ...part }) {
    // PreparedPart.kind is a local label. Only hashes identify pieces across jobs.
    infoHash(hash);
    if (this.closed) throw Error('Publication closed');
    const previous = this.components.get(hash);
    if (previous) {
      if (['length', 'pieceLength', 'count'].some((key) => previous[key] !== part[key]))
        throw Error('Inconsistent publication component');
      return;
    }
    if (this.components.size >= this.expected) throw Error('Unexpected publication component');
    this.components.set(hash, part);
    this.changed();
  }
  add(torrent) {
    if (this.cleanups.has(torrent)) return;
    this.expect({
      hash: torrent.infoHash,
      length: torrent.length,
      pieceLength: torrent.pieceLength,
      count: torrent.pieces.length,
    });
    // A wire can only subscribe to one root. When a catalog retires, the
    // next live owner of the same torrent can observe its new connections.
    const attach = (wire) => {
      if (!wire.ft_replica) this.attach(torrent.infoHash, wire);
    };
    torrent.on('wire', attach);
    const detach = () => {
      torrent.off('wire', attach);
      torrent.off('close', detach);
      this.cleanups.delete(torrent);
    };
    this.cleanups.set(torrent, detach);
    torrent.once('close', detach);
    for (const wire of torrent.wires || []) attach(wire);
    this.changed();
  }
  attach(hash, wire) {
    if (this.closed || this.wires.has(wire)) return;
    const record = {
      hash,
      wire,
      node: null,
      bytes: null,
      feedtorrent: false,
      live: true,
      serial: 0,
    };
    this.wires.set(wire, record);
    const progress = () => {
      if (!record.live) return;
      const part = this.components.get(hash);
      let bytes = 0;
      for (let i = 0; i < part.count; i++)
        if (wire.peerPieces.get(i))
          bytes += Math.min(part.pieceLength, part.length - i * part.pieceLength);
      record.bytes = bytes;
      record.serial = ++this.serial;
      this.observe(record);
      this.changed();
    };
    const identify = (handshake) => {
      let name = '';
      try {
        name =
          typeof handshake.v === 'string' ? handshake.v : new TextDecoder().decode(handshake.v);
      } catch {}
      record.feedtorrent = name.startsWith('FeedTorrent/');
      this.changed();
    };
    record.release = () => {
      if (record.released) return;
      record.released = true;
      try {
        wire.extended('ft_replica', { v: 1, root: unhex(this.root, 20) });
      } catch {
        /* A departing peer cannot invalidate its receipt or abort the transfer. */
      }
    };
    const tracker = this;
    class ReplicaExtension {
      constructor() {
        wire.extendedHandshake ||= {};
        wire.extendedHandshake.ft_replica = { v: 1, root: unhex(tracker.root, 20), watch: 1 };
      }
      onExtendedHandshake(handshake) {
        if (record.live) identify(handshake);
        const extension = handshake.m?.ft_replica;
        if (!Number.isInteger(extension) || extension < 1 || extension > 255) return;
        // The handshake hint may already have reached the peer before close.
        if (!record.live) return record.release();
        if (!record.feedtorrent || record.requested) return;
        record.requested = true;
        wire.extended('ft_replica', { v: 1, root: unhex(tracker.root, 20), watch: 1 });
      }
      onMessage(bytes) {
        if (!record.live || !record.feedtorrent || !record.requested || bytes.length > 2048) return;
        try {
          const value = bdecode(bytes).value;
          if (
            ![3, 4].includes(Object.keys(value).length) ||
            value.v?.value !== 1 ||
            !(value.root?.value instanceof Uint8Array) ||
            hex(value.root.value) !== tracker.root ||
            !(value.node?.value instanceof Uint8Array) ||
            value.node.value.length !== 32
          )
            return;
          const id = hex(value.node.value);
          if (record.node && record.node !== id) return;
          if (!tracker.nodes.has(id)) {
            if (tracker.nodes.size >= 256) {
              tracker.overflow = true;
              tracker.changed();
              return;
            }
            tracker.nodes.set(id, { parts: new Map() });
          }
          record.node = id;
          tracker.observe(record);
          if (value.parts) record.receipt = tracker.report(record, value.parts.value) === true;
          tracker.changed();
        } catch {
          /* Unsupported/malformed observations do not affect transfer. */
        }
      }
    }
    ReplicaExtension.prototype.name = 'ft_replica';
    wire.use(ReplicaExtension);
    const extended = (name, handshake) => {
      if (name === 'handshake') identify(handshake);
    };
    const close = () => {
      record.live = false;
      for (const event of ['bitfield', 'have', 'have-all', 'have-none']) wire.off(event, progress);
      wire.lt_donthave?.off('donthave', progress);
      wire.off('extended', extended);
      wire.off('close', close);
      this.wires.delete(wire);
      this.changed();
    };
    record.close = () => {
      delete wire.extendedHandshake.ft_replica;
      if (record.requested) record.release();
      close();
    };
    for (const event of ['bitfield', 'have', 'have-all', 'have-none']) wire.on(event, progress);
    wire.lt_donthave?.on('donthave', progress);
    wire.on('extended', extended);
    wire.once('close', close);
    if (wire.peerPieces?.buffer?.length) progress();
    if (wire.peerExtendedHandshake?.v) {
      identify(wire.peerExtendedHandshake);
      if (wire.peerExtendedMapping?.ft_replica)
        wire.ft_replica.onExtendedHandshake(wire.peerExtendedHandshake);
    }
  }
  observe(record) {
    if (!record.node || record.bytes === null) return;
    const parts = this.nodes.get(record.node).parts,
      previous = parts.get(record.hash);
    if (!previous || previous.serial < record.serial)
      parts.set(record.hash, { bytes: record.bytes, serial: record.serial });
  }
  report(record, parts) {
    if (
      !Array.isArray(parts) ||
      parts.length !== this.components.size ||
      this.components.size !== this.expected
    )
      return;
    const observations = new Map();
    for (const part of parts) {
      const value = part.value;
      if (Object.keys(value).length !== 3 || !(value.id?.value instanceof Uint8Array)) return;
      const hash = hex(value.id.value),
        component = this.components.get(hash);
      if (!component || observations.has(hash)) return;
      const size = value.size?.value,
        have = value.have?.value;
      if (
        !Number.isSafeInteger(size) ||
        !Number.isSafeInteger(have) ||
        have < 0 ||
        have > size ||
        (size !== component.length && !(size === 0 && have === 0))
      )
        return;
      observations.set(hash, have);
    }
    const node = this.nodes.get(record.node);
    for (const [hash, bytes] of observations) {
      // Standard piece messages on a live component wire are newer than
      // a periodic application snapshot and take precedence on that wire.
      const direct = [...this.wires.values()].some(
        (w) => w.live && w.node === record.node && w.hash === hash && w.bytes !== null,
      );
      if (!direct) node.parts.set(hash, { bytes, serial: ++this.serial, reported: true });
    }
    return [...this.components].every(([hash, part]) => observations.get(hash) === part.length);
  }
  snapshot() {
    let complete = 0,
      fraction = 0,
      connected = 0;
    const total = [...this.components.values()].reduce((n, p) => n + p.length, 0),
      ready = this.components.size === this.expected && total > 0;
    for (const [id, node] of this.nodes) {
      const live = [...this.wires.values()].filter((w) => w.node === id && w.live);
      if (live.length) connected++;
      let full = ready,
        bytes = 0;
      for (const [hash, part] of this.components) {
        const observed = node.parts.get(hash)?.bytes ?? 0;
        if (observed === part.length) bytes += observed;
        else {
          full = false;
          const current = live
            .filter((w) => w.hash === hash && w.bytes !== null)
            .sort((a, b) => b.serial - a.serial)[0];
          bytes += current?.bytes ?? (node.parts.get(hash)?.reported && live.length ? observed : 0);
        }
      }
      if (full) complete++;
      else if (ready && live.length)
        fraction = Math.max(fraction, Math.min(bytes / total, 0.999999999999));
    }
    const unavailable = new Set(
      [...this.wires.values()]
        .filter((w) => w.feedtorrent && !w.node)
        .map((w) => w.wire.peerId || w.wire),
    );
    const partial = Math.min(99, Math.floor(fraction * 100));
    const label =
      !this.nodes.size && (unavailable.size || this.overflow)
        ? '—'
        : partial
          ? `${complete}.${String(partial).padStart(2, '0')}`
          : String(complete);
    return {
      complete,
      fraction,
      connected,
      unavailable: unavailable.size + (this.overflow ? 1 : 0),
      label,
    };
  }
  changed() {
    if (this.closed) return;
    const value = this.snapshot();
    // Keep the confirmation, but release redundant control wires so a
    // completed cohort cannot occupy all of WebTorrent's connection slots.
    if (this.components.size === this.expected)
      for (const record of this.wires.values()) {
        const node = this.nodes.get(record.node);
        if (
          !record.released &&
          record.receipt &&
          node &&
          [...this.components].every(([hash, p]) => node.parts.get(hash)?.bytes === p.length)
        ) {
          record.release();
        }
      }
    if (value.complete !== this.lastComplete) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.lastComplete = value.complete;
      this.onChange(value);
    } else if (!this.timer)
      this.timer = setTimeout(() => {
        this.timer = undefined;
        if (!this.closed) this.onChange(this.snapshot());
      }, 250);
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const wire of [...this.wires.values()]) wire.close();
    for (const cleanup of this.cleanups.values()) cleanup();
    this.nodes.clear();
    this.components.clear();
  }
}
