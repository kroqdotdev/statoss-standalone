# statoss

Error tracking and logs for [StatOSS](https://github.com/kroqdotdev/statoss-standalone) in Rust: the
[`sentry`](https://crates.io/crates/sentry) crate, pointed at StatOSS, with your
app's own levels, categories and fields, a `tracing` layer and a `log` logger.
Rust 1.88 or later.

StatOSS speaks Sentry's protocol, so this crate is a thin layer over the official
SDK, as the Python `statoss` package is over `sentry-sdk`: the transport, the rate
limits, the queue and the batching are Sentry's. Everything the `sentry` crate
does still works on the same hub; `statoss::sentry` is that crate.

## Install

```sh
cargo add statoss
```

Features: `tracing` and `log` for logs, `anyhow` and `eyre` for their error types,
`tower` and `actix` for web frameworks. The TLS is rustls; `native-tls` uses the
system's instead, and `ureq` is a blocking transport with no tokio inside (turn the
default features off). The default build compiles rustls' aws-lc, which needs a C
compiler; `native-tls` needs the system's OpenSSL headers on Linux instead.
[Features](#features) lists them.

statoss 0.x tracks one `sentry` minor (0.49) and its minor version bumps with it, since
its API is Sentry's; an app that also depends on `sentry` should use the same minor.

## Start

Call `init` once, as early as you can, with your app's DSN. The DSN is on the app's
setup page in StatOSS and looks like `https://<key>@ingest.example.com/<app number>`.
Without one in the code, `STATOSS_DSN` is read.

```rust
fn main() {
    let _statoss = statoss::init(
        statoss::Options::new()
            .dsn("https://<key>@ingest.example.com/<app number>")
            .release(statoss::release_name!()) // "shop@1.4.0", from Cargo.toml
            .environment("production")
            .logs(true),
    );

    // ... the program. Dropping `_statoss` at the end of `main` sends what is queued.
}
```

- `init` returns a guard. Keep it for as long as the program runs: `let _statoss =`
  does, `let _ =` drops it at once.
- Without a DSN, with one that does not parse, or after the guard is dropped, nothing
  is sent and nothing panics. `guard.is_enabled()` says which.
- `STATOSS_RELEASE` and `STATOSS_ENVIRONMENT` are read too, and `SENTRY_RELEASE` and
  `SENTRY_ENVIRONMENT` as fallbacks when they are not set (the proxy variables
  `HTTP_PROXY` and `HTTPS_PROXY` are Sentry's as well). The environment is
  `development` in a debug build and `production` in a release build when nothing
  else says. `SENTRY_DSN` is not read.
- With `default-features = false` and none of `rustls`, `native-tls` or `ureq` there is
  no transport, and nothing is sent even with a DSN; `Options::debug(true)` says so on
  stderr. It says so too if the HTTP client cannot be built (a system TLS that does
  not load): `init` does not panic, and the SDK drops what it would send.
- A panic is reported as a `fatal` event with its stack, where it happened
  (`panic.location`) and which thread (`panic.thread`), and sent before the thread
  goes on, so it arrives even when the program aborts on panic.
- Call `init` before you start threads or a runtime that you want to report from: a
  thread that already has its own Sentry hub does not see a client bound later.
  `#[tokio::main]` is fine, since its workers take their hub when they first report.
- The options not listed here are Sentry's: `Options::configure(|o| ...)` gives you
  `sentry::ClientOptions`.

## Errors

```rust
if let Err(error) = charge(&order) {
    statoss::capture_error(&error)
        .level("payment-failed")
        .category("billing")
        .field("route", "/pay")
        .tag("region", "eu")
        .user(statoss::User { id: Some("42".into()), ..Default::default() })
        .send();
}

statoss::capture_message("Nightly export finished late").level("warning").send();
```

- `capture_error` takes any `std::error::Error` and sends the chain of its
  `source()`s, the root cause first. `capture_anyhow` (feature `anyhow`) and
  `capture_eyre` (feature `eyre`) do the same for `anyhow::Error` and `eyre::Report`.
  `capture_message` goes at `info`.
- Nothing is sent until `.send()`. It returns the event id and never waits for the
  network.
- An event carries the stack where it was captured, since an error value has none
  (`Options::attach_stacktrace(false)` turns that off). The stack starts at your code:
  the frames of this crate, Sentry's and the standard library (`std`, `core` and `alloc`,
  blanket impls such as `<T as core::convert::Into<U>>::into` too) above it are taken off.
- `.level()` takes a Sentry level by name (`"warning"`) or a level of your own;
  `.sentry_level(statoss::SentryLevel::Warning)` takes the type. `.extra()`,
  `.context()` and `.fingerprint()` are Sentry's.
- What a capture says wins over the same key on the scope, as in the other SDKs.
  `statoss::configure_scope`, `with_scope` and `add_breadcrumb` are Sentry's, for what
  every event of a request should carry.
- `statoss::set_category("billing")` gives every later event in the current scope a
  category, and `statoss::clear_category()` takes it off.

## Levels, categories and fields

Sentry has five levels: `fatal`, `error`, `warning`, `info` and `debug`. StatOSS lets
you name your own, and adds a category and fields. `statoss::schema!` declares them
once, as enums, so a name that is not declared does not compile:

```rust
statoss::schema! {
    pub mod shop {
        levels {
            PaymentFailed = "payment-failed" => LevelSettings::new(Like::Error).label("Payment failed"),
            SlowQuery = "slow-query" => Like::Warning,
        }
        categories {
            Billing = "billing" => CategorySettings::new().label("Billing").color(Color::Plum),
            Auth = "auth",
        }
        fields {
            Route = "route" => FieldSettings::new().label("Route").filterable(true),
            DurationMs = "duration_ms" => FieldSettings::new().number().unit("ms").label("Duration"),
        }
    }
}

shop::capture_error(&error)
    .level(shop::Level::PaymentFailed)   // sent as `error`, tag statoss.level=payment-failed
    .category(shop::Category::Billing)   // tag statoss.category=billing
    .field(shop::Field::Route, "/pay")   // tag route=/pay
    .send();

shop::capture_message("Search took 2.4 s")
    .level(shop::Level::SlowQuery)       // sent as `warning`
    .field(shop::Field::DurationMs, 2400)
    .send();

shop::capture_error(&error).level(shop::Level::PaymentFaild); // does not compile
```

- An event is sent at the nearest Sentry level, with its own level in the tag
  `statoss.level` and its category in `statoss.category`, so Sentry and other
  Sentry-compatible tools still read it. Fields are tags. This is what
  `@statoss/sdk` and the Python package send.
- The module has `Level`, `Category` and `Field` (each with `ALL` and `name()`),
  `schema()`, a marker `Schema` that implements `SchemaDef`, and
  `capture_error`, `capture_message`, `logger` and `set_category` that take only
  these. `statoss::Handle::<shop::Schema>::new()` is the same as a value.
- Sections are optional and come in this order: `levels`, `categories`, `fields`,
  `rules`. A section left out is one the code says nothing of, and StatOSS leaves it
  as the dashboard has it; `levels {}` says there are none.
- The enums and the schema in `Options::schema_of::<shop::Schema>()` are all a level
  needs. A level known only by name, as in `.level("payment-failed")`, is looked up in
  the schema given to `Options::schema`; one that nobody declared is sent as `error`
  and, with `Options::debug(true)`, said so on stderr.

### The schema

| Kind     | Name                                                           | Settings                                                                                                           |
| -------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Level    | 1 to 32 lowercase letters, digits, dots, dashes or underscores | `Like` (`Fatal`, `Error`, `Warning`, `Info`, `Debug` or `Trace`), `label`, `color`, `severity` (1 to 24, in range) |
| Category | 1 to 64 of the same                                            | `label`, `color`, `hidden`, `owner` (a team member's email)                                                        |
| Field    | any tag key not starting `statoss.`                            | `label`, `field_type` or `number()`, `unit`, `filterable`                                                          |

- A level may be given as its `Like` alone (`SlowQuery = "slow-query" => Like::Warning`).
  A level ranking like `Trace` is sent as `debug` on an event. Sentry's own levels take
  a label and a colour (`Error = "error" => LevelSettings::default().label("Error")`).
- Names are checked as the code compiles. `shop::schema().validate()` checks the rest
  as StatOSS does (labels, severities, rules that name what the schema lacks) and
  names the first problem; a test can call it.
- Rules sort events that name no level or category of their own. A rule is an
  expression for `Rule`, with the enums in scope:

  ```rust
  rules {
      Rule::logger("payments").category(Category::Billing),
      Rule::tag("db", "pg").starts().level(Level::SlowQuery),
  }
  ```

### Sending the schema with the CLI

`statoss schema` in [`@statoss/cli`](https://www.npmjs.com/package/@statoss/cli)
reads `statoss.config.json`, and `shop::schema().to_config_json(Some("web"))` writes
it (the app by slug or id). Put it in a binary of your own:

```rust
// src/bin/statoss-schema.rs
fn main() {
    println!("{}", shop::schema().to_config_json(Some("web")).expect("a valid schema"));
}
```

```sh
cargo run -q --bin statoss-schema > statoss.config.json
npx @statoss/cli schema            # shows what would change
npx @statoss/cli schema --apply
```

`schema().to_json()` is the same schema as a `serde_json::Value`, the `desired` that
`POST /api/v1/apps/{app}/schema/plan` takes, and `to_json_string()` keeps the order
you declared. Rules left out leave the app's rules as they are; `rules {}` says there
are none.

## Logs

With `Options::logs(true)`, log lines are sent to StatOSS, which searches them in the
Logs area. Without it they are dropped. Logs are an add-on to Hobby and Pro; lines for
a team that does not have them are dropped by StatOSS.

`tracing` and `log` send `info` and above. `debug` and `trace` are mostly the output of
your dependencies (hyper, h2, tokio) and each line is billed, so they are not sent unless
you ask, as below. A line made with `statoss::logger()` goes at the level you name.

### With tracing

```rust
use tracing_subscriber::prelude::*;

tracing_subscriber::registry()
    .with(tracing_subscriber::fmt::layer())
    .with(statoss::tracing::layer())
    .init();

tracing::info!(order_id = 7, "Order paid");
tracing::error!(statoss.level = "payment-failed", statoss.category = "billing", tags.route = "/pay", "Card declined");
```

- Fields are the line's attributes. A line carries the trace id of the span it is in,
  the same trace id as an error captured there; lines outside a span share one.
- An `error` event is a log line and an error event, `warn` and `info` a log line and a
  breadcrumb, `debug` and `trace` nothing. `statoss::tracing::LayerBuilder` changes
  that: `.include_debug_and_trace(true)` sends them as log lines too,
  `.event_filter(..)` decides every event, and a filter on the layer
  (`.with_filter(LevelFilter::WARN)`) sends fewer.
- `statoss.level` names a level of your own, which sets the line's range and severity,
  or the event's level and tag; `statoss.category` names the category; `tags.<key>`
  is a tag on the error event.
- It is Sentry's `tracing` layer with this mapping, so spans, `enable_span_attributes`
  and `#[tracing::instrument]` work as Sentry's documentation says.

### With the log crate

```rust
let console = env_logger::Builder::from_default_env().build();
statoss::log::init(console).unwrap();

log::info!("Order paid");
```

`log::error!` is an error event and a line, `warn` and `info` a breadcrumb and a line,
`debug` and `trace` nothing; the record goes on to `console`. `init` sets the log crate's
maximum level to `info`, so finer records are not built at all. To send `debug` too, use
`statoss::log::init_with_level(console, log::LevelFilter::Debug)`. To see `debug` on the
console only, call `log::set_max_level(log::LevelFilter::Debug)` after `init`: `console`
gets those records and StatOSS still does not. The facade carries no fields or levels of
your own: use the logger below or `tracing` for those.

### Without either

```rust
let logs = statoss::logger();
logs.info("Order paid").attr("order_id", 7).attr("amount", 12.5).send();
logs.log("payment-failed", "Card declined").attr("order_id", 7).send();
shop::logger().log(shop::Level::PaymentFailed, "Card declined").send();
```

- `trace`, `debug`, `info`, `warn`, `error` and `fatal` make a line; `log(level, ..)`
  takes a level by name or a level of the schema, and `at(LogLevel, ..)` one of the six
  chosen at run time.
- A level of your own is sent at its range's level (`trace` stays `trace`), with the
  severity the schema gives it as `severity_number` and its name as the attribute
  `statoss.level`.
- Attributes are typed: text, numbers and booleans as themselves, a list or map as JSON
  text, `null` left out. `.template("Paid %s")` and `.param(12)` send a message's
  template and values as `sentry.message.template` and `sentry.message.parameter.<n>`.
- A body past 64 KiB is cut with its size in bytes as `statoss.truncated`, and an
  attribute value past 8 KiB is cut, as intake cuts them. The scope's user goes on a line
  only with `Options::send_default_pii(true)`; a `user.id`, `user.name` or `user.email`
  attribute you set on the line yourself is kept either way. (A line made with Sentry's own
  `logger_info!` macros, which do not pass through this crate, never has them without it.)

## Async and sync

Capturing and logging build the event on the calling thread and hand it to the
transport's own thread, which has a runtime of its own. The crate works the same under
tokio, under another runtime, and with none, and never waits for the network.

- Lines wait in a batch of 100 or for 5 seconds, a batch is one `log` item, and the
  transport keeps 30 envelopes. When ingest is down or slow, what does not fit is
  dropped and counted in a client report, so memory stays bounded. The bound is high in
  the worst case: 30 envelopes of 100 lines with 64 KiB bodies is about 200 MB, though
  lines are far smaller in practice. `Options::transport_channel_capacity` lowers the 30.
  A request that does not finish in 10 seconds (`Options::request_timeout`) is given
  up, so a hung connection cannot hold the queue or the guard's drop.
- The test against a server that never answers queues 50,000 lines in 44 ms and 200
  events, each with its stack, in 43 ms in a release build (a debug build takes about
  6 and 36 times longer).
- An event is serialized twice: once on the capturing thread to check it is under 1 MB
  (a pass that counts bytes, allocates nothing and stops at the limit), and once by the
  transport for the wire. Log lines are not serialized until they are batched.
- `guard.flush(None)` and the guard's drop block the thread they run on until the queue
  is sent or the shutdown timeout (2 seconds, `Options::shutdown_timeout`) passes. In
  async code, `guard.flush_async(None).await` or `statoss::flush_async(None).await`
  waits on a thread of its own and works under any executor.
- A scope belongs to a thread. In async code, bind the hub to a task with
  `statoss::sentry::SentryFutureExt::bind_hub`.

### axum

```rust
use axum::{body::Body, http::Request, routing::get, Router};
use statoss::sentry::integrations::tower::{NewSentryLayer, SentryHttpLayer};
use tracing_subscriber::prelude::*;

#[tokio::main]
async fn main() {
    let _statoss = statoss::init(
        statoss::Options::new()
            .release(statoss::release_name!())
            .logs(true),
    );
    tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer())
        .with(statoss::tracing::layer())
        .init();

    // The layer added last is the outermost: NewSentryLayer gives each request a
    // hub of its own, and SentryHttpLayer adds the request to that hub's scope.
    let app = Router::new()
        .route("/pay", get(pay))
        .layer(SentryHttpLayer::new())
        .layer(NewSentryLayer::<Request<Body>>::new_from_top());
    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await.unwrap();
    axum::serve(listener, app).await.unwrap();
}

async fn pay() -> &'static str {
    tracing::info!(order_id = 7, "Order paid");
    "paid"
}
```

Features `tower` and `tracing`. What is set inside a handler stays with that request. This
is `examples/axum_server.rs` (`cargo run --example axum_server --features tower,tracing`),
which CI builds.

### actix-web

```rust
use actix_web::{web, App, HttpServer};
use statoss::sentry::integrations::actix::Sentry;

fn main() -> std::io::Result<()> {
    let _statoss = statoss::init(
        statoss::Options::new()
            .release(statoss::release_name!())
            .logs(true),
    );

    // Start the system after `init`, so that its workers take the client.
    actix_web::rt::System::new().block_on(
        HttpServer::new(|| {
            App::new()
                .wrap(Sentry::new())
                .route("/pay", web::get().to(pay))
        })
        .bind(("0.0.0.0", 8080))?
        .run(),
    )
}

async fn pay() -> &'static str {
    statoss::logger()
        .info("Order paid")
        .attr("order_id", 7)
        .send();
    "paid"
}
```

Feature `actix`. This is `examples/actix_server.rs`
(`cargo run --example actix_server --features actix`), which CI builds.

## Features

| Feature      | Default | Adds                                                                 |
| ------------ | ------- | -------------------------------------------------------------------- |
| `rustls`     | yes     | HTTPS through rustls, on reqwest                                     |
| `native-tls` |         | HTTPS through the system's TLS, on reqwest                           |
| `ureq`       |         | a blocking transport with no tokio; `default-features = false`       |
| `anyhow`     |         | `capture_anyhow`                                                     |
| `eyre`       |         | `capture_eyre`                                                       |
| `tracing`    |         | `statoss::tracing`, a layer for `tracing-subscriber`                 |
| `log`        |         | `statoss::log`, a logger for the `log` facade                        |
| `tower`      |         | `statoss::sentry::integrations::tower`, for axum, tonic and the like |
| `actix`      |         | `statoss::sentry::integrations::actix`                               |

With several transports on, reqwest is used. Sentry's metrics, sessions, performance
and debug images are not built in: StatOSS keeps errors and logs.

## Developing

From `sdk-rust/`:

```sh
cargo fmt --check
cargo clippy --all-targets --all-features -- -D warnings
cargo test --all-features     # unit tests, a local server that checks the envelopes, doc tests
```

`tests/intake.rs` starts a small HTTP server and checks the exact envelopes the crate
sends: an event with its StatOSS tags, a log batch, a panic, a rate limit, ingest that
hangs. `tests/fixtures` holds a schema's desired state and the lists and limits the
crate checks against; `src/lib/rust-sdk-schema.test.ts` holds the server and the
Python package's fixtures to them. After changing either side, run
`STATOSS_WRITE_FIXTURES=1 cargo test --test schema` and
`pnpm prettier --write sdk-rust/tests/fixtures` from the repository root.

The minimum Rust version is that of the `sentry` crate, 1.88. `Cargo.lock` is resolved
for it (`CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS=fallback cargo +1.88 generate-lockfile`).

## License

MIT
