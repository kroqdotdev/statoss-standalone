//! The transport: Sentry's, with timeouts.
//!
//! Sentry's HTTP transports send one envelope at a time on a thread of their
//! own, and neither the `reqwest` nor the `ureq` one sets a timeout. When
//! ingest accepts a connection and never answers, that thread would wait
//! for good: the queue would fill to its 30 envelopes and drop the rest, and
//! dropping the guard would wait on the stuck request. This factory builds the
//! same transport with a connect timeout and a request timeout, so a stuck
//! request ends, the queue moves on, and shutdown is bounded by the timeout.
//!
//! If the HTTP client cannot be built (a system TLS that does not load, say),
//! the factory does not panic in the app's `init`: it says so under
//! `Options::debug(true)` and hands back a transport that drops envelopes.

use std::sync::Arc;
use std::time::Duration;

use sentry::TransportFactory;

/// How long a connection may take to open.
#[cfg(any(feature = "rustls", feature = "native-tls", feature = "ureq"))]
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// How long one request may take in all, by default.
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// The transport with timeouts, or `None` when no transport feature is on and
/// Sentry's own default (which then sends nowhere) stays.
pub(crate) fn factory(request_timeout: Duration, debug: bool) -> Option<Arc<dyn TransportFactory>> {
    #[cfg(any(feature = "rustls", feature = "native-tls", feature = "ureq"))]
    {
        Some(Arc::new(TimeoutTransport {
            request_timeout,
            debug,
        }))
    }
    #[cfg(not(any(feature = "rustls", feature = "native-tls", feature = "ureq")))]
    {
        let _ = (request_timeout, debug);
        None
    }
}

/// What `Options::debug(true)` says when there is no transport to send with.
pub(crate) const NO_TRANSPORT: &str = "No transport: this build of statoss has none of the rustls, native-tls or ureq features and Options::transport is not set, so nothing is sent unless the sentry crate has a transport of its own in this build.";

/// What `debug(true)` says when the options end up with no transport of this
/// crate's: no transport feature is on and none was given.
pub(crate) fn missing(options: &sentry::ClientOptions, debug: bool) -> Option<&'static str> {
    (debug && options.transport.is_none()).then_some(NO_TRANSPORT)
}

/// A transport that drops what it is given, for when the real one cannot be built.
#[cfg(any(feature = "rustls", feature = "native-tls"))]
struct Dropping;

#[cfg(any(feature = "rustls", feature = "native-tls"))]
impl sentry::Transport for Dropping {
    fn send_envelope(&self, _: sentry::Envelope) {}
}

#[cfg(any(feature = "rustls", feature = "native-tls", feature = "ureq"))]
struct TimeoutTransport {
    request_timeout: Duration,
    /// Said when the client cannot be built, which only reqwest's can fail to do.
    #[cfg_attr(not(any(feature = "rustls", feature = "native-tls")), allow(dead_code))]
    debug: bool,
}

#[cfg(any(feature = "rustls", feature = "native-tls"))]
impl TransportFactory for TimeoutTransport {
    fn create_transport_with_options(
        &self,
        options: sentry::TransportOptions,
    ) -> Arc<dyn sentry::Transport> {
        let debug = self.debug;
        reqwest_transport(
            options,
            self.request_timeout,
            |builder| builder.build().map_err(|error| error.to_string()),
            |message| {
                if debug {
                    eprintln!("[statoss] {message}");
                }
            },
        )
    }
}

/// Sentry's reqwest transport with the timeouts. `build` makes the client from
/// the builder; when it fails, `say` is told why and the transport drops
/// envelopes, so a client that cannot be built never takes the app down.
#[cfg(any(feature = "rustls", feature = "native-tls"))]
fn reqwest_transport(
    options: sentry::TransportOptions,
    request_timeout: Duration,
    build: impl FnOnce(reqwest::ClientBuilder) -> Result<reqwest::Client, String>,
    say: impl FnOnce(String),
) -> Arc<dyn sentry::Transport> {
    use sentry::transports::ReqwestHttpTransportOptions;

    let mut builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(request_timeout);
    if options.accept_invalid_certs {
        builder = builder.danger_accept_invalid_certs(true);
    }
    if let Some(proxy) = options
        .http_proxy
        .as_deref()
        .and_then(|url| reqwest::Proxy::http(url).ok())
    {
        builder = builder.proxy(proxy);
    }
    if let Some(proxy) = options
        .https_proxy
        .as_deref()
        .and_then(|url| reqwest::Proxy::https(url).ok())
    {
        builder = builder.proxy(proxy);
    }
    match build(builder) {
        Ok(client) => Arc::new(
            ReqwestHttpTransportOptions::from(options)
                .with_client(client)
                .build(),
        ),
        Err(error) => {
            say(format!(
                "Nothing will be sent: the HTTP client could not be built ({error})."
            ));
            Arc::new(Dropping)
        }
    }
}

