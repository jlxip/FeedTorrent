use super::{error, ffi, LibtorrentBackend};
use feedtorrent_bep::{
    bep44::{
        BencodedValue, DhtBackend, DhtError, DhtOptions, DhtOutcome, DhtRequest, DhtRequestId,
        MutableKey, MutableRecord,
    },
    bep46::TorrentPointer,
    Result,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};

const METAINFO: &[u8] = include_bytes!("../../../client/dht-control.torrent");
const MAX_PENDING: usize = 8;
const TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Default)]
pub(super) struct Bridge {
    mode: Option<bool>,
    operations: BTreeMap<u64, BridgeOperation>,
    // Cancelled and timed-out work still owns native resources until terminal.
    in_flight: BTreeSet<u64>,
}

impl Bridge {
    fn retain_pending(&mut self, mut native_pending: impl FnMut(u64) -> bool) {
        self.in_flight
            .retain(|id| self.operations.contains_key(id) || native_pending(*id));
    }

    fn has_capacity(&self) -> bool {
        self.in_flight.len() < MAX_PENDING
    }
}

struct BridgeOperation {
    token: u64,
    publication: Option<MutableRecord>,
    observed: Option<MutableRecord>,
}

fn parse_operation(input: ffi::BridgeRequest) -> Option<DhtRequest> {
    let key = MutableKey::new(input.key.try_into().ok()?, input.salt).ok()?;
    if !input.publish {
        return Some(DhtRequest::GetMutable(key));
    }
    let text = std::str::from_utf8(&input.sequence).ok()?;
    let sequence: i64 = text.parse().ok()?;
    if sequence < 0 || sequence.to_string() != text {
        return None;
    }
    let record = MutableRecord::verify(
        key.clone(),
        sequence,
        BencodedValue::parse(&input.value).ok()?,
        input.signature.try_into().ok()?,
    )
    .ok()?;
    TorrentPointer::from_record(&key, record.clone()).ok()?;
    Some(DhtRequest::PutMutable(record))
}

impl LibtorrentBackend {
    /// Register the owning actor once for this session. Notifications
    /// are advisory and coalesce on the actor's bounded wake channel.
    pub fn set_bridge_wake(&mut self, wake: std::sync::mpsc::SyncSender<()>) -> Result<()> {
        self.session
            .pin_mut()
            .set_bridge_wake(Box::new(super::bridge::BridgeWake(wake)))
            .map_err(error)
    }

    pub fn configure_bridge(&mut self, mode: Option<bool>) -> Result<()> {
        if self.bridge.mode == mode {
            return Ok(());
        }
        self.stop_bridge();
        if let Some(allow_publish) = mode {
            self.session
                .pin_mut()
                .start_bridge(METAINFO, allow_publish)
                .map_err(error)?;
            self.bridge.mode = mode;
        }
        Ok(())
    }

    pub(super) fn stop_bridge(&mut self) {
        self.session.pin_mut().stop_bridge();
        self.bridge.mode = None;
        for (id, _) in std::mem::take(&mut self.bridge.operations) {
            self.discard_bridge_operation(id);
        }
    }

    pub(super) fn start_bridge_operations(&mut self) {
        self.bridge
            .retain_pending(|id| self.dht.contains_request(id));
        let Some(allow_publish) = self.bridge.mode else {
            return;
        };
        let cancelled: Vec<_> = self
            .bridge
            .operations
            .iter()
            .filter_map(|(&id, operation)| {
                (operation.publication.is_none() && !self.session.bridge_pending(operation.token))
                    .then_some(id)
            })
            .collect();
        for id in cancelled {
            self.bridge.operations.remove(&id);
            self.discard_bridge_operation(id);
        }
        for request in self.session.pin_mut().bridge_requests_poll() {
            let token = request.token;
            let response = if !self.bridge.has_capacity() {
                "busy"
            } else if request.publish && !allow_publish {
                "forbidden"
            } else if let Some(request) = parse_operation(request) {
                let publication = match &request {
                    DhtRequest::PutMutable(record) => Some(record.clone()),
                    _ => None,
                };
                match self.start_dht(request, DhtOptions { timeout: TIMEOUT }) {
                    Ok(id) => {
                        self.bridge.in_flight.insert(id.0);
                        self.bridge.operations.insert(
                            id.0,
                            BridgeOperation {
                                token,
                                publication,
                                observed: None,
                            },
                        );
                        continue;
                    }
                    Err(DhtError::Busy) => "busy",
                    Err(_) => "error",
                }
            } else {
                "invalid"
            };
            self.bridge_response(token, response, None, None);
        }
    }

