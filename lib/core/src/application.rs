use crate::{
    capabilities::Capabilities, creation, images, organization, publishing, retention,
    settings::Settings,
};
use anyhow::{bail, Context, Result};
use feedtorrent_posts::publishing::Draft;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

/// How much of a validated publication the host needs at this step.
#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobView {
    #[default]
    Full,
    Identity,
    Check,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct State {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub restorations: BTreeMap<String, crate::restoration::Job>,
    #[serde(skip)]
    pub recovery: Vec<u64>,
    pub version: u32,
    pub library: publishing::Library,
    pub creation: creation::Library,
    pub organization: organization::Organization,
    pub retention: retention::Graph,
    pub image_preferences: images::Preferences,
    #[serde(default)]
    pub publisher_names: crate::publisher_names::Names,
    pub settings: Settings,
    #[serde(default)]
    pub(crate) webtorrent_defaults_updated: bool,
    #[serde(default)]
    pub recovery_assets: BTreeMap<u64, Value>,
    #[serde(default)]
    pub renewals: BTreeMap<String, u64>,
    #[serde(default)]
    pub draft_aliases: BTreeMap<String, String>,
}
impl State {
    pub fn web() -> Self {
        Self {
            restorations: BTreeMap::new(),
            recovery: Vec::new(),
            version: 2,
            library: publishing::Library::default(),
            creation: creation::Library::default(),
            organization: organization::Organization::default(),
            retention: retention::Graph::default(),
            image_preferences: images::Preferences::default(),
            publisher_names: Default::default(),
            settings: Settings::web(),
            webtorrent_defaults_updated: true,
            recovery_assets: BTreeMap::new(),
            renewals: BTreeMap::new(),
            draft_aliases: BTreeMap::new(),
        }
    }
    pub fn validate(&self, caps: &Capabilities) -> Result<()> {
        if self.version != 2 {
            bail!("Unsupported application state version");
        }
        publishing::validate(&self.library)?;
        creation::validate(&self.creation)?;
        self.organization.validate()?;
        self.retention.validate()?;
        self.settings.clone().validate(caps)?;
        for p in self.library.posts.values() {
            caps.check_draft(&p.draft)?;
        }
        for d in self.creation.drafts.values() {
            caps.check_draft(&d.draft)?;
        }
        Ok(())
    }
    pub fn restore(&mut self, now: u64, caps: &Capabilities) -> Result<()> {
        self.validate(caps)?;
        if caps.gateway_client {
            self.settings
                .migrate_trackers(&mut self.webtorrent_defaults_updated);
            self.settings.migrate_browser_dht();
            // Web persists wall-clock deadlines. Reloading a freshly confirmed
            // post must not queue another PUT before its scheduled renewal.
            self.renewals.retain(|id, at| {
                self.library.posts.contains_key(id)
                    && *at <= now.saturating_add(publishing::RENEW_AFTER_MS)
            });
        } else {
            self.renewals.clear();
        }
        self.recovery = self.retention.jobs.keys().copied().collect();
        self.library.recoveries.append(&mut self.restorations);
        let mut jobs = std::mem::take(&mut self.library.recoveries);
        crate::restoration::discover(&self.library, &mut jobs);
        self.library.recoveries = jobs;
        crate::restoration::assign_operations(&mut self.library)?;
        for job in self.library.recoveries.values_mut() {
            job.retry_at = 0;
        }
        publishing::recover(&mut self.library, now)?;
        self.retain_pending_assets();
        creation::recover(&mut self.creation)?;
        Ok(())
    }
    pub fn draft_id<'a>(&'a self, id: &'a str) -> &'a str {
        self.draft_aliases.get(id).map(String::as_str).unwrap_or(id)
    }

    pub fn view(&self) -> Value {
        self.view_and_publications().0
    }