#[cfg(all(feature = "ureq", not(any(feature = "rustls", feature = "native-tls"))))]
impl TransportFactory for TimeoutTransport {
    fn create_transport_with_options(
        &self,
        options: sentry::TransportOptions,
    ) -> Arc<dyn sentry::Transport> {
        use sentry::transports::UreqHttpTransportOptions;

        let mut config = ureq::Agent::config_builder()
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .timeout_global(Some(self.request_timeout));
        if options.accept_invalid_certs {
            config = config.tls_config(
                ureq::tls::TlsConfig::builder()
                    .disable_verification(true)
                    .build(),
            );
        }
        let proxy = options
            .https_proxy
            .as_deref()
            .or(options.http_proxy.as_deref())
            .and_then(|url| ureq::Proxy::new(url).ok());
        config = config.proxy(proxy);
        let agent: ureq::Agent = config.build().into();
        Arc::new(
            UreqHttpTransportOptions::from(options)
                .with_agent(agent)
                .build(),
        )
    }
}

#[cfg(test)]
mod missing_tests {
    use super::*;

    #[test]
    fn debug_says_when_there_is_no_transport() {
        let mut options = sentry::ClientOptions::default();
        assert_eq!(missing(&options, true), Some(NO_TRANSPORT));
        assert_eq!(missing(&options, false), None);
        options.transport = Some(Arc::new(sentry::transports::DefaultTransportFactory));
        assert_eq!(missing(&options, true), None);
    }

    #[test]
    fn the_note_names_the_features_and_the_option() {
        for word in ["rustls", "native-tls", "ureq", "Options::transport"] {
            assert!(NO_TRANSPORT.contains(word));
        }
    }

    #[cfg(any(feature = "rustls", feature = "native-tls", feature = "ureq"))]
    #[test]
    fn a_build_with_a_transport_feature_sets_one() {
        let options = crate::Options::new().debug(true).into_client_options();
        assert_eq!(missing(&options, true), None);
    }

    #[cfg(not(any(feature = "rustls", feature = "native-tls", feature = "ureq")))]
    #[test]
    fn a_build_without_a_transport_feature_says_so() {
        let options = crate::Options::new().debug(true).into_client_options();
        assert_eq!(missing(&options, true), Some(NO_TRANSPORT));
    }
}

#[cfg(all(test, any(feature = "rustls", feature = "native-tls")))]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn transport_options() -> sentry::TransportOptions {
        let mut client_options = sentry::ClientOptions::default();
        client_options.dsn = Some("https://k@ingest.example.com/42".parse().unwrap());
        sentry::TransportOptions::try_from_client_options(&client_options).unwrap()
    }

    #[test]
    fn a_client_that_fails_to_build_drops_envelopes_and_says_so() {
        let said = RefCell::new(Vec::new());
        let transport = reqwest_transport(
            transport_options(),
            REQUEST_TIMEOUT,
            |_| Err("no native root certificates".to_owned()),
            |message| said.borrow_mut().push(message),
        );
        let envelope = sentry::Envelope::new();
        transport.send_envelope(envelope);
        assert!(transport.flush(Duration::from_millis(10)));
        assert!(transport.shutdown(Duration::from_millis(10)));
        let said = said.into_inner();
        assert_eq!(said.len(), 1);
        assert!(said[0].contains("no native root certificates"));
        assert!(said[0].starts_with("Nothing will be sent"));
    }

    #[test]
    fn a_client_that_builds_says_nothing() {
        let said = RefCell::new(Vec::new());
        let transport = reqwest_transport(
            transport_options(),
            REQUEST_TIMEOUT,
            |builder| builder.build().map_err(|e| e.to_string()),
            |message| said.borrow_mut().push(message),
        );
        assert!(said.into_inner().is_empty());
        assert!(transport.shutdown(Duration::from_millis(100)));
    }
}
