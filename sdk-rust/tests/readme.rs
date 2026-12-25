//! The README's web framework examples are the files in `examples/`, which CI
//! builds, so what the README shows compiles. Change one and the other.

use std::fs;

/// An example's code: the file without its `//!` header.
fn code_of(example: &str) -> String {
    let path = format!("{}/examples/{example}.rs", env!("CARGO_MANIFEST_DIR"));
    let source = fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"));
    let body: Vec<&str> = source
        .lines()
        .skip_while(|line| line.starts_with("//!"))
        .collect();
    body.join("\n").trim().to_owned()
}

fn readme() -> String {
    let path = format!("{}/README.md", env!("CARGO_MANIFEST_DIR"));
    fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"))
}

#[test]
fn the_readmes_axum_example_is_the_file_ci_builds() {
    let code = code_of("axum_server");
    assert!(code.starts_with("use axum"), "{code}");
    assert!(
        readme().contains(&format!("```rust\n{code}\n```")),
        "README.md does not hold examples/axum_server.rs as it is"
    );
}

#[test]
fn the_readmes_actix_example_is_the_file_ci_builds() {
    let code = code_of("actix_server");
    assert!(code.starts_with("use actix_web"), "{code}");
    assert!(
        readme().contains(&format!("```rust\n{code}\n```")),
        "README.md does not hold examples/actix_server.rs as it is"
    );
}
