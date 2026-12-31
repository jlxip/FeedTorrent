//! Merge a Settings form against the live registry before touching the network or storage.
use super::*;

#[derive(Debug)]
pub(super) struct Conflict {
    field: &'static str,
    current: Box<Settings>,
}

impl std::fmt::Display for Conflict {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let field = match self.field {
            "download_dir" => "The download folder",
            "peer_port" => "The listening port",
            "dht_bridge" => "The DHT bridge",
            "dht_gateway" => "The gateway address",
            "webtorrent_trackers" => "The tracker list",
            "webtorrent_stun_server" => "The STUN server",
            _ => "Settings",
        };
        write!(
            out,
            "{field} changed in another window. Edit it again before saving."
        )
    }
}
impl std::error::Error for Conflict {}

impl Conflict {
    pub(super) fn response(&self) -> Response {
        (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": self.to_string(),
                "configuration_conflict": self.field,
                "settings": self.current,
            })),
        )
            .into_response()
    }
}

// Matching values in the two form snapshots are not edits by this tab.
// A concurrent edit with the same result is already satisfied.
fn edit<T: Eq + Clone>(
    live: &T,
    before: T,
    after: &mut T,
    field: &'static str,
) -> std::result::Result<(), &'static str> {
    if before == *after {
        after.clone_from(live);
    } else if before != *live && *after != *live {
        return Err(field);
    }
    Ok(())
}

pub(super) fn merge(
    current: &Settings,
    before: Settings,
    mut after: Settings,
    reviewing: bool,
) -> Result<Settings> {
    // An unreviewed save may update other settings, never the download root.
    anyhow::ensure!(
        reviewing || before.download_dir == after.download_dir,
        "Review the download folder before changing it."
    );
    let apply = || {
        // Even Keep in place confirms a particular folder without editing it.
        if reviewing && current.download_dir != before.download_dir {
            return Err("download_dir");
        }
        edit(
            &current.download_dir,
            before.download_dir,
            &mut after.download_dir,
            "download_dir",
        )?;
        edit(
            &current.peer_port,
            before.peer_port,
            &mut after.peer_port,
            "peer_port",
        )?;
        edit(
            &current.seed_by_default,
            before.seed_by_default,
            &mut after.seed_by_default,
            "seed_by_default",
        )?;
        edit(
            &current.webtorrent_trackers,
            before.webtorrent_trackers,
            &mut after.webtorrent_trackers,
            "webtorrent_trackers",
        )?;
        edit(
            &current.webtorrent_stun_server,
            before.webtorrent_stun_server,
            &mut after.webtorrent_stun_server,
            "webtorrent_stun_server",
        )?;
        edit(
            &current.dht_bridge,
            before.dht_bridge,
            &mut after.dht_bridge,
            "dht_bridge",
        )?;
        let gateway = &current.dht_gateway;
        edit(
            &gateway.enabled,
            before.dht_gateway.enabled,
            &mut after.dht_gateway.enabled,
            "dht_gateway",
        )?;
        edit(
            &gateway.listen,
            before.dht_gateway.listen,
            &mut after.dht_gateway.listen,
            "dht_gateway",
        )?;
        edit(
            &gateway.allow_publish,
            before.dht_gateway.allow_publish,
            &mut after.dht_gateway.allow_publish,
            "dht_gateway",
        )
    };
    apply().map_err(|field| Conflict {
        field,
        current: Box::new(current.clone()),
    })?;
    Ok(after)
}

#[cfg(test)]
mod tests {
    use super::*;
    use feedtorrent_core::settings::DhtBridge;
    use serde_json::json;

    #[test]
    fn old_commands_remain_full_replacements() {
        let input = json!({"type":"configure", "settings":{"download_dir":"new", "peer_port":42}});
        let Command::Configure {
            settings,
            expected,
            move_existing,
            move_revision,
            include_settings,
        } = serde_json::from_value(input).unwrap()
        else {
            panic!("expected a configure command")
        };
        assert!(!include_settings);
        assert!(expected.is_none());
        assert_eq!(move_existing, None);
        assert_eq!(move_revision, None);
        assert_eq!(settings.download_dir, "new");
        assert_eq!(settings.peer_port, 42);
        assert!(settings.seed_by_default);
    }

    #[test]
    fn concurrent_changes_keep_unedited_fields_and_accept_identical_edits() {
        let mut original = default_store().settings;
        original.dht_bridge = DhtBridge::ReadOnly;
        let mut current = original.clone();
        current.dht_gateway.enabled = true;
        current.peer_port = 42;
        current.download_dir = "elsewhere".into();
        current.webtorrent_trackers.clear();
        let mut form = original.clone();
        form.peer_port = 42;
        form.dht_bridge = DhtBridge::Disabled;
        form.dht_gateway.allow_publish = true;
        form.webtorrent_stun_server.clear();
        form.seed_by_default = false;

        let merged = merge(&current, original, form, false).unwrap();
        current.dht_bridge = DhtBridge::Disabled;
        current.dht_gateway.allow_publish = true;
        current.webtorrent_stun_server.clear();
        current.seed_by_default = false;
        assert_eq!(json!(merged), json!(current));
    }

    #[test]
    fn conflicts_return_live_values_and_guard_the_reviewed_folder() {
        let original = default_store().settings;
        let mut current = original.clone();
        current.download_dir = "elsewhere".into();
        current.dht_gateway.listen = "127.0.0.1:8800".into();
        let mut form = original.clone();
        form.seed_by_default = false;
        form.dht_gateway.listen = "127.0.0.1:8801".into();
        for (reviewing, field) in [(true, "download_dir"), (false, "dht_gateway")] {
            let conflict = merge(&current, original.clone(), form.clone(), reviewing)
                .unwrap_err()
                .downcast::<Conflict>()
                .unwrap();
            assert_eq!(conflict.field, field);
            assert_eq!(json!(conflict.current), json!(current));
            assert_eq!(conflict.response().status(), StatusCode::CONFLICT);
        }
    }
    #[test]
    fn guarded_forms_require_review_for_a_new_folder_and_keep_backend_validation() {
        let before = default_store().settings;
        let mut form = before.clone();
        form.download_dir = "elsewhere".into();
        assert!(merge(&before, before.clone(), form.clone(), false).is_err());
        assert_eq!(
            merge(&before, before.clone(), form, true)
                .unwrap()
                .download_dir,
            "elsewhere"
        );

        let mut form = before.clone();
        form.browser_gateways = vec!["https://gateway.test".into()];
        let mut merged = merge(&before, before.clone(), form, false).unwrap();
        assert!(webtorrent::validate(&mut merged).is_err());
    }
}