    /// Keep the local catalog and ownership data omitted from the serialized summary.
    pub fn view_and_publications(&self) -> (Value, publishing::View) {
        let publications = publishing::summary(&self.library, String::new());
        let view = json!({
            "publishing": publications,
            "organization": self.organization.view(String::new()),
            "image_preferences": self.image_preferences,
            "publisher_names": self.publisher_names.effective(),
            "settings": self.settings,
            "cleanup": self.retention.jobs.values().collect::<Vec<_>>(),
        });
        (view, publications)
    }

    fn publication(
        &self,
        id: &str,
        operation: u64,
    ) -> Result<(&publishing::Owned, &publishing::Pending)> {
        let f = self.library.posts.get(id).context("Own post not found")?;
        let p = f
            .pending
            .as_ref()
            .filter(|p| p.id == operation)
            .context("Publication canceled or replaced")?;
        Ok((f, p))
    }
    pub fn check_send(
        &self,
        id: &str,
        operation: Option<u64>,
        record: &Value,
        manager: &feedtorrent_posts::PostManager,
    ) -> Result<Value> {
        let post = self.library.posts.get(id).context("Own post not found")?;
        if !post.active || post.pending.as_ref().map(|p| p.id) != operation {
            bail!("Publication canceled or replaced");
        }
        let signed = match &post.pending {
            Some(pending) => pending.signed.as_ref(),
            None => post
                .record
                .as_ref()
                .filter(|r| post.published_sequence == Some(r.sequence)),
        }
        // The verification checkpoint and the author can contain distinct
        // signed records at the same sequence. Only resend this exact edition.
        .filter(|r| public_record(r) == *record)
        .context("Publication changed")?;
        let key = feedtorrent_bep::bep46::parse_magnet(&post.magnet)?;
        let other = publishing::competing_revision(manager, &signed.verify(&key)?)?;
        Ok(other.as_ref().map(public_record).unwrap_or(Value::Null))
    }
    pub fn check_prepared(
        &self,
        id: &str,
        operation: u64,
        remote: Option<Value>,
        record: Value,
    ) -> Result<()> {
        let (f, p) = self.publication(id, operation)?;
        let latest = remote.map(parse_record).transpose()?;
        publishing::check_prepared(f, p, latest.as_ref(), &parse_record(record)?)
    }
    pub fn job(&self, id: &str, operation: u64, remote: Option<Value>) -> Result<Value> {
        self.job_view(id, operation, remote, JobView::Full)
    }

    pub fn job_view(
        &self,
        id: &str,
        operation: u64,
        remote: Option<Value>,
        view: JobView,
    ) -> Result<Value> {
        let (f, p) = self.publication(id, operation)?;
        let remote = remote.map(parse_record).transpose()?;
        let publishing::Preflight { known, observation } =
            publishing::preflight(f, p, remote.as_ref())?;
        let key = feedtorrent_bep::bep46::parse_magnet(&f.magnet)?;
        let previous_root = known
            .as_ref()
            .map(|r| {
                feedtorrent_bep::bep46::TorrentPointer::from_record(&key, r.clone())
                    .map(|p| feedtorrent_posts::hex(&p.infohash()))
            })
            .transpose()?;
        // A smaller reply must still reject an invalid previous catalog
        // or an exhausted sequence before the host starts the next step.
        let sequence = if p.signed.is_none() {
            Some(publishing::next_sequence(
                known.as_ref().map(|r| r.sequence()),
                remote.as_ref().map(|r| r.sequence),
            )?)
        } else {
            None
        };
        if matches!(view, JobView::Check) {
            return Ok(Value::Null);
        }
        let mut job = json!({
            "magnet": f.magnet,
            "signed": p.signed.as_ref().map(public_record),
        });
        if matches!(view, JobView::Identity) {
            return Ok(job);
        }
        job["id"] = id.into();
        job["operation"] = operation.to_string().into();
        job["draft"] = json!(p.draft);
        job["time"] = p.prepared_at.into();
        job["previous_refs"] = json!(f.pages);
        job["previous_root"] = json!(previous_root);
        job["pages"] = json!(p.pages);
        job["recovery_assets"] = json!(self.recovery_assets.get(&operation));
        if let Some(sequence) = sequence {
            if let Some(record) = observation {
                job["observation"] = public_record(record);
            }
            job["recheck"] = json!(publishing::needs_publication_recheck(f, &key));
            job["sequence"] = sequence.to_string().into();
        }
        Ok(job)
    }
    // Legacy publication packs are only used by the operation that migrated them.
    // Cancel, removal or a reader update can end it without a Finished event.
    fn retain_pending_assets(&mut self) {
        self.recovery_assets.retain(|operation, _| {
            self.library.posts.values().any(|post| {
                post.pending
                    .as_ref()
                    .is_some_and(|pending| pending.id == *operation)
            })
        });
    }

