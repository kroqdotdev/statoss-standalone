//! What `init` takes.

use std::borrow::Cow;
use std::sync::Arc;
use std::time::Duration;

use sentry::protocol::{Breadcrumb, Event, Log};
use sentry::{BeforeCallback, ClientOptions, Integration, TransportFactory};

use crate::hooks;
use crate::ids::SchemaDef;
use crate::schema::Schema;
use crate::transport;

type Tweak = Box<dyn FnOnce(&mut ClientOptions) + Send>;

/// How the SDK starts, in the order an app usually wants to say it: the DSN,
/// the release and the environment, then whether logs go and what the schema is.
///
/// Everything but the DSN has a default, and the DSN is read from the
/// `STATOSS_DSN` environment variable when you do not give it. Without a
/// DSN, with an invalid one, or with none to read, the SDK stays off: nothing
/// is sent, and nothing panics.
///
/// ```no_run
/// let _statoss = statoss::init(
///     statoss::Options::new()
///         .dsn("https://0123456789abcdef0123456789abcdef@ingest.example.com/42")
///         .release(statoss::release_name!())
///         .environment("production")
///         .logs(true),
/// );
/// ```
#[must_use]
pub struct Options {
    dsn: Option<String>,
    release: Option<Cow<'static, str>>,
    environment: Option<Cow<'static, str>>,
    server_name: Option<Cow<'static, str>>,
    logs: bool,
    schema: Option<Schema>,
    debug: bool,
    sample_rate: f32,
    attach_stacktrace: bool,
    send_default_pii: bool,
    max_breadcrumbs: usize,
    shutdown_timeout: Duration,
    request_timeout: Duration,
    before_send: Option<BeforeCallback<Event<'static>>>,
    before_send_log: Option<BeforeCallback<Log>>,
    before_breadcrumb: Option<BeforeCallback<Breadcrumb>>,
    transport: Option<Arc<dyn TransportFactory>>,
    transport_channel_capacity: Option<usize>,
    in_app_include: Vec<&'static str>,
    integrations: Vec<Arc<dyn Integration>>,
    tweaks: Vec<Tweak>,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            dsn: None,
            release: None,
            environment: None,
            server_name: None,
            logs: false,
            schema: None,
            debug: false,
            sample_rate: 1.0,
            attach_stacktrace: true,
            send_default_pii: false,
            max_breadcrumbs: 100,
            shutdown_timeout: Duration::from_secs(2),
            request_timeout: transport::REQUEST_TIMEOUT,
            before_send: None,
            before_send_log: None,
            before_breadcrumb: None,
            transport: None,
            transport_channel_capacity: None,
            in_app_include: Vec::new(),
            integrations: Vec::new(),
            tweaks: Vec::new(),
        }
    }
}

impl From<&str> for Options {
    fn from(dsn: &str) -> Self {
        Options::new().dsn(dsn)
    }
}

impl From<String> for Options {
    fn from(dsn: String) -> Self {
        Options::new().dsn(dsn)
    }
}

impl Options {
    /// Options with the defaults.
    pub fn new() -> Self {
        Self::default()
    }

    /// The app's DSN, from its setup page in StatOSS:
    /// `https://<key>@ingest.example.com/<app number>`. Without it, `STATOSS_DSN`.
    pub fn dsn(mut self, dsn: impl Into<String>) -> Self {
        self.dsn = Some(dsn.into());
        self
    }

    /// The release, such as `shop@1.4.0`; [`release_name!`](crate::release_name)
    /// makes that from your Cargo.toml. Without it, `STATOSS_RELEASE`.
    pub fn release(mut self, release: impl Into<Cow<'static, str>>) -> Self {
        self.release = Some(release.into());
        self
    }

    /// The environment. Without it, `STATOSS_ENVIRONMENT`, else `development`
    /// in a debug build and `production` in a release build.
    pub fn environment(mut self, environment: impl Into<Cow<'static, str>>) -> Self {
        self.environment = Some(environment.into());
        self
    }

    /// The host name. Without it, the machine's own.
    pub fn server_name(mut self, name: impl Into<Cow<'static, str>>) -> Self {
        self.server_name = Some(name.into());
        self
    }

    /// Sends log lines: [`logger`](crate::logger), the `tracing` layer and the
    /// `log` facade. Off by default, as in the other SDKs; logs are a paid
    /// add-on in StatOSS, and lines for a team without them are dropped there.
    pub fn logs(mut self, on: bool) -> Self {
        self.logs = on;
        self
    }

    /// The app's schema, so a level or category known only by name is sent as
    /// the schema says, and a name it lacks is said so with [`debug`](Self::debug).
    /// The levels of a [`schema!`](crate::schema!) enum need no schema here.
    pub fn schema(mut self, schema: Schema) -> Self {
        self.schema = Some(schema);
        self
    }

    /// Like [`schema`](Self::schema), for a schema made by [`schema!`](crate::schema!).
    pub fn schema_of<S: SchemaDef>(self) -> Self {
        self.schema(S::schema())
    }

    /// Says what the SDK does and drops on stderr.
    pub fn debug(mut self, on: bool) -> Self {
        self.debug = on;
        self
    }

