//! The SDK against a local server standing in for ingest: what is sent, byte
//! for byte as far as the contents go (`intake/` in the StatOSS repository
//! reads Sentry envelopes with `event`, `log` and `client_report` items).

mod support;

use std::time::{Duration, Instant};

use serde_json::{json, Value};
use statoss::sentry::protocol::User;
use statoss::{CategorySettings, Like, Options, Schema};
use support::{Mode, Server};

statoss::schema! {
    mod shop {
        levels {
            PaymentFailed = "payment-failed" => LevelSettings::new(Like::Error).label("Payment failed"),
            SlowQuery = "slow-query" => Like::Warning,
            AuditRead = "audit.read" => LevelSettings::new(Like::Trace).severity(3),
        }
        categories { Billing = "billing", Auth = "auth" }
        fields { Route = "route", DurationMs = "duration_ms" }
    }
}

/// An error with a cause, for the chain.
#[derive(Debug, thiserror::Error)]
#[error("could not charge the card")]
struct ChargeError(#[source] std::io::Error);

fn options(server: &Server) -> Options {
    Options::new()
        .dsn(server.dsn())
        .release("shop@1.4.0")
        .environment("production")
        .server_name("web-1")
        .shutdown_timeout(Duration::from_secs(5))
}

/// An event without a level is an error, which is how Sentry's format writes the default.
fn level_of(event: &Value) -> &str {
    event
        .get("level")
        .and_then(Value::as_str)
        .unwrap_or("error")
}

/// An id as intake reads it: with or without dashes.
fn dashless(id: &Value) -> String {
    id.as_str().unwrap().replace('-', "")
}

fn trace_id_ok(id: &Value) -> bool {
    id.as_str()
        .is_some_and(|s| s.len() == 32 && s.chars().all(|c| c.is_ascii_hexdigit()))
}

#[test]
fn an_error_goes_with_its_chain_its_level_category_and_fields() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server).schema_of::<shop::Schema>());
    assert!(guard.is_enabled());

    let error = ChargeError(std::io::Error::other("card declined"));
    let id = shop::capture_error(&error)
        .level(shop::Level::PaymentFailed)
        .category(shop::Category::Billing)
        .field(shop::Field::Route, "/pay")
        .field(shop::Field::DurationMs, 2400)
        .tag("region", "eu")
        .user(User {
            id: Some("42".into()),
            ..Default::default()
        })
        .send();
    assert!(!id.is_nil());
    drop(guard);

    let requests = server.requests();
    assert_eq!(requests.len(), 1, "one envelope: {requests:?}");
    let request = &requests[0];
    assert_eq!(request.method, "POST");
    assert_eq!(request.path, "/api/42/envelope/");
    let auth = &request.headers["x-sentry-auth"];
    assert!(auth.contains("sentry_key=abc123"), "{auth}");
    assert!(
        auth.contains(concat!(
            "sentry_client=statoss.rust/",
            env!("CARGO_PKG_VERSION")
        )),
        "{auth}"
    );

    let envelope = request.envelope();
    assert_eq!(
        dashless(&envelope.header["event_id"]),
        id.simple().to_string()
    );
    assert_eq!(envelope.items.len(), 1);
    let item = &envelope.items[0];
    assert_eq!(item.header["type"], "event");

    let event = &item.payload;
    assert_eq!(dashless(&event["event_id"]), id.simple().to_string());
    assert_eq!(level_of(event), "error");
    assert_eq!(event["release"], "shop@1.4.0");
    assert_eq!(event["environment"], "production");
    assert_eq!(event["server_name"], "web-1");
    assert_eq!(
        event["tags"],
        json!({
            "statoss.level": "payment-failed",
            "statoss.category": "billing",
            "route": "/pay",
            "duration_ms": "2400",
            "region": "eu",
        })
    );
    assert_eq!(event["user"]["id"], "42");
    // The root cause first, the error that was returned last.
    let exceptions = event["exception"]["values"].as_array().unwrap();
    assert_eq!(exceptions.len(), 2);
    assert_eq!(exceptions[0]["value"], "card declined");
    assert_eq!(exceptions[1]["type"], "ChargeError");
    assert_eq!(exceptions[1]["value"], "could not charge the card");
    // The stack at the capture, since an error value has none, named by the
    // last error of the chain so that intake reads it as that error's.
    let thread = &event["threads"]["values"][0];
    assert!(thread["stacktrace"]["frames"]
        .as_array()
        .is_some_and(|f| !f.is_empty()));
    assert_eq!(thread["current"], true);
    assert_eq!(exceptions[1]["thread_id"], thread["id"]);
    assert!(exceptions[0].get("thread_id").is_none());
    assert!(event["sdk"]["packages"]
        .as_array()
        .unwrap()
        .contains(&json!({"name": "cargo:statoss", "version": env!("CARGO_PKG_VERSION")})));
}

