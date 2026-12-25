//! A `tracing` layer that sends events to StatOSS as log lines, breadcrumbs and errors.
//!
//! It is [`sentry_tracing`]'s layer with StatOSS's mapping, so spans become
//! the scope's current span and a log line carries the trace id of the span it
//! happens in, the same id the errors captured there carry. Lines are the
//! ones [`Logger`](crate::Logger) sends: batched by sentry-core, 100 to an
//! envelope item or after 5 seconds, sent when the guard drops.
//!
//! ```no_run
//! use tracing_subscriber::prelude::*;
//!
//! let _statoss = statoss::init(statoss::Options::new().logs(true));
//! tracing_subscriber::registry()
//!     .with(tracing_subscriber::fmt::layer())
//!     .with(statoss::tracing::layer())
//!     .init();
//!
//! tracing::info!(order_id = 7, "Order paid");
//! // A level and a category of your own, by field:
//! tracing::error!(statoss.level = "payment-failed", statoss.category = "billing", tags.route = "/pay", "Card declined");
//! ```
//!
//! What each event becomes is decided by [`default_filter`]: the level
//! `error` is an error event and a log line, `warn` and `info` a breadcrumb
//! and a log line, and `debug` and `trace` nothing, so the chatter of hyper,
//! h2, tokio and the rest of a dependency tree is not sent (and not billed).
//! [`LayerBuilder::include_debug_and_trace`] sends them as log lines too. Log
//! lines go only with [`Options::logs`](crate::Options::logs); give the layer a
//! filter of its own (`.with_filter(LevelFilter::WARN)`) to send fewer. Fields
//! are the line's attributes. The fields `statoss.level` and `statoss.category`
//! name the event's level and category of your own, and a field `tags.<key>` is
//! a tag on an error event, as Sentry's layer reads it.

use std::fmt;
use std::sync::Arc;

use sentry::integrations::tracing as sentry_tracing;
pub use sentry::integrations::tracing::{EventFilter, SentryLayer};
use sentry::protocol::{Event, Log, LogAttribute, LogSeverityNumber, Value};
use tracing_core::field::{Field, Visit};
use tracing_core::{Level, Metadata, Subscriber};
use tracing_subscriber::layer::Context;
use tracing_subscriber::registry::LookupSpan;

use crate::level;
use crate::names::{is_category_name, CATEGORY_TAG, LEVEL_TAG};
use crate::state;

/// What an event becomes unless the layer is given a filter: an error is an
/// error event and a log line, a warning or info a breadcrumb and a log line,
/// and `debug` and `trace` nothing. Lines are billed, and a dependency tree's
/// `debug` and `trace` output is most of what a process says; open it with
/// [`LayerBuilder::include_debug_and_trace`].
pub fn default_filter(metadata: &Metadata<'_>) -> EventFilter {
    match *metadata.level() {
        Level::ERROR => EventFilter::Event | EventFilter::Log,
        Level::WARN | Level::INFO => EventFilter::Breadcrumb | EventFilter::Log,
        Level::DEBUG | Level::TRACE => EventFilter::Ignore,
    }
}

/// [`default_filter`], with `debug` and `trace` as log lines.
fn filter_with_debug_and_trace(metadata: &Metadata<'_>) -> EventFilter {
    match *metadata.level() {
        Level::DEBUG | Level::TRACE => EventFilter::Log,
        _ => default_filter(metadata),
    }
}

/// The layer with the default filter.
pub fn layer<S>() -> SentryLayer<S>
where
    S: Subscriber + for<'a> LookupSpan<'a>,
{
    LayerBuilder::new().build()
}

