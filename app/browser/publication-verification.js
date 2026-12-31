import { waitFor } from './wait.js';
const FAST = [0, 15_000, 60_000];
const PROPAGATION = 15_000;
const RENEWAL = 900_000;
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

async function waitForPropagation(ms, signal) {
  let timer;
  const elapsed = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await waitFor(elapsed, signal);
  } finally {
    clearTimeout(timer);
  }
}

function stampWrite(check, retry) {
  if (retry) {
    check.republishedAt = Date.now();
    check.due = check.republishedAt + PROPAGATION;
  } else check.sentAt = Date.now();
  delete check.dispatching;
}

// Persist the destination before handing off to the network. A timeout
// can hide a successful PUT. Only undo our own changes on a local veto.
function stageWriter(check, provider, retry) {
  const previous = retry
    ? { writers: check.writers, republishedAt: check.republishedAt, due: check.due }
    : { writers: check.writers, sentAt: check.sentAt };
  const writers = [...new Set([...check.writers, provider])];
  check.writers = writers;
  stampWrite(check, retry);
  // A crash before the next checkpoint leaves the send time uncertain.
  check.dispatching = retry ? 'verify' : 'publish';
  return () => {
    if (check.writers !== writers) return;
    Object.assign(check, previous);
    delete check.dispatching;
  };
}

function sameRecord(a, b) {
  return (
    a &&
    b &&
    String(a.sequence) === String(b.sequence) &&
    ['key', 'salt', 'signature', 'value'].every((field) => hex(a[field]) === hex(b[field]))
  );
}

function competesWith(candidate, record) {
  return (
    candidate &&
    BigInt(candidate.sequence) >= BigInt(record.sequence) &&
    !sameRecord(candidate, record)
  );
}

function disputed(fork, record) {
  return fork && BigInt(fork[0].sequence) >= BigInt(record.sequence);
}

function canVerify(post) {
  return post?.active && post.operation == null;
}

// Keep the persisted boolean understood by older clients. Its source
// distinguishes a provider report from a signed revision.
function setConflict(check, source) {
  check.conflict = true;
  check.conflictSource = source;
}
function clearConflict(check) {
  delete check.conflict;
  delete check.conflictSource;
}

function identity({ record, magnet }) {
  return { key: hex(record.key), salt: hex(record.salt), magnet, publication: true };
}

function rememberFork(entry, fork) {
  if (!entry.fork || BigInt(entry.fork[0].sequence) < BigInt(fork[0].sequence)) entry.fork = fork;
}

function rememberFailure(entry, failure) {
  const prior = entry.failure;
  const previous = prior?.external;
  let external = failure.external ?? previous;
  if (previous && failure.external) {
    const a = BigInt(previous.sequence),
      b = BigInt(external.sequence);
    if (a === b && hex(previous.value) !== hex(external.value)) {
      if (!entry.fork || BigInt(entry.fork[0].sequence) <= a) entry.fork = [previous, external];
    }
    if (a > b) external = previous;
  }
  // An independent read can advance the record without undoing a terminal
  // publication decision that has yet to reach the application checkpoint.
  const decision = prior && !prior.transient && failure.transient ? prior : failure;
  entry.failure = { ...decision, external };
}

// Reader observations can arrive outside the core queue, both while the
// candidate is prepared and while the checkpoint is being written.
function consume(entry, field, prepared, remember) {
  if (entry[field] !== prepared) return;
  delete entry[field];
  return () => {
    const later = entry[field];
    entry[field] = prepared;
    if (later) remember(entry, later);
  };
}

export class PublicationVerification {
  constructor(app) {
    this.app = app;
    this.running = new Map();
    this.unsaved = new Map();
    this.comparisons = new Set();
    // Older checkpoints recorded the destinations but not the send time.
    this.loadedAt = Date.now();
    // Never use time spent checking local files as a propagation delay.
    // After an abrupt stop, count from restart for an uncertain PUT.
    for (const { sending, current } of Object.values(this.entries())) {
      for (const check of [sending, current]) {
        if (check?.dispatching) stampWrite(check, check.dispatching === 'verify');
      }
    }
  }