#[test]
fn a_level_known_by_name_is_sent_as_the_schema_says() {
    let _serial = support::serial();
    let server = Server::start();
    let schema = Schema::new()
        .level("slow-query", Like::Warning)
        .category("billing", CategorySettings::new());
    let guard = statoss::init(options(&server).schema(schema));

    statoss::capture_message("Search took 2.4 s")
        .level("slow-query")
        .field("duration_ms", 2400)
        .send();
    statoss::capture_message("A plain warning")
        .level("warning")
        .send();
    statoss::capture_message("Nobody declared it")
        .level("mystery")
        .send();
    drop(guard);

    let events: Vec<Value> = server
        .items("event")
        .into_iter()
        .map(|i| i.payload)
        .collect();
    assert_eq!(events.len(), 3);
    let by_message = |text: &str| {
        events
            .iter()
            .find(|e| e["message"] == text)
            .unwrap_or_else(|| panic!("no event for {text}: {events:?}"))
    };
    let slow = by_message("Search took 2.4 s");
    assert_eq!(slow["level"], "warning");
    assert_eq!(
        slow["tags"],
        json!({"statoss.level": "slow-query", "duration_ms": "2400"})
    );
    let plain = by_message("A plain warning");
    assert_eq!(plain["level"], "warning");
    assert!(plain
        .get("tags")
        .is_none_or(|t| t.get("statoss.level").is_none()));
    let mystery = by_message("Nobody declared it");
    assert_eq!(level_of(mystery), "error");
    assert_eq!(mystery["tags"]["statoss.level"], "mystery");
}

#[test]
fn log_lines_go_as_one_log_item_with_typed_attributes() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server).logs(true).schema_of::<shop::Schema>());

    let logs = shop::logger();
    logs.info("Order paid")
        .attr("order_id", 7)
        .attr("amount", 12.5)
        .attr("express", true)
        .attr("carrier", "dhl")
        .send();
    logs.log(shop::Level::AuditRead, "Order read").send();
    logs.log(shop::Level::PaymentFailed, "Card declined")
        .attr("order_id", 7)
        .send();
    drop(guard);

    let requests = server.requests();
    assert_eq!(requests.len(), 1, "one envelope: {requests:?}");
    let envelope = requests[0].envelope();
    assert_eq!(envelope.items.len(), 1);
    let item = &envelope.items[0];
    assert_eq!(item.header["type"], "log");
    assert_eq!(item.header["item_count"], 3);
    assert_eq!(
        item.header["content_type"],
        "application/vnd.sentry.items.log+json"
    );

    let lines = item.payload["items"].as_array().unwrap();
    assert_eq!(lines.len(), 3);
    let paid = &lines[0];
    assert_eq!(paid["level"], "info");
    assert_eq!(paid["body"], "Order paid");
    assert_eq!(paid["severity_number"], 9);
    assert!(paid["timestamp"].as_f64().unwrap() > 1.7e9);
    assert!(trace_id_ok(&paid["trace_id"]), "{paid}");
    let a = &paid["attributes"];
    assert_eq!(a["order_id"], json!({"value": 7, "type": "integer"}));
    assert_eq!(a["amount"], json!({"value": 12.5, "type": "double"}));
    assert_eq!(a["express"], json!({"value": true, "type": "boolean"}));
    assert_eq!(a["carrier"], json!({"value": "dhl", "type": "string"}));
    assert_eq!(a["sentry.environment"]["value"], "production");
    assert_eq!(a["sentry.release"]["value"], "shop@1.4.0");
    assert_eq!(a["server.address"]["value"], "web-1");
    assert!(a.get("sentry.sdk.name").is_some());
    assert!(a.get("statoss.level").is_none());
    // The user stays off a line without send_default_pii.
    assert!(a.get("user.id").is_none());

    // A level of the schema's own: its range's level, its severity, its name.
    let read = &lines[1];
    assert_eq!(read["level"], "trace");
    assert_eq!(read["severity_number"], 3);
    assert_eq!(
        read["attributes"]["statoss.level"],
        json!({"value": "audit.read", "type": "string"})
    );
    let declined = &lines[2];
    assert_eq!(declined["level"], "error");
    assert_eq!(declined["severity_number"], 17);
    assert_eq!(
        declined["attributes"]["statoss.level"]["value"],
        "payment-failed"
    );

    // One trace id for lines outside a span.
    assert_eq!(paid["trace_id"], read["trace_id"]);
    assert_eq!(paid["trace_id"], declined["trace_id"]);
}

