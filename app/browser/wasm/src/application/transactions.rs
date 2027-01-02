//! The worker persists the proposed checkpoint before it commits its effects.
use super::*;
use feedtorrent_core::{
    application::{ContextData, Effect, Event, Request, Transition},
    creation,
    publishing::{self, CommandEffect},
    retention::{AssetRecord, SourceClaim, SourceOrigin},
};

struct Pending {
    transition: Transition,
    upgraded: Option<String>,
}

pub(super) struct Application {
    pub(super) state: State,
    credentials: BTreeMap<u64, (Vault, Password)>,
    serial: u64,
    pending: Option<Pending>,
    unresolved: BTreeSet<String>,
    loading: Option<metainfo::legacy::Load>,
}

impl Application {
    pub(super) fn new() -> Self {
        Self {
            state: State::web(),
            credentials: BTreeMap::new(),
            serial: 0,
            pending: None,
            loading: None,
            unresolved: BTreeSet::new(),
        }
    }

    pub(super) fn has_credentials(&self, operation: u64) -> bool {
        self.credentials.contains_key(&operation)
    }

    pub(super) fn unlock(&self, operation: u64) -> Result<zeroize::Zeroizing<[u8; 32]>> {
        let (vault, password) = self
            .credentials
            .get(&operation)
            .context("Publication credentials unavailable")?;
        vault.unlock(password)
    }

    fn stage(&mut self, transition: Transition) -> Result<Value> {
        self.stage_update(transition, None)
    }
    fn stage_update(
        &mut self,
        mut transition: Transition,
        upgraded: Option<String>,
    ) -> Result<Value> {
        POSTS.with_borrow(|posts| {
            feedtorrent_core::organization::check_publication(
                posts,
                &self.state.library,
                &transition.state.library,
            )
        })?;
        metainfo::store_state(&mut transition.state, false)?;
        if self.pending.is_some() {
            bail!("Application transaction already pending");
        }
        self.serial += 1;
        let mut reply = json!({
            "token": self.serial,
            "checkpoint": serde_json::to_string(&transition.state)?,
            "reply": transition.reply,
        });
        for effect in &transition.effects {
            if let Effect::Unfollow(id) = effect {
                reply["unfollow"] = json!(id);
            }
        }
        self.pending = Some(Pending {
            transition,
            upgraded,
        });
        Ok(reply)
    }

    fn take(&mut self, v: &Value) -> Option<Pending> {
        if v["token"].as_u64()? != self.serial {
            return None;
        }
        self.pending.take()
    }

    pub(super) fn rollback(&mut self, v: &Value) {
        self.take(v);
    }

    pub(super) fn commit(&mut self, v: &Value) -> Result<Value> {
        let Pending {
            transition,
            upgraded,
        } = self.take(v).context("Application transaction superseded")?;
        if let Some(id) = upgraded {
            self.unresolved.remove(&id);
        }
        let mut effects = Vec::new();
        for effect in transition.effects {
            let message = match effect {
                Effect::Publication(CommandEffect::Credentials {
                    operation,
                    vault,
                    password,
                }) => {
                    self.credentials.insert(operation, (vault, password));
                    continue;
                }
                Effect::Publication(CommandEffect::Cancel { id, operation }) => {
                    if let Some(operation) = operation {
                        self.credentials.remove(&operation);
                    }
                    json!({"type": "cancel_publication", "id": id, "operation": operation})
                }
                Effect::CreateTorrent(draft) => json!({"type": "create_torrent", "draft": draft}),
                Effect::CancelCreation { id, operation } => {
                    json!({"type": "cancel_creation", "id": id, "operation": operation})
                }
                Effect::Unfollow(id) => json!({"type": "unfollow", "id": id}),
                Effect::Configure => json!({"type": "configure"}),
            };
            effects.push(message);
        }
        let pending: BTreeSet<_> = transition
            .state
            .library
            .posts
            .values()
            .filter_map(|post| post.pending.as_ref().map(|p| p.id))
            .collect();
        self.credentials.retain(|id, _| pending.contains(id));
        self.state = transition.state;
        Ok(json!({"effects": effects}))
    }