    /// The share of events to send, 0 to 1. Logs are not sampled.
    pub fn sample_rate(mut self, rate: f32) -> Self {
        self.sample_rate = rate;
        self
    }

    /// Adds the stack at the capture to an event that has none, so an error
    /// value or a message shows where it was captured. On by default.
    pub fn attach_stacktrace(mut self, on: bool) -> Self {
        self.attach_stacktrace = on;
        self
    }

    /// Sends the user on log lines, and what Sentry's SDKs call default PII.
    /// Off by default.
    pub fn send_default_pii(mut self, on: bool) -> Self {
        self.send_default_pii = on;
        self
    }

    /// The most breadcrumbs an event carries. 100 by default.
    pub fn max_breadcrumbs(mut self, max: usize) -> Self {
        self.max_breadcrumbs = max;
        self
    }

    /// How long dropping the guard waits for what is queued. 2 seconds by default.
    pub fn shutdown_timeout(mut self, timeout: Duration) -> Self {
        self.shutdown_timeout = timeout;
        self
    }

    /// How long one request to StatOSS may take before it is given up and its
    /// envelope counted as lost. 10 seconds by default. A request that never
    /// ended would hold up everything queued behind it, and the guard's drop.
    pub fn request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    /// Changes or drops an event before it is sent. Return `None` to drop it.
    pub fn before_send(
        mut self,
        f: impl Fn(Event<'static>) -> Option<Event<'static>> + Send + Sync + 'static,
    ) -> Self {
        self.before_send = Some(Arc::new(f));
        self
    }

    /// Changes or drops a log line before it is queued. Return `None` to drop it.
    ///
    /// Without [`send_default_pii`](Self::send_default_pii) the line you get
    /// carries none of the scope's user: `user.id`, `user.name` and
    /// `user.email` are there only when the line itself set them.
    pub fn before_send_log(
        mut self,
        f: impl Fn(Log) -> Option<Log> + Send + Sync + 'static,
    ) -> Self {
        self.before_send_log = Some(Arc::new(f));
        self
    }

    /// Changes or drops a breadcrumb.
    pub fn before_breadcrumb(
        mut self,
        f: impl Fn(Breadcrumb) -> Option<Breadcrumb> + Send + Sync + 'static,
    ) -> Self {
        self.before_breadcrumb = Some(Arc::new(f));
        self
    }

    /// Frames whose paths start with one of these are the app's own.
    pub fn in_app_include(mut self, prefixes: &[&'static str]) -> Self {
        self.in_app_include.extend_from_slice(prefixes);
        self
    }

    /// A transport of your own, in place of the one this crate's features choose.
    pub fn transport(mut self, transport: Arc<dyn TransportFactory>) -> Self {
        self.transport = Some(transport);
        self
    }

    /// How many envelopes may wait for the connection before new ones are
    /// dropped and counted as lost. 30 by default.
    pub fn transport_channel_capacity(mut self, capacity: usize) -> Self {
        self.transport_channel_capacity = Some(capacity);
        self
    }

    /// Adds a Sentry integration after the ones this crate installs.
    pub fn integration(mut self, integration: impl Integration) -> Self {
        self.integrations.push(Arc::new(integration));
        self
    }

    /// A last say over the Sentry client options.
    pub fn configure(mut self, f: impl FnOnce(&mut ClientOptions) + Send + 'static) -> Self {
        self.tweaks.push(Box::new(f));
        self
    }

    pub(crate) fn wants_logs(&self) -> bool {
        self.logs
    }

    pub(crate) fn debug_on(&self) -> bool {
        self.debug
    }

    pub(crate) fn take_schema(&mut self) -> Option<Schema> {
        self.schema.take()
    }

    pub(crate) fn into_client_options(self) -> ClientOptions {
        use sentry::integrations::backtrace::{
            AttachStacktraceIntegration, ProcessStacktraceIntegration,
        };
        use sentry::integrations::contexts::ContextIntegration;
        use sentry::integrations::panic::PanicIntegration;

        let dsn = parse_dsn(self.dsn.as_deref(), self.debug);
        let send_default_pii = self.send_default_pii;
        let user_before_send = self.before_send;
        let user_before_send_log = self.before_send_log;

        // The crate installs the integrations Sentry would, in Sentry's order,
        // with its own panic extractor, which the default integration cannot take.
        let mut integrations: Vec<Arc<dyn Integration>> = vec![
            Arc::new(AttachStacktraceIntegration),
            Arc::new(ContextIntegration::default()),
            Arc::new(PanicIntegration::default().add_extractor(hooks::panic_event)),
            Arc::new(ProcessStacktraceIntegration),
        ];
        integrations.extend(self.integrations);

        let environment = self
            .environment
            .or_else(|| env_cow("STATOSS_ENVIRONMENT"))
            .or_else(|| env_cow("SENTRY_ENVIRONMENT"))
            .unwrap_or(Cow::Borrowed(if cfg!(debug_assertions) {
                "development"
            } else {
                "production"
            }));
        let mut options = ClientOptions::new()
            .debug(self.debug)
            .environment(environment)
            .attach_stacktrace(self.attach_stacktrace)
            .send_default_pii(self.send_default_pii)
            .max_breadcrumbs(self.max_breadcrumbs)
            .shutdown_timeout(self.shutdown_timeout)
            .sample_rate(self.sample_rate)
            .default_integrations(false)
            .integrations(integrations)
            .in_app_include(self.in_app_include)
            .user_agent(concat!("statoss.rust/", env!("CARGO_PKG_VERSION")))
            .maybe_release(self.release.or_else(|| env_cow("STATOSS_RELEASE")))
            .before_send(move |event| {
                let event = match &user_before_send {
                    Some(f) => f(event)?,
                    None => event,
                };
                hooks::finish_event(event)
            })
            .before_send_log(move |mut log| {
                // The app's hook sees the line as it will go, without the
                // guard and the placeholders that kept the scope's user off.
                let guarded = hooks::take_user_guard(&mut log);
                let log = match &user_before_send_log {
                    Some(f) => f(log)?,
                    None => log,
                };
                hooks::finish_log(log, send_default_pii, guarded)
            });
        if let Some(name) = self.server_name.or_else(|| hostname().map(Cow::Owned)) {
            options = options.server_name(name);
        }
        options.dsn = dsn;
        options.before_breadcrumb = self.before_breadcrumb;
        if let Some(own) = self.transport {
            options.transport = Some(own);
        } else if let Some(timed) = transport::factory(self.request_timeout, self.debug) {
            options.transport = Some(timed);
        }
        if let Some(capacity) = self.transport_channel_capacity {
            options = options.transport_channel_capacity(capacity);
        }
        for tweak in self.tweaks {
            tweak(&mut options);
        }
        options
    }
}

fn env_cow(name: &str) -> Option<Cow<'static, str>> {
    std::env::var(name)
        .ok()
        .filter(|v| !v.is_empty())
        .map(Cow::Owned)
}

fn parse_dsn(given: Option<&str>, debug: bool) -> Option<sentry::types::Dsn> {
    let text = match given {
        Some(text) => Some(text.to_owned()),
        None => std::env::var("STATOSS_DSN").ok(),
    }?;
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    match text.parse::<sentry::types::Dsn>() {
        Ok(dsn) => Some(dsn),
        Err(error) => {
            if debug {
                eprintln!(
                    "[statoss] Not started: {error}. The DSN should look like https://<key>@ingest.example.com/<app number>."
                );
            }
            None
        }
    }
}

fn hostname() -> Option<String> {
    let from_env = std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok();
    let name = from_env.or_else(|| std::fs::read_to_string("/etc/hostname").ok())?;
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

/// `name@version` from the Cargo.toml of the crate it is used in, such as `shop@1.4.0`.
///
/// ```
/// let release = statoss::release_name!();
/// assert!(release.contains('@'));
/// ```
#[macro_export]
macro_rules! release_name {
    () => {
        concat!(env!("CARGO_PKG_NAME"), "@", env!("CARGO_PKG_VERSION"))
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_the_other_sdks() {
        let o = Options::new()
            .dsn("https://k@ingest.example.com/42")
            .into_client_options();
        assert!(o.attach_stacktrace);
        assert!(!o.send_default_pii);
        assert_eq!(o.max_breadcrumbs, 100);
        assert_eq!(o.shutdown_timeout, Duration::from_secs(2));
        assert!(!o.default_integrations);
        assert_eq!(o.integrations.len(), 4);
        assert!(o.user_agent.starts_with("statoss.rust/"));
        let dsn = o.dsn.unwrap();
        assert_eq!(dsn.public_key(), "k");
        assert_eq!(dsn.host(), "ingest.example.com");
        assert_eq!(dsn.project_id().to_string(), "42");
    }

    #[test]
    fn a_bad_dsn_leaves_the_sdk_off() {
        assert!(Options::new()
            .dsn("nonsense")
            .into_client_options()
            .dsn
            .is_none());
        assert!(Options::new().dsn("").into_client_options().dsn.is_none());
        assert!(Options::new()
            .dsn("https://k@ingest.example.com/")
            .into_client_options()
            .dsn
            .is_none());
    }

    #[test]
    fn a_dsn_alone_is_an_option_set() {
        let o: Options = "https://k@ingest.example.com/42".into();
        assert!(o.into_client_options().dsn.is_some());
    }

    #[test]
    fn the_apps_hooks_run_before_the_crates() {
        let o = Options::new()
            .dsn("https://k@ingest.example.com/42")
            .before_send(|mut e| {
                e.tags.insert("long".into(), "x".repeat(300));
                Some(e)
            })
            .into_client_options();
        let event = (o.before_send.unwrap())(Event::default()).unwrap();
        assert_eq!(event.tags["long"].len(), 200);
        let drop_all = Options::new().before_send(|_| None).into_client_options();
        assert!((drop_all.before_send.unwrap())(Event::default()).is_none());
    }

    #[test]
    fn release_name_reads_cargo_toml() {
        assert_eq!(
            release_name!(),
            concat!("statoss@", env!("CARGO_PKG_VERSION"))
        );
    }
}