#[test]
fn a_user_goes_on_a_line_only_with_send_default_pii() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server).logs(true).send_default_pii(true));
    statoss::sentry::configure_scope(|scope| {
        scope.set_user(Some(User {
            id: Some("42".into()),
            ..Default::default()
        }))
    });
    statoss::logger().info("hello").send();
    drop(guard);
    let item = &server.items("log")[0];
    assert_eq!(
        item.payload["items"][0]["attributes"]["user.id"]["value"],
        "42"
    );
}

fn set_scope_user() {
    statoss::sentry::configure_scope(|scope| {
        scope.set_user(Some(User {
            id: Some("scope-id".into()),
            username: Some("scope-name".into()),
            email: Some("scope@example.com".into()),
            ..Default::default()
        }))
    });
}

/// Every line the server got, in the order sent.
fn log_lines(server: &Server) -> Vec<Value> {
    server
        .items("log")
        .into_iter()
        .flat_map(|i| i.payload["items"].as_array().unwrap().clone())
        .collect()
}

fn line_with<'a>(lines: &'a [Value], body: &str) -> &'a Value {
    lines
        .iter()
        .find(|l| l["body"] == body)
        .unwrap_or_else(|| panic!("no line {body:?} in {lines:?}"))
}

#[test]
fn without_send_default_pii_the_scopes_user_stays_off_a_line_but_what_the_app_set_stays() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server).logs(true));
    set_scope_user();

    let logs = statoss::logger();
    logs.info("plain").send();
    logs.info("own")
        .attr("user.id", "app-set")
        .attr("user.email", "me@example.com")
        .send();
    // Sentry's own macro does not pass through this crate, so nothing says which
    // attributes the app set: its user attributes go.
    statoss::sentry::logger_info!("sentrys own");
    drop(guard);

    let lines = log_lines(&server);
    assert_eq!(lines.len(), 3, "{lines:?}");
    let attributes = |body: &str| line_with(&lines, body)["attributes"].clone();

    let plain = attributes("plain");
    for key in ["user.id", "user.name", "user.email"] {
        assert!(plain.get(key).is_none(), "{key} on {plain}");
    }
    let own = attributes("own");
    assert_eq!(own["user.id"]["value"], "app-set");
    assert_eq!(own["user.email"]["value"], "me@example.com");
    assert!(own.get("user.name").is_none(), "{own}");
    let foreign = attributes("sentrys own");
    for key in ["user.id", "user.name", "user.email"] {
        assert!(foreign.get(key).is_none(), "{key} on {foreign}");
    }
    // Nothing that stands for "no value" reaches the wire.
    for line in &lines {
        assert!(line["attributes"]
            .as_object()
            .unwrap()
            .values()
            .all(|a| !a["value"].is_null()));
        assert!(line["attributes"].get("statoss.user_guard").is_none());
    }
}

#[test]
fn with_send_default_pii_a_line_has_the_scopes_user_and_the_apps_own_wins() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server).logs(true).send_default_pii(true));
    set_scope_user();
    statoss::logger().info("plain").send();
    statoss::logger()
        .info("own")
        .attr("user.id", "app-set")
        .send();
    drop(guard);

    let lines = log_lines(&server);
    let plain = &line_with(&lines, "plain")["attributes"];
    assert_eq!(plain["user.id"]["value"], "scope-id");
    assert_eq!(plain["user.name"]["value"], "scope-name");
    assert_eq!(plain["user.email"]["value"], "scope@example.com");
    let own = &line_with(&lines, "own")["attributes"];
    assert_eq!(own["user.id"]["value"], "app-set");
    assert_eq!(own["user.name"]["value"], "scope-name");
}

