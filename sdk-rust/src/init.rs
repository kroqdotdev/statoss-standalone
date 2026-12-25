//! Starting the SDK, and sending what waits.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use sentry::{Client, Hub};

use crate::options::Options;
use crate::state::{self, State};
use crate::transport;

/// Starts the SDK: binds a Sentry client that sends to StatOSS to the process,
/// installs the panic hook, and returns a guard that sends what is queued when
/// it is dropped.
///
/// Call it once, as early as you can, before you start threads or a runtime:
/// a thread that already has its own Sentry hub does not see a client bound
/// later. Keep the guard for as long as the program runs; `let _statoss =` does,
/// `let _ =` drops it at once.
///
/// ```no_run
/// let _statoss = statoss::init("https://<key>@ingest.example.com/<app number>");
/// // ... run the program; what is queued is sent when `_statoss` is dropped.
/// ```
///
/// Without a DSN, or with one that does not parse, nothing is sent and
/// nothing panics; [`Guard::is_enabled`] says which. Calling `init` again
/// replaces the earlier setup.
pub fn init(options: impl Into<Options>) -> Guard {
    let mut options: Options = options.into();
    let logs = options.wants_logs();
    let state = Arc::new(State {
        schema: options.take_schema(),
        debug: options.debug_on(),
    });
    if let Some(Err(error)) = state.schema.as_ref().map(|s| s.validate()) {
        if state.debug {
            eprintln!("[statoss] The schema will be refused by StatOSS: {error}");
        }
    }
    let given = options.into_client_options();
    if let Some(note) = transport::missing(&given, state.debug) {
        eprintln!("[statoss] {note}");
    }
    let has_dsn = given.dsn.is_some();
    let mut with_defaults = sentry::apply_defaults(given);
    if !has_dsn {
        // Sentry would read SENTRY_DSN here, and send to a Sentry nobody chose.
        with_defaults.dsn = None;
    }
    let client = Arc::new(Client::from(with_defaults));
    if client.is_enabled() {
        state::install(state.clone(), logs);
        Hub::main().bind_client(Some(client.clone()));
        Hub::current().bind_client(Some(client.clone()));
    }
    Guard {
        client,
        state,
        closed: false,
    }
}

/// Sends what is queued when it is dropped, and stops the SDK.
#[must_use = "when the guard is dropped the queue is sent and the SDK stops; keep it for as long as the program runs"]
pub struct Guard {
    client: Arc<Client>,
    state: Arc<State>,
    closed: bool,
}

impl Guard {
    /// True when there is a DSN to send to.
    pub fn is_enabled(&self) -> bool {
        self.client.is_enabled()
    }

    /// The Sentry client, for what this crate does not wrap.
    pub fn client(&self) -> &Arc<Client> {
        &self.client
    }

    /// Waits for what is queued to be sent, for `timeout` at most (the
    /// shutdown timeout by default). True when the queue emptied in time.
    /// This blocks the thread it is called on; in async code use
    /// [`flush_async`](Self::flush_async).
    pub fn flush(&self, timeout: Option<Duration>) -> bool {
        self.client.flush(timeout)
    }

    /// [`flush`](Self::flush) that does not block the async task: the wait is on
    /// a thread of its own, and the future works under any runtime.
    pub fn flush_async(&self, timeout: Option<Duration>) -> FlushFuture {
        flush_in_background(self.client.clone(), timeout)
    }

    /// Sends what is queued and stops the SDK now, rather than when the guard is dropped.
    /// True when the queue emptied in time.
    pub fn close(mut self, timeout: Option<Duration>) -> bool {
        self.shut_down(timeout)
    }

    fn shut_down(&mut self, timeout: Option<Duration>) -> bool {
        if self.closed {
            return true;
        }
        self.closed = true;
        let done = self.client.close(timeout);
        for hub in [Hub::main(), Hub::current()] {
            let ours = hub.client().is_some_and(|c| Arc::ptr_eq(&c, &self.client));
            if ours {
                hub.bind_client(None);
            }
        }
        state::uninstall(&self.state);
        done
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        self.shut_down(None);
    }
}

/// Waits for what is queued to be sent, for `timeout` at most (the shutdown
/// timeout by default), using the client bound to the current hub. True when
/// the queue emptied in time, or when there is no client.
///
/// This blocks the thread it is called on; in async code use [`flush_async`].
/// Call it where the program may end before the guard is dropped, such as a
/// serverless handler.
pub fn flush(timeout: Option<Duration>) -> bool {
    match Hub::current().client() {
        Some(client) => client.flush(timeout),
        None => true,
    }
}

/// [`flush`] that does not block the async task: the wait runs on a thread of
/// its own, and the future works under tokio and any other runtime.
pub fn flush_async(timeout: Option<Duration>) -> FlushFuture {
    match Hub::current().client() {
        Some(client) => flush_in_background(client, timeout),
        None => FlushFuture::ready(true),
    }
}

fn flush_in_background(client: Arc<Client>, timeout: Option<Duration>) -> FlushFuture {
    let shared = Arc::new(Mutex::new(Shared {
        result: None,
        waker: None,
    }));
    let worker = shared.clone();
    let spawned = std::thread::Builder::new()
        .name("statoss-flush".into())
        .spawn(move || {
            let done = client.flush(timeout);
            let mut shared = worker.lock().unwrap_or_else(|e| e.into_inner());
            shared.result = Some(done);
            if let Some(waker) = shared.waker.take() {
                waker.wake();
            }
        });
    if spawned.is_err() {
        return FlushFuture::ready(false);
    }
    FlushFuture { shared }
}

struct Shared {
    result: Option<bool>,
    waker: Option<Waker>,
}

/// What [`flush_async`] returns: resolves to true when the queue emptied in time.
#[must_use = "futures do nothing unless awaited"]
pub struct FlushFuture {
    shared: Arc<Mutex<Shared>>,
}

impl FlushFuture {
    fn ready(result: bool) -> Self {
        FlushFuture {
            shared: Arc::new(Mutex::new(Shared {
                result: Some(result),
                waker: None,
            })),
        }
    }
}

impl Future for FlushFuture {
    type Output = bool;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<bool> {
        let mut shared = self.shared.lock().unwrap_or_else(|e| e.into_inner());
        match shared.result {
            Some(done) => Poll::Ready(done),
            None => {
                shared.waker = Some(cx.waker().clone());
                Poll::Pending
            }
        }
    }
}