  entries() {
    return this.app.data.publication_checks;
  }

  requiresVerification() {
    return !this.app.network.manual() || this.app.domain.settings.browser_gateways?.length !== 1;
  }

  interrupt(id) {
    const previous = this.running.get(id);
    previous?.abort(Error('Publication changed'));
    return previous?.promise;
  }

  // The Worker may have already answered current_renewal. Revoke
  // that answer locally before awaiting the reader's cancellation.
  checkRenewal(id, record, conflict = false) {
    const { following } = this.app;
    for (const action of following.renewing) {
      if (action.post === id && (conflict || competesWith(record, action.record)))
        following.renewing.delete(action);
    }
    return following.call({ op: 'check_renewal', id, record, conflict });
  }

  // A retired lookup can still be waiting for another provider when the
  // next one starts. Each comparison can veto a PUT until its own handoff.
  blocksSend(id, record) {
    for (const check of this.comparisons) {
      if (check.id !== id) continue;
      if (competesWith(check.candidate, record)) return true;
      if (check.conflict || disputed(check.fork, record)) return true;
    }
    return false;
  }

  async lookup(id, request, signal, options) {
    const check = { id };
    this.comparisons.add(check);
    let record;
    try {
      record = await this.app.network.lookup(request, signal, {
        ...options,
        onRecord: (candidate) => {
          check.candidate = candidate;
        },
        onConflict: () => {
          check.conflict = true;
        },
      });
    } catch (error) {
      if (error.fork) await this.observeFork(id, error.fork, error.external);
      // Aborting a later provider can replace the lookup error with the
      // caller's reason. It cannot retract a conflict already reported.
      const conflict = !!(check.conflict || error.conflict);
      if (!this.app.closed && (conflict || error.external))
        await this.checkRenewal(id, error.external, conflict);
      throw error;
    } finally {
      this.comparisons.delete(check);
    }
    if (record) {
      try {
        await this.checkRenewal(id, record);
      } catch (error) {
        // Verification has completed even if closing fences the reader RPC.
        throw Object.assign(error, { external: record });
      }
    }
    return record;
  }

  async freshLookup(id, record, magnet, signal) {
    const sending = this.entries()[id]?.sending;
    if (sending && sameRecord(sending.record, record) && new Set(sending.writers).size >= 2) {
      const remaining = (sending.sentAt ?? this.loadedAt) + PROPAGATION - Date.now();
      if (remaining > 0) await waitForPropagation(Math.min(remaining, PROPAGATION), signal);
    }
    return this.lookup(id, identity({ record, magnet }), signal);
  }

  // Check again after saving the destination: the reader can advance
  // independently of the publication, even while IndexedDB is writing.
  async checkSend(id, record, operation, catalogs = false) {
    const result = await this.app.storage.wasm({
      op: 'app_check_send',
      catalogs,
      id,
      operation,
      record: { ...record, sequence: String(record.sequence) },
    });
    this.assertCanSend(id, record, catalogs ? result.external : result);
    if (catalogs) return result;
  }

  put(id, check, magnet, operation, { signal, latest, ...routing }) {
    const { app } = this;
    const { record } = check;
    let assertReady;
    const current = () => {
      signal?.throwIfAborted();
      if (latest ? !latest() : this.entries()[id]?.sending !== check)
        throw Error('Publication changed');
      this.assertCanSend(id, record);
    };
    return app.network.put(record, magnet, {
      ...routing,
      signal,
      beforeSend: async (provider) => {
        let undo;
        const discard = async () => {
          if (!undo) return;
          undo();
          await this.saveEvidence(id);
        };
        try {
          const { catalogs, legacy_replay } = await app.serializeCore(async () => {
            current();
            undo = stageWriter(check, provider, !!latest);
            await app.save();
            return this.checkSend(id, record, operation, true);
          });
          // Leave the core queue available for commands during disk reads.
          assertReady = await app.transfers.checkCatalogs(catalogs, signal, {
            legacyReplay: legacy_replay,
          });
          // A cancellation can already be durable while its Worker commit is
          // still pending. Wait for the decision before authorizing a PUT.
          await app.serializeCore(() => this.checkSend(id, record, operation));
          current();
          assertReady();
          return discard;
        } catch (error) {
          await discard();
          throw error;
        }
      },
      assertCanSend: () => {
        current();
        assertReady();
        stampWrite(check, !!latest);
      },
    });
  }