#[test]
fn lines_are_batched_a_hundred_to_an_item() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server).logs(true));
    for i in 0..250 {
        statoss::logger()
            .debug(format!("line {i}"))
            .attr("n", i)
            .send();
    }
    drop(guard);

    let items = server.items("log");
    let mut sizes: Vec<usize> = items
        .iter()
        .map(|i| i.payload["items"].as_array().unwrap().len())
        .collect();
    sizes.sort_unstable();
    assert_eq!(sizes, vec![50, 100, 100]);
    for item in &items {
        assert_eq!(
            item.header["item_count"],
            item.payload["items"].as_array().unwrap().len()
        );
    }
    // Nothing lost and nothing doubled.
    let mut numbers: Vec<i64> = items
        .iter()
        .flat_map(|i| i.payload["items"].as_array().unwrap().clone())
        .map(|l| l["attributes"]["n"]["value"].as_i64().unwrap())
        .collect();
    numbers.sort_unstable();
    assert_eq!(numbers, (0..250).collect::<Vec<i64>>());
}

#[test]
fn lines_wait_for_the_batch_and_flush_sends_them() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server).logs(true));
    statoss::logger().info("waiting").send();
    assert!(server.requests().is_empty(), "a line waits for its batch");
    assert!(guard.flush(Some(Duration::from_secs(5))));
    assert!(server.wait_for(|r| !r.is_empty()));
    assert_eq!(server.items("log").len(), 1);
    drop(guard);
}

#[test]
fn a_huge_body_and_value_are_cut_as_intake_cuts_them() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server).logs(true));
    statoss::logger()
        .info("é".repeat(40_000))
        .attr("big", "v".repeat(9_000))
        .attr("list", json!([1, 2]))
        .send();
    drop(guard);
    let line = &server.items("log")[0].payload["items"][0];
    let body = line["body"].as_str().unwrap();
    assert!(body.len() <= 64 * 1024 && body.ends_with("..."));
    assert_eq!(
        line["attributes"]["statoss.truncated"],
        json!({"value": 80_000, "type": "integer"})
    );
    assert_eq!(
        line["attributes"]["big"]["value"].as_str().unwrap().len(),
        8 * 1024
    );
    assert_eq!(
        line["attributes"]["list"],
        json!({"value": "[1,2]", "type": "string"})
    );
}

#[test]
fn with_logs_off_no_line_is_sent() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server));
    statoss::logger().error("never sent").send();
    statoss::capture_message("an event still goes").send();
    drop(guard);
    assert!(server.items("log").is_empty());
    assert_eq!(server.items("event").len(), 1);
}

#[test]
fn a_panic_is_reported_as_fatal_and_sent_before_the_thread_ends() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server));

    let result = std::thread::Builder::new()
        .name("worker-7".into())
        .spawn(|| {
            let order = 7;
            panic!("order {order} is lost");
        })
        .unwrap()
        .join();
    assert!(result.is_err());

    // The hook flushes before it returns, so it is there without waiting for the guard.
    let events = server.items("event");
    assert_eq!(events.len(), 1, "{:?}", server.requests());
    let event = &events[0].payload;
    assert_eq!(event["level"], "fatal");
    let exception = &event["exception"]["values"][0];
    assert_eq!(exception["type"], "panic");
    assert_eq!(exception["value"], "order 7 is lost");
    assert_eq!(exception["mechanism"]["type"], "panic");
    assert_eq!(exception["mechanism"]["handled"], false);
    assert!(exception["stacktrace"]["frames"]
        .as_array()
        .is_some_and(|f| !f.is_empty()));
    assert!(event["extra"]["panic.location"]
        .as_str()
        .unwrap()
        .contains("intake.rs"));
    assert_eq!(event["extra"]["panic.thread"], "worker-7");
    drop(guard);
}

