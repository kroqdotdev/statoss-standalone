//! What the crate does to every event and log line on its way out, whoever made it.
//!
//! These run after the app's own `before_send` and `before_send_log`, so what
//! reaches StatOSS is valid whatever those did. They keep to what the
//! TypeScript SDK does (`sdk/src/client.ts`): tag values cut to 200 characters,
//! an event over 1 MB sent without its breadcrumbs and extra, a log line with a
//! severity number inside its range, a body cut at 64 KiB with its size kept as
//! `statoss.truncated`, and attribute values cut at 8 KiB. Intake cuts them
//! the same way, so one huge line cannot take the batch it travels in down.

use std::panic::PanicHookInfo;

use sentry::protocol::{
    ClientSdkPackage, Event, Frame, Log, LogAttribute, LogLevel, LogSeverityNumber, Stacktrace,
    Value,
};

use crate::names::{cut_bytes, cut_chars, TAG_VALUE_MAX};
use crate::schema::Like;

/// The server drops event items over 1 MiB; the SDK stays under it as the TypeScript one does.
pub(crate) const MAX_EVENT_BYTES: usize = 1_000_000;
/// What intake keeps of a log line's body.
pub(crate) const MAX_BODY_BYTES: usize = 64 * 1024;
/// What intake keeps of an attribute's value.
pub(crate) const MAX_ATTRIBUTE_BYTES: usize = 8 * 1024;
/// The attribute that holds a cut body's size in bytes before the cut.
pub(crate) const TRUNCATED: &str = "statoss.truncated";

