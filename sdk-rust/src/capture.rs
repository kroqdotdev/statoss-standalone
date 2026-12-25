//! Capturing errors and messages with the app's own level, category and fields.
//!
//! On the wire an event goes at the nearest Sentry level, names its own level
//! in the tag `statoss.level` and its category in `statoss.category`, and
//! carries its fields as tags, as `@statoss/sdk` sends them
//! (`sdk/src/levels.ts`), so Sentry and other Sentry-compatible tools read it.

use std::collections::BTreeMap;
use std::fmt::Display;
use std::marker::PhantomData;

use sentry::protocol::{Context, Event, Level, User, Value};
use sentry::types::Uuid;
use sentry::{Hub, Scope};

use crate::ids::{CategoryId, FieldId, SchemaDef, Untyped};
use crate::level::{self, Resolved};
use crate::logs::Logger;
use crate::names::{is_category_name, is_field_key, CATEGORY_NAME_MAX, CATEGORY_TAG, LEVEL_TAG};
use crate::state;

/// The entry point for a schema's types: `Handle::<shop::Schema>::new()`, or
/// `shop::handle()` for a [`schema!`](crate::schema!) module. A handle is a
/// zero-size marker; it holds nothing the SDK does not already.
///
/// Its captures take the schema's level, category and field enums, so a
/// name the schema lacks does not compile. The untyped handle, `Handle`,
/// which the crate's own functions use, takes any name and checks it when
/// it runs.
///
/// ```
/// use statoss::Handle;
///
/// statoss::schema! {
///     mod shop {
///         levels { PaymentFailed = "payment-failed" => statoss::Like::Error }
///         categories { Billing = "billing" }
///         fields { Route = "route" }
///     }
/// }
///
/// let statoss = Handle::<shop::Schema>::new();
/// let error = std::io::Error::other("card declined");
/// statoss
///     .capture_error(&error)
///     .level(shop::Level::PaymentFailed)
///     .category(shop::Category::Billing)
///     .field(shop::Field::Route, "/pay")
///     .send();
/// ```
pub struct Handle<S: SchemaDef = Untyped>(PhantomData<fn() -> S>);

impl<S: SchemaDef> Clone for Handle<S> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<S: SchemaDef> Copy for Handle<S> {}

impl<S: SchemaDef> Default for Handle<S> {
    fn default() -> Self {
        Self::new()
    }
}

impl<S: SchemaDef> std::fmt::Debug for Handle<S> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Handle")
    }
}

impl<S: SchemaDef> Handle<S> {
    /// The handle for the schema `S`.
    pub const fn new() -> Self {
        Handle(PhantomData)
    }

    /// An error, with the chain of what caused it. Returns the capture to give
    /// a level, a category and fields; nothing is sent until
    /// [`send`](Capture::send).
    pub fn capture_error<E: std::error::Error + ?Sized>(&self, error: &E) -> Capture<S> {
        Capture::new(|| sentry::event_from_error(error))
    }

    /// An [`anyhow::Error`], with its chain and, when it has one, its backtrace.
    #[cfg(feature = "anyhow")]
    #[cfg_attr(docsrs, doc(cfg(feature = "anyhow")))]
    pub fn capture_anyhow(&self, error: &anyhow::Error) -> Capture<S> {
        Capture::new(|| sentry::integrations::anyhow::event_from_error(error))
    }

