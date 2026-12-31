//! Native actor commands, replies and immediate snapshot updates.
use super::*;
use serde_json::{json, Value};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Command {
    TakeInitialPost,
    RecoverProfile,
    PreparePostEdit {
        id: String,
        instance: Option<String>,
    },
    #[serde(skip)]
    AdoptCreated {
        data: Vec<u8>,
        stage: PathBuf,
        external: String,
        verified: Option<storage::orphans::VerifiedPayload>,
    },
    PreviewRemoval {
        instance: Option<String>,
        target: lifecycle::Target,
        subscription: Option<String>,
    },
    DeletePost {
        instance: Option<String>,
        subscription: Option<String>,
        post_kind: String,
        id: String,
        revision: String,
    },
    SetPin {
        id: String,
        pinned: bool,
        revision: Option<String>,
    },
    RetryCleanup {
        id: u64,
    },
    #[serde(skip)]
    BeginPostDelete {
        instance: Option<String>,
        subscription: Option<String>,
        target: lifecycle::Target,
        revision: String,
    },
    #[serde(skip)]
    FinishPostDelete {
        job: u64,
    },
    #[serde(skip)]
    AbortPostDelete {
        job: u64,
    },
    #[serde(skip)]
    FailCleanup {
        job: u64,
        error: String,
    },
    OrganizePost {
        revision: String,
        key: String,
        action: String,
        parent: Option<String>,
        before: Option<String>,
    },
    NewsPage {
        #[serde(default)]
        offset: usize,
        anchor: Option<String>,
        #[serde(default)]
        hide_read: bool,
    },
    MarkCatalogRead {
        #[serde(alias = "feed")]
        post: String,
        catalog: String,
        sequence: Option<String>,
        through: Option<String>,
    },
    ReadCatalogEntry {
        id: String,
        path: String,
    },
    ReadLinkTargets {
        id: String,
        post: Option<String>,
        paths: Vec<String>,
    },
    ReadCatalogBody {
        #[serde(alias = "feed")]
        post: String,
        catalog: String,
    },
    ReadPostVersion {
        post: String,
        catalog: String,
        sequence: Option<String>,
    },
    ReadPostHistory {
        post_kind: String,
        id: String,
    },
    ReadPeers {
        id: String,
    },
    ReadContent {
        id: String,
        parent: Option<String>,
        index: Option<usize>,
        pointer: Option<feedtorrent_core::content::HistoryPointer>,
        #[serde(default)]
        offset: usize,
    },
    #[serde(skip)]
    ReadMagnetInfo {
        id: String,
        bytes: oneshot::Sender<Vec<u8>>,
    },
    #[serde(skip)]
    ReadImage {
        id: String,
        path: String,
    },
    SetPublisherName {
        key: String,
        name: String,
    },
    SetImagePreferences {
        #[serde(default)]
        include_settings: bool,
        instance: Option<String>,
        expected: Option<post_settings::ImageSetting>,
        subscription: Option<String>,
        update: images::Update,
    },
    InspectSource {
        uri: String,
    },
    FollowPost {
        uri: String,
        config: feedtorrent_posts::Config,
    },
    ConfigurePost {
        expected: Option<post_settings::Expected>,
        subscription: Option<String>,
        id: String,
        config: feedtorrent_posts::Config,
    },

    RefreshPost {
        id: String,
    },
    OpenCatalog {
        #[serde(alias = "feed")]
        post: String,
        id: String,
    },
    DownloadEntry {
        #[serde(alias = "feed")]
        post: String,
        catalog: String,
        index: usize,
    },
    ApproveTransfer {
        id: String,
    },
    RevealEntry {
        catalog: String,
        index: usize,
    },
    CatalogPage {
        #[serde(alias = "feed")]
        post: String,
        catalog: String,
        #[serde(default)]
        offset: usize,
    },
    AddMagnet {
        uri: String,
        origin: Option<lifecycle::SourceOrigin>,
    },
    AddTorrent {
        data: Vec<u8>,
        origin: Option<lifecycle::SourceOrigin>,
    },
    Pause {
        id: String,
    },
    Resume {
        id: String,
    },
    Remove {
        id: String,
        #[serde(default)]
        delete_files: bool,
        revision: Option<String>,
    },
    Reveal {
        id: String,
        file: Option<usize>,
    },
    #[serde(skip)]
    LockStorage,
    #[serde(skip)]
    RestoreAuthor,
    StorageList,
    StorageRecover {
        id: String,
        data: Option<Vec<u8>>,
    },
    StorageDelete {
        id: String,
    },
    StorageOpen {
        id: String,
    },
    StoragePlan {
        path: PathBuf,
    },
    Configure {
        #[serde(default)]
        include_settings: bool,
        #[serde(default)]
        move_existing: Option<bool>,
        settings: Settings,
        expected: Option<Box<Settings>>,
        move_revision: Option<String>,
    },
}

// The snapshot policy applies to errors as well as successful replies.
#[derive(PartialEq, Eq)]
pub(super) enum SnapshotUpdate {
    Keep,
    Refresh,
}

type Dispatch = (SnapshotUpdate, Result<Value>);

fn refresh_and_ack(result: Result<()>) -> Dispatch {
    (SnapshotUpdate::Refresh, result.map(|()| json!({"ok":true})))
}