    pub fn sources(&self) -> BTreeSet<String> {
        fn scan(value: &Value, found: &mut BTreeSet<String>) {
            match value {
                Value::Object(o) => {
                    if let Some(source) = o.get("source").and_then(Value::as_str) {
                        found.insert(source.into());
                    }
                    for v in o.values() {
                        scan(v, found);
                    }
                }
                Value::Array(a) => {
                    for v in a {
                        scan(v, found);
                    }
                }
                _ => {}
            }
        }
        let mut found = BTreeSet::new();
        let drafts = self
            .library
            .posts
            .values()
            .flat_map(|post| {
                std::iter::once(&post.draft)
                    .chain(post.pending.iter().map(|pending| &pending.draft))
            })
            .chain(self.creation.drafts.values().map(|item| &item.draft));
        let entries = drafts
            .flat_map(|draft| &draft.pages)
            .flat_map(|page| &page.entries);
        let restoring = self
            .library
            .recoveries
            .values()
            .chain(self.restorations.values())
            .flat_map(crate::restoration::Job::entries);
        for entry in entries.chain(restoring) {
            use feedtorrent_posts::publishing::Entry;
            match entry {
                Entry::Files { files, .. } => {
                    found.extend(files.iter().map(|file| file.source.clone()))
                }
                Entry::StoredTorrent { data, .. } => {
                    found.insert(data.source.clone());
                }
                Entry::Torrent {
                    original: Some(file),
                    ..
                } => {
                    found.insert(file.source.clone());
                }
                _ => {}
            }
        }
        for assets in self.recovery_assets.values() {
            scan(assets, &mut found);
        }
        found
    }
    pub fn reconcile(
        &mut self,
        manager: &feedtorrent_posts::PostManager,
        transfers: &[crate::transfer::Transfer],
        now: u64,
    ) -> Result<bool> {
        let records = transfers
            .iter()
            .map(|t| retention::AssetRecord {
                id: t.id.clone(),
                kind: t.kind.clone(),
            })
            .collect();
        self.reconcile_assets(manager, records, now)
    }

    /// Reconcile without building full transfer views or enumerating their files.
    pub fn reconcile_assets(
        &mut self,
        manager: &feedtorrent_posts::PostManager,
        records: Vec<retention::AssetRecord>,
        now: u64,
    ) -> Result<bool> {
        let ids = self.library.posts.keys().cloned().collect::<Vec<_>>();
        let mut synchronized = false;
        for id in ids {
            if !manager.followed(&id) {
                continue;
            }
            if let Some(record) = manager.latest_record(&id)? {
                synchronized |= crate::synchronization::observe(&mut self.library, &id, record)?;
            }
        }
        if synchronized {
            self.retain_pending_assets();
        }
        self.library
            .recoveries
            .retain(|id, _| self.library.posts.contains_key(id));
        let view = publishing::view(&self.library, String::new());
        let followed: Vec<_> = manager.subscriptions().collect();
        let inputs = crate::migration::organization_inputs(
            followed.iter().copied(),
            &view,
            now.saturating_mul(1000),
        );
        self.organization.synchronize(inputs)?;
        let input = retention::ReconcileInput {
            publishing: &view,
            followed,
            records,
            // Only native storage can contribute catalog directories outside the records.
            stored: BTreeSet::new(),
            recovery: std::mem::take(&mut self.recovery),
            latest: Some(manager.latest_retention()),
            edges: manager.retention_edges(),
            references: manager.retention_references(),
        };
        self.retention = retention::reconcile(&self.retention, input)?;
        Ok(synchronized)
    }
    pub fn next_publication(&self, running: &BTreeSet<String>, now: u64) -> Option<String> {
        let due = |id: &str| self.renewals.get(id).is_none_or(|t| *t <= now);
        publishing::next_publication(&self.library, running, now, Some(due))
    }

