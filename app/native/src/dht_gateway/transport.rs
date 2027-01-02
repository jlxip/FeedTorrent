//! Connection leases and deadlines bound transport resources independently of DHT work.
use axum::{serve::Listener, Router};
use hyper::server::conn::http1;
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use std::{
    future::Future,
    io,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    sync::{watch, OwnedSemaphorePermit, Semaphore},
    task::JoinSet,
    time::{Instant, Sleep},
};

const HEADER_TIMEOUT: Duration = Duration::from_secs(15);
// Longer than the gateway's 120s lookup/body budget, including silent JSON waits.
const IDLE_TIMEOUT: Duration = Duration::from_secs(150);

async fn stopped(stop: &mut watch::Receiver<bool>) {
    if !*stop.borrow_and_update() {
        let _ = stop.changed().await;
    }
}

pub(super) async fn serve<L: Listener>(
    listener: L,
    router: Router,
    permits: Arc<Semaphore>,
    mut stop: watch::Receiver<bool>,
) {
    let mut listener = BoundedListener::new(listener, permits, stop.clone());
    let mut tasks = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = stopped(&mut stop) => break,
            Some(_) = tasks.join_next(), if !tasks.is_empty() => {},
            (io, _) = listener.accept() => {
                tasks.spawn(http(io, router.clone()));
            }
        }
    }
    // Drop every accepted connection and response lease before this server exits.
    tasks.abort_all();
    while tasks.join_next().await.is_some() {}
}

async fn http<T: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    io: Connection<T>,
    router: Router,
) -> Result<(), hyper::Error> {
    // The pinned feature graph previously enabled HTTP/1 only in axum::serve.
    // Hyper owns parsing and the total deadline for each complete header,
    // including the next header after a keep-alive response. Body/handler time
    // is separate, so a valid 120s DHT lookup does not consume this deadline.
    http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_TIMEOUT)
        .serve_connection(TokioIo::new(io), TowerToHyperService::new(router))
        .await
}

pub(super) struct BoundedListener<L> {
    listener: L,
    permits: Arc<Semaphore>,
    stopped: watch::Receiver<bool>,
}

impl<L> BoundedListener<L> {
    pub(super) fn new(
        listener: L,
        permits: Arc<Semaphore>,
        stopped: watch::Receiver<bool>,
    ) -> Self {
        Self {
            listener,
            permits,
            stopped,
        }
    }
}

impl<L: Listener> Listener for BoundedListener<L> {
    type Io = Connection<L::Io>;
    type Addr = L::Addr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        // Reserve before accept; excess sockets stay in the OS listen backlog.
        // The server cancels this await when the shutdown signal fires.
        let permit = self
            .permits
            .clone()
            .acquire_owned()
            .await
            .expect("open connection budget");
        let (io, address) = self.listener.accept().await;
        (Connection::new(io, permit, self.stopped.clone()), address)
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.listener.local_addr()
    }
}

pub(super) struct Connection<T> {
    io: T,
    _permit: OwnedSemaphorePermit,
    stopped: Pin<Box<dyn Future<Output = ()> + Send>>,
    idle: Pin<Box<Sleep>>,
    closed: Option<io::ErrorKind>,
}

impl<T> Connection<T> {
    fn new(io: T, permit: OwnedSemaphorePermit, mut stopped: watch::Receiver<bool>) -> Self {
        Self {
            io,
            _permit: permit,
            stopped: Box::pin(async move {
                if !*stopped.borrow_and_update() {
                    let _ = stopped.changed().await;
                }
            }),
            idle: Box::pin(tokio::time::sleep(IDLE_TIMEOUT)),
            closed: None,
        }
    }

    fn poll_open(&mut self, cx: &mut Context<'_>) -> io::Result<()> {
        if self.closed.is_none() {
            if self.stopped.as_mut().poll(cx).is_ready() {
                self.closed = Some(io::ErrorKind::ConnectionAborted);
            } else if self.idle.as_mut().poll(cx).is_ready() {
                self.closed = Some(io::ErrorKind::TimedOut);
            }
        }
        if let Some(kind) = self.closed {
            Err(io::Error::new(
                kind,
                "DHT gateway connection stopped or idle",
            ))
        } else {
            Ok(())
        }
    }

