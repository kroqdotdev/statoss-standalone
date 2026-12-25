# Changelog

## 0.2.0 (14 November 2026)

- `Color::Ink` and `Color::Ash`: two more colours a level can take; the
  server now gives info ink and debug and trace ash by default. A `match`
  over `Color` needs the two arms.

## 0.1.1 (23 October 2026)

- A `user.id`, `user.name` or `user.email` attribute that you set on a log line
  yourself (`.attr`, or a `tracing` field) is kept, with or without
  `send_default_pii`. Before, all three were taken off every line when it was
  off. Only the user the scope would add is kept off; a line made with Sentry's
  own `logger_info!` macros, which do not pass through this crate, still never
  has them without `send_default_pii`.
- The top of a stack no longer stays on a frame of the standard library that is
  named by its trait: `<T as core::convert::Into<U>>::into` and the like, and
  any frame whose package is `std`, `core` or `alloc`, come off with the rest of
  the library frames, so the culprit is your code.
- An event is checked against the 1 MB limit by a pass that counts bytes,
  allocates nothing and stops at the limit, in place of a full serialization
  into a buffer, which was made twice for an event over it. The README says
  what an event costs on the capturing thread.
- The axum and actix examples in the README are `examples/axum_server.rs` and
  `examples/actix_server.rs`, built by CI, and a test holds the README to them.
  The table of features in the crate documentation is aligned.

## 0.1.0 (11 October 2026)

- The `sentry` crate pointed at StatOSS: `statoss::init` with the DSN (or
  `STATOSS_DSN`), the release and the environment, a guard that sends what is
  queued when it is dropped, and a panic hook that reports panics as `fatal`
  and sends them before the thread goes on.
- Errors: `capture_error` with the chain of an error's sources, `capture_anyhow`
  (feature `anyhow`), `capture_eyre` (feature `eyre`) and `capture_message`,
  with the app's own level, category and fields, tags, user and context. An event
  goes at the nearest Sentry level with the tags `statoss.level` and
  `statoss.category`, as `@statoss/sdk` sends it.
- `statoss::schema!` declares an app's levels, categories, fields and rules once, as
  enums that a capture takes; `Schema::to_json`, `to_json_string` and
  `to_config_json` write the JSON that `statoss schema --apply` reads.
- Logs: `statoss::logger()`, a `tracing` layer (feature `tracing`) and a `log`
  logger (feature `log`), sent as Sentry's `log` items, with a trace id from the
  current span, severity numbers, typed attributes and the app's own levels as
  `statoss.level`. Off unless `Options::logs(true)`. The `tracing` layer and the
  `log` logger send `info` and above; `debug` and `trace` are opt-in
  (`LayerBuilder::include_debug_and_trace`, `log::init_with_level`), and
  `log::init` sets the log crate's maximum level to `info`.
- The stack at a capture, and the stack of a panic, start at the app's own frame: the
  frames of this crate, Sentry's and the standard library above it are taken off, and a
  chain of errors names the stack's thread so that StatOSS reads it as the last error's.
- Capturing never waits for the network. A request that does not finish in 10
  seconds is given up; the queue holds at most 30 envelopes of at most 100 lines.
  `flush_async` waits without blocking an async task. An HTTP client that cannot
  be built never panics in `init`: `Options::debug(true)` says so, and the SDK
  drops what it would send. It says so too when no transport feature is on.
- Needs Rust 1.88 and the `sentry` crate 0.49.3.