pub(crate) const SDK_PACKAGE: &str = "cargo:statoss";
pub(crate) const SDK_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Makes an event valid and within size, after `before_send`.
pub(crate) fn finish_event(mut event: Event<'static>) -> Option<Event<'static>> {
    for value in event.tags.values_mut() {
        if value.chars().count() > TAG_VALUE_MAX {
            *value = cut_chars(value, TAG_VALUE_MAX).to_owned();
        }
    }
    if let Some(sdk) = event.sdk.as_mut() {
        let sdk = sdk.to_mut();
        if !sdk.packages.iter().any(|p| p.name == SDK_PACKAGE) {
            sdk.packages.push(ClientSdkPackage {
                name: SDK_PACKAGE.into(),
                version: SDK_VERSION.into(),
            });
        }
    }
    trim_sdk_frames(&mut event);
    link_stack_to_error(&mut event);
    if is_over(&event, MAX_EVENT_BYTES) {
        event.breadcrumbs = Default::default();
        if is_over(&event, MAX_EVENT_BYTES) {
            event.extra.clear();
        }
    }
    Some(event)
}

/// The crates whose frames sit on top of the app's own when it captures: this
/// one, Sentry's, the standard library and the error and logging crates that
/// call into them. Their functions start with the crate's name, as
/// `<alloc[12e9]::boxed::Box<..>>::call_once` or `std::panicking::begin_panic`.
const LIBRARY_CRATES: &[&str] = &[
    "statoss",
    "sentry",
    "sentry_core",
    "sentry_types",
    "sentry_backtrace",
    "sentry_panic",
    "sentry_tracing",
    "sentry_log",
    "sentry_anyhow",
    "sentry_contexts",
    "sentry_tower",
    "sentry_actix",
    "std",
    "core",
    "alloc",
    "backtrace",
    "anyhow",
    "eyre",
    "tracing",
    "tracing_core",
    "tracing_subscriber",
    "log",
    "__rustc",
    "rust_begin_unwind",
    "rust_panic",
];

/// The crates whose frames are the standard library's, by the `package` Sentry
/// reads from a frame's function name.
const STD_PACKAGES: &[&str] = &["std", "core", "alloc"];

/// Whether a frame is one of the libraries' and not the app's: by its package
/// (Sentry sets it from the name, so it is `core` for the blanket impl
/// `<T as core::convert::Into<U>>::into`), or by the crate its function name
/// starts with.
fn is_library_frame(frame: &Frame) -> bool {
    frame
        .package
        .as_deref()
        .is_some_and(|package| STD_PACKAGES.contains(&package))
        || frame.function.as_deref().is_some_and(is_library_function)
}

/// Whether a function name starts with a library crate: `std::thread::spawn`,
/// `<alloc[12e9]::boxed::Box<..>>::call_once`, or a blanket impl, whose
/// implementor is a bare name and so says nothing, but whose trait does:
/// `<T as core::convert::Into<U>>::into` is core's, while
/// `<shop::Order as core::fmt::Display>::fmt` is the app's.
fn is_library_function(function: &str) -> bool {
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let mut name = function.trim_start_matches("_<").trim_start_matches('<');
    if let Some((implementor, trait_path)) = name.split_once(" as ") {
        if !implementor.is_empty() && implementor.chars().all(is_word) {
            name = trait_path;
        }
    }
    let end = name.find(|c: char| !is_word(c)).unwrap_or(name.len());
    LIBRARY_CRATES.contains(&&name[..end])
}

/// Takes the SDK's own frames, and the library frames between them and the
/// app, off the top of a stack taken at the capture or in the panic hook, so
/// that the top frame (and the culprit StatOSS shows) is the app's. Stacks
/// without symbols, and stacks that hold nothing of the app's, are left as they are.
fn trim_stack(stacktrace: &mut Stacktrace) {
    let app = stacktrace.frames.iter().rposition(|f| !is_library_frame(f));
    if let Some(last) = app {
        stacktrace.frames.truncate(last + 1);
    }
}

fn trim_sdk_frames(event: &mut Event<'static>) {
    for exception in event.exception.values.iter_mut() {
        if let Some(stacktrace) = exception.stacktrace.as_mut() {
            trim_stack(stacktrace);
        }
    }
    for thread in event.threads.values.iter_mut() {
        if let (true, Some(stacktrace)) = (thread.current, thread.stacktrace.as_mut()) {
            trim_stack(stacktrace);
        }
    }
}

/// Names the stack that `attach_stacktrace` put on the event as the stack of
/// the error captured. Sentry's integration adds the current thread's stack as a
/// thread; with one exception StatOSS reads it as that exception's, and with a
/// chain it needs the exception to name its thread, or the stack is lost. The
/// error you captured is the last of the chain, so it is the one that names it.
fn link_stack_to_error(event: &mut Event<'static>) {
    if event.exception.iter().any(|e| e.stacktrace.is_some()) {
        return;
    }
    let thread = event
        .threads
        .iter()
        .find(|t| t.current && t.stacktrace.is_some())
        .and_then(|t| t.id.clone());
    if let (Some(id), Some(last)) = (thread, event.exception.values.last_mut()) {
        if last.thread_id.is_none() {
            last.thread_id = Some(id);
        }
    }
}

/// Whether the event's JSON is longer than `max` bytes.
///
/// This is one extra pass over each event on the capturing thread (the
/// transport serializes it again for the wire; it cannot be reused, since
/// `before_send` hands back an `Event` and not bytes). The pass writes into a
/// counter instead of a buffer, so it allocates nothing, and it stops at `max`,
/// so an event of any size costs at most `max` bytes of work, and a second pass
/// is made only for an event that was over. Log lines do not pass through it.
fn is_over(event: &Event<'_>, max: usize) -> bool {
    let mut count = Count { seen: 0, max };
    // An event that does not serialize at all is left for the transport to drop.
    let _ = serde_json::to_writer(&mut count, event);
    count.seen > max
}

/// A writer that counts bytes and refuses the write that passes `max`.
struct Count {
    seen: usize,
    max: usize,
}

impl std::io::Write for Count {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.seen += buf.len();
        if self.seen > self.max {
            return Err(std::io::Error::other("over the limit"));
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The attributes sentry-core fills in from the scope's user.
const USER_ATTRIBUTES: [&str; 3] = ["user.id", "user.name", "user.email"];
/// A null attribute that marks a line as guarded; `finish_log` takes it off.
const USER_GUARD: &str = "statoss.user_guard";

/// Keeps the scope's user off a line without `send_default_pii` and leaves
/// what the app put there itself, before the line goes to sentry-core.
///
/// sentry-core copies `user.id`, `user.name` and `user.email` from the scope
/// into every line, each only when the line has no attribute of that name.
/// This gives the ones the app did not set a null value, which stops the copy
/// and which `finish_log` drops, and marks the line so that `finish_log` knows
/// an attribute with a value on it was set by the app.
pub(crate) fn keep_scope_user_off(log: &mut Log, send_default_pii: bool) {
    if send_default_pii {
        return;
    }
    for key in USER_ATTRIBUTES {
        log.attributes
            .entry(key.to_owned())
            .or_insert(LogAttribute(Value::Null));
    }
    log.attributes
        .insert(USER_GUARD.to_owned(), LogAttribute(Value::Null));
}

/// Takes the guard `keep_scope_user_off` put on a line, and the null user
/// attributes that came with it, before the app's `before_send_log` sees
/// the line; whether the line was guarded.
pub(crate) fn take_user_guard(log: &mut Log) -> bool {
    if log.attributes.remove(USER_GUARD).is_none() {
        return false;
    }
    for key in USER_ATTRIBUTES {
        if log.attributes.get(key).is_some_and(|v| v.0.is_null()) {
            log.attributes.remove(key);
        }
    }
    true
}

/// Makes a log line valid and within size, after `before_send_log`.
/// `guarded` is what `take_user_guard` said before that hook ran.
pub(crate) fn finish_log(mut log: Log, send_default_pii: bool, guarded: bool) -> Option<Log> {
    let like = like_of(log.level);
    let (low, high) = like.range();
    log.severity_number = match log.severity_number.and_then(number_of) {
        Some(n) if (low..=high).contains(&n) => log.severity_number,
        _ => LogSeverityNumber::try_from(low).ok(),
    };

    // sentry-core copies the scope's user onto every line; StatOSS does so only
    // with send_default_pii, as @statoss/sdk does. A line made through this
    // crate was guarded before it got here (`keep_scope_user_off`), so the scope
    // copied nothing and what is on it is what the app set. A line that was not
    // (Sentry's own `logger_info!` macros) cannot tell the two apart, and its
    // user attributes go.
    let guarded = guarded || take_user_guard(&mut log);
    if !send_default_pii && !guarded {
        for key in USER_ATTRIBUTES {
            log.attributes.remove(key);
        }
    }

    // sentry-core writes the enclosing span's id as `parent_span_id`; the
    // logs protocol names it `sentry.trace.parent_span_id`.
    if !log.attributes.contains_key("sentry.trace.parent_span_id") {
        if let Some(span) = log.attributes.remove("parent_span_id") {
            log.attributes
                .insert("sentry.trace.parent_span_id".to_owned(), span);
        }
    }

    log.attributes.retain(|_, value| !value.0.is_null());
    for value in log.attributes.values_mut() {
        if let Some(cut) = capped(&value.0) {
            *value = LogAttribute(Value::String(cut));
        }
    }

    if log.body.len() > MAX_BODY_BYTES {
        log.attributes.insert(
            TRUNCATED.to_owned(),
            LogAttribute(Value::from(log.body.len() as u64)),
        );
        log.body = cut_bytes(&log.body, MAX_BODY_BYTES);
    }
    Some(log)
}

/// An attribute value as the text intake keeps, when it has to change: a string
/// past 8 KiB, or an array or object (sent as JSON text).
fn capped(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if s.len() > MAX_ATTRIBUTE_BYTES => {
            Some(cut_bytes(s, MAX_ATTRIBUTE_BYTES))
        }
        Value::Array(_) | Value::Object(_) => {
            Some(cut_bytes(&value.to_string(), MAX_ATTRIBUTE_BYTES))
        }
        _ => None,
    }
}

fn number_of(n: LogSeverityNumber) -> Option<u8> {
    // LogSeverityNumber holds a u8 that serde writes as a number.
    serde_json::to_value(n)
        .ok()?
        .as_u64()
        .and_then(|v| u8::try_from(v).ok())
}

pub(crate) fn like_of(level: LogLevel) -> Like {
    match level {
        LogLevel::Trace => Like::Trace,
        LogLevel::Debug => Like::Debug,
        LogLevel::Info => Like::Info,
        LogLevel::Warn => Like::Warning,
        LogLevel::Error => Like::Error,
        LogLevel::Fatal => Like::Fatal,
    }
}

/// A panic as an event: sentry-panic's own, with where it happened and which thread.
pub(crate) fn panic_event(info: &PanicHookInfo<'_>) -> Option<Event<'static>> {
    let mut event =
        sentry::integrations::panic::PanicIntegration::default().event_from_panic_info(info);
    if let Some(location) = info.location() {
        event.extra.insert(
            "panic.location".into(),
            Value::String(format!(
                "{}:{}:{}",
                location.file(),
                location.line(),
                location.column()
            )),
        );
    }
    let thread = std::thread::current();
    event.extra.insert(
        "panic.thread".into(),
        Value::String(thread.name().unwrap_or("<unnamed>").to_owned()),
    );
    Some(event)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn line(body: &str) -> Log {
        Log {
            level: LogLevel::Info,
            body: body.into(),
            trace_id: None,
            timestamp: std::time::SystemTime::now(),
            severity_number: None,
            attributes: BTreeMap::new(),
        }
    }

    fn severity(log: &Log) -> u8 {
        number_of(log.severity_number.unwrap()).unwrap()
    }

    #[test]
    fn a_line_gets_the_start_of_its_range_as_severity() {
        let log = finish_log(line("x"), false, false).unwrap();
        assert_eq!(severity(&log), 9);
        let mut warn = line("x");
        warn.level = LogLevel::Warn;
        assert_eq!(severity(&finish_log(warn, false, false).unwrap()), 13);
    }

    #[test]
    fn a_severity_inside_the_range_is_kept_and_outside_it_is_not() {
        let mut ok = line("x");
        ok.severity_number = LogSeverityNumber::try_from(11).ok();
        assert_eq!(severity(&finish_log(ok, false, false).unwrap()), 11);
        let mut bad = line("x");
        bad.severity_number = LogSeverityNumber::try_from(20).ok();
        assert_eq!(severity(&finish_log(bad, false, false).unwrap()), 9);
    }

    #[test]
    fn a_long_body_is_cut_and_its_size_kept() {
        let body = "é".repeat(40_000);
        let size = body.len();
        let log = finish_log(line(&body), false, false).unwrap();
        assert!(log.body.len() <= MAX_BODY_BYTES);
        assert!(log.body.ends_with("..."));
        assert_eq!(log.attributes[TRUNCATED].0, Value::from(size as u64));
        let short = finish_log(line("short"), false, false).unwrap();
        assert!(!short.attributes.contains_key(TRUNCATED));
    }

    #[test]
    fn attribute_values_are_cut_and_nested_ones_become_text() {
        let mut log = line("x");
        log.attributes
            .insert("big".into(), LogAttribute(Value::String("a".repeat(9000))));
        log.attributes
            .insert("list".into(), LogAttribute(serde_json::json!([1, 2])));
        log.attributes
            .insert("nothing".into(), LogAttribute(Value::Null));
        log.attributes
            .insert("n".into(), LogAttribute(Value::from(7)));
        let log = finish_log(log, false, false).unwrap();
        assert_eq!(
            log.attributes["big"].0.as_str().unwrap().len(),
            MAX_ATTRIBUTE_BYTES
        );
        assert_eq!(log.attributes["list"].0, Value::String("[1,2]".into()));
        assert!(!log.attributes.contains_key("nothing"));
        assert_eq!(log.attributes["n"].0, Value::from(7));
    }

    #[test]
    fn the_user_stays_off_a_line_without_send_default_pii() {
        let mut log = line("x");
        log.attributes
            .insert("user.id".into(), LogAttribute(Value::from("7")));
        log.attributes
            .insert("user.email".into(), LogAttribute(Value::from("a@b.c")));
        log.attributes
            .insert("order".into(), LogAttribute(Value::from(1)));
        let kept = finish_log(log.clone(), true, false).unwrap();
        assert!(kept.attributes.contains_key("user.id"));
        let stripped = finish_log(log, false, false).unwrap();
        assert!(!stripped.attributes.contains_key("user.id"));
        assert!(!stripped.attributes.contains_key("user.email"));
        assert!(stripped.attributes.contains_key("order"));
    }

    /// What sentry-core does to a line: the scope's user fills in each of the
    /// three attributes the line does not have.
    fn scope_copies_its_user(log: &mut Log) {
        for (key, value) in [
            ("user.id", "scope-id"),
            ("user.name", "scope-name"),
            ("user.email", "scope@example.com"),
        ] {
            log.attributes
                .entry(key.into())
                .or_insert(LogAttribute(Value::from(value)));
        }
    }

    #[test]
    fn a_user_attribute_the_app_set_stays_and_the_scopes_user_does_not_come() {
        let mut log = line("x");
        log.attributes
            .insert("user.id".into(), LogAttribute(Value::from("app-set")));
        keep_scope_user_off(&mut log, false);
        scope_copies_its_user(&mut log);
        let sent = finish_log(log, false, false).unwrap();
        assert_eq!(sent.attributes["user.id"].0, Value::from("app-set"));
        assert!(!sent.attributes.contains_key("user.name"));
        assert!(!sent.attributes.contains_key("user.email"));
        assert!(!sent.attributes.contains_key(USER_GUARD));
        assert!(sent.attributes.values().all(|v| !v.0.is_null()));
    }

    #[test]
    fn the_apps_hook_sees_neither_the_guard_nor_the_placeholders() {
        let mut log = line("x");
        log.attributes
            .insert("user.id".into(), LogAttribute(Value::from("app-set")));
        keep_scope_user_off(&mut log, false);
        scope_copies_its_user(&mut log);
        // As options.rs does around the app's before_send_log.
        let guarded = take_user_guard(&mut log);
        assert!(guarded);
        assert_eq!(log.attributes["user.id"].0, Value::from("app-set"));
        assert!(!log.attributes.contains_key("user.name"));
        assert!(!log.attributes.contains_key("user.email"));
        assert!(!log.attributes.contains_key(USER_GUARD));
        let sent = finish_log(log, false, guarded).unwrap();
        assert_eq!(sent.attributes["user.id"].0, Value::from("app-set"));
    }

    #[test]
    fn a_guarded_line_with_all_three_set_by_the_app_keeps_all_three() {
        let mut log = line("x");
        for (key, value) in [
            ("user.id", "1"),
            ("user.name", "n"),
            ("user.email", "e@x.y"),
        ] {
            log.attributes
                .insert(key.into(), LogAttribute(Value::from(value)));
        }
        keep_scope_user_off(&mut log, false);
        scope_copies_its_user(&mut log);
        let sent = finish_log(log, false, false).unwrap();
        assert_eq!(sent.attributes["user.id"].0, Value::from("1"));
        assert_eq!(sent.attributes["user.name"].0, Value::from("n"));
        assert_eq!(sent.attributes["user.email"].0, Value::from("e@x.y"));
    }

    #[test]
    fn a_line_nobody_guarded_loses_its_user_attributes_as_before() {
        let mut log = line("x");
        scope_copies_its_user(&mut log);
        let sent = finish_log(log, false, false).unwrap();
        for key in USER_ATTRIBUTES {
            assert!(!sent.attributes.contains_key(key), "{key}");
        }
    }

    #[test]
    fn with_send_default_pii_nothing_is_guarded_and_the_scopes_user_stays() {
        let mut log = line("x");
        log.attributes
            .insert("user.id".into(), LogAttribute(Value::from("app-set")));
        keep_scope_user_off(&mut log, true);
        assert!(!log.attributes.contains_key(USER_GUARD));
        assert!(!log.attributes.contains_key("user.name"));
        scope_copies_its_user(&mut log);
        let sent = finish_log(log, true, false).unwrap();
        assert_eq!(sent.attributes["user.id"].0, Value::from("app-set"));
        assert_eq!(sent.attributes["user.name"].0, Value::from("scope-name"));
        assert_eq!(
            sent.attributes["user.email"].0,
            Value::from("scope@example.com")
        );
    }

    #[test]
    fn tag_values_are_cut_to_200_characters() {
        let mut event = Event::default();
        event.tags.insert("route".into(), "r".repeat(300));
        event.tags.insert("short".into(), "ok".into());
        let event = finish_event(event).unwrap();
        assert_eq!(event.tags["route"].chars().count(), 200);
        assert_eq!(event.tags["short"], "ok");
    }

    #[test]
    fn the_attached_stack_is_named_by_the_last_error_of_a_chain() {
        use sentry::protocol::{Exception, Stacktrace, Thread};
        let mut event = Event::default();
        event.exception.values = vec![
            Exception {
                ty: "Inner".into(),
                ..Default::default()
            },
            Exception {
                ty: "Outer".into(),
                ..Default::default()
            },
        ];
        event.threads.values.push(Thread {
            id: Some("7".into()),
            current: true,
            stacktrace: Some(Stacktrace::default()),
            ..Default::default()
        });
        let event = finish_event(event).unwrap();
        assert_eq!(event.exception.values[0].thread_id, None);
        assert_eq!(event.exception.values[1].thread_id, Some("7".into()));

        // An error that came with its own stack keeps it and names no thread.
        let mut own = Event::default();
        own.exception.values = vec![Exception {
            stacktrace: Some(Stacktrace::default()),
            ..Default::default()
        }];
        own.threads.values.push(Thread {
            id: Some("7".into()),
            current: true,
            stacktrace: Some(Stacktrace::default()),
            ..Default::default()
        });
        assert_eq!(
            finish_event(own).unwrap().exception.values[0].thread_id,
            None
        );
    }

    fn stack(functions: &[&str]) -> sentry::protocol::Stacktrace {
        sentry::protocol::Stacktrace {
            frames: functions
                .iter()
                .map(|f| sentry::protocol::Frame {
                    function: Some((*f).into()),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }

    fn functions(event: &Event<'static>) -> Vec<String> {
        event.threads.values[0]
            .stacktrace
            .as_ref()
            .unwrap()
            .frames
            .iter()
            .filter_map(|f| f.function.clone())
            .collect()
    }

    fn with_stack(functions: &[&str]) -> Event<'static> {
        let mut event = Event::default();
        event.threads.values.push(sentry::protocol::Thread {
            id: Some("1".into()),
            current: true,
            stacktrace: Some(stack(functions)),
            ..Default::default()
        });
        event
    }

    #[test]
    fn the_sdks_frames_come_off_the_top_of_a_stack() {
        let event = finish_event(with_stack(&[
            "shop::main",
            "shop::pay",
            "std::thread::local::LocalKey<T>::with",
            "<alloc[12e961f32105355]::boxed::Box<dyn core::ops::function::FnOnce<()>>>::call_once",
            "<statoss::capture::Capture<statoss::ids::Untyped>>::send",
            "sentry_core::hub::Hub::capture_event",
            "backtrace::backtrace::trace",
        ]))
        .unwrap();
        assert_eq!(functions(&event), ["shop::main", "shop::pay"]);
    }

    #[test]
    fn a_panics_machinery_comes_off_down_to_the_code_that_panicked() {
        let event = finish_event(with_stack(&[
            "shop::main",
            "shop::pay",
            "core::panicking::panic_fmt",
            "rust_begin_unwind",
            "std::panicking::begin_panic_handler",
            "<sentry_panic::PanicIntegration>::event_from_panic_info",
        ]))
        .unwrap();
        assert_eq!(functions(&event), ["shop::main", "shop::pay"]);
    }

    #[test]
    fn a_stack_with_no_symbols_or_nothing_of_the_apps_is_left_as_it_is() {
        let unknown = ["std::rt::lang_start", "<unknown>", "<unknown>"];
        let event = finish_event(with_stack(&unknown)).unwrap();
        assert_eq!(functions(&event), unknown);
        let library = ["std::rt::lang_start", "statoss::init"];
        let event = finish_event(with_stack(&library)).unwrap();
        assert_eq!(functions(&event), library);
    }

    /// An event whose stack has frames with the package Sentry reads from the name.
    fn with_packaged_stack(frames: &[(&str, Option<&str>)]) -> Event<'static> {
        let mut event = with_stack(&[]);
        event.threads.values[0].stacktrace = Some(sentry::protocol::Stacktrace {
            frames: frames
                .iter()
                .map(|(function, package)| sentry::protocol::Frame {
                    function: Some((*function).into()),
                    package: package.map(Into::into),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        });
        event
    }

    /// The top of a stack that was captured inside `shop::pay`, with the standard
    /// library's blanket impls between it and the SDK, as the names read with and
    /// without a package (Sentry sets `core` for `<T as core::..>` from the trait).
    #[test]
    fn a_blanket_impl_of_the_standard_library_is_not_the_culprit() {
        let with_packages = finish_event(with_packaged_stack(&[
            ("shop::main", Some("shop")),
            ("shop::pay", Some("shop")),
            ("<T as core::convert::Into<U>>::into", Some("core")),
            (
                "<alloc::string::String as core::convert::From<&str>>::from",
                Some("alloc"),
            ),
            ("<statoss::capture::Capture>::send", Some("statoss")),
        ]))
        .unwrap();
        assert_eq!(functions(&with_packages), ["shop::main", "shop::pay"]);

        // The name alone says the same, for a frame whose package was not set.
        let names_only = finish_event(with_stack(&[
            "shop::main",
            "shop::pay",
            "<T as core::convert::Into<U>>::into",
            "<F as alloc::boxed::FnBox<A>>::call_box",
            "<I as core::iter::traits::collect::IntoIterator>::into_iter",
            "<statoss::capture::Capture>::send",
        ]))
        .unwrap();
        assert_eq!(functions(&names_only), ["shop::main", "shop::pay"]);
    }

    #[test]
    fn a_frame_of_std_core_or_alloc_by_its_package_comes_off_whatever_its_name() {
        let event = finish_event(with_packaged_stack(&[
            ("shop::pay", Some("shop")),
            ("{{closure}}", Some("std")),
            ("call_once", Some("core")),
            ("drop_in_place", Some("alloc")),
        ]))
        .unwrap();
        assert_eq!(functions(&event), ["shop::pay"]);

        // A package that is not the library's keeps the frame.
        let event = finish_event(with_packaged_stack(&[
            ("shop::pay", Some("shop")),
            ("{{closure}}", Some("tokio")),
        ]))
        .unwrap();
        assert_eq!(functions(&event), ["shop::pay", "{{closure}}"]);
    }

    #[test]
    fn the_apps_own_impls_of_library_traits_are_still_the_apps() {
        let stack = [
            "shop::main",
            "<shop::Order as core::fmt::Display>::fmt",
            "<u8 as shop::Pretty>::pretty",
            "<T as shop::Show>::show",
        ];
        let event = finish_event(with_stack(&stack)).unwrap();
        assert_eq!(functions(&event), stack);
        let packaged = finish_event(with_packaged_stack(&[
            ("shop::main", Some("shop")),
            ("<shop::Order as core::fmt::Display>::fmt", Some("shop")),
        ]))
        .unwrap();
        assert_eq!(functions(&packaged).len(), 2);
    }

    #[test]
    fn a_library_function_is_known_by_the_crate_its_name_starts_with() {
        for library in [
            "std::thread::spawn",
            "core::ops::function::FnOnce::call_once",
            "<alloc[12e961f32105355]::boxed::Box<dyn core::ops::function::FnOnce<()>>>::call_once",
            "_<sentry_core::hub::Hub>::capture_event",
            "<T as core::convert::Into<U>>::into",
            "<i32 as alloc::string::ToString>::to_string",
            "rust_begin_unwind",
        ] {
            assert!(is_library_function(library), "{library}");
        }
        for app in [
            "shop::pay",
            "<shop::Order as core::fmt::Display>::fmt",
            "<T as shop::Show>::show",
            "<unknown>",
            "stdout::print",
            "",
        ] {
            assert!(!is_library_function(app), "{app}");
        }
    }

    #[test]
    fn the_size_check_agrees_with_the_event_serialized_whole() {
        let mut event = Event::default();
        event
            .extra
            .insert("a".into(), Value::String("x".repeat(5_000)));
        let size = serde_json::to_vec(&event).unwrap().len();
        assert!(!is_over(&event, size));
        assert!(is_over(&event, size - 1));
        assert!(!is_over(&Event::default(), MAX_EVENT_BYTES));
    }

    #[test]
    fn a_huge_event_loses_its_breadcrumbs_then_its_extra() {
        let mut event = Event::default();
        let big = Value::String("x".repeat(600_000));
        event.extra.insert("a".into(), big.clone());
        event.extra.insert("b".into(), big);
        event.breadcrumbs.values.push(sentry::protocol::Breadcrumb {
            message: Some("kept only when it fits".into()),
            ..Default::default()
        });
        let event = finish_event(event).unwrap();
        assert!(event.breadcrumbs.values.is_empty());
        assert!(event.extra.is_empty());
    }
}