    pub(super) fn load(&mut self, v: &Value, caps: &Capabilities) -> Result<Value> {
        let now = n(v, "now")?;
        let saved = v["checkpoint"].as_str();
        let ready = v["sources_ready"] == true;
        let mut loading = if ready {
            self.loading.take().context("No pending library load")?
        } else {
            self.loading = None;
            let state = if let Some(checkpoint) = saved {
                serde_json::from_str::<State>(checkpoint)?
            } else if !v["legacy"].is_null() {
                feedtorrent_core::migration::web_legacy(&v["legacy"], now)?
            } else {
                State::web()
            };
            metainfo::legacy::Load::new(state)
        };
        if let Some(sources) = loading.advance(ready) {
            // Validate the entire checkpoint before the first OPFS read.
            if !ready {
                loading.state.validate(caps)?;
            }
            self.loading = Some(loading);
            return Ok(sources);
        }
        // Recovery schedules an observed update only if the draft is clean.
        // Compare with the corrected baseline on this first startup.
        let mut state = loading.state;
        state.restore(now, caps)?;
        metainfo::store_state(&mut state, false)?;
        let records = asset_records(v)?;
        let suppressed = POSTS.with_borrow(|manager| {
            records
                .iter()
                .filter(|t| manager.suppressed(&t.id))
                .map(|t| t.id.clone())
                .collect::<Vec<_>>()
        });
        POSTS.with_borrow_mut(|manager| -> Result<()> {
            state.reconcile_assets(manager, Vec::new(), now)?;
            ownership::synchronize(
                &feedtorrent_core::publishing::summary(&state.library, String::new()),
                manager,
                v["elapsed"].as_u64().unwrap_or(0),
                now,
            )?;
            state.reconcile_assets(manager, records, now)?;
            Ok(())
        })?;
        let checkpoint = serde_json::to_string(&state)?;
        let changed = Some(checkpoint.as_str()) != saved;
        self.state = state;
        self.unresolved = loading.unresolved;
        self.pending = None;
        self.credentials.clear();
        Ok(json!({
            "checkpoint": changed.then_some(checkpoint),
            "capabilities": caps,
            "suppressed": suppressed,
            "compact_reconciliation": true,
        }))
    }

    pub(super) fn prepare_restore(&mut self, v: &Value, caps: &Capabilities) -> Result<Value> {
        let mut state = self.state.clone();
        let id = s(v, "id")?;
        let post = state.library.posts.get(id).context("Own post not found")?;
        let mut job = state
            .library
            .recoveries
            .remove(id)
            .context("Post recovery canceled")?;
        if post.revision != n(v, "revision")?
            || job.revision != post.revision
            || job.operation != n(v, "operation")?
        {
            bail!("Post changed during recovery");
        }
        let action = s(v, "action")?;
        let mut conflict = None;
        match action {
            "begin" => {
                let remote = if v["record"].is_null() {
                    None
                } else {
                    Some(SignedRecord::from_record(&record(&v["record"])?))
                };
                conflict = job.begin_lookup(&post.magnet, remote)?;
            }
            "catalog" => {
                job.catalog(
                    &post.magnet,
                    serde_json::from_value(v["package"].clone())?,
                    open,
                )?;
            }
            "error" => job.record_failure(s(v, "error")?.into(), n(v, "now")?),
            _ => bail!("Unsupported recovery action"),
        }
        let complete = if let Some(other) = conflict {
            state.library.recoveries.insert(id.into(), job);
            feedtorrent_core::synchronization::observe(&mut state.library, id, other)?;
            false
        } else if action != "error" && job.finish(&mut state.library, id)? {
            true
        } else {
            state.library.recoveries.insert(id.into(), job);
            false
        };
        state.validate(caps)?;
        metainfo::store_state(&mut state, true)?;
        self.stage(Transition {
            state,
            reply: json!({"complete": complete}),
            effects: Vec::new(),
        })
    }

    pub(super) fn prepare_source(&mut self, v: &Value, caps: &Capabilities) -> Result<Value> {
        let mut state = self.state.clone();
        if v["new_transfer"] == true {
            state.retention.replace_removed_transfer(s(v, "id")?)?;
        }
        let id = s(v, "id")?;
        let claim = if let Some(post) = v["owner"]
            .as_str()
            .and_then(|owner| owner.strip_prefix("restoring:"))
        {
            let job = state
                .library
                .recoveries
                .get(post)
                .context("Post recovery canceled")?;
            if !job.wanted.contains_key(id)
                || state
                    .library
                    .posts
                    .get(post)
                    .is_none_or(|p| p.revision != job.revision)
            {
                bail!("Catalog is not referenced by the restored post");
            }
            SourceClaim::Root(format!("own:{post}"))
        } else {
            let origin = source_origin(v)?;
            let view = feedtorrent_core::publishing::view(&state.library, String::new());
            let suppressed = POSTS.with_borrow(|posts| posts.suppressed(id));
            feedtorrent_core::retention::source_claim(
                &state.retention,
                id,
                origin.as_ref(),
                Some(&view),
                suppressed,
                v["catalog_available"].as_bool().unwrap_or(false),
                v["catalog_reference"].as_bool().unwrap_or(false),
            )?
        };
        claim.apply(&mut state.retention, id)?;
        state.validate(caps)?;
        self.stage(Transition {
            state,
            reply: Value::Null,
            effects: Vec::new(),
        })
    }

