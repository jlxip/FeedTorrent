use super::{ffi, LibtorrentBackend};
use feedtorrent_bep::bep44::*;
use std::{
    collections::{BTreeMap, HashMap},
    time::Instant,
};

/// A failed read can still prove a fork and a later, undisputed maximum.
/// Only a pair authenticated for the requested key is evidence of a fork.
pub struct DhtCompletion {
    pub event: DhtEvent,
    pub observation: Option<MutableRecord>,
    pub fork: Option<Box<[MutableRecord; 2]>>,
}

#[derive(Default)]
pub(super) struct DhtState {
    next: u64,
    closed: bool,
    requests: BTreeMap<u64, Pending>,
    targets: HashMap<Target, DhtRequestId>,
    events: Vec<DhtCompletion>,
}
struct Pending {
    request: DhtRequest,
    deadline: Instant,
    reported: bool,
    // The local reference is never a lookup result or a shared observation.
    comparison: Option<Box<MutableRecord>>,
    best: Option<MutableRecord>,
    disputed: Option<i64>,
    fork: Option<Box<[MutableRecord; 2]>>,
    immutable: Option<ImmutableItem>,
    error: Option<DhtError>,
}
impl DhtState {
    pub(super) fn contains_request(&self, id: u64) -> bool {
        self.requests.contains_key(&id)
    }

    // A pump in start_dht can complete another consumer's lookup. Hold
    // its target until both the traversal and delivery to the owner end,
    // so a queued put must recheck the signature on the next attempt.
    fn terminal(&mut self, mut pending: Pending, event: &ffi::NativeDhtEvent) {
        if !pending.reported {
            let result = pending.finish(event);
            self.events.push(pending.report(event.id, result));
        } else if !self.events.iter().any(|e| e.event.id.0 == event.id) {
            // The timeout was already delivered or the bridge cancelled.
            self.targets.remove(&pending.request.target());
        }
    }

    fn take_events(&mut self) -> Vec<DhtCompletion> {
        if !self.events.is_empty() {
            self.targets
                .retain(|_, id| self.requests.contains_key(&id.0));
        }
        std::mem::take(&mut self.events)
    }

    // Bridge replies bypass the actor's regular poll.
    fn bridge_delivered(&mut self, id: u64) {
        if !self.requests.contains_key(&id) {
            self.targets.retain(|_, current| current.0 != id);
        }
    }

    fn shared_mutable_observation(
        &self,
        key: &MutableKey,
    ) -> Option<Result<MutableRecord, DhtError>> {
        if self.closed {
            return None;
        }
        let id = self.targets.get(&key.target())?;
        let pending = self.requests.get(&id.0)?;
        if pending.reported {
            return None;
        }
        let candidate = match &pending.request {
            DhtRequest::GetMutable(expected) if expected == key => pending.best.as_ref(),
            DhtRequest::PutMutable(record) if record.key() == key => Some(record),
            _ => return None,
        };
        if let Some(error) = &pending.error {
            return Some(Err(error.clone()));
        }
        candidate.cloned().map(Ok)
    }
}
impl Pending {
    fn new(request: DhtRequest, deadline: Instant) -> Self {
        Self {
            request,
            deadline,
            reported: false,
            comparison: None,
            best: None,
            disputed: None,
            fork: None,
            immutable: None,
            error: None,
        }
    }