    pub(super) fn finish_bridge_operation(
        &mut self,
        id: DhtRequestId,
        result: &std::result::Result<DhtOutcome, DhtError>,
        published: &mut Vec<MutableRecord>,
    ) -> bool {
        let Some(BridgeOperation {
            token, publication, ..
        }) = self.bridge.operations.remove(&id.0)
        else {
            return false;
        };
        match result {
            Ok(DhtOutcome::Mutable(Some(record))) => {
                self.bridge_response(token, "ok", Some(record), None)
            }
            Ok(DhtOutcome::Mutable(None)) => self.bridge_response(token, "missing", None, None),
            Ok(DhtOutcome::Stored {
                target,
                acknowledged_nodes,
            }) => {
                if let Some(record) = publication {
                    published.push(record);
                }
                self.bridge_response(token, "stored", None, Some((target, *acknowledged_nodes)))
            }
            Err(DhtError::Conflict) => self.bridge_response(token, "conflict", None, None),
            Err(DhtError::Timeout) => self.bridge_response(token, "timeout", None, None),
            _ => self.bridge_response(token, "error", None, None),
        }
        true
    }

    pub(super) fn observe_bridge_reads(&mut self) {
        let observations: Vec<_> = self
            .bridge
            .operations
            .iter()
            .filter_map(|(&id, operation)| {
                let record = self.dht_mutable_observation(DhtRequestId(id))?.ok()?;
                (operation.observed.as_ref() != Some(&record)).then_some((
                    id,
                    operation.token,
                    record,
                ))
            })
            .collect();
        for (id, token, record) in observations {
            self.bridge_response(token, "record", Some(&record), None);
            if let Some(operation) = self.bridge.operations.get_mut(&id) {
                operation.observed = Some(record);
            }
        }
    }

    fn bridge_response(
        &mut self,
        token: u64,
        status: &str,
        record: Option<&MutableRecord>,
        stored: Option<(&[u8; 20], u32)>,
    ) {
        self.session.pin_mut().bridge_reply(&ffi::BridgeResult {
            token,
            status: status.into(),
            target: stored.map_or_else(Vec::new, |(target, _)| target.to_vec()),
            acknowledgements: stored.map_or(0, |(_, count)| count),
            sequence: record.map_or(0, MutableRecord::sequence),
            signature: record.map_or_else(Vec::new, |r| r.signature().to_vec()),
            value: record.map_or_else(Vec::new, |r| r.value().as_bytes().to_vec()),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelled_and_timed_out_work_retains_capacity_until_native_terminal() {
        let mut bridge = Bridge::default();
        let mut native_pending = BTreeSet::new();
        for id in 0..MAX_PENDING as u64 {
            native_pending.insert(id);
            bridge.in_flight.insert(id);
            bridge.operations.insert(
                id,
                BridgeOperation {
                    token: id,
                    publication: None,
                    observed: None,
                },
            );
        }
        assert!(!bridge.has_capacity());
        // A disconnected recipient, timeout, or mode change removes the
        // consumer, but the synthetic native backend has not finished yet.
        bridge.operations.clear();
        bridge.retain_pending(|id| native_pending.contains(&id));
        assert!(!bridge.has_capacity());
        native_pending.remove(&0);
        bridge.retain_pending(|id| native_pending.contains(&id));
        assert!(bridge.has_capacity());
        assert_eq!(bridge.in_flight.len(), MAX_PENDING - 1);
        // Unrelated backend work neither owns nor releases bridge capacity.
        native_pending.insert(100);
        bridge.retain_pending(|id| native_pending.contains(&id));
        assert!(!bridge.in_flight.contains(&100));
    }
}