    pub(super) fn reconcile(&mut self, v: &Value) -> Result<Value> {
        let mut state = self.state.clone();
        let synchronized = POSTS
            .with_borrow(|posts| state.reconcile_assets(posts, asset_records(v)?, n(v, "now")?))?;
        if !synchronized
            && v["skip_unchanged"] == true
            && state.organization == self.state.organization
            && state.retention == self.state.retention
            && state.library.recoveries.len() == self.state.library.recoveries.len()
        {
            return Ok(Value::Null);
        }
        self.stage(Transition {
            state,
            reply: Value::Null,
            effects: Vec::new(),
        })
    }

    fn read_only(
        &self,
        request: &Request,
        running: &BTreeSet<String>,
        now: u64,
    ) -> Result<Option<Value>> {
        let reply = match request {
            Request::Publishing {
                command: publishing::Command::Preview { body },
            } => publishing::preview(body)?,
            Request::Event {
                event: Event::StartPublication,
            } if self.state.next_publication(running, now).is_none() => Value::Null,
            Request::Creation {
                command: creation::Action::List,
            } => creation::list(&self.state.creation),
            Request::Creation {
                command: creation::Action::GetDraft { id },
            } => {
                let id = self.state.draft_id(id);
                json!(creation::get(&self.state.creation, id)?)
            }
            _ => return Ok(None),
        };
        Ok(Some(reply))
    }

    pub(super) fn prepare(&mut self, v: &Value, caps: &Capabilities) -> Result<Value> {
        let input = &v["request"];
        let mut request = if let Some(manifest) = v["manifest"].as_str() {
            Request::ImportKeys {
                manifest: feedtorrent_core::backup::keys_manifest(manifest)?,
                password: Password(s(v, "password")?.into()),
            }
        } else if input["kind"] == "import_files" {
            let (current, revision, post) = draft(&self.state, input)?;
            if input["revision"] != revision {
                bail!("Draft changed");
            }
            let mut draft = current.clone();
            let files = Vec::<SourceFile>::deserialize(&input["files"])?;
            feedtorrent_core::imports::append(&mut draft, n(input, "page")?, files)?;
            if post {
                if v["sources_ready"] == true {
                    metainfo::read_post_entries(&mut draft)?;
                } else if input["owner_kind"] == "own" && self.unresolved.contains(s(input, "id")?)
                {
                    let post = self
                        .state
                        .library
                        .posts
                        .get(s(input, "id")?)
                        .context("Own post not found")?;
                    if let Some(sources) =
                        metainfo::legacy::request(post, None, metainfo::import_sources(&draft)?)
                    {
                        return Ok(sources);
                    }
                } else if let Some(sources) = metainfo::source_request(&draft)? {
                    return Ok(sources);
                }
            }
            caps.check_draft(&draft)?;
            metainfo::store_draft(&mut draft, true)?;
            Request::ImportDraft {
                owner_kind: s(input, "owner_kind")?.into(),
                id: s(input, "id")?.into(),
                revision,
                draft,
            }
        } else {
            serde_json::from_value(input.clone())?
        };
        match &request {
            Request::BeginRemoval {
                target: feedtorrent_core::retention::Target::Post { id, .. },
                ..
            } => POSTS.with_borrow(|manager| check_subscription(manager, id, v))?,
            Request::Preferences {
                update: feedtorrent_core::images::Update::Post { id, policy },
            } => {
                let id = id.to_ascii_lowercase();
                let expected: Option<post_settings::ImageSetting> =
                    serde_json::from_value(v["expected"].clone())?;
                // Older runtimes send only the owner flag.
                if (v["owned"] == true || expected.as_ref().is_some_and(|e| e.owned))
                    && !self.state.library.posts.contains_key(&id)
                {
                    return Err(post_settings::Conflict::Subscription.into());
                }
                POSTS.with_borrow(|manager| check_subscription(manager, &id, v))?;
                if let Some(before) = expected {
                    before.check(
                        self.state.image_preferences.posts.get(&id).copied(),
                        *policy,
                    )?;
                }
            }
            _ => (),
        }
        let running = serde_json::from_value(v["running"].clone())?;
        let now = n(v, "now")?;
        if let Some(reply) = self.read_only(&request, &running, now)? {
            return Ok(json!({"read_only": true, "reply": reply}));
        }

        let mut state = self.state.clone();
        let edit = match &request {
            Request::Publishing {
                command: publishing::Command::SaveDraft { id, draft, .. },
            } => Some((id, draft)),
            Request::ImportDraft {
                owner_kind,
                id,
                draft,
                ..
            } if owner_kind == "own" => Some((id, draft)),
            _ => None,
        };
        let mut upgraded = None;
        if let Some((id, draft)) = edit.filter(|(id, _)| self.unresolved.contains(*id)) {
            let post = state
                .library
                .posts
                .get_mut(id)
                .context("Own post not found")?;
            if v["sources_ready"] != true {
                if let Some(sources) = metainfo::legacy::request(post, Some(draft), Vec::new()) {
                    caps.check_draft(draft)?;
                    // A stored fingerprint can already describe this undo.
                    if post.synchronization.needs_rebase(draft) {
                        return Ok(sources);
                    }
                    upgraded = Some(id.clone());
                }
            } else if metainfo::legacy::repair(post, Some(draft)) {
                // SaveDraft skips the usual change notification on a no-op.
                if draft == &post.draft {
                    feedtorrent_core::synchronization::resume(&mut state.library, id)?;
                }
                upgraded = Some(id.clone());
            }
        }
        if let Some(sources) =
            prepare_post_files(&mut state, &mut request, v["sources_ready"] == true)?
        {
            return Ok(sources);
        }
        let entropy = entropy()?;
        let context = ContextData {
            capabilities: caps,
            running: &running,
            creating: n(v, "creating")? as usize,
            now,
            entropy: *entropy,
        };
        self.stage_update(state.into_transition(request, context)?, upgraded)
    }
}

