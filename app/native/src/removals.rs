use crate::{commands::Command, lifecycle, publishing, EngineJobs, Snapshot};
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::{watch, Mutex, OwnedMutexGuard};

pub(super) enum Request {
    DeletePost {
        instance: Option<String>,
        subscription: Option<String>,
        post_kind: String,
        id: String,
        revision: String,
    },
    RetryCleanup {
        id: u64,
    },
}
impl TryFrom<Command> for Request {
    type Error = Command;
    fn try_from(command: Command) -> Result<Self, Command> {
        match command {
            Command::DeletePost {
                instance,
                subscription,
                post_kind,
                id,
                revision,
            } => Ok(Self::DeletePost {
                instance,
                subscription,
                post_kind,
                id,
                revision,
            }),
            Command::RetryCleanup { id } => Ok(Self::RetryCleanup { id }),
            other => Err(other),
        }
    }
}

// Final retries retain the ordinary command dispatcher's transport error policy.
pub(super) enum Outcome {
    Complete(Value),
    RetryCleanup { id: u64 },
}

pub(super) struct Service {
    // One removal spans the reader and author actors. A retry cannot overtake
    // its initial intent before that intent is committed or aborted.
    serial: Arc<Mutex<()>>,
    jobs: EngineJobs,
    publishing: publishing::Client,
    view: watch::Receiver<Snapshot>,
}
impl Service {
    pub(super) fn new(
        jobs: EngineJobs,
        publishing: publishing::Client,
        view: watch::Receiver<Snapshot>,
    ) -> Self {
        Self {
            serial: Arc::default(),
            jobs,
            publishing,
            view,
        }
    }
    pub(super) async fn lock(&self) -> OwnedMutexGuard<()> {
        self.serial.clone().lock_owned().await
    }
    pub(super) async fn execute(&self, request: Request) -> Result<Outcome, String> {
        match request {
            Request::DeletePost {
                instance,
                subscription,
                post_kind,
                id,
                revision,
            } => {
                let target = lifecycle::Target::Post {
                    post_kind: post_kind.clone(),
                    id: id.clone(),
                };
                let begun = self
                    .jobs
                    .call(Command::BeginPostDelete {
                        instance: instance.clone(),
                        target,
                        revision,
                        subscription,
                    })
                    .await?;
                let job = begun["job"].as_u64().unwrap();
                if post_kind == "own" {
                    if let Err(error) = self
                        .publishing
                        .call_for(publishing::Command::RemovePost { id }, instance)
                        .await
                    {
                        if let Err(abort) = self.jobs.call(Command::AbortPostDelete { job }).await {
                            let warning = format!(
                               "{error}. Cancellation failed. Deletion may resume on restart. {abort}"
                            );
                            self.fail(job, warning.clone()).await;
                            return Err(warning);
                        }
                        return Err(error);
                    }
                }
                self.finish(job).await.map(Outcome::Complete)
            }
            Request::RetryCleanup { id } => {
                let job = self
                    .view
                    .borrow()
                    .cleanup
                    .iter()
                    .find(|job| job.id == id)
                    .cloned();
                if let Some(job) = job {
                    self.publishing.retry_removal(&job).await?;
                }
                Ok(Outcome::RetryCleanup { id })
            }
        }
    }
    pub(super) async fn recover(&self, pending: Vec<lifecycle::Cleanup>) {
        for job in pending.into_iter().filter(|job| !job.detached) {
            let _removal = self.lock().await;
            if let Err(error) = self.publishing.retry_removal(&job).await {
                self.fail(job.id, error).await;
                continue;
            }
            let _ = self.finish(job.id).await;
        }
    }
    async fn finish(&self, job: u64) -> Result<Value, String> {
        match self.jobs.call(Command::FinishPostDelete { job }).await {
            Ok(value) => Ok(value),
            Err(error) => {
                self.fail(job, error.clone()).await;
                Err(error)
            }
        }
    }
    async fn fail(&self, job: u64, error: String) {
        let _ = self.jobs.call(Command::FailCleanup { job, error }).await;
    }
}