    // A terminal error belongs to the request. An authenticated observation
    // can still advance its owner's record, but cannot confirm the operation.
    fn report(&mut self, id: u64, result: Result<DhtOutcome, DhtError>) -> DhtCompletion {
        self.reported = true;
        let observation = self
            .best
            .take()
            .filter(|r| self.disputed.is_none_or(|seq| r.sequence() > seq));
        let result = if self.disputed.is_some() && result.is_err() {
            Err(DhtError::Conflict)
        } else {
            result
        };
        DhtCompletion {
            event: DhtEvent {
                id: DhtRequestId(id),
                result,
            },
            observation,
            fork: self.fork.take(),
        }
    }
    fn update(&mut self, event: &ffi::NativeDhtEvent) -> Result<(), DhtError> {
        if event.conflict {
            if !event.has_value {
                return Err(DhtError::Conflict);
            }
            self.disputed = self.disputed.max(Some(event.conflict_sequence));
        }
        if !event.has_value {
            return Ok(());
        }
        let value = BencodedValue::parse(&event.value).map_err(DhtError::InvalidRecord)?;
        match &self.request {
            DhtRequest::GetImmutable(target) => {
                self.immutable =
                    Some(ImmutableItem::verify(*target, value).map_err(DhtError::InvalidRecord)?);
            }
            DhtRequest::GetMutable(expected) => {
                let pk = event
                    .key
                    .as_slice()
                    .try_into()
                    .map_err(|_| DhtError::InvalidRecord(ValidationError::InvalidKey))?;
                let sig = event
                    .signature
                    .as_slice()
                    .try_into()
                    .map_err(|_| DhtError::InvalidRecord(ValidationError::InvalidSignature))?;
                let key =
                    MutableKey::new(pk, event.salt.clone()).map_err(DhtError::InvalidRecord)?;
                let record = MutableRecord::verify(key, event.sequence, value, sig)
                    .map_err(DhtError::InvalidRecord)?;
                record
                    .verify_for(expected)
                    .map_err(DhtError::InvalidRecord)?;
                // A higher head may already have arrived. Still compare the
                // exact revision of the catalog being downloaded.
                let previous = self
                    .comparison
                    .as_deref()
                    .filter(|known| {
                        known.sequence() == record.sequence() && known.value() != record.value()
                    })
                    .or(self.best.as_ref());
                match select_mutable(previous, record.clone()) {
                    Ok(next) => self.best = Some(next),
                    Err(ValidationError::Rollback) => {}
                    Err(ValidationError::Conflict) => {
                        let first = previous.expect("conflict with an earlier value");
                        self.disputed = self.disputed.max(Some(record.sequence()));
                        if self
                            .fork
                            .as_ref()
                            .is_none_or(|pair| pair[0].sequence() < record.sequence())
                        {
                            self.fork = Some(Box::new([first.clone(), record]));
                        }
                        return Err(DhtError::Conflict);
                    }
                    Err(error) => return Err(DhtError::InvalidRecord(error)),
                }
            }
            _ => return Err(DhtError::Backend("Unexpected lookup value".into())),
        }
        if event.conflict {
            return Err(DhtError::Conflict);
        }
        Ok(())
    }
    fn finish(&mut self, event: &ffi::NativeDhtEvent) -> Result<DhtOutcome, DhtError> {
        if let Some(error) = self.error.take() {
            return Err(error);
        }
        match &self.request {
            DhtRequest::GetImmutable(_) => Ok(DhtOutcome::Immutable(self.immutable.take())),
            DhtRequest::GetMutable(_) => Ok(DhtOutcome::Mutable(self.best.take())),
            _ if event.acknowledged_nodes == 0 => Err(DhtError::NoAcknowledgements),
            _ => Ok(DhtOutcome::Stored {
                target: self.request.target(),
                acknowledged_nodes: event.acknowledged_nodes,
            }),
        }
    }
}
impl LibtorrentBackend {
    /// Includes native traversals still draining after a reported timeout.
    pub fn dht_request_pending(&self, id: DhtRequestId) -> bool {
        self.dht.requests.contains_key(&id.0)
    }
    /// Best authenticated observation so far; does not consume or complete a request.
    /// Only the owning actor may inspect it. `poll_dht` still emits one final event.
    pub fn dht_mutable_observation(
        &self,
        id: DhtRequestId,
    ) -> Option<Result<MutableRecord, DhtError>> {
        let pending = self.dht.requests.get(&id.0)?;
        if pending.reported || !matches!(pending.request, DhtRequest::GetMutable(_)) {
            return None;
        }
        if let Some(error) = &pending.error {
            return Some(Err(error.clone()));
        }
        pending.best.clone().map(Ok)
    }
    /// Signed candidate from another active operation on this exact key/salt.
    /// Reads expose only authenticated observations; puts expose their verified
    /// signed input, not an acknowledgement or a claim of network freshness.
    /// Does not pump, consume events, complete or cancel the owning operation.
    pub fn dht_shared_mutable_observation(
        &self,
        key: &MutableKey,
    ) -> Option<Result<MutableRecord, DhtError>> {
        self.dht.shared_mutable_observation(key)
    }
    fn pump_dht(&mut self) {
        if self.dht.closed {
            return;
        }
        match self.session.pin_mut().dht_poll() {
            Ok(events) => {
                for event in events {
                    if let Some(mut pending) = self.dht.requests.remove(&event.id) {
                        if !pending.reported {
                            if let Err(error) = pending.update(&event) {
                                pending.error = Some(error);
                            }
                        }
                        if event.terminal {
                            self.dht.terminal(pending, &event);
                            self.session.pin_mut().dht_release(event.id);
                        } else {
                            self.dht.requests.insert(event.id, pending);
                        }
                    }
                }
            }
            Err(error) => {
                for (&id, pending) in &mut self.dht.requests {
                    if !pending.reported {
                        self.dht
                            .events
                            .push(pending.report(id, Err(DhtError::Backend(error.to_string()))));
                    }
                }
            }
        }
        let now = Instant::now();
        for (&id, pending) in &mut self.dht.requests {
            if !pending.reported && now >= pending.deadline {
                self.dht
                    .events
                    .push(pending.report(id, Err(DhtError::Timeout)));
            }
        }
    }
    pub(super) fn discard_bridge_operation(&mut self, id: u64) {
        if let Some(pending) = self.dht.requests.get_mut(&id) {
            // The traversal still owns the native key until the terminal alert.
            pending.reported = true;
        }
        self.dht.events.retain(|reply| reply.event.id.0 != id);
        self.dht.bridge_delivered(id);
    }
    pub(super) fn close_dht(&mut self) {
        if self.dht.closed {
            return;
        }
        self.dht.closed = true;
        for (id, mut pending) in std::mem::take(&mut self.dht.requests) {
            if !pending.reported {
                self.dht
                    .events
                    .push(pending.report(id, Err(DhtError::Closed)));
            }
            self.session.pin_mut().dht_release(id);
        }
        self.dht.targets.clear();
    }
    /// Keep a signed reference for detecting a conflicting reply to a GET.
    /// The reference is local only and cannot satisfy an empty read.
    pub fn start_dht_with_comparison(
        &mut self,
        request: DhtRequest,
        options: DhtOptions,
        comparison: Option<MutableRecord>,
    ) -> Result<DhtRequestId, DhtError> {
        self.pump_dht();
        if self.dht.closed {
            return Err(DhtError::Closed);
        }
        if options.timeout.is_zero() {
            return Err(DhtError::InvalidInput("Timeout must be positive".into()));
        }
        let deadline = Instant::now()
            .checked_add(options.timeout)
            .ok_or_else(|| DhtError::InvalidInput("Timeout too large".into()))?;
        if self.dht.targets.contains_key(&request.target()) {
            return Err(DhtError::Busy);
        }
        if !self.session.dht_ready() {
            return Err(DhtError::NotReady);
        }
        let next = self
            .dht
            .next
            .checked_add(1)
            .ok_or_else(|| DhtError::Backend("Request IDs exhausted".into()))?;
        let mut native = ffi::NativeDhtRequest {
            id: next,
            kind: 0,
            target: request.target().to_vec(),
            key: vec![],
            signature: vec![],
            salt: vec![],
            value: vec![],
            sequence: 0,
        };
        if let Some(record) = &comparison {
            let DhtRequest::GetMutable(key) = &request else {
                return Err(DhtError::InvalidInput(
                    "Comparison requires a mutable GET".into(),
                ));
            };
            record.verify_for(key).map_err(DhtError::InvalidRecord)?;
            native.value = record.value().as_bytes().to_vec();
            native.sequence = record.sequence();
        }
        match &request {
            DhtRequest::GetImmutable(_) => {}
            DhtRequest::GetMutable(key) => {
                native.kind = 1;
                native.key = key.public_key().to_vec();
                native.salt = key.salt().to_vec();
            }
            DhtRequest::PutImmutable(item) => {
                native.kind = 2;
                native.value = item.value().as_bytes().to_vec();
            }
            DhtRequest::PutMutable(item) => {
                native.kind = 3;
                native.key = item.key().public_key().to_vec();
                native.salt = item.key().salt().to_vec();
                native.value = item.value().as_bytes().to_vec();
                native.signature = item.signature().to_vec();
                native.sequence = item.sequence();
            }
        }
        self.session
            .pin_mut()
            .dht_start(&native)
            .map_err(|e| DhtError::Backend(e.to_string()))?;
        self.dht.next = next;
        self.dht
            .targets
            .insert(request.target(), DhtRequestId(next));
        let mut pending = Pending::new(request, deadline);
        pending.comparison = comparison.map(Box::new);
        self.dht.requests.insert(next, pending);
        Ok(DhtRequestId(next))
    }
}