    pub fn transition(&self, request: Request, context: ContextData<'_>) -> Result<Transition> {
        self.clone().into_transition(request, context)
    }

    /// Consume an isolated candidate after the host has prepared its draft sources.
    pub fn into_transition(self, request: Request, context: ContextData<'_>) -> Result<Transition> {
        let mut state = self;
        let mut effects = Vec::new();
        let reply = match request {
            Request::Publishing { command } => {
                if let Some(id) = match &command {
                    publishing::Command::SaveDraft { id, .. }
                    | publishing::Command::Publish { id, .. }
                    | publishing::Command::SetActive { id, active: true } => Some(id),
                    _ => None,
                } {
                    if state
                        .library
                        .recoveries
                        .get(id)
                        .is_some_and(|job| !job.is_synchronization())
                    {
                        bail!("Wait for post recovery before editing or publishing");
                    }
                }
                match &command {
                    publishing::Command::SaveDraft { draft, .. }
                    | publishing::Command::CreateFromDraft { draft, .. } => {
                        context.capabilities.check_draft(draft)?
                    }
                    _ => {}
                }
                let update = publishing::command(
                    &state.library,
                    command,
                    context.running.clone(),
                    context.now.saturating_mul(1000),
                    context.entropy,
                )?;
                state.library = update.library;
                state
                    .library
                    .recoveries
                    .retain(|id, _| state.library.posts.contains_key(id));
                effects.extend(update.effects.into_iter().map(Effect::Publication));
                update.reply
            }
            Request::Creation { command } => match command {
                creation::Action::List => creation::list(&state.creation),
                creation::Action::GetDraft { id } => {
                    json!(creation::get(&state.creation, state.draft_id(&id))?)
                }
                creation::Action::CreateDraft { profile } => json!(creation::create(
                    &mut state.creation,
                    context.entropy[..20].try_into().unwrap(),
                    profile,
                )?),
                creation::Action::SaveDraft {
                    id,
                    revision,
                    post,
                    copy_files,
                    draft,
                } => {
                    context.capabilities.check_draft(&draft)?;
                    if !copy_files && !context.capabilities.external_files {
                        bail!("This backend requires copied files");
                    }
                    let id = state.draft_id(&id).to_owned();
                    json!(creation::save(
                        &mut state.creation,
                        &id,
                        revision,
                        post,
                        copy_files,
                        draft
                    )?)
                }
                creation::Action::DeleteDraft {
                    id,
                    revision,
                    expected_result,
                } => {
                    let id = state.draft_id(&id).to_owned();
                    creation::delete(
                        &mut state.creation,
                        &id,
                        revision,
                        expected_result.as_deref(),
                    )?;
                    json!({"ok":true})
                }
                creation::Action::CreateTorrent { id, revision } => {
                    let id = state.draft_id(&id).to_owned();
                    let draft =
                        creation::preparing(&mut state.creation, &id, revision, context.creating)?;
                    effects.push(Effect::CreateTorrent(draft));
                    json!({"ok":true})
                }
                creation::Action::BindPost {
                    id,
                    revision,
                    password,
                    confirmation,
                } => {
                    let id = state.draft_id(&id).to_owned();
                    let d = creation::get(&state.creation, &id)?.clone();
                    creation::check_binding(&d, revision)?;
                    let update = publishing::command(
                        &state.library,
                        publishing::Command::CreateFromDraft {
                            token: id.clone(),
                            profile: d.profile,
                            draft: d.draft,
                            password,
                            confirmation,
                        },
                        context.running.clone(),
                        context.now.saturating_mul(1000),
                        context.entropy,
                    )?;
                    state.library = update.library;
                    effects.extend(update.effects.into_iter().map(Effect::Publication));
                    creation::bound(
                        &mut state.creation,
                        &id,
                        revision,
                        update.reply["id"]
                            .as_str()
                            .context("Missing publication identity")?
                            .into(),
                    )?;
                    update.reply
                }
                creation::Action::Cancel { id, operation } => {
                    let id = state.draft_id(&id).to_owned();
                    let d = creation::get(&state.creation, &id)?;
                    if d.operation != operation {
                        bail!("Creation superseded");
                    }
                    effects.push(Effect::CancelCreation { id, operation });
                    json!({"ok":true})
                }
            },
            Request::CatalogEdges {
                edges,
                unavailable,
                target,
            } => {
                retention::CatalogScan { edges, unavailable }
                    .apply(&mut state.retention, &target)?;
                json!({"ok":true})
            }
            Request::Pin { id } => {
                state.retention.pin(&id)?;
                json!({"ok":true})
            }
            Request::BeginRemoval { target, revision } => {
                json!({"job":state.retention.begin(target,&revision)?})
            }
            Request::DetachRemoval { job } => {
                let cleanup = state
                    .retention
                    .jobs
                    .get(&job)
                    .context("Cleanup unavailable")?
                    .clone();
                if let retention::Target::Post { post_kind, id } = &cleanup.target {
                    if post_kind == "own" && !cleanup.detached {
                        let update = publishing::command(
                            &state.library,
                            publishing::Command::RemovePost { id: id.clone() },
                            context.running.clone(),
                            context.now.saturating_mul(1000),
                            context.entropy,
                        )?;
                        state.library = update.library;
                        state.library.recoveries.remove(id);
                        effects.extend(update.effects.into_iter().map(Effect::Publication));
                        effects.push(Effect::Unfollow(id.clone()));
                    } else if post_kind == "followed" && !cleanup.detached {
                        // Retrying file cleanup must not undo a later Follow.
                        effects.push(Effect::Unfollow(id.clone()));
                    }
                }
                state.retention.detach(job)?;
                state.retention.finish_empty(job)?;
                json!({"ok":true})
            }
            Request::CleanupError { job, error } => {
                state.retention.set_error(job, error)?;
                json!({"ok":true})
            }
            Request::AcknowledgeRemoval { job, id, deleted } => {
                state.retention.acknowledge(job, &id, deleted)?;
                json!({"ok":true})
            }
            Request::ImportKeys { manifest, password } => {
                state.library = crate::backup::import_keys(&state.library, manifest, &password)?;
                let mut jobs = std::mem::take(&mut state.library.recoveries);
                crate::restoration::discover(&state.library, &mut jobs);
                state.library.recoveries = jobs;
                crate::restoration::assign_operations(&mut state.library)?;
                json!({"ok":true})
            }
            Request::Organize {
                revision,
                key,
                action,
                parent,
                before,
            } => {
                state
                    .organization
                    .change(&revision, &key, &action, parent, before)?;
                json!({"ok":true})
            }
            Request::SetPublisherName { key, name } => {
                state.publisher_names.set(&key, &name)?;
                json!({"ok":true})
            }
            Request::Preferences { update } => {
                state.image_preferences.update(update)?;
                json!({"ok":true})
            }
            Request::Configure { mut settings } => {
                settings.validate(context.capabilities)?;
                state.settings = settings;
                effects.push(Effect::Configure);
                json!({"ok":true})
            }
            Request::ImportDraft {
                owner_kind,
                id,
                revision,
                draft,
            } => {
                context.capabilities.check_draft(&draft)?;
                if owner_kind == "creation" {
                    let id = state.draft_id(&id).to_owned();
                    let d = creation::import(&mut state.creation, &id, revision, draft)?;
                    json!({"draft":d.draft,"revision":d.revision})
                } else if owner_kind == "own" {
                    if state
                        .library
                        .recoveries
                        .get(&id)
                        .is_some_and(|job| !job.is_synchronization())
                    {
                        bail!("Wait for post recovery before importing files");
                    }
                    let result = publishing::command(
                        &state.library,
                        publishing::Command::SaveDraft {
                            id,
                            revision,
                            draft: draft.clone(),
                        },
                        context.running.clone(),
                        context.now.saturating_mul(1000),
                        context.entropy,
                    )?;
                    state.library = result.library;
                    json!({"draft":draft,"revision":result.reply["revision"]})
                } else {
                    bail!("Invalid import owner");
                }
            }
            Request::Event { event } => match event {
                Event::Phase {
                    id,
                    operation,
                    phase,
                    observation,
                } => {
                    state.library = publishing::phase(
                        &state.library,
                        &id,
                        operation,
                        phase,
                        observation.map(parse_record).transpose()?,
                    )?;
                    json!({"ok":true})
                }
                Event::Signed {
                    id,
                    operation,
                    record,
                    pages,
                    hashes,
                } => {
                    state.library = publishing::signed(
                        &state.library,
                        &id,
                        operation,
                        parse_record(record)?,
                        serde_json::from_value(pages)?,
                        hashes,
                    )?;
                    json!({"ok":true})
                }
                Event::Finished {
                    id,
                    operation,
                    acknowledgements,
                    observed,
                    error,
                    transient,
                    credentials,
                    external,
                } => {
                    let result = if let Some(message) = error {
                        Err(publishing::Failure { message, transient })
                    } else {
                        if acknowledgements == 0 {
                            let record = parse_record(
                                observed.context("No DHT nodes acknowledged publication")?,
                            )?;
                            let post =
                                state.library.posts.get(&id).context("Own post not found")?;
                            let signed = post
                                .pending
                                .as_ref()
                                .and_then(|pending| pending.signed.as_ref())
                                .context("Publication has no signed record")?;
                            let key = feedtorrent_bep::bep46::parse_magnet(&post.magnet)?;
                            if signed.verify(&key)? != record.verify(&key)? {
                                bail!("Observed record differs from signed publication");
                            }
                        }
                        Ok(acknowledgements)
                    };
                    let mut update = publishing::finished(
                        &state.library,
                        id.clone(),
                        operation,
                        result,
                        credentials,
                        context.now,
                        publishing::DEFAULT_RETRY_MS,
                    )?;
                    if let Some(record) = external {
                        update.observe(&id, parse_record(record)?)?;
                    }
                    state.library = update.library;
                    if let Some(at) = update.renew_at {
                        state.renewals.insert(id, at);
                    }
                    json!({"complete":update.complete})
                }
                Event::PublicationObserved { id, record, other } => {
                    // Apply both signatures to one candidate. A fork must
                    // never expose a transient synchronization job.
                    let mut changed = false;
                    for record in std::iter::once(record).chain(other) {
                        changed |= crate::synchronization::observe(
                            &mut state.library,
                            &id,
                            parse_record(record)?,
                        )?;
                    }
                    json!({"changed":changed})
                }
                Event::Created {
                    id,
                    operation,
                    hash,
                    error,
                } => {
                    creation::complete(
                        &mut state.creation,
                        &id,
                        operation,
                        hash.ok_or_else(|| error.unwrap_or_else(|| "Creation failed".into())),
                    )?;
                    json!({"ok":true})
                }
                Event::StartPublication => {
                    if let Some(id) = state.next_publication(context.running, context.now) {
                        if state.library.posts[&id].pending.is_none() {
                            publishing::queue_renewal(&mut state.library, &id)?;
                        }
                        state.library = publishing::preparing(&state.library, &id)?;
                        let f = &state.library.posts[&id];
                        json!({"id":id,"operation":f.pending.as_ref().unwrap().id.to_string()})
                    } else {
                        Value::Null
                    }
                }
            },
        };
        state.retain_pending_assets();
        state.validate(context.capabilities)?;
        Ok(Transition {
            state,
            reply,
            effects,
        })
    }
}