  assertCanSend(id, record, external) {
    const entry = this.entries()[id];
    const pending = entry?.failure?.external;
    if (external || competesWith(pending, record))
      throw Object.assign(Error('External revision differs from this publication'), {
        external: external ?? pending,
      });
    // A failed save can outlive the subscription lookup. Until replay,
    // a signed fork rules out either choice at its sequence or below.
    if (disputed(entry?.fork, record) || this.blocksSend(id, record))
      throw Object.assign(Error('Comparing signed post updates'), { transient: true });
  }

  async publish(id, record, magnet, operation, fresh, signal, recoveryError) {
    const { app } = this;
    // An interrupted lookup can still return a verified observation.
    // Let it finish recording that evidence before replaying pending writes.
    const verifying = this.interrupt(id);
    if (verifying) await waitFor(verifying, signal);
    await this.flushObservation(id);
    signal?.throwIfAborted();
    const entry = (this.entries()[id] ??= {});
    const previous = [entry.sending, entry.current].find((check) =>
      sameRecord(check?.record, record),
    );
    const sending = previous ?? { record, magnet, writers: [] };
    entry.sending = sending;

    if (previous?.writers.length && !previous.acceptedAt && this.requiresVerification()) {
      // Both PUTs may have reached Mainline even if neither reply arrived.
      // The final preflight already made a new, signature-checked lookup.
      const writers = new Set(sending.writers);
      if (writers.size >= 2 && sameRecord(fresh, record))
        return { acknowledged_nodes: 0, observed: fresh, sending };

      // A connected reader may already see the publication after a lost
      // acknowledgement. Otherwise retry the same record immediately.
      const observed = await this.lookup(id, identity(sending), signal, {
        exclude: writers,
        one: true,
        waitForProvider: false,
      }).catch((error) => {
        if (error.external || error.conflict || signal?.aborted) throw error;
        return null;
      });
      if (sameRecord(observed, record)) {
        return { acknowledged_nodes: 0, observed, sending };
      }
      if (observed) {
        const incoming = BigInt(observed.sequence);
        const signed = BigInt(record.sequence);
        if (incoming === signed)
          throw Object.assign(Error('Conflicting publications at the same sequence'), {
            external: observed,
          });
        if (incoming > signed)
          throw Object.assign(Error('External revision differs from this publication'), {
            external: observed,
          });
      }
    }

    if (recoveryError) throw recoveryError;
    const { acknowledged_nodes, trustedByConfiguration } = await this.put(
      id,
      sending,
      magnet,
      operation,
      { signal, prefer: new Set(sending.writers) },
    );
    // Only a matching lookup can supply an independent observation.
    return { acknowledged_nodes, trustedByConfiguration, sending };
  }

  // The completion write failed. Keep the public evidence with the existing
  // verification checkpoint so a later successful save also covers a restart.
  remember(id, operation, { receipt, external, error, transient }) {
    if (receipt) {
      const { sending, acknowledged_nodes, observed, trustedByConfiguration } = receipt;
      if (this.entries()[id]?.sending !== sending) return;
      sending.receipt = { operation, acknowledged_nodes, observed, trustedByConfiguration };
    } else if (external || (error && !transient)) {
      rememberFailure((this.entries()[id] ??= {}), { operation, error, transient, external });
    } else return;
    return true;
  }

  async preserve(id, operation, result) {
    if (this.remember(id, operation, result)) await this.saveEvidence(id);
  }

