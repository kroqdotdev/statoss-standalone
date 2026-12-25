//! An actix-web server that reports to StatOSS, with the `actix` feature:
//!
//! ```sh
//! STATOSS_DSN=https://<key>@ingest.example.com/<app number> \
//!   cargo run --example actix_server --features actix
//! ```
//!
//! CI builds this file, and the README shows the code below this comment.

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
