//! The [`log`] crate's facade, sending records to StatOSS as log lines.
//!
//! The same mapping as the [`tracing`](crate::tracing) layer's: an `error` is
//! an error event and a log line, a `warn` or `info` a breadcrumb and a log
//! line, and `debug` and `trace` nothing, since lines are billed and a
//! dependency tree's debug output is most of what a process says. A record may
//! go on to a logger you already use, such as `env_logger`, so the console
//! keeps working.
//!
//! ```no_run
//! let _statoss = statoss::init(statoss::Options::new().logs(true));
//! let console = env_logger::Builder::from_default_env().build();
//! statoss::log::init(console).unwrap();
//!
//! log::info!("Order paid");
//! ```
//!
//! [`init`] lets records through up to `info`, the log crate's maximum level is
//! set to that, and nothing finer is sent. To send `debug` too, use
//! [`init_with_level`] (or [`Logger::level`]) with `LevelFilter::Debug`. To see
//! `debug` on the console only, call [`log::set_max_level`]
//! after `init`: the console gets those records and StatOSS still does not.
//!
//! The facade carries no fields and no level of your own; a record's target,
//! module and file become attributes. Use [`Logger`](crate::Logger) or the
//! `tracing` layer for the rest.

use sentry::integrations::log as sentry_log;
use sentry::protocol::{Event, Log};

use crate::state;

/// What a record becomes once the logger's level lets it through, as
/// [`tracing::default_filter`](crate::tracing::default_filter) does for tracing
/// events. A [`Logger`] sends nothing finer than `info` unless it was given a
/// finer level.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Mapping {
    /// A breadcrumb on the scope.
    pub breadcrumb: bool,
    /// An error event.
    pub event: bool,
    /// A log line.
    pub log: bool,
}

/// The default mapping of a level.
pub fn default_mapping(level: ::log::Level) -> Mapping {
    match level {
        ::log::Level::Error => Mapping {
            breadcrumb: false,
            event: true,
            log: true,
        },
        ::log::Level::Warn | ::log::Level::Info => Mapping {
            breadcrumb: true,
            event: false,
            log: true,
        },
        ::log::Level::Debug | ::log::Level::Trace => Mapping {
            breadcrumb: false,
            event: false,
            log: true,
        },
    }
}

/// A [`log::Log`] that sends records to StatOSS and on to `dest`.
pub struct Logger<L: ::log::Log> {
    dest: L,
    level: ::log::LevelFilter,
}

impl<L: ::log::Log> Logger<L> {
    /// Sends records to StatOSS, `info` and above, and on to `dest`.
    pub fn new(dest: L) -> Self {
        Logger {
            dest,
            level: ::log::LevelFilter::Info,
        }
    }

    /// The finest level sent to StatOSS (`info` by default). `dest` gets every
    /// record the global level lets through, whatever this says.
    pub fn level(mut self, level: ::log::LevelFilter) -> Self {
        self.level = level;
        self
    }
}

impl<L: ::log::Log> ::log::Log for Logger<L> {
    fn enabled(&self, metadata: &::log::Metadata<'_>) -> bool {
        metadata.level() <= self.level || self.dest.enabled(metadata)
    }

    fn log(&self, record: &::log::Record<'_>) {
        if self.dest.enabled(record.metadata()) {
            self.dest.log(record);
        }
        if record.level() > self.level {
            return;
        }
        let mapping = default_mapping(record.level());
        if mapping.breadcrumb {
            sentry::add_breadcrumb(sentry_log::breadcrumb_from_record(record));
        }
        if mapping.event {
            let event: Event<'static> = sentry_log::exception_from_record(record);
            sentry::capture_event(event);
        }
        if mapping.log && state::logs_on() {
            let line: Log = sentry_log::log_from_record(record);
            crate::logs::emit(line);
        }
    }

    fn flush(&self) {
        self.dest.flush();
    }
}

/// Installs a [`Logger`] that sends to StatOSS and on to `dest` as the global
/// logger, and sets the log crate's maximum level to `info`: nothing finer is
/// built, passed on or sent. Use [`init_with_level`] to ask for more.
pub fn init<L: ::log::Log + 'static>(dest: L) -> Result<(), ::log::SetLoggerError> {
    init_with_level(dest, ::log::LevelFilter::Info)
}

/// [`init`] with the finest level you want sent to StatOSS, which is also set as
/// the log crate's maximum level. `LevelFilter::Debug` sends `debug` records as
/// log lines too; each is billed.
pub fn init_with_level<L: ::log::Log + 'static>(
    dest: L,
    level: ::log::LevelFilter,
) -> Result<(), ::log::SetLoggerError> {
    ::log::set_boxed_logger(Box::new(Logger::new(dest).level(level)))?;
    ::log::set_max_level(level);
    Ok(())
}

