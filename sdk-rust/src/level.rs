//! Which level an event or a log line goes at, for a level of the app's own.
//!
//! As in `@statoss/sdk` (`sdk/src/levels.ts`): an event goes at the nearest
//! Sentry level and names its own level in the tag `statoss.level`; a log line
//! goes at its range's level with the severity the schema gives and the
//! attribute `statoss.level`. A name nobody declared ranks as `error`, as an
//! event's does in the other SDKs, and is said so with `debug(true)`.

use crate::ids::LevelId;
use crate::names::{is_builtin_level, is_level_name, LEVEL_NAME_MAX};
use crate::schema::Like;
use crate::state;

/// A level of the app's own, resolved against its schema.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Resolved {
    pub(crate) like: Like,
    /// OpenTelemetry's 1 to 24.
    pub(crate) severity: u8,
    /// The name, unless the level is one of Sentry's five.
    pub(crate) own: Option<String>,
}

/// The severity a level goes at when nothing says otherwise: the start of its range.
pub(crate) fn first_severity(like: Like) -> u8 {
    like.range().0
}

/// Resolves a level named by an enum or a string. `None` when the name cannot be one.
pub(crate) fn resolve(id: &dyn LevelId) -> Option<Resolved> {
    let name = id.name();
    if !is_level_name(name) {
        state::debug(|| {
            format!(
                "Ignored level {name:?}: use a Sentry level or 1 to {LEVEL_NAME_MAX} lowercase letters, digits, dots, dashes or underscores."
            )
        });
        return None;
    }
    if is_builtin_level(name) {
        let like = Like::ALL
            .into_iter()
            .find(|l| l.as_str() == name)
            .unwrap_or(Like::Error);
        return Some(Resolved {
            like,
            severity: first_severity(like),
            own: None,
        });
    }
    if let Some(like) = id.like().or_else(|| id.severity().map(Like::of_severity)) {
        return Some(Resolved {
            like,
            severity: in_range(like, id.severity()),
            own: Some(name.to_owned()),
        });
    }
    let known = state::current().and_then(|s| {
        let schema = s.schema.as_ref()?;
        Some(schema.level_info(name))
    });
    match known {
        Some(Some((like, severity))) => Some(Resolved {
            like,
            severity,
            own: Some(name.to_owned()),
        }),
        other => {
            if other.is_some() {
                state::debug(|| {
                    format!("Level {name:?} is not in the schema, so it is sent as error.")
                });
            }
            Some(Resolved {
                like: Like::Error,
                severity: first_severity(Like::Error),
                own: Some(name.to_owned()),
            })
        }
    }
}

fn in_range(like: Like, severity: Option<u8>) -> u8 {
    let (low, high) = like.range();
    match severity {
        Some(s) if (low..=high).contains(&s) => s,
        _ => low,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{LevelSettings, Schema};
    use crate::state::State;
    use std::sync::Arc;

    struct Typed;
    impl LevelId for Typed {
        fn name(&self) -> &str {
            "slow-query"
        }
        fn like(&self) -> Option<Like> {
            Some(Like::Warning)
        }
    }

    #[test]
    fn sentry_levels_rank_as_themselves() {
        let r = resolve(&"warning").unwrap();
        assert_eq!((r.like, r.severity, r.own), (Like::Warning, 13, None));
        let r = resolve(&"fatal").unwrap();
        assert_eq!((r.like, r.severity), (Like::Fatal, 21));
    }

    #[test]
    fn a_typed_level_knows_its_range_without_init() {
        let r = resolve(&Typed).unwrap();
        assert_eq!(r.like, Like::Warning);
        assert_eq!(r.severity, 13);
        assert_eq!(r.own.as_deref(), Some("slow-query"));
    }

    #[test]
    fn a_bad_name_is_left_out() {
        assert!(resolve(&"Not A Name").is_none());
        assert!(resolve(&"").is_none());
    }

    #[test]
    fn a_name_is_looked_up_in_the_schema_init_was_given() {
        let _lock = state::test_lock();
        let schema = Schema::new()
            .level("audit.read", LevelSettings::new(Like::Trace).severity(3))
            .level("page_me", LevelSettings::default().severity(22));
        let state = Arc::new(State {
            schema: Some(schema),
            debug: false,
        });
        state::install(state.clone(), false);
        let r = resolve(&"audit.read").unwrap();
        assert_eq!((r.like, r.severity), (Like::Trace, 3));
        let r = resolve(&"page_me").unwrap();
        assert_eq!((r.like, r.severity), (Like::Fatal, 22));
        // Nobody declared this one: it ranks as error, and keeps its name.
        let r = resolve(&"undeclared").unwrap();
        assert_eq!((r.like, r.severity), (Like::Error, 17));
        assert_eq!(r.own.as_deref(), Some("undeclared"));
        state::uninstall(&state);
    }
}