  async saveEvidence(id) {
    // A successful write can cover an older observation of the same post.
    // Only its own completion may clear the marker for the latest save.
    const attempt = Symbol();
    this.unsaved.set(id, attempt);
    try {
      await this.app.save();
      if (this.unsaved.get(id) === attempt) this.unsaved.delete(id);
    } catch {
      // The next normal save includes this evidence. Retry at shutdown
      // as well, even if the application has no more pending operations.
    }
  }

  async drain() {
    // Capture the jobs before close aborts producers and their finally
    // blocks remove them. A late ACK cannot complete a canceled publication,
    // but a verified external revision still fences an older signature.
    const jobs = Array.from(this.app.jobs, ([id, job]) => ({
      id,
      job,
      completed: !!job.result && !job.controller.signal.aborted,
    }));
    await Promise.allSettled([
      this.app.saving,
      ...(this.app.following?.lookups || []),
      ...(this.app.restorations?.running.values() || []),
      ...Array.from(this.running.values(), (controller) => controller.promise),
      ...jobs.filter(({ job }) => !job.result).map(({ job }) => job.promise),
    ]);
    for (const { id, job, completed } of jobs) {
      const post = this.app.domain.publishing.posts.find((p) => p.id === id);
      if (!post || !(job.result?.external || (completed && post.operation === job.operation)))
        continue;
      if (this.remember(id, job.operation, job.result)) this.unsaved.set(id, Symbol());
    }
    const entries = {};
    for (const [id, entry] of Object.entries(this.entries())) {
      // Storage is closed to ordinary RPCs. The final merge also carries
      // back a destination withdrawn before handing off to the provider.
      if (entry.fork || entry.current?.observation || this.unsaved.has(id)) entries[id] = entry;
    }
    if (Object.keys(entries).length) return entries;
  }

  savedReceipt(id, operation, record) {
    const sending = this.entries()[id]?.sending;
    if (
      sending?.receipt &&
      sending.receipt.operation === operation &&
      sameRecord(sending.record, record)
    )
      return { ...sending.receipt, sending };
  }

  pending(id, operation) {
    const entry = this.entries()[id];
    return (
      entry?.failure ||
      entry?.fork ||
      entry?.current?.observation ||
      (operation != null && entry?.sending?.receipt?.operation === operation)
    );
  }

  // Saved together with the Rust publication completion checkpoint.
  accept(id, receipt) {
    const entry = this.entries()[id];
    const sending = receipt.sending;
    if (!entry || entry.sending !== sending) return;
    // The receipt owns only the two delivery fields. A reader can add
    // independent evidence even after a trusted receipt removed the entry.
    const previous = structuredClone({ sending, current: entry.current });
    const rollback = () => {
      const restored = (this.entries()[id] ??= {});
      receipt.sending = previous.sending;
      restored.sending = previous.sending;
      if (previous.current) restored.current = previous.current;
      else delete restored.current;
    };
    delete entry.sending;
    delete sending.receipt;
    if (receipt.trustedByConfiguration) {
      delete entry.current;
      if (!entry.fork && !entry.failure) delete this.entries()[id];
      return rollback;
    }
    // Older receipts used true for both kinds of conflict. A fresh
    // acceptance may restart verification, but it is not an independent read.
    if (sending.conflict && sending.conflictSource !== 'signed') {
      clearConflict(sending);
      sending.due = Date.now();
    }
    sending.acceptedAt ??= Date.now();
    sending.attempt ??= 0;
    sending.due ??= sending.acceptedAt;
    if (sending.writers.length >= 2 && !sending.republishedAt) {
      sending.republishedAt = Date.now();
      sending.due = sending.republishedAt + PROPAGATION;
    }
    if (receipt.observed) sending.verified = true;
    entry.current = sending;
    return rollback;
  }

  status(post) {
    const check = this.entries()[post.id]?.current;
    if (!check || check.verified || String(check.record.sequence) !== post.published_sequence)
      return undefined;
    return check.conflict ? 'conflict' : 'pending';
  }

