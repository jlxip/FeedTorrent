use anyhow::{bail, Result};
use axum::body::{Body, Bytes, HttpBody};
use http_body::Frame;
use std::future::poll_fn;
use tokio::sync::watch;

pub(super) struct Cancellation(watch::Sender<bool>);

impl Cancellation {
    pub(super) fn new() -> Self {
        Self(watch::channel(false).0)
    }

    pub(super) fn cancel(&self) {
        // Retain cancellation even when no body waiter has subscribed yet.
        self.0.send_replace(true);
    }

    pub(super) fn is_cancelled(&self) -> bool {
        *self.0.borrow()
    }

    pub(super) async fn next_frame(&self, body: &mut Body) -> Result<Option<Frame<Bytes>>> {
        let mut cancelled = self.0.subscribe();
        // wait_for checks the current value before sleeping, so cancellation
        // before subscription and during poll_frame both terminate the wait.
        // Only body waits are interrupted; disk writes and commit still drain.
        tokio::select! {
            biased;
            _ = cancelled.wait_for(|cancelled| *cancelled) => bail!("Import cancelled"),
            frame = poll_fn(|cx| std::pin::Pin::new(&mut *body).poll_frame(cx)) => {
                Ok(frame.transpose()?)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        convert::Infallible,
        pin::Pin,
        sync::Arc,
        task::{Context, Poll},
        time::Duration,
    };
    use tokio::{sync::oneshot, time::timeout};

    struct PendingBody(Option<oneshot::Sender<()>>);
    impl HttpBody for PendingBody {
        type Data = Bytes;
        type Error = Infallible;
        fn poll_frame(
            mut self: Pin<&mut Self>,
            _: &mut Context<'_>,
        ) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
            if let Some(polled) = self.0.take() {
                let _ = polled.send(());
            }
            Poll::Pending
        }
    }

    #[tokio::test]
    async fn cancellation_before_body_wait_is_retained() {
        let cancellation = Cancellation::new();
        cancellation.cancel();
        assert!(cancellation.is_cancelled());
        let mut body = Body::new(PendingBody(None));
        assert!(
            timeout(Duration::from_secs(1), cancellation.next_frame(&mut body))
                .await
                .unwrap()
                .is_err()
        );
    }

    #[tokio::test]
    async fn cancellation_wakes_a_pending_body_without_another_frame() {
        let cancellation = Arc::new(Cancellation::new());
        let worker = cancellation.clone();
        let (polled, waiting) = oneshot::channel();
        let task = tokio::spawn(async move {
            let mut body = Body::new(PendingBody(Some(polled)));
            worker.next_frame(&mut body).await
        });
        timeout(Duration::from_secs(1), waiting)
            .await
            .unwrap()
            .unwrap();
        cancellation.cancel();
        assert!(timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap()
            .is_err());
    }

    #[tokio::test]
    async fn uncancelled_body_delivers_bytes_and_end_of_stream() {
        let cancellation = Cancellation::new();
        let mut body = Body::from("complete file");
        let frame = cancellation.next_frame(&mut body).await.unwrap().unwrap();
        assert_eq!(frame.into_data().unwrap(), "complete file");
        assert!(cancellation.next_frame(&mut body).await.unwrap().is_none());
        assert!(!cancellation.is_cancelled());
    }
}
