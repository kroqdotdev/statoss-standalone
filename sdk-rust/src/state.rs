//! What `init` leaves for the rest of the crate: the schema, and whether logs are on.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

use crate::schema::Schema;

pub(crate) struct State {
    pub(crate) schema: Option<Schema>,
    pub(crate) debug: bool,
}

static STATE: RwLock<Option<Arc<State>>> = RwLock::new(None);
static LOGS_ON: AtomicBool = AtomicBool::new(false);

pub(crate) fn install(state: Arc<State>, logs: bool) {
    if let Ok(mut slot) = STATE.write() {
        *slot = Some(state);
    }
    LOGS_ON.store(logs, Ordering::Release);
}

/// Forgets the state when it is still the one `state` names, so a guard that is
/// dropped after a later `init` does not undo that `init`.
pub(crate) fn uninstall(state: &Arc<State>) {
    if let Ok(mut slot) = STATE.write() {
        if slot.as_ref().is_some_and(|s| Arc::ptr_eq(s, state)) {
            *slot = None;
            LOGS_ON.store(false, Ordering::Release);
        }
    }
}

pub(crate) fn current() -> Option<Arc<State>> {
    STATE.read().ok().and_then(|s| s.clone())
}

/// The quick check before a log line is built.
pub(crate) fn logs_on() -> bool {
    LOGS_ON.load(Ordering::Acquire)
}

/// Unit tests that install a state take this first, so they do not see each other's.
#[cfg(test)]
pub(crate) fn test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Says something to stderr when `init` had `debug(true)`, as the other SDKs do with `debug: true`.
pub(crate) fn debug(message: impl FnOnce() -> String) {
    if current().is_some_and(|s| s.debug) {
        eprintln!("[statoss] {}", message());
    }
}
