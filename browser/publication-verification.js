const FAST = [0, 15_000, 60_000];
const PROPAGATION = 15_000;
const RENEWAL = 900_000;
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

function sameRecord(a, b) {
    return a && b && String(a.sequence) === String(b.sequence)
        && ['key', 'salt', 'signature', 'value'].every(field => hex(a[field]) === hex(b[field]));
}

function identity({record, magnet}) {
    return {key: hex(record.key), salt: hex(record.salt), magnet};
}

export class PublicationVerification {
    constructor(app) {
        this.app = app;
        this.running = new Map();
        // Older checkpoints recorded the destinations but not the send time.
        this.loadedAt = Date.now();
    }

    entries() {
        return this.app.data.publication_checks;
    }

    requiresVerification() {
        return !this.app.network.manual() || this.app.domain.settings.browser_gateways?.length !== 1;
    }

    interrupt(id) {
        this.running.get(id)?.abort(Error('Publication changed'));
    }

    async freshLookup(id, record, magnet) {
        const sending = this.entries()[id]?.sending;
        if (sending && sameRecord(sending.record, record) && new Set(sending.writers).size >= 2) {
            const remaining = (sending.sentAt ?? this.loadedAt) + PROPAGATION - Date.now();
            if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(remaining, PROPAGATION)));
        }
        return this.app.network.lookup(identity({record, magnet}));
    }

    async publish(id, record, magnet, operation, fresh) {
        const {app} = this;
        this.interrupt(id);
        const entry = this.entries()[id] ??= {};
        const previous = [entry.sending, entry.current].find(check => sameRecord(check?.record, record));
        const sending = previous ?? {record, magnet, writers: []};
        entry.sending = sending;

        if (previous?.writers.length && !previous.acceptedAt && this.requiresVerification()) {
            // Both PUTs may have reached Mainline even if neither reply arrived.
            // The final preflight already made a new, signature-checked lookup.
            const writers = new Set(sending.writers);
            if (writers.size >= 2 && sameRecord(fresh, record))
                return {acknowledged_nodes: 0, observed: fresh, sending};

            // A connected reader may already see the publication after a lost
            // acknowledgement. Otherwise retry the same record immediately.
            const observed = await app.network.lookup(identity(sending), undefined, {
                exclude: writers, one: true, waitForProvider: false,
            }).catch(error => {
                if (error.conflict) throw error;
                return null;
            });
            if (sameRecord(observed, record)) {
                return {acknowledged_nodes: 0, observed, sending};
            }
            if (observed && BigInt(observed.sequence) >= BigInt(record.sequence))
                throw Object.assign(Error('External revision differs from this publication'), {external: observed});
        }

        const result = await app.network.put(record, magnet, {
            prefer: new Set(sending.writers),
            beforeSend: async provider => {
                await app.storage.wasm({op: 'app_job', id, operation, remote: null});
                if (!sending.writers.includes(provider)) sending.writers.push(provider);
                sending.sentAt = Date.now();
                await app.save();
            },
        });
        return {...result, sending};
    }

    // Saved together with the Rust publication completion checkpoint.
    accept(id, receipt) {
        const entry = this.entries()[id];
        const sending = receipt.sending;
        if (!entry || entry.sending !== sending) return;
        delete entry.sending;
        if (receipt.trustedByConfiguration) {
            delete this.entries()[id];
            return;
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
            if (!post.active || post.operation != null || !this.status(post) || check.conflict
                || check.due > Date.now() || this.running.has(post.id)) continue;
            const controller = new AbortController();
            this.running.set(post.id, controller);
            void this.verify(post.id, check, controller.signal).catch(error => {
                if (!controller.signal.aborted && !this.app.closed) this.app.warning(error);
            }).finally(() => {
                this.running.delete(post.id);
                this.app.changed();
            });
        }
    }

    recover() {
        for (const {current} of Object.values(this.entries())) {
            if (!current || current.verified || current.conflict || current.attempt < FAST.length) continue;
            const notBefore = current.republishedAt ? current.republishedAt + PROPAGATION : 0;
            current.due = Math.max(Date.now(), notBefore);
        }
    }

    async verify(id, check, signal) {
        const {app} = this;
        const latest = () => !signal.aborted && !app.closed
            && this.entries()[id]?.current === check
            && app.domain.publishing.posts.find(post => post.id === id)?.published_sequence === String(check.record.sequence);
        if (!latest()) return;
        const request = identity(check);
        const writers = new Set(check.writers);
        const lookup = (options = {}) => app.network.lookup(request, signal, {one: true, ...options});
        let record;
        try {
            record = await lookup({exclude: writers});
        } catch (error) {
            if (!latest()) return;
            if (error.conflict) {
                check.conflict = true;
                await app.save();
                return;
            }
            if (writers.size >= 2 && check.republishedAt && Date.now() >= check.republishedAt + PROPAGATION) {
                try { record = await lookup({only: writers}); }
                catch (fallback) {
                    if (fallback.conflict) check.conflict = true;
                    check.due = Date.now() + RENEWAL;
                    if (latest()) await app.save();
                    return;
                }
            } else {
                // A missing second provider is not a negative DHT observation.
                check.due = Date.now() + (check.attempt < FAST.length ? PROPAGATION : RENEWAL);
                await app.save();
                return;
            }
        }
        if (!latest()) return;
        if (sameRecord(record, check.record)) check.verified = true;
        else if (record && BigInt(record.sequence) >= BigInt(check.record.sequence)) check.conflict = true;
        else if (++check.attempt < FAST.length) {
            check.due = Math.max(Date.now(), check.acceptedAt + FAST[check.attempt]);
        } else if (!check.republishedAt) {
            // Preserve a second source if available. A failed PUT can also
            // have reached the DHT, so count the destination before sending.
            try {
                await app.network.put(check.record, check.magnet, {
                    signal, exclude: writers, one: true,
                    beforeSend: async provider => {
                        if (!latest()) throw Error('Publication changed');
                        check.writers.push(provider);
                        check.republishedAt = Date.now();
                        check.due = check.republishedAt + PROPAGATION;
                        await app.save();
                    },
                });
            } catch (error) {
                if (!latest()) return;
                if (error.conflict) check.conflict = true;
                if (!check.republishedAt) check.due = Date.now() + RENEWAL;
            }
        } else check.due = Date.now() + RENEWAL;
        if (latest()) await app.save();
    }

    close() {
        for (const controller of this.running.values()) controller.abort(Error('FeedTorrent is closed'));
    }
}