  tick() {
    const posts = this.app.domain.publishing.posts;
    for (const post of posts) {
      if (this.running.size >= 2) break;
      const check = this.entries()[post.id]?.current;
      if (
        !canVerify(post) ||
        !this.status(post) ||
        (check.conflict && check.conflictSource !== 'reported') ||
        check.observation ||
        check.due > Date.now() ||
        this.running.has(post.id)
      )
        continue;
      const controller = new AbortController();
      this.running.set(post.id, controller);
      controller.promise = this.verify(post.id, check, controller.signal)
        .catch((error) => {
          if (!controller.signal.aborted && !this.app.closed) this.app.warning(error);
        })
        .finally(() => {
          this.running.delete(post.id);
          this.app.changed();
        });
    }
  }

  recover() {
    for (const { current } of Object.values(this.entries())) {
      if (!current || current.verified || current.conflict || current.attempt < FAST.length)
        continue;
      const notBefore = current.republishedAt ? current.republishedAt + PROPAGATION : 0;
      current.due = Math.max(Date.now(), notBefore);
    }
  }

  // A signed conflict must also reach the durable author and subscription
  // state. If saving fails, replay the observation before any renewal PUT.
  async flushObservations() {
    for (const [id, entry] of Object.entries(this.entries())) {
      if (entry.failure || entry.fork || entry.current?.observation)
        await this.flushObservation(id);
    }
  }

  async flushFailure(id, entry) {
    const { failure } = entry;
    const post = this.app.domain.publishing.posts.find((p) => p.id === id);
    // Restart cancels unsigned jobs. A superseded operation cannot finish
    // another job, but a verified external revision can still advance it.
    const current = post?.operation === failure.operation && !failure.transient;
    if (!current && !failure.external) {
      delete entry.failure;
      return false;
    }
    const event = current
      ? { type: 'finished', id, ...failure }
      : { type: 'publication_observed', id, record: failure.external };
    await this.app.transition(
      { kind: 'event', event },
      {
        accept: () => consume(entry, 'failure', failure, rememberFailure),
      },
    );
    return true;
  }

  async observeFork(id, fork, external) {
    const entry = (this.entries()[id] ??= {});
    rememberFork(entry, fork);
    // One lookup can return both a disputed pair and a higher record.
    // Capture both before the first fallible write or shutdown boundary.
    if (external) this.remember(id, null, { external, transient: true });
    if (this.app.closed) return; // drain() commits the pair with the other evidence.
    try {
      await this.flushObservation(id);
    } catch (error) {
      if (entry.fork && !this.app.closed) await this.saveEvidence(id);
      throw error;
    }
  }

  async flushObservation(id) {
    const changed = await this.app.serializeCore(async () => {
      const entry = this.entries()[id];
      let applied = entry?.failure && (await this.flushFailure(id, entry));
      const fork = entry?.fork;
      if (fork) {
        const [record, other] = fork;
        await this.app.transition(
          { kind: 'event', event: { type: 'publication_observed', id, record, other } },
          {
            accept: () => consume(entry, 'fork', fork, rememberFork),
          },
        );
        applied = true;
      }
      const check = entry?.current;
      const record = check?.observation;
      if (!record) return applied;
      await this.app.transition(
        { kind: 'event', event: { type: 'publication_observed', id, record } },
        {
          accept: () => {
            const previous = check.conflict,
              source = check.conflictSource;
            setConflict(check, 'signed');
            delete check.observation;
            return () => {
              if (previous) setConflict(check, source);
              else clearConflict(check);
              check.observation = record;
            };
          },
        },
      );
      return true;
    });
    if (changed) await this.app.reconcile();
  }

  async observe(id, check, record) {
    const { app } = this;
    check.observation = record;
    try {
      await this.flushObservations();
    } catch (error) {
      // If applying the update was interrupted, preserve the signed input
      // in the existing verification checkpoint for replay on reopen.
      if (check.observation && !app.closed) await this.saveEvidence(id);
      throw error;
    }
  }