#[test]
fn a_rate_limited_kind_stops_while_the_others_go_on() {
    let _serial = support::serial();
    let server = Server::start();
    server.set_mode(Mode::Reply(
        429,
        vec![(
            "X-Sentry-Rate-Limits".into(),
            "60:log_item:organization".into(),
        )],
    ));
    let guard = statoss::init(options(&server).logs(true));

    statoss::logger().info("first").send();
    assert!(guard.flush(Some(Duration::from_secs(5))));
    assert!(server.wait_for_items("log", 1));

    statoss::logger().info("second, held back").send();
    statoss::capture_message("an event, not limited").send();
    assert!(guard.flush(Some(Duration::from_secs(5))));
    assert!(server.wait_for_items("event", 1));
    drop(guard);

    assert_eq!(
        server.items("log").len(),
        1,
        "the second batch was not sent"
    );
    assert_eq!(server.items("event").len(), 1);
}

#[test]
fn ingest_that_hangs_never_blocks_the_caller_and_the_queue_is_bounded() {
    let _serial = support::serial();
    let server = Server::start();
    server.set_mode(Mode::Silent);
    let guard = statoss::init(
        options(&server)
            .logs(true)
            .request_timeout(Duration::from_millis(300))
            .shutdown_timeout(Duration::from_millis(500)),
    );

    // 50,000 lines and 200 events: far more than 30 envelopes of 100 lines can hold.
    let started = Instant::now();
    for i in 0..50_000 {
        statoss::logger().info("a line").attr("i", i).send();
    }
    let lines = started.elapsed();
    let started = Instant::now();
    for i in 0..200 {
        statoss::capture_message(format!("event {i}")).send();
    }
    let events = started.elapsed();
    // Not a benchmark of this machine: a send that waited on the network
    // would take 300 ms for each of the hundreds of batches, not milliseconds.
    assert!(
        lines < Duration::from_secs(3) && events < Duration::from_secs(10),
        "queueing waited on the network: {lines:?} for the lines, {events:?} for the events"
    );

    // The request in flight times out, and the guard does not wait for ever.
    let started = Instant::now();
    drop(guard);
    let closing = started.elapsed();
    eprintln!("queued 50,000 lines in {lines:?}, 200 events in {events:?}; the guard dropped in {closing:?}");
    assert!(
        closing < Duration::from_secs(5),
        "dropping the guard waited on a hung request: {closing:?}"
    );
    // Only what fits was ever handed over: the queue holds 30 envelopes, and the
    // 500 events and 500 batches of lines past them were dropped and counted.
    let seen = server.requests().len();
    assert!(
        seen <= 32,
        "{seen} requests reached a server that never answered"
    );
}

#[test]
fn a_stuck_request_ends_and_the_queue_moves_on() {
    let _serial = support::serial();
    let server = Server::start();
    server.set_mode(Mode::Silent);
    let guard = statoss::init(options(&server).request_timeout(Duration::from_millis(200)));
    statoss::capture_message("lost to the hang").send();
    assert!(server.wait_for(|r| r.len() == 1));
    server.set_mode(Mode::Ok);
    statoss::capture_message("after the hang").send();
    assert!(
        server.wait_for(|r| r.len() == 2),
        "the queue did not move on: {:?}",
        server.requests().len()
    );
    drop(guard);
}

#[test]
fn nothing_is_sent_without_a_dsn_and_a_bad_one_does_not_panic() {
    let _serial = support::serial();
    let server = Server::start();
    // Sentry's own variable is not read.
    std::env::set_var("SENTRY_DSN", server.dsn());
    std::env::remove_var("STATOSS_DSN");
    let guard = statoss::init(Options::new());
    assert!(!guard.is_enabled());
    assert!(statoss::capture_message("x").send().is_nil());
    drop(guard);
    std::env::remove_var("SENTRY_DSN");

    let guard = statoss::init("this is not a dsn");
    assert!(!guard.is_enabled());
    assert!(statoss::capture_message("x").send().is_nil());
    statoss::logger().info("x").send();
    drop(guard);
    assert!(server.requests().is_empty());
}

#[test]
fn the_dsn_is_read_from_statoss_dsn() {
    let _serial = support::serial();
    let server = Server::start();
    std::env::set_var("STATOSS_DSN", server.dsn());
    std::env::set_var("STATOSS_RELEASE", "from-env@2.0.0");
    let guard = statoss::init(Options::new().environment("staging"));
    std::env::remove_var("STATOSS_DSN");
    std::env::remove_var("STATOSS_RELEASE");
    assert!(guard.is_enabled());
    statoss::capture_message("hello").send();
    drop(guard);
    let event = &server.items("event")[0].payload;
    assert_eq!(event["release"], "from-env@2.0.0");
    assert_eq!(event["environment"], "staging");
}