    fn progressed(&mut self) {
        self.idle.as_mut().reset(Instant::now() + IDLE_TIMEOUT);
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for Connection<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        self.poll_open(cx)?;
        let before = buf.filled().len();
        let result = Pin::new(&mut self.io).poll_read(cx, buf);
        if matches!(&result, Poll::Ready(Ok(()))) && buf.filled().len() > before {
            self.progressed();
        }
        result
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Connection<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.poll_open(cx)?;
        let result = Pin::new(&mut self.io).poll_write(cx, buf);
        if matches!(&result, Poll::Ready(Ok(n)) if *n > 0) {
            self.progressed();
        }
        result
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.poll_open(cx)?;
        Pin::new(&mut self.io).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.poll_open(cx)?;
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{http::StatusCode, routing::get};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};

    fn pair() -> (
        Connection<DuplexStream>,
        DuplexStream,
        Arc<Semaphore>,
        watch::Sender<bool>,
    ) {
        let permits = Arc::new(Semaphore::new(1));
        let permit = permits.clone().try_acquire_owned().unwrap();
        let (stop, stopped) = watch::channel(false);
        let (local, remote) = tokio::io::duplex(4096);
        (
            Connection::new(local, permit, stopped),
            remote,
            permits,
            stop,
        )
    }

    async fn pending<F: Future>(mut future: Pin<&mut F>) {
        assert!(
            std::future::poll_fn(|cx| Poll::Ready(future.as_mut().poll(cx).is_pending())).await
        );
    }