pub struct ContextData<'a> {
    pub capabilities: &'a Capabilities,
    pub running: &'a BTreeSet<String>,
    pub creating: usize,
    pub now: u64,
    pub entropy: [u8; 64],
}
impl Drop for ContextData<'_> {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.entropy.zeroize();
    }
}
pub struct Transition {
    pub state: State,
    pub reply: Value,
    pub effects: Vec<Effect>,
}
pub enum Effect {
    Publication(publishing::CommandEffect),
    CreateTorrent(creation::DraftView),
    CancelCreation { id: String, operation: u64 },
    Unfollow(String),
    Configure,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Publishing {
        command: publishing::Command,
    },
    CatalogEdges {
        edges: BTreeMap<String, BTreeSet<String>>,
        #[serde(default)]
        unavailable: BTreeMap<String, String>,
        #[serde(default)]
        target: retention::Target,
    },
    Pin {
        id: String,
    },
    BeginRemoval {
        target: retention::Target,
        revision: String,
    },
    DetachRemoval {
        job: u64,
    },
    CleanupError {
        job: u64,
        error: String,
    },
    AcknowledgeRemoval {
        job: u64,
        id: String,
        deleted: bool,
    },
    ImportKeys {
        manifest: crate::backup::Manifest,
        password: feedtorrent_keys::Password,
    },
    Creation {
        command: creation::Action,
    },
    Organize {
        revision: String,
        key: String,
        action: String,
        parent: Option<String>,
        before: Option<String>,
    },
    SetPublisherName {
        key: String,
        name: String,
    },
    Preferences {
        update: images::Update,
    },
    Configure {
        settings: Settings,
    },
    ImportDraft {
        owner_kind: String,
        id: String,
        revision: u64,
        draft: Draft,
    },
    Event {
        event: Event,
    },
}
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Event {
    Phase {
        id: String,
        operation: u64,
        phase: String,
        observation: Option<Value>,
    },
    Signed {
        id: String,
        operation: u64,
        record: Value,
        pages: Value,
        hashes: Vec<String>,
    },
    Finished {
        id: String,
        operation: u64,
        #[serde(default)]
        acknowledgements: u32,
        #[serde(default)]
        observed: Option<Value>,
        error: Option<String>,
        #[serde(default)]
        transient: bool,
        #[serde(default)]
        credentials: bool,
        #[serde(default)]
        external: Option<Value>,
    },
    PublicationObserved {
        id: String,
        record: Value,
        other: Option<Value>,
    },
    Created {
        id: String,
        operation: u64,
        hash: Option<String>,
        error: Option<String>,
    },
    StartPublication,
}
pub fn parse_record(mut value: Value) -> Result<feedtorrent_posts::SignedRecord> {
    if let Some(sequence) = value["sequence"].as_str() {
        value["sequence"] = json!(sequence.parse::<i64>()?);
    }
    Ok(serde_json::from_value(value)?)
}
pub fn public_record(record: &feedtorrent_posts::SignedRecord) -> Value {
    let mut value = serde_json::to_value(record).expect("signed record");
    value["sequence"] = json!(record.sequence.to_string());
    value
}