#[test]
fn set_category_marks_every_later_event_of_the_scope() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server));
    shop::set_category(shop::Category::Auth);
    statoss::capture_message("signed in").send();
    statoss::capture_message("paid").category("billing").send();
    drop(guard);
    let events: Vec<Value> = server
        .items("event")
        .into_iter()
        .map(|i| i.payload)
        .collect();
    let tag = |message: &str| {
        events.iter().find(|e| e["message"] == message).unwrap()["tags"]["statoss.category"].clone()
    };
    assert_eq!(tag("signed in"), "auth");
    assert_eq!(tag("paid"), "billing");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
#[allow(clippy::await_holding_lock)]
async fn it_works_under_tokio_and_flushes_without_blocking_the_runtime() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server).logs(true));

    let tasks: Vec<_> = (0..20)
        .map(|i| {
            tokio::spawn(async move {
                statoss::logger().info("from a task").attr("task", i).send();
                tokio::time::sleep(Duration::from_millis(1)).await;
                statoss::capture_message(format!("event from task {i}")).send();
            })
        })
        .collect();
    for task in tasks {
        task.await.unwrap();
    }
    assert!(guard.flush_async(Some(Duration::from_secs(5))).await);
    assert!(statoss::flush_async(None).await);
    assert!(server.wait_for(|r| r.len() >= 2));
    drop(guard);
    assert_eq!(server.items("event").len(), 20);
    let lines: usize = server
        .items("log")
        .iter()
        .map(|i| i.payload["items"].as_array().unwrap().len())
        .sum();
    assert_eq!(lines, 20);
}

/// A tiny executor, so the test needs no runtime at all.
fn block_on<F: std::future::Future>(future: F) -> F::Output {
    use std::sync::Arc;
    use std::task::{Context, Poll, Wake, Waker};

    struct Unpark(std::thread::Thread);
    impl Wake for Unpark {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }
    let waker = Waker::from(Arc::new(Unpark(std::thread::current())));
    let mut cx = Context::from_waker(&waker);
    let mut future = std::pin::pin!(future);
    loop {
        if let Poll::Ready(value) = future.as_mut().poll(&mut cx) {
            return value;
        }
        std::thread::park();
    }
}

#[test]
fn it_works_with_no_runtime_at_all() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server).logs(true));
    statoss::logger().warn("no runtime here").send();
    statoss::capture_message("nor here").send();
    assert!(block_on(guard.flush_async(Some(Duration::from_secs(5)))));
    drop(guard);
    assert_eq!(server.items("event").len(), 1);
    assert_eq!(server.items("log").len(), 1);
}

#[test]
fn capturing_after_the_guard_is_dropped_sends_nothing_and_does_not_panic() {
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server).logs(true));
    drop(guard);
    assert!(statoss::capture_message("late").send().is_nil());
    statoss::logger().info("late").send();
    assert!(server.requests().is_empty());
}

#[cfg(feature = "tracing")]
mod tracing_layer {
    use super::*;
    use tracing_subscriber::prelude::*;

