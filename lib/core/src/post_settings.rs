//! Resolve settings in the engine, immediately before committing the candidate.
//! A newer snapshot in another window must not turn a rename into a limit change.
use crate::images::Policy;
use anyhow::Result;
use feedtorrent_posts::{Config, Mode};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Conflict {
    Subscription,
    Name,
    Mode,
    Limit,
    Policy,
}

impl std::fmt::Display for Conflict {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let field = match self {
            Self::Subscription => return out.write_str("Subscription changed. Reopen this post."),
            Self::Name => "Post name",
            Self::Mode => "Download mode",
            Self::Limit => "Download limit",
            Self::Policy => "Image policy",
        };
        write!(
            out,
            "{field} changed in another window. Edit it again to save your change."
        )
    }
}
impl std::error::Error for Conflict {}
// A key is present exactly when the user edited that field. In particular,
// a missing limit means "unchanged" and a null limit means "unlimited".
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Expected {
    #[serde(default, deserialize_with = "present")]
    name: Option<String>,
    #[serde(default, deserialize_with = "present")]
    mode: Option<Mode>,
    #[serde(default, deserialize_with = "present")]
    automatic_limit: Option<Option<u64>>,
}

fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

// Unedited fields follow the live state. Accept an identical retry. Reject a
// competing value before mutating anything, including the other fields.
fn edit<T: Eq + Clone>(current: &T, before: Option<T>, after: T, conflict: Conflict) -> Result<T> {
    let Some(before) = before else {
        return Ok(current.clone());
    };
    if current != &before && current != &after {
        return Err(conflict.into());
    }
    Ok(after)
}

pub fn merge(current: &Config, before: Expected, after: Config) -> Result<Config> {
    Ok(Config {
        name: edit(&current.name, before.name, after.name, Conflict::Name)?,
        mode: edit(&current.mode, before.mode, after.mode, Conflict::Mode)?,
        automatic_limit: edit(
            &current.automatic_limit,
            before.automatic_limit,
            after.automatic_limit,
            Conflict::Limit,
        )?,
    })
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ImageSetting {
    #[serde(default)]
    pub owned: bool,
    policy: Option<Policy>,
}
impl ImageSetting {
    pub fn check(&self, current: Option<Policy>, after: Option<Policy>) -> Result<()> {
        if current != self.policy && current != after {
            return Err(Conflict::Policy.into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn disjoint_edits_commute_and_retries_are_idempotent() {
        let initial = Config::default();
        let naming = Config {
            name: "New".into(),
            ..initial.clone()
        };
        let downloading = Config {
            mode: Mode::MirrorAll,
            automatic_limit: None,
            ..initial.clone()
        };
        for (one, two, fields) in [
            (
                &naming,
                &downloading,
                json!({"mode":initial.mode, "automatic_limit":initial.automatic_limit}),
            ),
            (&downloading, &naming, json!({"name":initial.name})),
        ] {
            let before: Expected = serde_json::from_value(fields).unwrap();
            let combined = merge(one, before.clone(), two.clone()).unwrap();
            let repeated = merge(&combined, before, two.clone()).unwrap();
            for state in [combined, repeated] {
                assert_eq!(state.name, "New");
                assert_eq!(state.mode, Mode::MirrorAll);
                assert_eq!(state.automatic_limit, None);
            }
        }
    }
    #[test]
    fn omitted_fields_are_distinct_from_explicit_reverts_and_unlimited() {
        let old = Config::default();
        let live = Config {
            mode: Mode::MirrorAll,
            ..old.clone()
        };
        let untouched = serde_json::from_str("{}").unwrap();
        assert_eq!(
            merge(&live, untouched, old.clone()).unwrap().mode,
            Mode::MirrorAll
        );
        for (fields, field) in [
            (json!({"mode":old.mode}), Conflict::Mode),
            (json!({"automatic_limit":null}), Conflict::Limit),
        ] {
            let before = serde_json::from_value(fields).unwrap();
            let mut requested = old.clone();
            requested.automatic_limit = None;
            let error = merge(&live, before, requested).unwrap_err();
            assert_eq!(
                error.downcast_ref::<Conflict>().unwrap().to_string(),
                field.to_string()
            );
        }
        let no_limit = Config {
            automatic_limit: None,
            ..old.clone()
        };
        let before = serde_json::from_value(json!({"automatic_limit":null})).unwrap();
        assert_eq!(
            merge(&no_limit, before, old.clone())
                .unwrap()
                .automatic_limit,
            old.automatic_limit
        );
        for invalid in [
            json!({"name":null}),
            json!({"mode":null}),
            json!({"limit":null}),
        ] {
            assert!(serde_json::from_value::<Expected>(invalid).is_err());
        }
    }
    #[test]
    fn conflicting_edits_leave_every_field_intact() {
        let live = Config {
            automatic_limit: None,
            ..Default::default()
        };
        let edit = Config {
            name: "Lost".into(),
            automatic_limit: Some(1024),
            ..Default::default()
        };
        let before = serde_json::from_value(
            json!({"name":"","automatic_limit":Config::default().automatic_limit}),
        )
        .unwrap();
        let err = merge(&live, before, edit).unwrap_err();
        assert!(matches!(err.downcast_ref(), Some(Conflict::Limit)));
        assert_eq!(live.name, "");
        assert_eq!(live.automatic_limit, None);
    }
}