    /// An [`eyre::Report`], with the chain of what caused it.
    #[cfg(feature = "eyre")]
    #[cfg_attr(docsrs, doc(cfg(feature = "eyre")))]
    pub fn capture_eyre(&self, report: &eyre::Report) -> Capture<S> {
        Capture::new(|| {
            let error: &(dyn std::error::Error + 'static) = report.as_ref();
            sentry::event_from_error(error)
        })
    }

    /// A message. It goes at `info` unless you give it a level.
    pub fn capture_message(&self, message: impl Into<String>) -> Capture<S> {
        Capture::new(|| Event {
            message: Some(message.into()),
            level: Level::Info,
            ..Default::default()
        })
    }

    /// An event you built in Sentry's schema.
    pub fn capture_event(&self, event: Event<'static>) -> Capture<S> {
        Capture::new(|| event)
    }

    /// The logger for this schema's levels.
    pub const fn logger(&self) -> Logger<S> {
        Logger::new()
    }

    /// Gives every later event in the current scope a category, as
    /// [`sentry::configure_scope`] does for a tag. A scope is the current
    /// thread's hub; in async code, bind the hub to the task with
    /// [`sentry::SentryFutureExt::bind_hub`].
    pub fn set_category(&self, category: impl Into<S::Category>) {
        let category: S::Category = category.into();
        if let Some(name) = checked_category(&category) {
            sentry::configure_scope(|scope| scope.set_tag(CATEGORY_TAG, name));
        }
    }

    /// Takes the category off the current scope.
    pub fn clear_category(&self) {
        sentry::configure_scope(|scope| scope.remove_tag(CATEGORY_TAG));
    }
}

enum Pick {
    /// What the event came with: error for an error, info for a message.
    Default,
    Sentry(Level),
    Own(Resolved),
}

/// An error or message on its way to StatOSS, with what to say about it.
/// Nothing is sent until [`send`](Self::send).
///
/// Values given here win over the same keys on the scope, as in the other SDKs.
#[must_use = "a capture is sent by `.send()`"]
pub struct Capture<S: SchemaDef = Untyped> {
    event: Option<Box<Event<'static>>>,
    pick: Pick,
    category: Option<String>,
    tags: BTreeMap<String, String>,
    fields: BTreeMap<String, String>,
    user: Option<User>,
    extra: BTreeMap<String, Value>,
    contexts: BTreeMap<String, Context>,
    fingerprint: Option<Vec<String>>,
    schema: PhantomData<fn() -> S>,
}

impl<S: SchemaDef> Capture<S> {
    fn new(build: impl FnOnce() -> Event<'static>) -> Self {
        // With no client the event would go nowhere; do not build it.
        let on = Hub::current().client().is_some_and(|c| c.is_enabled());
        Capture {
            event: on.then(|| Box::new(build())),
            pick: Pick::Default,
            category: None,
            tags: BTreeMap::new(),
            fields: BTreeMap::new(),
            user: None,
            extra: BTreeMap::new(),
            contexts: BTreeMap::new(),
            fingerprint: None,
            schema: PhantomData,
        }
    }

    /// The level: one of the schema's, or one of Sentry's five by name
    /// (`"warning"`). A level of your own goes at the Sentry level its range is
    /// nearest, with its name in the tag `statoss.level`.
    pub fn level(mut self, level: impl Into<S::Level>) -> Self {
        let level: S::Level = level.into();
        if let Some(resolved) = level::resolve(&level) {
            self.pick = Pick::Own(resolved);
        }
        self
    }

    /// A Sentry level, with no level of your own.
    pub fn sentry_level(mut self, level: Level) -> Self {
        self.pick = Pick::Sentry(level);
        self
    }

    /// The category, sent as the tag `statoss.category`.
    pub fn category(mut self, category: impl Into<S::Category>) -> Self {
        let category: S::Category = category.into();
        if let Some(name) = checked_category(&category) {
            self.category = Some(name);
        }
        self
    }

    /// A field of the schema, sent as a tag. Any value that prints:
    /// text, a number, a bool (`true` or `false`).
    pub fn field(mut self, field: impl Into<S::Field>, value: impl Display) -> Self {
        let field: S::Field = field.into();
        let key = FieldId::name(&field);
        if is_field_key(key) {
            self.fields.insert(key.to_owned(), value.to_string());
        } else {
            state::debug(|| {
                format!("Ignored field {key:?}: a field is a tag key not starting statoss.")
            });
        }
        self
    }

    /// A tag. Fields and the level and category tags win over a tag of the same key.
    pub fn tag(mut self, key: impl Into<String>, value: impl Display) -> Self {
        self.tags.insert(key.into(), value.to_string());
        self
    }

    /// Who it happened to.
    pub fn user(mut self, user: User) -> Self {
        self.user = Some(user);
        self
    }

    /// Extra data, shown with the event and not searchable.
    pub fn extra(mut self, key: impl Into<String>, value: impl Into<Value>) -> Self {
        self.extra.insert(key.into(), value.into());
        self
    }

    /// A named context: a map of values shown together, such as `order`.
    pub fn context<K, V>(
        mut self,
        name: impl Into<String>,
        values: impl IntoIterator<Item = (K, V)>,
    ) -> Self
    where
        K: Into<String>,
        V: Into<Value>,
    {
        let map = values
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
        self.contexts.insert(name.into(), Context::Other(map));
        self
    }

    /// Groups events by these strings in place of the default; `{{ default }}`
    /// stands for the default.
    pub fn fingerprint<T: Into<String>>(mut self, parts: impl IntoIterator<Item = T>) -> Self {
        self.fingerprint = Some(parts.into_iter().map(Into::into).collect());
        self
    }

