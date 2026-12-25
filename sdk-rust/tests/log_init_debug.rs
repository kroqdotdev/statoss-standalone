//! Asking `statoss::log::init_with_level` for `debug`. The global logger can be
//! set once per process, so this case has a test file of its own.

#![cfg(feature = "log")]

#[test]
fn init_with_level_opens_debug_and_not_trace() {
    struct Nowhere;
    impl log::Log for Nowhere {
        fn enabled(&self, _: &log::Metadata<'_>) -> bool {
            false
        }
        fn log(&self, _: &log::Record<'_>) {}
        fn flush(&self) {}
    }

    statoss::log::init_with_level(Nowhere, log::LevelFilter::Debug).unwrap();
    assert_eq!(log::max_level(), log::LevelFilter::Debug);
    assert!(log::log_enabled!(log::Level::Debug));
    assert!(!log::log_enabled!(log::Level::Trace));
}
