//! An axum server that reports to StatOSS, with the `tower` and `tracing` features:
//!
//! ```sh
//! STATOSS_DSN=https://<key>@ingest.example.com/<app number> \
//!   cargo run --example axum_server --features tower,tracing
//! ```
//!
//! CI builds this file, and the README shows the code below this comment.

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