impl DhtBackend for LibtorrentBackend {
    fn start_dht(
        &mut self,
        request: DhtRequest,
        options: DhtOptions,
    ) -> Result<DhtRequestId, DhtError> {
        self.start_dht_with_comparison(request, options, None)
    }
    fn poll_dht(&mut self) -> Vec<DhtEvent> {
        self.poll_dht_with_observations()
            .into_iter()
            .map(|reply| reply.event)
            .collect()
    }
}

impl LibtorrentBackend {
    /// Like poll_dht, retaining verified evidence on failed mutable reads.
    /// Successful reads carry their value in the event.
    pub fn poll_dht_with_observations(&mut self) -> Vec<DhtCompletion> {
        self.poll_dht_with_publications().0
    }

    /// Return confirmed bridge writes with this batch. Standalone DHT clients
    /// that do not track subscriptions need not maintain a notification queue.
    pub fn poll_dht_with_publications(&mut self) -> (Vec<DhtCompletion>, Vec<MutableRecord>) {
        let published = self.poll_bridge();
        (self.dht.take_events(), published)
    }

    /// Service the bridge between actor ticks. Other consumers retain all
    /// their queued completions until the next regular poll_dht.
    pub fn poll_bridge(&mut self) -> Vec<MutableRecord> {
        let mut published = Vec::new();
        self.start_bridge_operations();
        self.pump_dht();
        let mut events = std::mem::take(&mut self.dht.events);
        events.retain(|reply| {
            let event = &reply.event;
            let handled = self.finish_bridge_operation(event.id, &event.result, &mut published);
            if handled {
                self.dht.bridge_delivered(event.id.0);
            }
            !handled
        });
        self.observe_bridge_reads();
        self.dht.events = events;
        published
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn native(record: Option<&MutableRecord>, terminal: bool) -> ffi::NativeDhtEvent {
        ffi::NativeDhtEvent {
            id: 1,
            terminal,
            has_value: record.is_some(),
            value: record
                .map(|r| r.value().as_bytes().to_vec())
                .unwrap_or_default(),
            key: record
                .map(|r| r.key().public_key().to_vec())
                .unwrap_or_default(),
            signature: record.map(|r| r.signature().to_vec()).unwrap_or_default(),
            salt: record.map(|r| r.key().salt().to_vec()).unwrap_or_default(),
            sequence: record.map(|r| r.sequence()).unwrap_or_default(),
            acknowledged_nodes: 0,
            conflict: false,
            conflict_sequence: 0,
        }
    }
    #[test]
    fn a_terminal_observation_blocks_a_competing_put_until_delivery() {
        let signer = Bep44Signer::from_seed(&[9; 32]);
        let sign = |seq, salt| {
            signer
                .sign(
                    BencodedValue::bytestring(b"catalog").unwrap(),
                    seq,
                    vec![salt],
                )
                .unwrap()
        };
        let high = sign(9, 1);
        let put = DhtRequest::PutMutable(sign(2, 1));
        let other = DhtRequest::PutMutable(sign(2, 2));
        for timeout in [false, true] {
            for drain_first in [false, true] {
                let mut state = DhtState::default();
                let mut end = native(Some(&high), true);
                end.id = 57;
                let request = DhtRequest::GetMutable(high.key().clone());
                state.targets.insert(request.target(), DhtRequestId(end.id));
                let mut pending = Pending::new(request, Instant::now());
                pending.update(&end).unwrap();
                if timeout {
                    state
                        .events
                        .push(pending.report(end.id, Err(DhtError::Timeout)));
                    if drain_first {
                        state.requests.insert(end.id, pending);
                        assert_eq!(state.take_events()[0].observation.as_ref(), Some(&high));
                        assert!(state.targets.contains_key(&put.target()));
                        pending = state.requests.remove(&end.id).unwrap();
                    }
                }
                // A pump inside start_dht may free the native traversal
                // before the actor has processed the returned signature.
                state.terminal(pending, &end);
                assert!(!state.targets.contains_key(&other.target()));
                if timeout && drain_first {
                    assert!(state.take_events().is_empty());
                } else {
                    assert!(state.targets.contains_key(&put.target()));
                    let events = state.take_events();
                    assert_eq!(events.len(), 1);
                    let DhtCompletion {
                        event,
                        observation: observed,
                        ..
                    } = &events[0];
                    if timeout {
                        assert_eq!(event.result, Err(DhtError::Timeout));
                        assert_eq!(observed.as_ref(), Some(&high));
                    } else {
                        assert_eq!(event.result, Ok(DhtOutcome::Mutable(Some(high.clone()))));
                    }
                }
                assert!(!state.targets.contains_key(&put.target()));
            }
        }
    }

    #[test]
    fn delivering_a_bridge_result_leaves_other_consumers_and_draining_targets_busy() {
        let mut state = DhtState::default();
        for n in 1..=3u8 {
            state.targets.insert([n; 20], DhtRequestId(n as u64));
        }
        state.requests.insert(
            3,
            Pending::new(DhtRequest::GetImmutable([3; 20]), Instant::now()),
        );
        state.bridge_delivered(1);
        state.bridge_delivered(3);
        assert!(!state.targets.contains_key(&[1; 20]));
        assert!(state.targets.contains_key(&[2; 20]));
        assert!(state.targets.contains_key(&[3; 20]));
    }

    #[test]
    fn final_mutable_alert_cannot_discard_a_better_candidate() {
        let signer = Bep44Signer::from_seed(&[9; 32]);
        let value = BencodedValue::bytestring(b"one").unwrap();
        let high = signer.sign(value.clone(), 9, vec![]).unwrap();
        let low = signer.sign(value, 2, vec![]).unwrap();
        for final_record in [Some(&low), None] {
            let mut pending =
                Pending::new(DhtRequest::GetMutable(high.key().clone()), Instant::now());
            pending.update(&native(Some(&high), false)).unwrap();
            let end = native(final_record, true);
            pending.update(&end).unwrap();
            assert_eq!(
                pending.finish(&end).unwrap(),
                DhtOutcome::Mutable(Some(high.clone()))
            );
        }
    }
    #[test]
    fn a_failed_traversal_keeps_its_verified_observation_for_the_owner() {
        let signer = Bep44Signer::from_seed(&[9; 32]);
        let high = signer
            .sign(BencodedValue::bytestring(b"nine").unwrap(), 9, vec![])
            .unwrap();
        let id = DhtRequestId(1);
        let mut pending = Pending::new(DhtRequest::GetMutable(high.key().clone()), Instant::now());
        pending.update(&native(Some(&high), false)).unwrap();
        let DhtCompletion {
            event, observation, ..
        } = pending.report(id.0, Err(DhtError::Timeout));
        assert!(pending.reported);
        assert_eq!(event.id, id);
        assert_eq!(event.result, Err(DhtError::Timeout));
        assert_eq!(observation, Some(high));
    }
    #[test]
    fn an_advance_beyond_a_fork_survives_separate_and_coalesced_alerts() {
        let signer = Bep44Signer::from_seed(&[9; 32]);
        let sign = |seq, value: &[u8]| {
            signer
                .sign(BencodedValue::bytestring(value).unwrap(), seq, vec![])
                .unwrap()
        };
        let a = sign(9, b"a");
        let b = sign(9, b"b");
        let high = sign(10, b"ten");
        for (first, second) in [(&a, &b), (&b, &a)] {
            for coalesced in [false, true] {
                for higher in [None, Some(&high)] {
                    let mut pending =
                        Pending::new(DhtRequest::GetMutable(a.key().clone()), Instant::now());
                    if coalesced {
                        let mut event = native(higher.or(Some(first)), true);
                        event.conflict = true;
                        event.conflict_sequence = 9;
                        pending.error = pending.update(&event).err();
                    } else {
                        pending.update(&native(Some(first), false)).unwrap();
                        pending.error = pending.update(&native(Some(second), false)).err();
                        pending.update(&native(higher, true)).unwrap();
                    }
                    let result = pending.finish(&native(None, true));
                    let reply = pending.report(1, result);
                    assert_eq!(reply.event.result, Err(DhtError::Conflict));
                    assert_eq!(reply.observation.as_ref(), higher);
                    if coalesced {
                        // A status bit alone supplies no second signature.
                        assert!(reply.fork.is_none());
                    } else {
                        assert_eq!(*reply.fork.unwrap(), [first.clone(), second.clone()]);
                    }
                }
            }
        }
    }
    #[test]
    fn comparing_a_pending_catalog_neither_seeds_a_get_nor_hides_a_higher_reply() {
        let signer = Bep44Signer::from_seed(&[9; 32]);
        let sign = |seq, value: &[u8]| {
            signer
                .sign(BencodedValue::bytestring(value).unwrap(), seq, vec![])
                .unwrap()
        };
        let local = sign(9, b"downloading");
        let other = sign(9, b"other");
        let high = sign(12, b"latest");
        let read = |events: Vec<ffi::NativeDhtEvent>| {
            let mut pending =
                Pending::new(DhtRequest::GetMutable(local.key().clone()), Instant::now());
            pending.comparison = Some(Box::new(local.clone()));
            for event in events {
                if let Err(error) = pending.update(&event) {
                    pending.error = Some(error);
                }
            }
            let result = pending.finish(&native(None, true));
            pending.report(1, result)
        };
        for reply in [None, Some(&local), Some(&high)] {
            let completed = read(vec![native(reply, true)]);
            assert_eq!(
                completed.event.result,
                Ok(DhtOutcome::Mutable(reply.cloned()))
            );
            assert!(completed.fork.is_none() && completed.observation.is_none());
        }
        let mut invalid = native(Some(&other), true);
        invalid.signature[0] ^= 1;
        let completed = read(vec![invalid]);
        assert!(matches!(
            completed.event.result,
            Err(DhtError::InvalidRecord(_))
        ));
        assert!(completed.fork.is_none() && completed.observation.is_none());
        for replies in [vec![&other], vec![&high, &other], vec![&other, &high]] {
            let completed = read(replies.iter().map(|r| native(Some(r), false)).collect());
            assert_eq!(completed.event.result, Err(DhtError::Conflict));
            assert_eq!(*completed.fork.unwrap(), [local.clone(), other.clone()]);
            assert_eq!(
                completed.observation.as_ref(),
                replies.contains(&&high).then_some(&high)
            );
        }
    }
    #[test]
    fn only_a_verified_pair_survives_a_failed_traversal_as_a_fork() {
        let signer = Bep44Signer::from_seed(&[9; 32]);
        let sign = |value: &[u8]| {
            signer
                .sign(BencodedValue::bytestring(value).unwrap(), 9, vec![])
                .unwrap()
        };
        let a = sign(b"a");
        let b = sign(b"b");
        for valid in [false, true] {
            let mut pending = Pending::new(DhtRequest::GetMutable(a.key().clone()), Instant::now());
            pending.update(&native(Some(&a), false)).unwrap();
            let mut second = native(Some(&b), false);
            if !valid {
                second.signature[0] ^= 1;
            }
            pending.error = pending.update(&second).err();
            let reply = pending.report(1, Err(DhtError::Timeout));
            if valid {
                assert_eq!(reply.event.result, Err(DhtError::Conflict));
                assert!(reply.observation.is_none());
                assert_eq!(*reply.fork.unwrap(), [a.clone(), b.clone()]);
            } else {
                assert_eq!(reply.event.result, Err(DhtError::Timeout));
                assert_eq!(reply.observation.as_ref(), Some(&a));
                assert!(reply.fork.is_none());
            }
        }
    }

    #[test]
    fn shared_get_and_put_candidates_keep_their_owner_and_exact_identity() {
        let signer = Bep44Signer::from_seed(&[9; 32]);
        let record = signer
            .sign(BencodedValue::bytestring(b"one").unwrap(), 9, vec![1])
            .unwrap();
        let wrong = MutableKey::new(signer.public_key(), vec![2]).unwrap();
        for put in [false, true] {
            let mut state = DhtState::default();
            state.targets.insert(record.key().target(), DhtRequestId(1));
            let mut pending = Pending::new(
                if put {
                    DhtRequest::PutMutable(record.clone())
                } else {
                    DhtRequest::GetMutable(record.key().clone())
                },
                Instant::now(),
            );
            if !put {
                assert!(pending.best.is_none());
                pending.update(&native(Some(&record), false)).unwrap();
            }
            state.requests.insert(1, pending);
            state.events.push(DhtCompletion {
                event: DhtEvent {
                    id: DhtRequestId(99),
                    result: Err(DhtError::Busy),
                },
                observation: None,
                fork: None,
            });
            for _ in 0..3 {
                assert_eq!(
                    state.shared_mutable_observation(record.key()),
                    Some(Ok(record.clone()))
                );
            }
            assert_eq!(state.events.len(), 1);
            assert_eq!(state.requests.len(), 1);
            // Even a forced target collision cannot cross the public-key/salt boundary.
            state.targets.insert(wrong.target(), DhtRequestId(1));
            assert_eq!(state.shared_mutable_observation(&wrong), None);
            state.requests.get_mut(&1).unwrap().error = Some(DhtError::Conflict);
            assert_eq!(
                state.shared_mutable_observation(record.key()),
                Some(Err(DhtError::Conflict))
            );
            state.requests.get_mut(&1).unwrap().reported = true;
            assert_eq!(state.shared_mutable_observation(record.key()), None);
            state.requests.get_mut(&1).unwrap().reported = false;
            state.closed = true;
            assert_eq!(state.shared_mutable_observation(record.key()), None);
        }
    }
    #[test]
    fn invalid_native_signature_is_never_a_shared_observation() {
        let record = Bep44Signer::from_seed(&[9; 32])
            .sign(BencodedValue::bytestring(b"one").unwrap(), 9, vec![])
            .unwrap();
        let mut pending =
            Pending::new(DhtRequest::GetMutable(record.key().clone()), Instant::now());
        let mut forged = native(Some(&record), false);
        forged.signature[0] ^= 1;
        pending.error = Some(pending.update(&forged).unwrap_err());
        assert!(pending.best.is_none());
        let mut state = DhtState::default();
        state.targets.insert(record.key().target(), DhtRequestId(1));
        state.requests.insert(1, pending);
        assert!(matches!(
            state.shared_mutable_observation(record.key()),
            Some(Err(DhtError::InvalidRecord(_)))
        ));
    }
}
