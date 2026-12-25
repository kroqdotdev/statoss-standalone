//! Error tracking and logs for [StatOSS](https://github.com/kroqdotdev/statoss-standalone) in Rust: the
//! [`sentry`] crate with your app's own levels, categories and fields, a
//! `tracing` layer and a `log` facade.
//!
//! StatOSS speaks Sentry's protocol, so this crate is the official `sentry`
//! crate pointed at StatOSS, as the Python `statoss` package is `sentry-sdk`:
//! the transport, the rate limits, the queue and the batching are Sentry's.
//! What this crate adds is what StatOSS keeps that Sentry does not: a level and
//! a category of the app's own, fields, and a schema that says so once.
//!
//! ```no_run
//! let _statoss = statoss::init(
//!     statoss::Options::new()
//!         .dsn("https://<key>@ingest.example.com/<app number>") // or STATOSS_DSN
//!         .release(statoss::release_name!())
//!         .logs(true),
//! );
//!
//! if let Err(error) = std::fs::read("/missing") {
//!     statoss::capture_error(&error).category("storage").send();
//! }
//! statoss::logger().info("Started").attr("port", 8080).send();
//! // When `_statoss` goes out of scope, what is queued is sent.
//! ```
//!
//! # Levels, categories and fields
//!
//! Sentry has five levels. StatOSS lets you name your own, and adds a
//! category and fields. [`schema!`] declares them once as enums, so a level or
//! category that is not declared does not compile:
//!
//! ```
//! statoss::schema! {
//!     pub mod shop {
//!         levels {
//!             PaymentFailed = "payment-failed" => LevelSettings::new(Like::Error).label("Payment failed"),
//!             SlowQuery = "slow-query" => Like::Warning,
//!         }
//!         categories { Billing = "billing", Auth = "auth" }
//!         fields { Route = "route" }
//!     }
//! }
//!
//! # let error = std::io::Error::other("declined");
//! shop::capture_error(&error)
//!     .level(shop::Level::PaymentFailed)   // sent as `error`, tag statoss.level=payment-failed
//!     .category(shop::Category::Billing)   // tag statoss.category=billing
//!     .field(shop::Field::Route, "/pay")   // tag route=/pay
//!     .send();
//! ```
//!
//! On the wire an event goes at the nearest Sentry level, names its own level
//! in the tag `statoss.level` and its category in `statoss.category`, and its
//! fields are tags. A log line goes at its range's level with the attribute
//! `statoss.level` and the severity the schema gives. `shop::schema().to_json_string()`
//! is the file `npx @statoss/cli schema --apply` reads (see [`Schema`]).
//!
//! # Without a schema
//!
//! The functions of this crate's root take any name, and check it when they
//! run: `statoss::capture_error(&e).level("payment-failed")`. Give
//! [`Options::schema`] the schema and a level known by its name is sent as the
//! schema says.
//!
//! # Async and sync
//!
//! Capturing and logging never wait for the network: an event is built on the
//! calling thread and queued for the transport's own thread, which has a
//! runtime of its own, so the crate works the same under tokio, under another
//! runtime, and with none. When the connection is down the queue holds at most
//! 30 envelopes of at most 100 log lines (Sentry's limits), a line's body is cut
//! at 64 KiB and an attribute's value at 8 KiB, and what does not fit is dropped
//! and counted in a client report. [`Guard::flush`] and the guard's drop wait for
//! the queue; [`flush_async`] waits without blocking an async task.
//!
//! # Features
//!
//! | Feature      | Default | Adds                                                        |
//! | ------------ | ------- | ----------------------------------------------------------- |
//! | `rustls`     | yes     | HTTPS through rustls, on reqwest                            |
//! | `native-tls` |         | HTTPS through the system's TLS, on reqwest                  |
//! | `ureq`       |         | a blocking transport with no tokio (turn the defaults off)  |
//! | `anyhow`     |         | `Handle::capture_anyhow`                                    |
//! | `eyre`       |         | `Handle::capture_eyre`                                      |
//! | `tracing`    |         | `statoss::tracing`, a layer for `tracing-subscriber`        |
//! | `log`        |         | `statoss::log`, a logger for the `log` facade               |
//! | `tower`      |         | `sentry::integrations::tower`, for axum, tonic and the like |
//! | `actix`      |         | `sentry::integrations::actix`                               |

#![cfg_attr(docsrs, feature(doc_cfg))]
#![warn(missing_docs)]
#![forbid(unsafe_code)]

mod capture;
mod hooks;
mod ids;
mod init;
mod level;
mod logs;
mod macros;
mod names;
mod options;
mod schema;
mod state;
mod transport;

#[cfg(feature = "log")]
#[cfg_attr(docsrs, doc(cfg(feature = "log")))]
pub mod log;
#[cfg(feature = "tracing")]
#[cfg_attr(docsrs, doc(cfg(feature = "tracing")))]
pub mod tracing;

/// The Sentry crate this one is built on: `statoss::sentry::configure_scope`,
/// breadcrumbs, `SentryFutureExt::bind_hub` and the rest of Sentry's API work as its
/// documentation says, on the same hub.
pub use sentry;

#[cfg(feature = "anyhow")]
pub use capture::capture_anyhow;
#[cfg(feature = "eyre")]
pub use capture::capture_eyre;
pub use capture::{
    capture_error, capture_message, clear_category, logger, set_category, Capture, Handle,
};
pub use ids::{CategoryId, FieldId, LevelId, Name, SchemaDef, Untyped};
pub use init::{flush, flush_async, init, FlushFuture, Guard};
pub use logs::{LogLevel, LogLine, Logger};
pub use names::{
    is_category_name, is_field_key, is_level_name, CATEGORY_NAME_MAX, CATEGORY_TAG, FIELD_KEY_MAX,
    LABEL_MAX, LEVEL_NAME_MAX, LEVEL_TAG, MAX_CATEGORIES, MAX_FIELDS, MAX_LEVELS, MAX_RULES,
    OWNER_MAX, RULE_VALUE_MAX, UNIT_MAX,
};
pub use options::Options;
pub use schema::{
    CategorySettings, Color, FieldSettings, FieldType, LevelSettings, Like, Rule, RuleMatch,
    RuleSubject, Schema, SchemaError,
};

/// Sentry's own levels, which an event of yours may also go at.
pub use sentry::Level as SentryLevel;

// What the Python package re-exports from sentry-sdk, and the scope calls an
// app needs most, so that they are one `use` away.
pub use sentry::protocol::{Breadcrumb, User};
pub use sentry::{add_breadcrumb, configure_scope, with_scope};

#[doc(hidden)]
pub const fn __any_name(_: &str) -> bool {
    true
}