    #[tokio::test(start_paused = true)]
    async fn header_deadline_releases_an_unused_connection() {
        let (connection, _remote, permits, _stop) = pair();
        let mut serving = Box::pin(http(connection, Router::new()));
        pending(serving.as_mut()).await;
        tokio::time::advance(HEADER_TIMEOUT).await;
        assert!(serving.as_mut().await.unwrap_err().is_timeout());
        drop(serving);
        assert_eq!(permits.available_permits(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn header_deadline_is_total_across_normal_request_fragments() {
        let (connection, mut remote, permits, _stop) = pair();
        let mut serving = Box::pin(http(connection, Router::new()));
        pending(serving.as_mut()).await;
        tokio::time::advance(HEADER_TIMEOUT / 2).await;
        remote.write_all(b"GET / HTTP/1.1\r\n").await.unwrap();
        pending(serving.as_mut()).await;
        tokio::time::advance(HEADER_TIMEOUT / 2).await;
        assert!(serving.as_mut().await.unwrap_err().is_timeout());
        drop(serving);
        assert_eq!(permits.available_permits(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn completed_response_starts_a_keep_alive_header_deadline() {
        let (connection, mut remote, permits, _stop) = pair();
        let router = Router::new().route("/", get(|| async { StatusCode::NO_CONTENT }));
        let mut serving = Box::pin(http(connection, router));
        remote
            .write_all(b"GET / HTTP/1.1\r\nHost: gateway\r\n\r\n")
            .await
            .unwrap();
        pending(serving.as_mut()).await;
        let mut response = Vec::new();
        while !response.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            remote.read_exact(&mut byte).await.unwrap();
            response.push(byte[0]);
        }
        assert!(response.starts_with(b"HTTP/1.1 204"));
        tokio::time::advance(HEADER_TIMEOUT).await;
        assert!(serving.as_mut().await.unwrap_err().is_timeout());
        drop(serving);
        assert_eq!(permits.available_permits(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn complete_headers_allow_the_full_dht_wait() {
        let (connection, mut remote, permits, _stop) = pair();
        let router = Router::new().route(
            "/",
            get(|| async {
                tokio::time::sleep(super::super::TIMEOUT).await;
                "done"
            }),
        );
        let mut serving = Box::pin(http(connection, router));
        remote
            .write_all(b"GET / HTTP/1.1\r\nHost: gateway\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        pending(serving.as_mut()).await;
        tokio::time::advance(super::super::TIMEOUT).await;
        serving.as_mut().await.unwrap();
        drop(serving);
        let mut response = Vec::new();
        remote.read_to_end(&mut response).await.unwrap();
        assert!(response.starts_with(b"HTTP/1.1 200"));
        assert!(response.ends_with(b"done"));
        assert_eq!(permits.available_permits(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn ordinary_io_renews_only_the_inactivity_deadline() {
        let (mut connection, mut remote, permits, _stop) = pair();
        let mut byte = [0];
        tokio::time::advance(IDLE_TIMEOUT - Duration::from_secs(1)).await;
        remote.write_all(b"x").await.unwrap();
        connection.read_exact(&mut byte).await.unwrap();
        tokio::time::advance(IDLE_TIMEOUT - Duration::from_secs(1)).await;
        let mut read = Box::pin(connection.read(&mut byte));
        pending(read.as_mut()).await;
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_eq!(
            read.as_mut().await.unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
        drop(read);
        drop(connection);
        assert_eq!(permits.available_permits(), 1);
    }

    struct OneListener(Option<DuplexStream>);
    impl Listener for OneListener {
        type Io = DuplexStream;
        type Addr = ();
        async fn accept(&mut self) -> (Self::Io, Self::Addr) {
            match self.0.take() {
                Some(io) => (io, ()),
                None => std::future::pending().await,
            }
        }
        fn local_addr(&self) -> io::Result<()> {
            Ok(())
        }
    }

    #[tokio::test(start_paused = true)]
    async fn server_stop_drains_connection_and_response_leases() {
        let permits = Arc::new(Semaphore::new(1));
        let responses = Arc::new(Semaphore::new(1));
        let response_permits = responses.clone();
        let (entered, mut started) = tokio::sync::mpsc::unbounded_channel();
        let router = Router::new().route(
            "/",
            get(move || {
                let responses = response_permits.clone();
                let entered = entered.clone();
                async move {
                    let _permit = responses.acquire_owned().await.unwrap();
                    entered.send(()).unwrap();
                    std::future::pending::<()>().await;
                    StatusCode::NO_CONTENT
                }
            }),
        );
        let (stop, stopped) = watch::channel(false);
        let (local, mut remote) = tokio::io::duplex(4096);
        let serving = tokio::spawn(serve(
            OneListener(Some(local)),
            router,
            permits.clone(),
            stopped,
        ));
        remote
            .write_all(b"GET / HTTP/1.1\r\nHost: gateway\r\n\r\n")
            .await
            .unwrap();
        started.recv().await.unwrap();
        assert_eq!(permits.available_permits(), 0);
        assert_eq!(responses.available_permits(), 0);
        stop.send_replace(true);
        serving.await.unwrap();
        assert_eq!(permits.available_permits(), 1);
        assert_eq!(responses.available_permits(), 1);
    }

    struct SyntheticListener;
    impl Listener for SyntheticListener {
        type Io = tokio::io::DuplexStream;
        type Addr = ();
        async fn accept(&mut self) -> (Self::Io, Self::Addr) {
            (tokio::io::duplex(16).0, ())
        }
        fn local_addr(&self) -> io::Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn connection_owns_lease_until_drop() {
        let permits = Arc::new(Semaphore::new(1));
        let (_stop, stopped) = watch::channel(false);
        let mut listener = BoundedListener::new(SyntheticListener, permits.clone(), stopped);
        let (first, _) = listener.accept().await;
        assert_eq!(permits.available_permits(), 0);
        let next = listener.accept();
        tokio::pin!(next);
        assert!(std::future::poll_fn(|cx| Poll::Ready(next.as_mut().poll(cx).is_pending())).await);
        drop(first);
        let (second, _) = next.await;
        assert_eq!(permits.available_permits(), 0);
        drop(second);
        assert_eq!(permits.available_permits(), 1);
    }

    #[tokio::test]
    async fn stop_wakes_pending_io_and_drop_returns_lease() {
        let permits = Arc::new(Semaphore::new(1));
        let permit = permits.clone().acquire_owned().await.unwrap();
        let (stop, stopped) = watch::channel(false);
        let (io, _remote) = tokio::io::duplex(16);
        let mut connection = Connection::new(io, permit, stopped);
        let (waiting, started) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let mut byte = [0];
            let read = connection.read(&mut byte);
            tokio::pin!(read);
            assert!(
                std::future::poll_fn(|cx| Poll::Ready(read.as_mut().poll(cx).is_pending())).await
            );
            waiting.send(()).unwrap();
            read.await.unwrap_err().kind()
        });
        started.await.unwrap();
        assert_eq!(permits.available_permits(), 0);
        stop.send_replace(true);
        assert_eq!(task.await.unwrap(), io::ErrorKind::ConnectionAborted);
        assert_eq!(permits.available_permits(), 1);
    }
}