fn prepare_post_files(
    state: &mut State,
    request: &mut Request,
    ready: bool,
) -> Result<Option<Value>> {
    let Request::Creation { command } = request else {
        return Ok(None);
    };
    let draft = match command {
        creation::Action::SaveDraft {
            id,
            revision,
            post: true,
            copy_files: true,
            draft,
        } => {
            // Editing an existing post must not silently regroup files beneath
            // the editor. Only a type change replaces the draft in the UI.
            let Some(current) = state.creation.drafts.get(state.draft_id(id)) else {
                return Ok(None);
            };
            if current.post || current.result.is_some() {
                return Ok(None);
            }
            Capabilities::web().check_draft(draft)?;
            creation::check(current, *revision)?;
            draft
        }
        // Older versions could save a regular .torrent file as part of a post.
        // A clean draft can be bound without a preceding SaveDraft.
        creation::Action::BindPost { id, revision, .. } => {
            let id = state.draft_id(id).to_owned();
            let current = state
                .creation
                .drafts
                .get_mut(&id)
                .context("Draft unavailable")?;
            creation::check_binding(current, *revision)?;
            &mut current.draft
        }
        _ => return Ok(None),
    };
    if !ready {
        return metainfo::source_request(draft);
    }
    // Only the files read below can reuse their OPFS source as-is.
    metainfo::store_draft(draft, false)?;
    metainfo::read_post_entries(draft)?;
    metainfo::store_draft(draft, true)?;
    Ok(None)
}

fn asset_records(v: &Value) -> Result<Vec<AssetRecord>> {
    v["transfers"]
        .as_array()
        .context("Missing transfers")?
        .iter()
        .map(|r| {
            Ok(AssetRecord {
                id: s(r, "id")?.into(),
                kind: s(r, "kind")?.into(),
            })
        })
        .collect()
}

fn source_origin(v: &Value) -> Result<Option<SourceOrigin>> {
    let Some(owner) = v["owner"].as_str() else {
        return Ok(serde_json::from_value(v["origin"].clone())?);
    };
    let (kind, id) = owner.split_once(':').context("Invalid source owner")?;
    let origin = match kind {
        "followed" => SourceOrigin::Followed { id: id.into() },
        "own" => SourceOrigin::Publication {
            id: id.into(),
            operation: n(v, "operation")?,
        },
        _ => bail!("Invalid source owner"),
    };
    Ok(Some(origin))
}

// getrandom 0.4 uses the v03 custom backend ABI, including for ZIP writers.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
unsafe extern "Rust" fn __getrandom_v03_custom(
    dest: *mut u8,
    len: usize,
) -> Result<(), getrandom::Error> {
    #[link(wasm_import_module = "host")]
    extern "C" {
        fn random(ptr: *mut u8, len: usize);
    }
    // The worker fills the entire buffer with crypto.getRandomValues or throws.
    unsafe { random(dest, len) };
    Ok(())
}

fn entropy() -> Result<zeroize::Zeroizing<[u8; 64]>> {
    let mut bytes = zeroize::Zeroizing::new([0u8; 64]);
    getrandom::fill(&mut bytes[..]).map_err(|_| anyhow!("Cannot obtain application entropy"))?;
    Ok(bytes)
}
