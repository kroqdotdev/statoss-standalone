//! The names StatOSS keeps, and the limits it holds them to.
//!
//! The lists and numbers here are the server's own (`src/lib/app-schema.ts`
//! and `src/lib/schema-colors.ts` in the StatOSS repository). A test holds
//! `tests/fixtures/constants.json` to them, and the repository's
//! `src/lib/rust-sdk-schema.test.ts` holds the server to the same file.

/// The tag that names an app's own level on an event, and the attribute that does so on a log line.
pub const LEVEL_TAG: &str = "statoss.level";
/// The tag that names an event's category.
pub const CATEGORY_TAG: &str = "statoss.category";

/// A level's name is 1 to 32 characters.
pub const LEVEL_NAME_MAX: usize = 32;
/// A category's name is 1 to 64 characters.
pub const CATEGORY_NAME_MAX: usize = 64;
/// A field's key is 1 to 200 characters.
pub const FIELD_KEY_MAX: usize = 200;

/// How many levels, categories and fields an app's schema may hold.
pub const MAX_LEVELS: usize = 50;
/// See [`MAX_LEVELS`].
pub const MAX_CATEGORIES: usize = 200;
/// See [`MAX_LEVELS`].
pub const MAX_FIELDS: usize = 300;
/// How many rules a schema may hold.
pub const MAX_RULES: usize = 50;
/// The longest label, in characters.
pub const LABEL_MAX: usize = 60;
/// The longest unit, in characters.
pub const UNIT_MAX: usize = 16;
/// The longest category owner (an email), in characters.
pub const OWNER_MAX: usize = 320;
/// The longest rule value, in characters.
pub const RULE_VALUE_MAX: usize = 200;

/// A tag value is cut to this many characters, as the TypeScript SDK cuts it.
pub(crate) const TAG_VALUE_MAX: usize = 200;

const fn name_byte(b: u8) -> bool {
    matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'-' | b'_')
}

const fn name_of(name: &str, max: usize) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > max {
        return false;
    }
    let mut i = 0;
    while i < bytes.len() {
        if !name_byte(bytes[i]) {
            return false;
        }
        i += 1;
    }
    true
}

/// True for 1 to 32 lowercase letters, digits, dots, dashes or underscores.
///
/// ```
/// assert!(statoss::is_level_name("payment-failed"));
/// assert!(!statoss::is_level_name("Payment Failed"));
/// ```
pub const fn is_level_name(name: &str) -> bool {
    name_of(name, LEVEL_NAME_MAX)
}

/// True for 1 to 64 lowercase letters, digits, dots, dashes or underscores.
pub const fn is_category_name(name: &str) -> bool {
    name_of(name, CATEGORY_NAME_MAX)
}

/// True for a tag key a field may be: not empty, at most 200 characters, no
/// spaces around it, no control character, and not starting `statoss.`.
pub fn is_field_key(key: &str) -> bool {
    !key.is_empty()
        && key.chars().count() <= FIELD_KEY_MAX
        && key == key.trim()
        && !key.chars().any(char::is_control)
        && !key.starts_with("statoss.")
}

/// Sentry's own five level names, which an app's schema may only label and colour.
pub(crate) const BUILTIN_LEVELS: [&str; 5] = ["fatal", "error", "warning", "info", "debug"];

pub(crate) fn is_builtin_level(name: &str) -> bool {
    BUILTIN_LEVELS.contains(&name)
}

/// Cuts a string to `max` characters.
pub(crate) fn cut_chars(text: &str, max: usize) -> &str {
    match text.char_indices().nth(max) {
        Some((end, _)) => &text[..end],
        None => text,
    }
}

/// Cuts a string to at most `max` UTF-8 bytes, the cut marked `...` and never
/// inside a character, as intake cuts a log line's body and values.
pub(crate) fn cut_bytes(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let budget = max.saturating_sub(3);
    let mut end = 0;
    for (i, c) in text.char_indices() {
        if i + c.len_utf8() > budget {
            break;
        }
        end = i + c.len_utf8();
    }
    format!("{}...", &text[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn level_names_follow_the_server() {
        assert!(is_level_name("a"));
        assert!(is_level_name("audit.read"));
        assert!(is_level_name("page_me-2"));
        assert!(is_level_name(&"x".repeat(32)));
        assert!(!is_level_name(&"x".repeat(33)));
        assert!(!is_level_name(""));
        assert!(!is_level_name("Upper"));
        assert!(!is_level_name("has space"));
        assert!(!is_level_name("ünï"));
    }

    #[test]
    fn category_names_reach_64_characters() {
        assert!(is_category_name(&"x".repeat(64)));
        assert!(!is_category_name(&"x".repeat(65)));
        assert!(!is_category_name("Billing"));
    }

    #[test]
    fn field_keys_are_any_tag_key_not_starting_statoss() {
        assert!(is_field_key("route"));
        assert!(is_field_key("Customer Tier"));
        assert!(!is_field_key(""));
        assert!(!is_field_key(" route"));
        assert!(!is_field_key("statoss.level"));
        assert!(!is_field_key("a\nb"));
        assert!(!is_field_key(&"k".repeat(201)));
    }

    #[test]
    fn cuts_never_split_a_character() {
        assert_eq!(cut_chars("héllo", 2), "hé");
        assert_eq!(cut_chars("hi", 5), "hi");
        assert_eq!(cut_bytes("short", 10), "short");
        let cut = cut_bytes(&"é".repeat(10), 9);
        assert!(cut.len() <= 9);
        assert!(cut.ends_with("..."));
        assert_eq!(cut, "ééé...");
    }
}