    /// Sends it, and returns its id (nil when the SDK is off or the event was dropped).
    /// It does not wait for the network: the event is queued for the transport's thread.
    pub fn send(self) -> Uuid {
        let Some(event) = self.event else {
            return Uuid::nil();
        };
        let mut tags = self.tags;
        tags.extend(self.fields);
        let level = match self.pick {
            Pick::Default => None,
            Pick::Sentry(level) => Some(level),
            Pick::Own(resolved) => {
                if let Some(name) = resolved.own {
                    tags.insert(LEVEL_TAG.to_owned(), name);
                }
                Some(resolved.like.sentry_level())
            }
        };
        if let Some(category) = self.category {
            tags.insert(CATEGORY_TAG.to_owned(), category);
        }
        let hub = Hub::current();
        hub.with_scope(
            |scope| {
                apply(
                    scope,
                    level,
                    &tags,
                    self.user,
                    &self.extra,
                    self.contexts,
                    self.fingerprint.as_deref(),
                );
            },
            || hub.capture_event(*event),
        )
    }
}

/// Puts what the capture says on a scope pushed for it, so it wins over the scope it came from.
fn apply(
    scope: &mut Scope,
    level: Option<Level>,
    tags: &BTreeMap<String, String>,
    user: Option<User>,
    extra: &BTreeMap<String, Value>,
    contexts: BTreeMap<String, Context>,
    fingerprint: Option<&[String]>,
) {
    if let Some(level) = level {
        scope.set_level(Some(level));
    }
    for (key, value) in tags {
        scope.set_tag(key, value);
    }
    if let Some(user) = user {
        scope.set_user(Some(user));
    }
    for (key, value) in extra {
        scope.set_extra(key, value.clone());
    }
    for (name, context) in contexts {
        scope.set_context(&name, context);
    }
    if let Some(parts) = fingerprint {
        let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
        scope.set_fingerprint(Some(&parts));
    }
}

fn checked_category(category: &dyn CategoryId) -> Option<String> {
    let name = category.name();
    if !is_category_name(name) {
        state::debug(|| {
            format!("Ignored category {name:?}: use 1 to {CATEGORY_NAME_MAX} lowercase letters, digits, dots, dashes or underscores.")
        });
        return None;
    }
    if let Some(schema) = state::current().and_then(|s| s.schema.clone()) {
        if schema.categories.is_some() && !schema.has_category(name) {
            state::debug(|| {
                format!("Category {name:?} is not in the schema; it is sent all the same.")
            });
        }
    }
    Some(name.to_owned())
}

/// An error, with the chain of what caused it, at the untyped [`Handle`].
///
/// ```no_run
/// # fn charge() -> Result<(), std::io::Error> { Ok(()) }
/// if let Err(error) = charge() {
///     statoss::capture_error(&error)
///         .level("payment-failed")
///         .category("billing")
///         .field("route", "/pay")
///         .send();
/// }
/// ```
pub fn capture_error<E: std::error::Error + ?Sized>(error: &E) -> Capture {
    Handle::<Untyped>::new().capture_error(error)
}

/// An [`anyhow::Error`] at the untyped [`Handle`].
#[cfg(feature = "anyhow")]
#[cfg_attr(docsrs, doc(cfg(feature = "anyhow")))]
pub fn capture_anyhow(error: &anyhow::Error) -> Capture {
    Handle::<Untyped>::new().capture_anyhow(error)
}

/// An [`eyre::Report`] at the untyped [`Handle`].
#[cfg(feature = "eyre")]
#[cfg_attr(docsrs, doc(cfg(feature = "eyre")))]
pub fn capture_eyre(report: &eyre::Report) -> Capture {
    Handle::<Untyped>::new().capture_eyre(report)
}

/// A message at the untyped [`Handle`]. It goes at `info` unless you give it a level.
pub fn capture_message(message: impl Into<String>) -> Capture {
    Handle::<Untyped>::new().capture_message(message)
}

/// Gives every later event in the current scope a category.
pub fn set_category(category: &str) {
    Handle::<Untyped>::new().set_category(category);
}

/// Takes the category off the current scope.
pub fn clear_category() {
    Handle::<Untyped>::new().clear_category();
}

/// The logger at the untyped [`Handle`]: any level name goes.
pub const fn logger() -> Logger {
    Logger::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use sentry::test::with_captured_events;
    use sentry::ClientOptions;

    fn events(f: impl FnOnce()) -> Vec<Event<'static>> {
        with_captured_events(f)
    }