  async verify(id, check, signal) {
    const { app } = this;
    signal = app.network.signal(signal);
    const post = () => app.domain.publishing.posts.find((item) => item.id === id);
    const latest = (observation = false) => {
      const current = post();
      return (
        !signal.aborted &&
        !app.closed &&
        (observation ? current?.active : canVerify(current)) &&
        this.entries()[id]?.current === check &&
        current.published_sequence === String(check.record.sequence)
      );
    };
    if (!latest()) return;
    // Verify replies against the author's current identity. The saved
    // receipt alone cannot establish which post owns a newer revision.
    const request = identity({ record: check.record, magnet: post().magnet ?? check.magnet });
    const writers = new Set(check.writers);
    const supersedes = (record) => competesWith(record, check.record);
    const lookup = async (options = {}) => {
      try {
        return await this.lookup(id, request, signal, { one: true, ...options });
      } catch (error) {
        if (supersedes(error.external)) return error.external;
        throw error;
      }
    };
    let record;
    try {
      record = await lookup({ exclude: writers });
    } catch (error) {
      if (!latest()) return;
      if (error.conflict) {
        // A report without a signed record stops this attempt only.
        setConflict(check, 'reported');
        check.due = Date.now() + RENEWAL;
        await app.save();
        return;
      }
      if (
        writers.size >= 2 &&
        check.republishedAt &&
        Date.now() >= check.republishedAt + PROPAGATION
      ) {
        try {
          record = await lookup({ only: writers });
        } catch (fallback) {
          if (!latest()) return;
          if (fallback.conflict) setConflict(check, 'reported');
          check.due = Date.now() + RENEWAL;
          await app.save();
          return;
        }
      } else {
        // A missing second provider is not a negative DHT observation.
        check.due = Date.now() + (check.attempt < FAST.length ? PROPAGATION : RENEWAL);
        await app.save();
        return;
      }
    }
    // A restored receipt may describe another edition at this sequence.
    // It cannot confirm or dispute that edition. A newer signed result
    // still belongs to this post, independently of the receipt.
    if (record && latest()) {
      try {
        await this.checkSend(id, check.record);
      } catch (error) {
        if (error.external) {
          if (!supersedes(record) || BigInt(error.external.sequence) > BigInt(record.sequence))
            record = error.external;
        } else if (latest() && BigInt(record.sequence) <= BigInt(check.record.sequence)) {
          check.due = Date.now() + RENEWAL;
          await app.save();
          return;
        }
      }
    }
    // A new operation disables retries of the previous signature, but a
    // competing signed record still belongs to the same author.
    if (supersedes(record)) {
      if (latest(true)) await this.observe(id, check, record);
      else await this.preserve(id, null, { external: record, transient: true });
      return;
    }
    if (!latest()) return;
    if (check.conflictSource === 'reported') clearConflict(check);
    if (sameRecord(record, check.record)) check.verified = true;
    else if (++check.attempt < FAST.length) {
      check.due = Math.max(Date.now(), check.acceptedAt + FAST[check.attempt]);
    } else if (!check.republishedAt) {
      // Preserve a second source if available. A failed PUT can also
      // have reached the DHT, so count the destination before sending.
      try {
        await this.put(id, check, request.magnet, undefined, {
          signal,
          exclude: writers,
          one: true,
          latest,
        });
      } catch (error) {
        if (supersedes(error.external)) {
          if (latest(true)) return this.observe(id, check, error.external);
          return this.preserve(id, null, { external: error.external, transient: true });
        }
        if (!latest()) return;
        if (error.conflict) setConflict(check, 'reported');
        if (error.conflict || !check.republishedAt) check.due = Date.now() + RENEWAL;
      }
    } else check.due = Date.now() + RENEWAL;
    if (latest()) await app.save();
  }

  close() {
    for (const controller of this.running.values())
      controller.abort(Error('FeedTorrent is closed'));
  }
}
