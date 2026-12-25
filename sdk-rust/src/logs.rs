//! Log lines, as Sentry's logger sends them and `@statoss/sdk` does
//! (`sdk/src/logs.ts`): `log` items in envelopes, each line with a level, a
//! body, a trace id, a severity number and typed attributes
//! (<https://develop.sentry.dev/sdk/telemetry/logs/>).
//!
//! The batching, the queue and the sending are sentry-core's: lines wait in a
//! batch of 100 or for 5 seconds, a batch is one envelope item, and the
//! transport keeps at most 30 envelopes (see `Options::transport_channel_capacity`)
//! and drops the rest as lost, counted in a client report. A line is built on
//! the calling thread without waiting for the network.

use std::collections::BTreeMap;
use std::fmt::Display;
use std::marker::PhantomData;
use std::time::SystemTime;

pub use sentry::protocol::LogLevel;
use sentry::protocol::{Log, LogAttribute, LogSeverityNumber, Value};
use sentry::Hub;

use crate::hooks;
use crate::ids::{SchemaDef, Untyped};
use crate::level::{self, first_severity};
use crate::names::LEVEL_TAG;
use crate::state;

/// Where log lines are made: one method for each of the six levels, and
/// [`log`](Self::log) for a level of the schema's. Nothing is sent unless
/// [`Options::logs`](crate::Options::logs) is on.
///
/// ```
/// let logger = statoss::logger();
/// logger.info("Order paid").attr("order_id", 7).attr("amount", 12.5).send();
/// logger.log("payment-failed", "Card declined").attr("order_id", 7).send();
/// ```
pub struct Logger<S: SchemaDef = Untyped>(PhantomData<fn() -> S>);

impl<S: SchemaDef> Clone for Logger<S> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<S: SchemaDef> Copy for Logger<S> {}

impl<S: SchemaDef> Default for Logger<S> {
    fn default() -> Self {
        Self::new()
    }
}

impl<S: SchemaDef> std::fmt::Debug for Logger<S> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Logger")
    }
}

