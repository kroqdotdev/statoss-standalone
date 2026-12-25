//! `statoss::log::init` and the log crate's maximum level. The global logger
//! can be set once per process, so each case has a test file of its own.

#![cfg(feature = "log")]

#[test]
fn init_lets_the_log_crate_through_up_to_info_and_no_finer() {
    statoss::log::init_without_console().unwrap();
    assert_eq!(log::max_level(), log::LevelFilter::Info);
    assert!(log::log_enabled!(log::Level::Info));
    assert!(!log::log_enabled!(log::Level::Debug));
    assert!(!log::log_enabled!(log::Level::Trace));
}
