//! The schema as the server reads it.
//!
//! `tests/fixtures/desired.json` is a schema that uses every setting, as the
//! Python package's fixture is, and `constants.json` the lists and limits the
//! crate checks against. These tests hold the crate to them; the repository's
//! `src/lib/rust-sdk-schema.test.ts` holds the server (`readDesired` in
//! `src/lib/app-schema.ts`) and the Python fixture to the same files, so the
//! three stay in step. After changing the schema or a limit, run
//! `STATOSS_WRITE_FIXTURES=1 cargo test --test schema` and then
//! `pnpm prettier --write sdk-rust/tests/fixtures` from the repository root.

use std::path::PathBuf;

use serde_json::{json, Value};
use statoss::{Color, FieldType, Like, RuleMatch, RuleSubject, SchemaDef};

statoss::schema! {
    mod sample {
        levels {
            PaymentFailed = "payment-failed"
                => LevelSettings::new(Like::Error).label("Payment failed").color(Color::Crimson),
            SlowQuery = "slow-query" => Like::Warning,
            AuditRead = "audit.read" => LevelSettings::new(Like::Trace).severity(3),
            PageMe = "page_me" => LevelSettings::default().severity(22),
            Error = "error" => LevelSettings::default().label("Error").color(Color::Red),
            Info = "info" => Like::Info,
        }
        categories {
            Billing = "billing"
                => CategorySettings::new().label("Billing").color(Color::Plum).owner("ana@example.com"),
            Auth = "auth",
            Legacy = "legacy" => CategorySettings::new().hidden(true),
        }
        fields {
            Route = "route" => FieldSettings::new().label("Route").filterable(true),
            DurationMs = "duration_ms"
                => FieldSettings::new().number().unit("ms").label("Duration"),
            CustomerTier = "Customer Tier"
                => FieldSettings::new().field_type(FieldType::Text).filterable(false),
        }
        rules {
            Rule::logger("payments").category(Category::Billing),
            Rule::tag("db", "pg").starts().level(Level::SlowQuery),
            Rule::exception("Timeout").contains().level(Level::Error).category(Category::Auth),
        }
    }
}

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

/// The fixture as it stands, or, with STATOSS_WRITE_FIXTURES set, as it is made now.
fn held_to(name: &str, made: &Value) -> Value {
    if std::env::var_os("STATOSS_WRITE_FIXTURES").is_some() {
        let mut text = serde_json::to_string_pretty(made).unwrap();
        text.push('\n');
        std::fs::write(fixture(name), text).unwrap();
    }
    let text = std::fs::read_to_string(fixture(name)).unwrap_or_else(|e| {
        panic!("tests/fixtures/{name}: {e}; run with STATOSS_WRITE_FIXTURES=1")
    });
    serde_json::from_str(&text).unwrap()
}

#[test]
fn a_schema_using_every_setting_is_the_desired_state_in_the_fixture() {
    let made = sample::Schema::schema().to_json().unwrap();
    assert_eq!(held_to("desired.json", &made), made);
}

#[test]
fn the_lists_and_limits_are_the_servers() {
    let severity_ranges: serde_json::Map<String, Value> = Like::ALL
        .iter()
        .map(|l| (l.as_str().to_owned(), json!([l.range().0, l.range().1])))
        .collect();
    let builtin: serde_json::Map<String, Value> = Like::ALL
        .iter()
        .filter(|l| **l != Like::Trace)
        .map(|l| (l.as_str().to_owned(), json!(l.range().0)))
        .collect();
    let made = json!({
        "colors": Color::ALL.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
        "likes": Like::ALL.iter().map(|l| l.as_str()).collect::<Vec<_>>(),
        "severityRanges": severity_ranges,
        "builtinLevels": builtin,
        "fieldTypes": FieldType::ALL.iter().map(|t| t.as_str()).collect::<Vec<_>>(),
        "ruleSubjects": RuleSubject::ALL.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
        "ruleMatches": RuleMatch::ALL.iter().map(|m| m.as_str()).collect::<Vec<_>>(),
        "keyMax": {
            "level": statoss::LEVEL_NAME_MAX,
            "category": statoss::CATEGORY_NAME_MAX,
            "field": statoss::FIELD_KEY_MAX,
        },
        "caps": {
            "level": statoss::MAX_LEVELS,
            "category": statoss::MAX_CATEGORIES,
            "field": statoss::MAX_FIELDS,
        },
        "rulesMax": statoss::MAX_RULES,
        "labelMax": statoss::LABEL_MAX,
        "unitMax": statoss::UNIT_MAX,
        "ruleValueMax": statoss::RULE_VALUE_MAX,
        "levelTag": statoss::LEVEL_TAG,
        "categoryTag": statoss::CATEGORY_TAG,
    });
    assert_eq!(held_to("constants.json", &made), made);
}

#[test]
fn the_cli_config_holds_the_same_schema() {
    let schema = sample::Schema::schema();
    let config: Value = serde_json::from_str(&schema.to_config_json(Some("web")).unwrap()).unwrap();
    assert_eq!(config["app"], "web");
    assert_eq!(config["schema"], schema.to_json().unwrap());
    let text = schema.to_json_string().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&text).unwrap(),
        schema.to_json().unwrap()
    );
}

#[test]
fn the_declaration_validates_and_its_enums_name_what_it_declares() {
    sample::schema().validate().unwrap();
    let json = sample::schema().to_json().unwrap();
    let declared: Vec<&str> = json["levels"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    for level in sample::Level::ALL {
        assert!(declared.contains(&level.name()), "{level}");
    }
    assert_eq!(sample::Level::ALL.len(), declared.len());
    assert_eq!(sample::Field::CustomerTier.name(), "Customer Tier");
}