/// Installs a [`Logger`] with nowhere to print: records go to StatOSS only, at `info` and above.
pub fn init_without_console() -> Result<(), ::log::SetLoggerError> {
    init(Nowhere)
}

struct Nowhere;

impl ::log::Log for Nowhere {
    fn enabled(&self, _: &::log::Metadata<'_>) -> bool {
        false
    }

    fn log(&self, _: &::log::Record<'_>) {}

    fn flush(&self) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::State;
    use ::log::Log as _;
    use sentry::protocol::{EnvelopeItem, ItemContainer, LogLevel};
    use std::sync::Arc;

    /// The lines and the number of error events a logger makes of one record at each level.
    fn send(
        logger: &Logger<impl ::log::Log>,
        levels: &[::log::Level],
    ) -> (Vec<(LogLevel, String)>, usize) {
        let _lock = state::test_lock();
        let state = Arc::new(State {
            schema: None,
            debug: false,
        });
        state::install(state.clone(), true);
        let envelopes = sentry::test::with_captured_envelopes(|| {
            for level in levels {
                logger.log(
                    &::log::Record::builder()
                        .level(*level)
                        .target("shop::pay")
                        .args(format_args!("a {level} record"))
                        .build(),
                );
            }
        });
        state::uninstall(&state);
        let mut lines = Vec::new();
        let mut events = 0;
        for envelope in &envelopes {
            for item in envelope.items() {
                match item {
                    EnvelopeItem::ItemContainer(ItemContainer::Logs(l)) => {
                        lines.extend(l.iter().map(|l| (l.level, l.body.clone())))
                    }
                    EnvelopeItem::Event(_) => events += 1,
                    _ => {}
                }
            }
        }
        (lines, events)
    }

    const ALL: [::log::Level; 5] = [
        ::log::Level::Error,
        ::log::Level::Warn,
        ::log::Level::Info,
        ::log::Level::Debug,
        ::log::Level::Trace,
    ];

    #[test]
    fn records_become_lines_breadcrumbs_and_events() {
        let (lines, events) = send(&Logger::new(Nowhere), &ALL[..3]);
        assert_eq!(events, 1);
        assert_eq!(
            lines,
            vec![
                (LogLevel::Error, "a ERROR record".to_owned()),
                (LogLevel::Warn, "a WARN record".to_owned()),
                (LogLevel::Info, "a INFO record".to_owned()),
            ]
        );
    }

    #[test]
    fn debug_and_trace_are_not_sent_by_default() {
        let (lines, events) = send(&Logger::new(Nowhere), &ALL);
        assert_eq!(events, 1);
        let levels: Vec<LogLevel> = lines.iter().map(|(level, _)| *level).collect();
        assert_eq!(
            levels,
            vec![LogLevel::Error, LogLevel::Warn, LogLevel::Info]
        );
    }

    #[test]
    fn a_finer_level_opens_debug_and_trace() {
        let debug = Logger::new(Nowhere).level(::log::LevelFilter::Debug);
        let (lines, _) = send(&debug, &ALL);
        let levels: Vec<LogLevel> = lines.iter().map(|(level, _)| *level).collect();
        assert_eq!(
            levels,
            vec![
                LogLevel::Error,
                LogLevel::Warn,
                LogLevel::Info,
                LogLevel::Debug
            ]
        );

        let trace = Logger::new(Nowhere).level(::log::LevelFilter::Trace);
        assert_eq!(send(&trace, &ALL).0.len(), 5);

        let quiet = Logger::new(Nowhere).level(::log::LevelFilter::Error);
        assert_eq!(send(&quiet, &ALL).0.len(), 1);
    }

    #[test]
    fn a_record_goes_on_to_the_logger_behind() {
        struct Count(std::sync::atomic::AtomicUsize);
        impl ::log::Log for Count {
            fn enabled(&self, _: &::log::Metadata<'_>) -> bool {
                true
            }
            fn log(&self, _: &::log::Record<'_>) {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
            fn flush(&self) {}
        }
        let logger = Logger::new(Count(Default::default()));
        logger.log(&::log::Record::builder().args(format_args!("x")).build());
        assert_eq!(logger.dest.0.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn the_logger_behind_still_gets_debug_when_statoss_does_not() {
        struct Count(std::sync::atomic::AtomicUsize);
        impl ::log::Log for Count {
            fn enabled(&self, _: &::log::Metadata<'_>) -> bool {
                true
            }
            fn log(&self, _: &::log::Record<'_>) {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
            fn flush(&self) {}
        }
        let logger = Logger::new(Count(Default::default()));
        let (lines, _) = send(&logger, &[::log::Level::Debug]);
        assert!(lines.is_empty());
        assert_eq!(logger.dest.0.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
}