impl Engine {
    pub(super) fn dispatch(
        &mut self,
        command: Command,
        verified: Option<&storage::orphans::VerifiedPayload>,
    ) -> Dispatch {
        use Command::*;
        use SnapshotUpdate::{Keep, Refresh};

        match command {
            ReadPeers { id } => (Keep, peers::read(&self.native, &id)),
            ReadImage { id, path } => (Keep, self.image_source(&id, &path)),
            ReadMagnetInfo { id, bytes } => (Keep, self.send_magnet_info(&id, bytes)),
            ReadContent {
                id,
                parent,
                index,
                pointer,
                offset,
            } => (
                Keep,
                self.read_content(&id, parent.as_deref(), index, pointer, offset),
            ),
            ReadCatalogEntry { id, path } => (
                Keep,
                self.with_reader(|reader| Ok(json!(reader.entry_by_path(&id, &path)?))),
            ),
            ReadLinkTargets { id, post, paths } => {
                (Keep, self.read_link_targets(&id, post.as_deref(), &paths))
            }
            ReadCatalogBody { post, catalog } => (
                Keep,
                self.catalog_body(&post, &catalog)
                    .map(|path| json!({"path":path})),
            ),
            ReadPostHistory { post_kind, id } => (Keep, self.read_post_history(&post_kind, &id)),
            ReadPostVersion {
                post,
                catalog,
                sequence,
            } => (
                Keep,
                self.read_post_version(&post, &catalog, sequence.as_deref()),
            ),
            CatalogPage {
                post,
                catalog,
                offset,
            } => (Keep, self.catalog_page(&post, &catalog, offset)),
            NewsPage {
                offset,
                anchor,
                hide_read,
            } => (Keep, self.news_page(offset, anchor.as_deref(), hide_read)),

            TakeInitialPost => (Refresh, self.take_initial_post()),
            PreparePostEdit { id, .. } => (Keep, self.prepare_post_edit(&id)),
            OrganizePost {
                revision,
                key,
                action,
                parent,
                before,
            } => refresh_and_ack(self.organize_post(&revision, &key, &action, parent, before)),
            MarkCatalogRead {
                post,
                catalog,
                sequence,
                through,
            } => refresh_and_ack(self.mark_catalog_read(
                &post,
                &catalog,
                sequence.as_deref(),
                through.as_deref(),
            )),
            post @ (FollowPost { .. }
            | ConfigurePost { .. }
            | RefreshPost { .. }
            | OpenCatalog { .. }
            | DownloadEntry { .. }
            | ApproveTransfer { .. }
            | RevealEntry { .. }) => refresh_and_ack(self.post_command(post)),

            InspectSource { uri } => (Keep, self.inspect_magnet(&uri)),
            AddMagnet { uri, origin } => refresh_and_ack(self.add_magnet(&uri, origin, verified)),
            AddTorrent { data, origin } => {
                refresh_and_ack(self.add_source(data, false, origin, verified))
            }
            AdoptCreated {
                data,
                stage,
                external,
                verified,
            } => refresh_and_ack(self.adopt_created(data, &stage, &external, verified)),
            Pause { id } => refresh_and_ack(self.pause(&id)),
            Resume { id } => refresh_and_ack(self.resume(&id)),
            Reveal { id, file } => refresh_and_ack(self.reveal(&id, file)),

            PreviewRemoval {
                instance,
                target,
                subscription,
            } => (
                Refresh,
                self.removal_preview(target, subscription.as_deref(), instance.as_deref()),
            ),
            Remove {
                id,
                delete_files,
                revision,
            } => refresh_and_ack(self.remove_transfer(&id, delete_files, revision.as_deref())),
            SetPin {
                id,
                pinned,
                revision,
            } => (Refresh, self.set_pin(&id, pinned, revision.as_deref())),
            BeginPostDelete {
                instance,
                target,
                revision,
                subscription,
            } => (
                Refresh,
                self.begin_removal(
                    target,
                    &revision,
                    subscription.as_deref(),
                    instance.as_deref(),
                ),
            ),
            FinishPostDelete { job } => (Refresh, self.finish_post_removal(job)),
            AbortPostDelete { job } => (Refresh, self.cancel_removal(job)),
            FailCleanup { job, error } => refresh_and_ack(self.fail_cleanup(job, error)),
            RetryCleanup { id } => refresh_and_ack(self.retry_cleanup(id)),

            LockStorage => refresh_and_ack(self.locks.open(&self.store)),
            RestoreAuthor => refresh_and_ack(self.restore_author()),
            StorageList => (Keep, self.storage_list()),
            StorageOpen { id } => (Keep, self.open_orphan(&id)),
            StoragePlan { path } => (
                Keep,
                self.storage_plan(&path)
                    .and_then(|plan| Ok(serde_json::to_value(plan)?)),
            ),
            StorageDelete { id } => (Refresh, self.delete_orphan(&id, verified)),
            StorageRecover { id, data } => (Refresh, self.recover_orphan(&id, data, verified)),
            SetPublisherName { key, name } => refresh_and_ack(self.set_publisher_name(&key, &name)),
            SetImagePreferences {
                update,
                subscription,
                instance,
                expected,
                ..
            } => refresh_and_ack(self.set_image_preferences(
                update,
                subscription.as_deref(),
                instance.as_deref(),
                expected,
            )),
            Configure {
                settings,
                move_existing,
                expected,
                move_revision,
                ..
            } => refresh_and_ack(self.configure(settings, move_existing, expected, move_revision)),

            // HTTP coordinates these operations across the publishing and engine actors.
            DeletePost { .. } => (
                Refresh,
                Err(anyhow!("Lifecycle command dispatched incorrectly")),
            ),
            RecoverProfile => (
                Refresh,
                Err(anyhow!("Read-only command dispatched incorrectly")),
            ),
        }
    }

    fn take_initial_post(&mut self) -> Result<Value> {
        let id = post_state::take_initial_post(&self.dir)?;
        self.view.initial_post = None;
        Ok(json!({"id":id}))
    }
}