type Filter = Arc<dyn Fn(&Metadata<'_>) -> EventFilter + Send + Sync>;
type SpanFilter = Arc<dyn Fn(&Metadata<'_>) -> bool + Send + Sync>;

/// A layer with options of your own.
///
/// ```no_run
/// use statoss::tracing::LayerBuilder;
/// use tracing_subscriber::prelude::*;
///
/// // `debug` and `trace` events become log lines too.
/// let layer = LayerBuilder::new().include_debug_and_trace(true).build();
/// tracing_subscriber::registry().with(layer).init();
/// ```
///
/// Or a filter of your own, which decides every event:
///
/// ```no_run
/// use statoss::tracing::{EventFilter, LayerBuilder};
/// use tracing_subscriber::prelude::*;
///
/// let layer = LayerBuilder::new()
///     // Only warnings and errors are log lines; errors are not issues.
///     .event_filter(|md| match *md.level() {
///         tracing::Level::ERROR | tracing::Level::WARN => EventFilter::Log,
///         _ => EventFilter::Ignore,
///     })
///     .build();
/// tracing_subscriber::registry().with(layer).init();
/// ```
#[must_use]
pub struct LayerBuilder {
    filter: Option<Filter>,
    debug_and_trace: bool,
    span_filter: Option<SpanFilter>,
    span_attributes: bool,
}

impl Default for LayerBuilder {
    fn default() -> Self {
        Self::new()
    }
}

impl LayerBuilder {
    /// The default filter ([`default_filter`]: `info` and above), and spans at
    /// `error`, `warn` and `info` as the scope's spans.
    pub fn new() -> Self {
        LayerBuilder {
            filter: None,
            debug_and_trace: false,
            span_filter: None,
            span_attributes: false,
        }
    }

    /// Whether `debug` and `trace` events become log lines. Off by default:
    /// every crate in the tree logs at those levels, and each line counts against
    /// the app's daily allowance. A filter given to [`event_filter`](Self::event_filter)
    /// decides on its own and ignores this.
    pub fn include_debug_and_trace(mut self, on: bool) -> Self {
        self.debug_and_trace = on;
        self
    }

    /// Which events become a log line, a breadcrumb, an error event, or none.
    /// Replaces [`default_filter`] for every level.
    pub fn event_filter(
        mut self,
        filter: impl Fn(&Metadata<'_>) -> EventFilter + Send + Sync + 'static,
    ) -> Self {
        self.filter = Some(Arc::new(filter));
        self
    }

    /// Which spans become the scope's current span, whose trace id the lines and
    /// errors inside it carry. Spans at `error`, `warn` and `info` by default.
    pub fn span_filter(
        mut self,
        filter: impl Fn(&Metadata<'_>) -> bool + Send + Sync + 'static,
    ) -> Self {
        self.span_filter = Some(Arc::new(filter));
        self
    }

    /// Adds the fields of the spans an event is in to its attributes.
    pub fn enable_span_attributes(mut self) -> Self {
        self.span_attributes = true;
        self
    }

    /// The layer.
    pub fn build<S>(self) -> SentryLayer<S>
    where
        S: Subscriber + for<'a> LookupSpan<'a>,
    {
        let LayerBuilder {
            filter,
            debug_and_trace,
            span_filter,
            span_attributes,
        } = self;
        let filter: Filter = match filter {
            Some(own) => own,
            None if debug_and_trace => Arc::new(filter_with_debug_and_trace),
            None => Arc::new(default_filter),
        };
        let mut layer = sentry_tracing::layer::<S>().event_mapper(
            move |event: &tracing_core::Event<'_>, ctx: Context<'_, S>| {
                map_event(&filter, span_attributes, event, &ctx)
            },
        );
        if let Some(span_filter) = span_filter {
            layer = layer.span_filter(move |md| span_filter(md));
        }
        if span_attributes {
            layer = layer.enable_span_attributes();
        }
        layer
    }
}

fn map_event<S>(
    filter: &Filter,
    span_attributes: bool,
    event: &tracing_core::Event<'_>,
    ctx: &Context<'_, S>,
) -> sentry_tracing::EventMapping
where
    S: Subscriber + for<'a> LookupSpan<'a>,
{
    let wanted = filter(event.metadata());
    let ctx = span_attributes.then_some(ctx);
    let mut items = Vec::new();
    if wanted.contains(EventFilter::Breadcrumb) {
        items.push(sentry_tracing::EventMapping::Breadcrumb(
            sentry_tracing::breadcrumb_from_event(event, ctx),
        ));
    }
    if wanted.contains(EventFilter::Event) {
        let mut mapped = sentry_tracing::event_from_event(event, ctx);
        own_event(event, &mut mapped);
        items.push(sentry_tracing::EventMapping::Event(Box::new(mapped)));
    }
    if wanted.contains(EventFilter::Log) && state::logs_on() {
        let mut line = sentry_tracing::log_from_event(event, ctx);
        own_log(&mut line);
        crate::logs::keep_scope_user_off(&mut line);
        items.push(sentry_tracing::EventMapping::Log(line));
    }
    sentry_tracing::EventMapping::Combined(items.into())
}

/// The level and category an event names in its fields.
#[derive(Default)]
struct OwnFields {
    level: Option<String>,
    category: Option<String>,
}

impl OwnFields {
    fn set(&mut self, field: &Field, value: String) {
        match field.name() {
            LEVEL_TAG => self.level = Some(value),
            CATEGORY_TAG => self.category = Some(value),
            _ => {}
        }
    }
}

impl Visit for OwnFields {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.set(field, value.to_owned());
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        // A field written `statoss.level = %level` arrives here, printed.
        if matches!(field.name(), LEVEL_TAG | CATEGORY_TAG) {
            self.set(field, format!("{value:?}"));
        }
    }
}

/// An error event with the level and category its fields name.
fn own_event(event: &tracing_core::Event<'_>, mapped: &mut Event<'static>) {
    let mut fields = OwnFields::default();
    event.record(&mut fields);
    if let Some(name) = fields.level {
        if let Some(resolved) = level::resolve(&name.as_str()) {
            mapped.level = resolved.like.sentry_level();
            match resolved.own {
                Some(own) => {
                    mapped.tags.insert(LEVEL_TAG.to_owned(), own);
                }
                None => {
                    mapped.tags.remove(LEVEL_TAG);
                }
            }
        }
    }
    if let Some(category) = fields.category {
        if is_category_name(&category) {
            mapped.tags.insert(CATEGORY_TAG.to_owned(), category);
        }
    }
}

/// A log line at the range of the level its `statoss.level` field names, with that level's severity.
fn own_log(line: &mut Log) {
    let Some(LogAttribute(Value::String(name))) = line.attributes.get(LEVEL_TAG).cloned() else {
        return;
    };
    match level::resolve(&name.as_str()) {
        Some(resolved) => {
            line.level = resolved.like.log_level();
            line.severity_number = LogSeverityNumber::try_from(resolved.severity).ok();
            if resolved.own.is_none() {
                line.attributes.remove(LEVEL_TAG);
            }
        }
        None => {
            line.attributes.remove(LEVEL_TAG);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{LevelSettings, Like, Schema};
    use crate::state::State;
    use sentry::protocol::{EnvelopeItem, ItemContainer, LogLevel};
    use tracing_subscriber::prelude::*;

    fn run(f: impl FnOnce()) -> (Vec<Log>, Vec<Event<'static>>) {
        let _lock = state::test_lock();
        let state = Arc::new(State {
            schema: Some(
                Schema::new()
                    .level("payment-failed", LevelSettings::new(Like::Error))
                    .level("audit.read", LevelSettings::new(Like::Trace).severity(3)),
            ),
            debug: false,
        });
        state::install(state.clone(), true);
        let envelopes = sentry::test::with_captured_envelopes(|| {
            let subscriber = tracing_subscriber::registry().with(layer());
            tracing::subscriber::with_default(subscriber, f);
        });
        state::uninstall(&state);
        let mut logs = Vec::new();
        let mut events = Vec::new();
        for envelope in &envelopes {
            for item in envelope.items() {
                match item {
                    EnvelopeItem::ItemContainer(ItemContainer::Logs(l)) => logs.extend(l.clone()),
                    EnvelopeItem::Event(e) => events.push((**e).clone()),
                    _ => {}
                }
            }
        }
        (logs, events)
    }

    #[test]
    fn events_become_log_lines_with_their_fields() {
        let (logs, events) = run(|| {
            tracing::info!(order_id = 7, paid = true, "Order paid");
        });
        assert!(events.is_empty());
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].body, "Order paid");
        assert_eq!(logs[0].level, LogLevel::Info);
        assert_eq!(logs[0].attributes["order_id"].0, Value::from(7));
        assert_eq!(logs[0].attributes["paid"].0, Value::from(true));
    }

    #[test]
    fn debug_and_trace_are_not_sent_by_default() {
        let (logs, events) = run(|| {
            tracing::trace!("a dependency's chatter");
            tracing::debug!("more of it");
            tracing::info!("ours");
            tracing::warn!("ours too");
        });
        assert!(events.is_empty());
        let bodies: Vec<&str> = logs.iter().map(|l| l.body.as_str()).collect();
        assert_eq!(bodies, ["ours", "ours too"]);
    }

    #[test]
    fn the_default_filter_ignores_debug_and_trace_and_keeps_the_rest() {
        use std::sync::Mutex;

        /// Records what the default filter says about each event it sees.
        struct Seen(Arc<Mutex<Vec<(Level, u32)>>>);
        impl<S: Subscriber> tracing_subscriber::Layer<S> for Seen {
            fn on_event(&self, event: &tracing_core::Event<'_>, _: Context<'_, S>) {
                let metadata = event.metadata();
                self.0
                    .lock()
                    .unwrap()
                    .push((*metadata.level(), default_filter(metadata).bits()));
            }
        }

        let seen = Arc::new(Mutex::new(Vec::new()));
        let subscriber = tracing_subscriber::registry().with(Seen(seen.clone()));
        tracing::subscriber::with_default(subscriber, || {
            tracing::trace!("t");
            tracing::debug!("d");
            tracing::info!("i");
            tracing::warn!("w");
            tracing::error!("e");
        });
        let breadcrumb_and_line = (EventFilter::Breadcrumb | EventFilter::Log).bits();
        assert_eq!(
            *seen.lock().unwrap(),
            [
                (Level::TRACE, EventFilter::Ignore.bits()),
                (Level::DEBUG, EventFilter::Ignore.bits()),
                (Level::INFO, breadcrumb_and_line),
                (Level::WARN, breadcrumb_and_line),
                (Level::ERROR, (EventFilter::Event | EventFilter::Log).bits()),
            ]
        );
    }

    #[test]
    fn the_option_opens_debug_and_trace() {
        let _lock = state::test_lock();
        let state = Arc::new(State {
            schema: None,
            debug: false,
        });
        state::install(state.clone(), true);
        let envelopes = sentry::test::with_captured_envelopes(|| {
            let layer = LayerBuilder::new().include_debug_and_trace(true).build();
            let subscriber = tracing_subscriber::registry().with(layer);
            tracing::subscriber::with_default(subscriber, || {
                tracing::trace!("t");
                tracing::debug!("d");
                tracing::info!("i");
            });
        });
        state::uninstall(&state);
        let lines: Vec<(String, LogLevel)> = envelopes
            .iter()
            .flat_map(|e| e.items())
            .filter_map(|i| match i {
                EnvelopeItem::ItemContainer(ItemContainer::Logs(l)) => Some(l.clone()),
                _ => None,
            })
            .flatten()
            .map(|l| (l.body, l.level))
            .collect();
        assert_eq!(
            lines,
            [
                ("t".to_owned(), LogLevel::Trace),
                ("d".to_owned(), LogLevel::Debug),
                ("i".to_owned(), LogLevel::Info),
            ]
        );
    }

    #[test]
    fn an_error_is_an_event_and_a_line_with_the_level_and_category_it_names() {
        let (logs, events) = run(|| {
            tracing::error!(
                statoss.level = "payment-failed",
                statoss.category = "billing",
                tags.route = "/pay",
                "Card declined"
            );
        });
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].tags[LEVEL_TAG], "payment-failed");
        assert_eq!(events[0].tags[CATEGORY_TAG], "billing");
        assert_eq!(events[0].tags["route"], "/pay");
        assert_eq!(events[0].level, sentry::Level::Error);
        assert_eq!(
            logs[0].attributes[LEVEL_TAG].0,
            Value::from("payment-failed")
        );
    }

    #[test]
    fn a_level_of_your_own_sets_the_lines_range_and_severity() {
        let (logs, _) = run(|| {
            tracing::info!(statoss.level = "audit.read", "read");
            tracing::info!(statoss.level = "warning", "plain");
            let level = "payment-failed";
            tracing::info!(statoss.level = %level, "displayed");
        });
        assert_eq!(logs[0].level, LogLevel::Trace);
        assert_eq!(logs[0].severity_number, LogSeverityNumber::try_from(3).ok());
        assert_eq!(logs[1].level, LogLevel::Warn);
        assert!(!logs[1].attributes.contains_key(LEVEL_TAG));
        assert_eq!(logs[2].level, LogLevel::Error);
    }

    #[test]
    fn lines_in_a_span_share_its_trace_and_lines_outside_it_do_not() {
        let (logs, _) = run(|| {
            tracing::info!("outside");
            let a = tracing::info_span!("request", id = 1);
            a.in_scope(|| {
                tracing::info!("one");
                tracing::info!("two");
            });
            let b = tracing::info_span!("request", id = 2);
            b.in_scope(|| tracing::info!("three"));
        });
        let trace = |i: usize| logs[i].trace_id;
        assert!(trace(1).is_some());
        assert_eq!(trace(1), trace(2));
        assert_ne!(trace(1), trace(3));
        assert_ne!(trace(0), trace(1));
    }

    #[test]
    fn a_filter_of_your_own_decides() {
        let _lock = state::test_lock();
        state::install(
            Arc::new(State {
                schema: None,
                debug: false,
            }),
            true,
        );
        let envelopes = sentry::test::with_captured_envelopes(|| {
            let layer = LayerBuilder::new()
                .event_filter(|md| match *md.level() {
                    Level::ERROR => EventFilter::Log,
                    _ => EventFilter::Ignore,
                })
                .build();
            let subscriber = tracing_subscriber::registry().with(layer);
            tracing::subscriber::with_default(subscriber, || {
                tracing::info!("dropped");
                tracing::error!("kept as a line only");
            });
        });
        let lines: usize = envelopes
            .iter()
            .flat_map(|e| e.items())
            .map(|i| match i {
                EnvelopeItem::ItemContainer(ItemContainer::Logs(l)) => l.len(),
                EnvelopeItem::Event(_) => 1000,
                _ => 0,
            })
            .sum();
        assert_eq!(lines, 1);
    }

    #[test]
    fn with_logs_off_no_line_is_made() {
        let _lock = state::test_lock();
        state::install(
            Arc::new(State {
                schema: None,
                debug: false,
            }),
            false,
        );
        let envelopes = sentry::test::with_captured_envelopes(|| {
            let subscriber = tracing_subscriber::registry().with(layer());
            tracing::subscriber::with_default(subscriber, || tracing::info!("x"));
        });
        assert!(envelopes.is_empty());
    }
}