    #[test]
    fn lines_carry_their_spans_trace_and_an_error_is_an_issue_in_the_same_trace() {
        let _serial = support::serial();
        let server = Server::start();
        let guard = statoss::init(options(&server).logs(true).schema_of::<shop::Schema>());
        let subscriber = tracing_subscriber::registry().with(statoss::tracing::layer());
        tracing::subscriber::with_default(subscriber, || {
            tracing::info!("before any span");
            let span = tracing::info_span!("request", route = "/pay");
            span.in_scope(|| {
                tracing::info!(order_id = 7, "Order paid");
                tracing::warn!(statoss.level = "slow-query", "Slow");
                tracing::error!(
                    statoss.level = "payment-failed",
                    statoss.category = "billing",
                    tags.route = "/pay",
                    "Card declined"
                );
            });
        });
        drop(guard);

        let lines: Vec<Value> = server
            .items("log")
            .into_iter()
            .flat_map(|i| i.payload["items"].as_array().unwrap().clone())
            .collect();
        let line = |body: &str| lines.iter().find(|l| l["body"] == body).unwrap().clone();
        let outside = line("before any span");
        let paid = line("Order paid");
        let slow = line("Slow");
        let declined = line("Card declined");

        assert!(trace_id_ok(&paid["trace_id"]));
        assert_eq!(paid["trace_id"], slow["trace_id"]);
        assert_eq!(paid["trace_id"], declined["trace_id"]);
        assert_ne!(outside["trace_id"], paid["trace_id"]);
        assert_eq!(paid["attributes"]["order_id"]["value"], 7);
        assert_eq!(paid["level"], "info");
        assert_eq!(slow["level"], "warn");
        assert_eq!(slow["attributes"]["statoss.level"]["value"], "slow-query");
        assert_eq!(declined["level"], "error");
        assert_eq!(
            declined["attributes"]["statoss.level"]["value"],
            "payment-failed"
        );

        // The error is also an issue, in the same trace as its lines.
        let events: Vec<Value> = server
            .items("event")
            .into_iter()
            .map(|i| i.payload)
            .collect();
        assert_eq!(events.len(), 1);
        assert_eq!(level_of(&events[0]), "error");
        assert_eq!(
            events[0]["tags"],
            json!({
                "statoss.level": "payment-failed",
                "statoss.category": "billing",
                "route": "/pay",
            })
        );
        assert_eq!(
            events[0]["contexts"]["trace"]["trace_id"],
            declined["trace_id"]
        );
    }

    #[test]
    fn a_user_field_of_the_event_stays_and_the_scopes_user_stays_off() {
        let _serial = support::serial();
        let server = Server::start();
        let guard = statoss::init(options(&server).logs(true));
        set_scope_user();
        let subscriber = tracing_subscriber::registry().with(statoss::tracing::layer());
        tracing::subscriber::with_default(subscriber, || {
            tracing::info!("plain");
            tracing::info!(user.id = "field-set", "own");
        });
        drop(guard);

        let lines = log_lines(&server);
        let plain = &line_with(&lines, "plain")["attributes"];
        for key in ["user.id", "user.name", "user.email"] {
            assert!(plain.get(key).is_none(), "{key} on {plain}");
        }
        let own = &line_with(&lines, "own")["attributes"];
        assert_eq!(own["user.id"]["value"], "field-set");
        assert!(own.get("user.name").is_none(), "{own}");
        assert!(own.get("user.email").is_none(), "{own}");
    }
}

#[cfg(feature = "anyhow")]
#[test]
fn an_anyhow_error_goes_with_its_chain() {
    use anyhow::Context as _;
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server));
    let error = Err::<(), _>(std::io::Error::other("card declined"))
        .context("could not charge the card")
        .unwrap_err();
    statoss::capture_anyhow(&error).category("billing").send();
    drop(guard);
    let event = &server.items("event")[0].payload;
    let values = event["exception"]["values"].as_array().unwrap();
    assert_eq!(values.len(), 2);
    assert_eq!(values[0]["value"], "card declined");
    assert_eq!(values[1]["value"], "could not charge the card");
    assert_eq!(event["tags"]["statoss.category"], "billing");
}

#[cfg(feature = "eyre")]
#[test]
fn an_eyre_report_goes_with_its_chain() {
    use eyre::WrapErr as _;
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server));
    let report = Err::<(), _>(std::io::Error::other("card declined"))
        .wrap_err("could not charge the card")
        .unwrap_err();
    statoss::capture_eyre(&report).level("warning").send();
    drop(guard);
    let event = &server.items("event")[0].payload;
    let values = event["exception"]["values"].as_array().unwrap();
    assert_eq!(values.len(), 2);
    assert_eq!(values[0]["value"], "card declined");
    assert_eq!(values[1]["value"], "could not charge the card");
    assert_eq!(event["level"], "warning");
}

#[cfg(feature = "log")]
#[test]
fn the_log_facade_sends_records_and_passes_them_on() {
    use log::Log as _;
    let _serial = support::serial();
    let server = Server::start();
    let guard = statoss::init(options(&server).logs(true));
    let logger = statoss::log::Logger::new(env_logger::Builder::new().build());
    logger.log(
        &log::Record::builder()
            .level(log::Level::Warn)
            .target("shop::pay")
            .args(format_args!("slow card check"))
            .build(),
    );
    drop(guard);
    let line = &server.items("log")[0].payload["items"][0];
    assert_eq!(line["level"], "warn");
    assert_eq!(line["body"], "slow card check");
}
