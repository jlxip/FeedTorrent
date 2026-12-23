use super::{error, ffi, LibtorrentBackend};
use feedtorrent_bep::{
    bep44::{
        BencodedValue, DhtBackend, DhtError, DhtOptions, DhtOutcome, DhtRequest, DhtRequestId,
        MutableKey, MutableRecord,
    },
    bep46::TorrentPointer,
    Result,
};
use std::{collections::BTreeMap, time::Duration};

const METAINFO: &[u8] = include_bytes!("../../../../app/browser/dht-control.torrent");
const MAX_PENDING: usize = 8;
const TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Default)]
pub(super) struct Bridge {
    mode: Option<bool>,
    operations: BTreeMap<u64, BridgeOperation>,
}

struct BridgeOperation {
    token: u64,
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
        let Some(allow_publish) = self.bridge.mode else {
            return;
        };
        let cancelled: Vec<_> = self
            .bridge
            .operations
            .iter()
            .filter_map(|(&id, operation)| {
                (!self.session.bridge_pending(operation.token)).then_some(id)
            })
            .collect();
        for id in cancelled {
            self.bridge.operations.remove(&id);
            self.discard_bridge_operation(id);
        }
        for request in self.session.pin_mut().bridge_requests_poll() {
            let token = request.token;
            let response = if self.bridge.operations.len() >= MAX_PENDING {
                "busy"
            } else if request.publish && !allow_publish {
                "forbidden"
            } else if let Some(request) = parse_operation(request) {
                match self.start_dht(request, DhtOptions { timeout: TIMEOUT }) {
                    Ok(id) => {
                        self.bridge.operations.insert(
                            id.0,
                            BridgeOperation {
                                token,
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
    ) -> bool {
        let Some(BridgeOperation { token, .. }) = self.bridge.operations.remove(&id.0) else {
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
            }) => self.bridge_response(token, "stored", None, Some((target, *acknowledged_nodes))),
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