macro_rules! at_level {
    ($($(#[$doc:meta])* $name:ident => $level:ident),* $(,)?) => {$(
        $(#[$doc])*
        pub fn $name(&self, message: impl Into<String>) -> LogLine<S> {
            self.at(LogLevel::$level, message)
        }
    )*};
}

impl<S: SchemaDef> Logger<S> {
    /// A logger for the schema `S`.
    pub const fn new() -> Self {
        Logger(PhantomData)
    }

    at_level! {
        /// A line at `trace`.
        trace => Trace,
        /// A line at `debug`.
        debug => Debug,
        /// A line at `info`.
        info => Info,
        /// A line at `warn`.
        warn => Warn,
        /// A line at `error`.
        error => Error,
        /// A line at `fatal`.
        fatal => Fatal,
    }

    /// A line at one of the six levels, chosen at run time.
    pub fn at(&self, level: LogLevel, message: impl Into<String>) -> LogLine<S> {
        let like = crate::hooks::like_of(level);
        LogLine::new(level, Some(first_severity(like)), None, message.into())
    }

    /// A line at a level by name: one of the schema's, or one of Sentry's five
    /// (`"warning"`, `"fatal"`...). A level of your own is sent at its range's
    /// level (`trace` stays `trace`) with the severity the schema gives it and
    /// its name as the attribute `statoss.level`. A name nobody declared is
    /// sent as `error`.
    pub fn log(&self, level: impl Into<S::Level>, message: impl Into<String>) -> LogLine<S> {
        let level: S::Level = level.into();
        match level::resolve(&level) {
            Some(r) => LogLine::new(r.like.log_level(), Some(r.severity), r.own, message.into()),
            None => self.at(LogLevel::Info, message),
        }
    }
}

/// A log line on its way, with its attributes. Nothing is sent until [`send`](Self::send).
#[must_use = "a log line is sent by `.send()`"]
pub struct LogLine<S: SchemaDef = Untyped> {
    log: Option<Log>,
    parameters: usize,
    schema: PhantomData<fn() -> S>,
}

impl<S: SchemaDef> LogLine<S> {
    fn new(level: LogLevel, severity: Option<u8>, own: Option<String>, body: String) -> Self {
        // With logs off, the line is never built.
        let on = state::logs_on();
        let log = on.then(|| {
            let mut attributes = BTreeMap::new();
            if let Some(name) = own {
                attributes.insert(LEVEL_TAG.to_owned(), LogAttribute(Value::String(name)));
            }
            Log {
                level,
                body,
                trace_id: None,
                timestamp: SystemTime::now(),
                severity_number: severity.and_then(|n| LogSeverityNumber::try_from(n).ok()),
                attributes,
            }
        });
        LogLine {
            log,
            parameters: 0,
            schema: PhantomData,
        }
    }

    /// An attribute: text, a number or a bool is sent as itself, a list or map as JSON text.
    /// A `null` is left out.
    pub fn attr(mut self, key: impl Into<String>, value: impl Into<Value>) -> Self {
        if let Some(log) = self.log.as_mut() {
            let key = key.into();
            if !key.is_empty() {
                log.attributes.insert(key, LogAttribute(value.into()));
            }
        }
        self
    }

    /// Attributes, as the pairs of a map.
    pub fn attrs<K, V>(mut self, attributes: impl IntoIterator<Item = (K, V)>) -> Self
    where
        K: Into<String>,
        V: Into<Value>,
    {
        for (key, value) in attributes {
            self = self.attr(key, value);
        }
        self
    }

    /// The template the message was made from, with `%s` where a value went, as
    /// the other SDKs write it. Add each value with [`param`](Self::param).
    /// The body is still the message you gave.
    pub fn template(self, template: impl Display) -> Self {
        self.attr("sentry.message.template", template.to_string())
    }

    /// A value of the message's template, sent as `sentry.message.parameter.<n>`.
    pub fn param(mut self, value: impl Into<Value>) -> Self {
        let key = format!("sentry.message.parameter.{}", self.parameters);
        self.parameters += 1;
        self.attr(key, value)
    }

    /// Queues the line. The trace id is the current span's, else the scope's.
    pub fn send(self) {
        if let Some(log) = self.log {
            emit(log);
        }
    }
}

/// Hands a line to the Sentry client bound to the current hub, if logs are on.
pub(crate) fn emit(mut log: Log) {
    if state::logs_on() {
        keep_scope_user_off(&mut log);
        Hub::with_active(|hub| hub.capture_log(log));
    }
}

/// Keeps the scope's user off a line before it goes to the client bound to the
/// current hub, unless that client sends the user (`send_default_pii`); see
/// `hooks::keep_scope_user_off`.
pub(crate) fn keep_scope_user_off(log: &mut Log) {
    let send_default_pii =
        Hub::with_active(|hub| hub.client().map(|client| client.options().send_default_pii));
    if let Some(send_default_pii) = send_default_pii {
        hooks::keep_scope_user_off(log, send_default_pii);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{Like, Schema};
    use crate::state::State;
    use std::sync::Arc;

    fn captured(f: impl FnOnce()) -> Vec<Log> {
        let _lock = state::test_lock();
        let state = Arc::new(State {
            schema: Some(Schema::new().level("payment-failed", Like::Error).level(
                "audit.read",
                crate::LevelSettings::new(Like::Trace).severity(3),
            )),
            debug: false,
        });
        state::install(state.clone(), true);
        let envelopes = sentry::test::with_captured_envelopes(f);
        state::uninstall(&state);
        envelopes
            .iter()
            .flat_map(|e| e.items())
            .filter_map(|item| match item {
                sentry::protocol::EnvelopeItem::ItemContainer(
                    sentry::protocol::ItemContainer::Logs(logs),
                ) => Some(logs.clone()),
                _ => None,
            })
            .flatten()
            .collect()
    }

    #[test]
    fn the_six_levels_go_with_the_start_of_their_range() {
        let logs = captured(|| {
            let l = crate::logger();
            l.trace("t").send();
            l.debug("d").send();
            l.info("i").send();
            l.warn("w").send();
            l.error("e").send();
            l.fatal("f").send();
        });
        let sent: Vec<(LogLevel, Option<LogSeverityNumber>)> =
            logs.iter().map(|l| (l.level, l.severity_number)).collect();
        let n = |v: u8| LogSeverityNumber::try_from(v).ok();
        assert_eq!(
            sent,
            vec![
                (LogLevel::Trace, n(1)),
                (LogLevel::Debug, n(5)),
                (LogLevel::Info, n(9)),
                (LogLevel::Warn, n(13)),
                (LogLevel::Error, n(17)),
                (LogLevel::Fatal, n(21)),
            ]
        );
    }

    #[test]
    fn a_level_of_your_own_goes_at_its_range_with_its_severity_and_name() {
        let logs = captured(|| {
            let l = crate::logger();
            l.log("payment-failed", "Card declined")
                .attr("order_id", 7)
                .send();
            l.log("audit.read", "read").send();
            l.log("fatal", "plain").send();
            l.log("mystery", "undeclared").send();
        });
        assert_eq!(logs[0].level, LogLevel::Error);
        assert_eq!(
            logs[0].attributes[LEVEL_TAG].0,
            Value::from("payment-failed")
        );
        assert_eq!(logs[0].attributes["order_id"].0, Value::from(7));
        assert_eq!(logs[1].level, LogLevel::Trace);
        assert_eq!(logs[1].severity_number, LogSeverityNumber::try_from(3).ok());
        assert_eq!(logs[2].level, LogLevel::Fatal);
        assert!(!logs[2].attributes.contains_key(LEVEL_TAG));
        assert_eq!(logs[3].level, LogLevel::Error);
        assert_eq!(logs[3].attributes[LEVEL_TAG].0, Value::from("mystery"));
    }

    #[test]
    fn a_template_and_its_values_go_as_attributes() {
        let logs = captured(|| {
            crate::logger()
                .info("Paid 12 for 7")
                .template("Paid %s for %s")
                .param(12)
                .param(7)
                .attrs([("a", 1), ("b", 2)])
                .send();
        });
        let a = &logs[0].attributes;
        assert_eq!(logs[0].body, "Paid 12 for 7");
        assert_eq!(
            a["sentry.message.template"].0,
            Value::from("Paid %s for %s")
        );
        assert_eq!(a["sentry.message.parameter.0"].0, Value::from(12));
        assert_eq!(a["sentry.message.parameter.1"].0, Value::from(7));
        assert_eq!(a["b"].0, Value::from(2));
    }

    #[test]
    fn with_logs_off_nothing_is_built_or_sent() {
        let _lock = state::test_lock();
        state::install(
            Arc::new(State {
                schema: None,
                debug: false,
            }),
            false,
        );
        let envelopes = sentry::test::with_captured_envelopes(|| {
            crate::logger().info("x").send();
        });
        assert!(envelopes.is_empty());
    }
}
