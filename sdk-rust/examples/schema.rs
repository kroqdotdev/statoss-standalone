//! Writes the app's schema as the CLI's config:
//!
//! ```sh
//! cargo run -q --example schema > statoss.config.json
//! npx @statoss/cli schema --apply
//! ```
//!
//! In an app, put the same few lines in a binary of your own, `src/bin/statoss-schema.rs`.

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
        rules {
            Rule::logger("payments").category(Category::Billing),
            Rule::tag("db", "pg").starts().level(Level::SlowQuery),
        }
    }
}

fn main() {
    match shop::schema().to_config_json(Some("web")) {
        Ok(config) => println!("{config}"),
        Err(error) => {
            eprintln!("The schema would be refused: {error}");
            std::process::exit(1);
        }
    }
}