    #[test]
    fn an_error_goes_with_its_chain_and_the_default_level() {
        #[derive(Debug)]
        struct Outer(std::io::Error);
        impl std::fmt::Display for Outer {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("could not charge the card")
            }
        }
        impl std::error::Error for Outer {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                Some(&self.0)
            }
        }
        let sent = events(|| {
            capture_error(&Outer(std::io::Error::other("declined"))).send();
        });
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].level, Level::Error);
        assert_eq!(sent[0].exception.len(), 2);
        assert_eq!(sent[0].exception[0].value.as_deref(), Some("declined"));
        assert_eq!(
            sent[0].exception[1].value.as_deref(),
            Some("could not charge the card")
        );
        assert!(sent[0].tags.is_empty());
    }

    #[test]
    fn a_message_goes_at_info() {
        let sent = events(|| {
            capture_message("Nightly export finished late").send();
        });
        assert_eq!(sent[0].level, Level::Info);
        assert_eq!(
            sent[0].message.as_deref(),
            Some("Nightly export finished late")
        );
    }

    #[test]
    fn a_level_of_your_own_goes_at_its_range_with_its_name() {
        let schema = crate::Schema::new()
            .level("slow-query", crate::Like::Warning)
            .level("audit.read", crate::LevelSettings::new(crate::Like::Trace));
        let _lock = crate::state::test_lock();
        let state = std::sync::Arc::new(state::State {
            schema: Some(schema),
            debug: false,
        });
        state::install(state.clone(), false);
        let sent = events(|| {
            capture_message("Search took 2.4 s")
                .level("slow-query")
                .field("duration_ms", 2400)
                .send();
            capture_message("read").level("audit.read").send();
            capture_message("plain").level("fatal").send();
            capture_message("nobody declared it")
                .level("mystery")
                .send();
        });
        state::uninstall(&state);
        assert_eq!(sent[0].level, Level::Warning);
        assert_eq!(sent[0].tags[LEVEL_TAG], "slow-query");
        assert_eq!(sent[0].tags["duration_ms"], "2400");
        assert_eq!(sent[1].level, Level::Debug);
        assert_eq!(sent[1].tags[LEVEL_TAG], "audit.read");
        assert_eq!(sent[2].level, Level::Fatal);
        assert!(!sent[2].tags.contains_key(LEVEL_TAG));
        assert_eq!(sent[3].level, Level::Error);
        assert_eq!(sent[3].tags[LEVEL_TAG], "mystery");
    }

    #[test]
    fn category_fields_tags_user_extra_and_context_travel_with_it() {
        let sent = events(|| {
            capture_message("x")
                .category("billing")
                .field("route", "/pay")
                .field("paid", true)
                .tag("region", "eu")
                .user(User {
                    id: Some("42".into()),
                    ..Default::default()
                })
                .extra("order", 7)
                .context("order", [("id", 7), ("items", 3)])
                .fingerprint(["checkout", "{{ default }}"])
                .send();
        });
        let e = &sent[0];
        assert_eq!(e.tags[CATEGORY_TAG], "billing");
        assert_eq!(e.tags["route"], "/pay");
        assert_eq!(e.tags["paid"], "true");
        assert_eq!(e.tags["region"], "eu");
        assert_eq!(e.user.as_ref().and_then(|u| u.id.as_deref()), Some("42"));
        assert_eq!(e.extra["order"], Value::from(7));
        assert!(matches!(e.contexts.get("order"), Some(Context::Other(m)) if m["items"] == 3));
        assert_eq!(e.fingerprint.as_ref(), ["checkout", "{{ default }}"]);
    }

    #[test]
    fn what_a_capture_says_wins_over_the_scope() {
        let sent = events(|| {
            sentry::configure_scope(|scope| {
                scope.set_tag("route", "/from-scope");
                scope.set_tag(CATEGORY_TAG, "auth");
                scope.set_level(Some(Level::Debug));
            });
            capture_message("x")
                .category("billing")
                .field("route", "/pay")
                .sentry_level(Level::Warning)
                .send();
            // The scope is as it was: the capture's values were on a scope of their own.
            capture_message("y").send();
        });
        assert_eq!(sent[0].tags["route"], "/pay");
        assert_eq!(sent[0].tags[CATEGORY_TAG], "billing");
        assert_eq!(sent[0].level, Level::Warning);
        assert_eq!(sent[1].tags["route"], "/from-scope");
        assert_eq!(sent[1].tags[CATEGORY_TAG], "auth");
    }

    #[test]
    fn set_category_marks_the_scope() {
        let sent = events(|| {
            set_category("billing");
            capture_message("x").send();
            Handle::<Untyped>::new().clear_category();
            capture_message("y").send();
        });
        assert_eq!(sent[0].tags[CATEGORY_TAG], "billing");
        assert!(!sent[1].tags.contains_key(CATEGORY_TAG));
    }

    #[test]
    fn names_that_cannot_be_sent_are_left_out() {
        let sent = events(|| {
            capture_message("x")
                .level("Not A Level")
                .category("Not A Category")
                .field("statoss.level", "no")
                .field("", "no")
                .send();
        });
        assert_eq!(sent[0].level, Level::Info);
        assert!(sent[0].tags.is_empty());
    }

    #[test]
    fn without_a_client_nothing_is_built_or_sent() {
        let hub = Hub::new(None, std::sync::Arc::new(Scope::default()));
        let id = Hub::run(std::sync::Arc::new(hub), || capture_message("x").send());
        assert!(id.is_nil());
        let _ = ClientOptions::default();
    }
}
