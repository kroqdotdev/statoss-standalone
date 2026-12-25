//! An app's levels, categories, fields and rules, declared in code.
//!
//! The shape follows the server's desired schema (`readDesired` in
//! `src/lib/app-schema.ts` in the StatOSS repository), the same as
//! `defineSchema` in `@statoss/sdk` and `define_schema` in the Python package.
//! The checks follow what the server accepts, so a schema that passes [`Schema::validate`] passes there.

use std::borrow::Cow;
use std::fmt;

use serde::ser::{Serialize, SerializeMap, Serializer};
use serde_json::Value;

use crate::ids::{CategoryId, LevelId};
use crate::names::{
    is_builtin_level, is_category_name, is_field_key, is_level_name, CATEGORY_NAME_MAX,
    FIELD_KEY_MAX, LABEL_MAX, LEVEL_NAME_MAX, MAX_CATEGORIES, MAX_FIELDS, MAX_LEVELS, MAX_RULES,
    OWNER_MAX, RULE_VALUE_MAX, UNIT_MAX,
};

/// The range of severities a level ranks in: Sentry's five levels and OpenTelemetry's `trace`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Like {
    /// Severity 21 to 24.
    Fatal,
    /// Severity 17 to 20.
    Error,
    /// Severity 13 to 16.
    Warning,
    /// Severity 9 to 12.
    Info,
    /// Severity 5 to 8.
    Debug,
    /// Severity 1 to 4. Sent as `debug` on an event, as `trace` on a log line.
    Trace,
}

impl Like {
    /// All six, most severe first.
    pub const ALL: [Like; 6] = [
        Like::Fatal,
        Like::Error,
        Like::Warning,
        Like::Info,
        Like::Debug,
        Like::Trace,
    ];

    /// The name the server uses.
    pub const fn as_str(self) -> &'static str {
        match self {
            Like::Fatal => "fatal",
            Like::Error => "error",
            Like::Warning => "warning",
            Like::Info => "info",
            Like::Debug => "debug",
            Like::Trace => "trace",
        }
    }

    /// The severities of the range, as OpenTelemetry numbers them.
    pub const fn range(self) -> (u8, u8) {
        match self {
            Like::Fatal => (21, 24),
            Like::Error => (17, 20),
            Like::Warning => (13, 16),
            Like::Info => (9, 12),
            Like::Debug => (5, 8),
            Like::Trace => (1, 4),
        }
    }

    /// The range a severity number (1 to 24) falls in; `Error` for any other.
    pub const fn of_severity(severity: u8) -> Like {
        match severity {
            21..=24 => Like::Fatal,
            17..=20 => Like::Error,
            13..=16 => Like::Warning,
            9..=12 => Like::Info,
            5..=8 => Like::Debug,
            1..=4 => Like::Trace,
            _ => Like::Error,
        }
    }

    /// The Sentry level an event of this range is sent as.
    pub const fn sentry_level(self) -> sentry::Level {
        match self {
            Like::Fatal => sentry::Level::Fatal,
            Like::Error => sentry::Level::Error,
            Like::Warning => sentry::Level::Warning,
            Like::Info => sentry::Level::Info,
            Like::Debug | Like::Trace => sentry::Level::Debug,
        }
    }

    /// The level a log line of this range is sent at.
    pub const fn log_level(self) -> sentry::protocol::LogLevel {
        use sentry::protocol::LogLevel;
        match self {
            Like::Fatal => LogLevel::Fatal,
            Like::Error => LogLevel::Error,
            Like::Warning => LogLevel::Warn,
            Like::Info => LogLevel::Info,
            Like::Debug => LogLevel::Debug,
            Like::Trace => LogLevel::Trace,
        }
    }
}

impl fmt::Display for Like {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The colours a level or a category takes, by name.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[allow(missing_docs)]
pub enum Color {
    Crimson,
    Red,
    Orange,
    Amber,
    Yellow,
    Green,
    Aqua,
    Teal,
    Blue,
    Violet,
    Indigo,
    Magenta,
    Plum,
    Grey,
    Ink,
    Ash,
}

impl Color {
    /// All sixteen, in the order the server lists them.
    pub const ALL: [Color; 16] = [
        Color::Crimson,
        Color::Red,
        Color::Orange,
        Color::Amber,
        Color::Yellow,
        Color::Green,
        Color::Aqua,
        Color::Teal,
        Color::Blue,
        Color::Violet,
        Color::Indigo,
        Color::Magenta,
        Color::Plum,
        Color::Grey,
        Color::Ink,
        Color::Ash,
    ];

    /// The name the server uses.
    pub const fn as_str(self) -> &'static str {
        match self {
            Color::Crimson => "crimson",
            Color::Red => "red",
            Color::Orange => "orange",
            Color::Amber => "amber",
            Color::Yellow => "yellow",
            Color::Green => "green",
            Color::Aqua => "aqua",
            Color::Teal => "teal",
            Color::Blue => "blue",
            Color::Violet => "violet",
            Color::Indigo => "indigo",
            Color::Magenta => "magenta",
            Color::Plum => "plum",
            Color::Grey => "grey",
            Color::Ink => "ink",
            Color::Ash => "ash",
        }
    }
}

/// How a field's values read.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FieldType {
    /// Words.
    Text,
    /// Numbers, with an optional unit.
    Number,
}

impl FieldType {
    /// Both, in the order the server lists them.
    pub const ALL: [FieldType; 2] = [FieldType::Text, FieldType::Number];

    /// The name the server uses.
    pub const fn as_str(self) -> &'static str {
        match self {
            FieldType::Text => "text",
            FieldType::Number => "number",
        }
    }
}

/// What a rule tests.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RuleSubject {
    /// A tag, by key.
    Tag,
    /// The event's logger.
    Logger,
    /// The exception type.
    Exception,
    /// The culprit.
    Culprit,
    /// The title.
    Title,
    /// The message.
    Message,
}

impl RuleSubject {
    /// All six, in the order the server lists them.
    pub const ALL: [RuleSubject; 6] = [
        RuleSubject::Tag,
        RuleSubject::Logger,
        RuleSubject::Exception,
        RuleSubject::Culprit,
        RuleSubject::Title,
        RuleSubject::Message,
    ];

    /// The name the server uses.
    pub const fn as_str(self) -> &'static str {
        match self {
            RuleSubject::Tag => "tag",
            RuleSubject::Logger => "logger",
            RuleSubject::Exception => "exception",
            RuleSubject::Culprit => "culprit",
            RuleSubject::Title => "title",
            RuleSubject::Message => "message",
        }
    }
}

/// How a rule compares.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RuleMatch {
    /// The whole value.
    Is,
    /// The start of it.
    Starts,
    /// Any part of it.
    Contains,
}

impl RuleMatch {
    /// All three, in the order the server lists them.
    pub const ALL: [RuleMatch; 3] = [RuleMatch::Is, RuleMatch::Starts, RuleMatch::Contains];

    /// The name the server uses.
    pub const fn as_str(self) -> &'static str {
        match self {
            RuleMatch::Is => "is",
            RuleMatch::Starts => "starts",
            RuleMatch::Contains => "contains",
        }
    }
}

/// How a level of your own reads and ranks.
///
/// A level ranks like one of the six [`Like`] ranges. Sentry's own five
/// levels (`fatal`, `error`, `warning`, `info`, `debug`) rank as themselves,
/// so they take a label and a colour only: `LevelSettings::default().label("Error")`.
///
/// ```
/// use statoss::{Color, Like, LevelSettings};
///
/// let settings = LevelSettings::new(Like::Error).label("Payment failed").color(Color::Crimson);
/// // A level may be given as its range alone.
/// let slow: LevelSettings = Like::Warning.into();
/// # let _ = (settings, slow);
/// ```
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LevelSettings {
    pub(crate) like: Option<Like>,
    pub(crate) severity: Option<u8>,
    pub(crate) label: Option<Cow<'static, str>>,
    pub(crate) color: Option<Color>,
}

impl LevelSettings {
    /// A level that ranks like `like`.
    pub const fn new(like: Like) -> Self {
        LevelSettings {
            like: Some(like),
            severity: None,
            label: None,
            color: None,
        }
    }

    /// The severity, 1 to 24 and inside the range of `like` when that is given.
    /// Without `like`, the range is the severity's.
    #[must_use]
    pub fn severity(mut self, severity: u8) -> Self {
        self.severity = Some(severity);
        self
    }

    /// The name lists show.
    #[must_use]
    pub fn label(mut self, label: impl Into<Cow<'static, str>>) -> Self {
        self.label = Some(label.into());
        self
    }

    /// The colour lists show.
    #[must_use]
    pub fn color(mut self, color: Color) -> Self {
        self.color = Some(color);
        self
    }

    /// The range it ranks in: `like`, else the range of its severity.
    pub fn ranks_like(&self) -> Option<Like> {
        self.like.or_else(|| self.severity.map(Like::of_severity))
    }

    /// The severity it was given, if any.
    pub fn severity_number(&self) -> Option<u8> {
        self.severity
    }
}

impl From<Like> for LevelSettings {
    fn from(like: Like) -> Self {
        LevelSettings::new(like)
    }
}

/// How a category reads, who owns it, and whether lists show it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CategorySettings {
    label: Option<Cow<'static, str>>,
    color: Option<Color>,
    hidden: Option<bool>,
    owner: Option<Cow<'static, str>>,
}

impl CategorySettings {
    /// A category with no settings: it reads as its name.
    pub const fn new() -> Self {
        CategorySettings {
            label: None,
            color: None,
            hidden: None,
            owner: None,
        }
    }

    /// The name lists show.
    #[must_use]
    pub fn label(mut self, label: impl Into<Cow<'static, str>>) -> Self {
        self.label = Some(label.into());
        self
    }

    /// The colour lists show.
    #[must_use]
    pub fn color(mut self, color: Color) -> Self {
        self.color = Some(color);
        self
    }

    /// Left out of filters and lists; its events still carry it.
    #[must_use]
    pub fn hidden(mut self, hidden: bool) -> Self {
        self.hidden = Some(hidden);
        self
    }

    /// A team member's email.
    #[must_use]
    pub fn owner(mut self, email: impl Into<Cow<'static, str>>) -> Self {
        self.owner = Some(email.into());
        self
    }
}

/// A field is a tag key: how it reads, and whether filters offer it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FieldSettings {
    label: Option<Cow<'static, str>>,
    field_type: Option<FieldType>,
    unit: Option<Cow<'static, str>>,
    filterable: Option<bool>,
}

impl FieldSettings {
    /// A field with no settings: text, read as its key.
    pub const fn new() -> Self {
        FieldSettings {
            label: None,
            field_type: None,
            unit: None,
            filterable: None,
        }
    }

    /// The name lists show.
    #[must_use]
    pub fn label(mut self, label: impl Into<Cow<'static, str>>) -> Self {
        self.label = Some(label.into());
        self
    }

    /// Text or number.
    #[must_use]
    pub fn field_type(mut self, field_type: FieldType) -> Self {
        self.field_type = Some(field_type);
        self
    }

    /// A number field: the same as `field_type(FieldType::Number)`.
    #[must_use]
    pub fn number(self) -> Self {
        self.field_type(FieldType::Number)
    }

    /// The unit a number is read in, such as `ms`.
    #[must_use]
    pub fn unit(mut self, unit: impl Into<Cow<'static, str>>) -> Self {
        self.unit = Some(unit.into());
        self
    }

    /// Whether Explore's filters offer it.
    #[must_use]
    pub fn filterable(mut self, filterable: bool) -> Self {
        self.filterable = Some(filterable);
        self
    }
}

/// Sets a level, a category or both on events where one thing matches. The
/// first rule that matches wins, and an event that names its own level or
/// category keeps it.
///
/// ```
/// use statoss::Rule;
///
/// let rules = [
///     Rule::logger("payments").category("billing"),
///     Rule::tag("db", "pg").starts().level("slow-query"),
///     Rule::exception("Timeout").contains().level("error").category("auth"),
/// ];
/// # let _ = rules;
/// ```
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rule {
    subject: RuleSubject,
    tag_key: Option<String>,
    matcher: RuleMatch,
    value: String,
    level: Option<String>,
    category: Option<String>,
}

impl Rule {
    fn with(subject: RuleSubject, tag_key: Option<String>, value: impl Into<String>) -> Self {
        Rule {
            subject,
            tag_key,
            matcher: RuleMatch::Is,
            value: value.into(),
            level: None,
            category: None,
        }
    }

    /// A rule on the value of the tag `key`.
    pub fn tag(key: impl Into<String>, value: impl Into<String>) -> Self {
        Self::with(RuleSubject::Tag, Some(key.into()), value)
    }

    /// A rule on the event's logger.
    pub fn logger(value: impl Into<String>) -> Self {
        Self::with(RuleSubject::Logger, None, value)
    }

    /// A rule on the exception type.
    pub fn exception(value: impl Into<String>) -> Self {
        Self::with(RuleSubject::Exception, None, value)
    }

    /// A rule on the culprit.
    pub fn culprit(value: impl Into<String>) -> Self {
        Self::with(RuleSubject::Culprit, None, value)
    }

    /// A rule on the title.
    pub fn title(value: impl Into<String>) -> Self {
        Self::with(RuleSubject::Title, None, value)
    }

    /// A rule on the message.
    pub fn message(value: impl Into<String>) -> Self {
        Self::with(RuleSubject::Message, None, value)
    }

    /// Matches the whole value. This is the default.
    #[must_use]
    pub fn is(mut self) -> Self {
        self.matcher = RuleMatch::Is;
        self
    }

    /// Matches the start of the value.
    #[must_use]
    pub fn starts(mut self) -> Self {
        self.matcher = RuleMatch::Starts;
        self
    }

    /// Matches any part of the value.
    #[must_use]
    pub fn contains(mut self) -> Self {
        self.matcher = RuleMatch::Contains;
        self
    }

    /// The level the rule sets: one of the schema's, or one of Sentry's five.
    /// A generated level enum or a name both work.
    #[must_use]
    pub fn level(mut self, level: impl LevelId) -> Self {
        self.level = Some(level.name().to_owned());
        self
    }

    /// The category the rule sets.
    #[must_use]
    pub fn category(mut self, category: impl CategoryId) -> Self {
        self.category = Some(category.name().to_owned());
        self
    }
}

/// A schema that StatOSS would refuse, and where.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SchemaError {
    path: String,
    message: String,
}

impl SchemaError {
    fn new(path: impl Into<String>, message: impl Into<String>) -> Self {
        SchemaError {
            path: path.into(),
            message: message.into(),
        }
    }

    /// Where the problem is, such as `levels["slow-query"]`.
    pub fn path(&self) -> &str {
        &self.path
    }

    /// What is wrong.
    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for SchemaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.path, self.message)
    }
}

impl std::error::Error for SchemaError {}

/// An app's levels, categories, fields and rules, as the code declares them.
///
/// A kind the code says nothing of is left out of the JSON, and StatOSS leaves
/// that kind as it is. `Schema::new().levels([])` says there are none to keep.
/// Most apps declare theirs with [`schema!`](crate::schema!), which also makes
/// the enums that name them.
///
/// ```
/// use statoss::{Color, Like, LevelSettings, CategorySettings, FieldSettings, Schema};
///
/// let schema = Schema::new()
///     .level("payment-failed", LevelSettings::new(Like::Error).label("Payment failed"))
///     .level("slow-query", Like::Warning)
///     .category("billing", CategorySettings::new().color(Color::Plum))
///     .field("route", FieldSettings::new().filterable(true));
/// let json = schema.to_json().unwrap();
/// assert_eq!(json["levels"]["slow-query"]["like"], "warning");
/// ```
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Schema {
    pub(crate) levels: Option<Vec<(String, LevelSettings)>>,
    pub(crate) categories: Option<Vec<(String, CategorySettings)>>,
    pub(crate) fields: Option<Vec<(String, FieldSettings)>>,
    pub(crate) rules: Option<Vec<Rule>>,
}

impl Schema {
    /// A schema that says nothing yet.
    pub fn new() -> Self {
        Self::default()
    }

    /// Declares one level. A level named twice is refused by [`validate`](Self::validate).
    #[must_use]
    pub fn level(mut self, name: impl Into<String>, settings: impl Into<LevelSettings>) -> Self {
        self.levels
            .get_or_insert_with(Vec::new)
            .push((name.into(), settings.into()));
        self
    }

    /// Declares levels, and that the schema speaks of levels even when there are none.
    #[must_use]
    pub fn levels<N, S>(mut self, levels: impl IntoIterator<Item = (N, S)>) -> Self
    where
        N: Into<String>,
        S: Into<LevelSettings>,
    {
        let list = self.levels.get_or_insert_with(Vec::new);
        list.extend(levels.into_iter().map(|(n, s)| (n.into(), s.into())));
        self
    }

    /// Declares one category.
    #[must_use]
    pub fn category(mut self, name: impl Into<String>, settings: CategorySettings) -> Self {
        self.categories
            .get_or_insert_with(Vec::new)
            .push((name.into(), settings));
        self
    }

    /// Declares categories, and that the schema speaks of categories even when there are none.
    #[must_use]
    pub fn categories<N: Into<String>>(
        mut self,
        categories: impl IntoIterator<Item = (N, CategorySettings)>,
    ) -> Self {
        let list = self.categories.get_or_insert_with(Vec::new);
        list.extend(categories.into_iter().map(|(n, s)| (n.into(), s)));
        self
    }

    /// Declares one field.
    #[must_use]
    pub fn field(mut self, key: impl Into<String>, settings: FieldSettings) -> Self {
        self.fields
            .get_or_insert_with(Vec::new)
            .push((key.into(), settings));
        self
    }

    /// Declares fields, and that the schema speaks of fields even when there are none.
    #[must_use]
    pub fn fields<N: Into<String>>(
        mut self,
        fields: impl IntoIterator<Item = (N, FieldSettings)>,
    ) -> Self {
        let list = self.fields.get_or_insert_with(Vec::new);
        list.extend(fields.into_iter().map(|(n, s)| (n.into(), s)));
        self
    }

    /// Declares rules, and that the schema speaks of rules: rules the app has
    /// that are not listed are removed by `statoss schema --apply --prune`.
    #[must_use]
    pub fn rules(mut self, rules: impl IntoIterator<Item = Rule>) -> Self {
        self.rules.get_or_insert_with(Vec::new).extend(rules);
        self
    }

    /// The range and severity a declared level of your own has, if it does.
    pub(crate) fn level_info(&self, name: &str) -> Option<(Like, u8)> {
        let settings = &self.levels.as_ref()?.iter().find(|(n, _)| n == name)?.1;
        let like = settings.ranks_like()?;
        Some((like, severity_in_range(like, settings.severity)))
    }

    pub(crate) fn has_category(&self, name: &str) -> bool {
        self.categories
            .as_ref()
            .is_some_and(|c| c.iter().any(|(n, _)| n == name))
    }

    /// Checks everything as StatOSS does, and names the place of the first problem.
    pub fn validate(&self) -> Result<(), SchemaError> {
        validate_levels(self.levels.as_deref())?;
        validate_categories(self.categories.as_deref())?;
        validate_fields(self.fields.as_deref())?;
        self.validate_rules()
    }

    fn validate_rules(&self) -> Result<(), SchemaError> {
        let Some(rules) = &self.rules else {
            return Ok(());
        };
        if rules.len() > MAX_RULES {
            return Err(SchemaError::new(
                "rules",
                format!("holds at most {MAX_RULES} rules"),
            ));
        }
        for (i, rule) in rules.iter().enumerate() {
            let at = format!("rules[{i}]");
            text(&at, "value", Some(&rule.value), RULE_VALUE_MAX)?;
            if rule.subject == RuleSubject::Tag {
                match &rule.tag_key {
                    Some(key) if is_field_key(key) => {}
                    Some(key) => {
                        return Err(SchemaError::new(
                            &at,
                            format!("tag key {key:?} is not a field key"),
                        ))
                    }
                    None => return Err(SchemaError::new(&at, "a tag rule needs a tag key")),
                }
            }
            if rule.level.is_none() && rule.category.is_none() {
                return Err(SchemaError::new(
                    &at,
                    "a rule sets a level, a category or both",
                ));
            }
            if let Some(level) = &rule.level {
                if !is_level_name(level) {
                    return Err(SchemaError::new(
                        &at,
                        format!("level {level:?} is not a level name"),
                    ));
                }
                let declared = self
                    .levels
                    .as_ref()
                    .is_some_and(|l| l.iter().any(|(n, _)| n == level));
                if !is_builtin_level(level) && !declared {
                    return Err(SchemaError::new(
                        &at,
                        format!("{level:?} is not a level of the schema"),
                    ));
                }
            }
            if let Some(category) = &rule.category {
                if !is_category_name(category) {
                    return Err(SchemaError::new(
                        &at,
                        format!("category {category:?} is not a category name"),
                    ));
                }
                if !self.has_category(category) {
                    return Err(SchemaError::new(
                        &at,
                        format!("{category:?} is not a category of the schema"),
                    ));
                }
            }
        }
        Ok(())
    }

    /// The schema as StatOSS's desired state: the JSON that
    /// `POST /api/v1/apps/{app}/schema/plan` takes as `desired`, and that the
    /// CLI reads as the `schema` of its config. Keys are sorted; use
    /// [`to_json_string`](Self::to_json_string) to keep the order you declared.
    pub fn to_json(&self) -> Result<Value, SchemaError> {
        self.validate()?;
        Ok(serde_json::to_value(Desired(self)).expect("a schema is JSON"))
    }

    /// The same JSON, pretty printed, kinds and entries in the order declared.
    pub fn to_json_string(&self) -> Result<String, SchemaError> {
        self.validate()?;
        Ok(serde_json::to_string_pretty(&Desired(self)).expect("a schema is JSON"))
    }

    /// A file for the CLI: `statoss schema --apply` reads `statoss.config.json`
    /// holding `{ "app": "<slug or id>", "schema": ... }`.
    ///
    /// ```
    /// let schema = statoss::Schema::new().level("slow-query", statoss::Like::Warning);
    /// let config = schema.to_config_json(Some("web")).unwrap();
    /// assert!(config.contains("\"app\": \"web\""));
    /// ```
    pub fn to_config_json(&self, app: Option<&str>) -> Result<String, SchemaError> {
        self.validate()?;
        Ok(serde_json::to_string_pretty(&Config { app, schema: self }).expect("a config is JSON"))
    }
}

fn severity_in_range(like: Like, severity: Option<u8>) -> u8 {
    let (low, high) = like.range();
    match severity {
        Some(s) if (low..=high).contains(&s) => s,
        _ => low,
    }
}

fn text(path: &str, what: &str, value: Option<&str>, max: usize) -> Result<(), SchemaError> {
    let Some(value) = value else {
        return Ok(());
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(SchemaError::new(
            path,
            format!("{what} is empty; leave it out instead"),
        ));
    }
    if trimmed.chars().count() > max {
        return Err(SchemaError::new(
            path,
            format!("{what} is at most {max} characters"),
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(SchemaError::new(
            path,
            format!("{what} has a control character"),
        ));
    }
    Ok(())
}

fn too_many(kind: &str, max: usize) -> SchemaError {
    SchemaError::new(kind, format!("holds at most {max} {kind}"))
}

fn validate_levels(levels: Option<&[(String, LevelSettings)]>) -> Result<(), SchemaError> {
    let Some(levels) = levels else {
        return Ok(());
    };
    if levels.len() > MAX_LEVELS {
        return Err(too_many("levels", MAX_LEVELS));
    }
    for (i, (name, s)) in levels.iter().enumerate() {
        let at = format!("levels[{name:?}]");
        if !is_level_name(name) {
            return Err(SchemaError::new(
                &at,
                format!(
                    "not a level name; use 1 to {LEVEL_NAME_MAX} lowercase letters, digits, dots, dashes or underscores"
                ),
            ));
        }
        if levels[..i].iter().any(|(n, _)| n == name) {
            return Err(SchemaError::new(&at, "is named twice"));
        }
        if name == "critical" {
            return Err(SchemaError::new(
                &at,
                "critical is sent as a Sentry level and read as fatal",
            ));
        }
        if let Some(severity) = s.severity {
            if !(1..=24).contains(&severity) {
                return Err(SchemaError::new(
                    &at,
                    "severity must be a whole number from 1 to 24",
                ));
            }
            if let Some(like) = s.like {
                let (low, high) = like.range();
                if !(low..=high).contains(&severity) {
                    return Err(SchemaError::new(
                        &at,
                        format!("severity {severity} is not in the {like} range; {like} runs {low} to {high}"),
                    ));
                }
            }
        }
        text(&at, "label", s.label.as_deref(), LABEL_MAX)?;
        if is_builtin_level(name) {
            let own = Like::ALL
                .iter()
                .find(|l| l.as_str() == name.as_str())
                .copied();
            if s.like.is_some() && s.like != own {
                return Err(SchemaError::new(
                    &at,
                    format!("the built-in level {name} ranks as {name}"),
                ));
            }
            if let (Some(own), Some(severity)) = (own, s.severity) {
                if severity != own.range().0 {
                    return Err(SchemaError::new(
                        &at,
                        format!("the built-in level {name} keeps severity {}", own.range().0),
                    ));
                }
            }
        } else if s.ranks_like().is_none() {
            return Err(SchemaError::new(
                &at,
                "give `like`, the range it ranks like (fatal, error, warning, info, debug, trace)",
            ));
        }
    }
    Ok(())
}

fn validate_categories(
    categories: Option<&[(String, CategorySettings)]>,
) -> Result<(), SchemaError> {
    let Some(categories) = categories else {
        return Ok(());
    };
    if categories.len() > MAX_CATEGORIES {
        return Err(too_many("categories", MAX_CATEGORIES));
    }
    for (i, (name, s)) in categories.iter().enumerate() {
        let at = format!("categories[{name:?}]");
        if !is_category_name(name) {
            return Err(SchemaError::new(
                &at,
                format!(
                    "not a category name; use 1 to {CATEGORY_NAME_MAX} lowercase letters, digits, dots, dashes or underscores"
                ),
            ));
        }
        if categories[..i].iter().any(|(n, _)| n == name) {
            return Err(SchemaError::new(&at, "is named twice"));
        }
        text(&at, "label", s.label.as_deref(), LABEL_MAX)?;
        text(&at, "owner", s.owner.as_deref(), OWNER_MAX)?;
    }
    Ok(())
}

fn validate_fields(fields: Option<&[(String, FieldSettings)]>) -> Result<(), SchemaError> {
    let Some(fields) = fields else {
        return Ok(());
    };
    if fields.len() > MAX_FIELDS {
        return Err(too_many("fields", MAX_FIELDS));
    }
    for (i, (key, s)) in fields.iter().enumerate() {
        let at = format!("fields[{key:?}]");
        if !is_field_key(key) {
            return Err(SchemaError::new(
                &at,
                format!(
                    "not a field key; use 1 to {FIELD_KEY_MAX} characters with no spaces around them or control characters, not starting statoss."
                ),
            ));
        }
        if fields[..i].iter().any(|(n, _)| n == key) {
            return Err(SchemaError::new(&at, "is named twice"));
        }
        text(&at, "label", s.label.as_deref(), LABEL_MAX)?;
        text(&at, "unit", s.unit.as_deref(), UNIT_MAX)?;
    }
    Ok(())
}

// JSON, in the shape of the server's desired state and in declaration order.

struct Desired<'a>(&'a Schema);

/// Writes `key: value` unless the value is absent.
fn given<M: SerializeMap, V: Serialize>(
    map: &mut M,
    key: &str,
    value: Option<V>,
) -> Result<(), M::Error> {
    match value {
        Some(v) => map.serialize_entry(key, &v),
        None => Ok(()),
    }
}

struct Entries<'a, T>(&'a [(String, T)], fn(&T) -> Setting<'_>);

struct Setting<'a>(Vec<(&'static str, SettingValue<'a>)>);

enum SettingValue<'a> {
    Text(&'a str),
    Number(u8),
    Flag(bool),
}

impl Serialize for SettingValue<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            SettingValue::Text(t) => s.serialize_str(t),
            SettingValue::Number(n) => s.serialize_u8(*n),
            SettingValue::Flag(b) => s.serialize_bool(*b),
        }
    }
}

impl Serialize for Setting<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(Some(self.0.len()))?;
        for (k, v) in &self.0 {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }
}

impl<T> Serialize for Entries<'_, T> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(Some(self.0.len()))?;
        for (name, settings) in self.0 {
            map.serialize_entry(name, &(self.1)(settings))?;
        }
        map.end()
    }
}

fn level_setting(s: &LevelSettings) -> Setting<'_> {
    let mut out = Vec::new();
    if let Some(like) = s.like {
        out.push(("like", SettingValue::Text(like.as_str())));
    }
    if let Some(label) = &s.label {
        out.push(("label", SettingValue::Text(label)));
    }
    if let Some(color) = s.color {
        out.push(("color", SettingValue::Text(color.as_str())));
    }
    if let Some(severity) = s.severity {
        out.push(("severity", SettingValue::Number(severity)));
    }
    Setting(out)
}

fn category_setting(s: &CategorySettings) -> Setting<'_> {
    let mut out = Vec::new();
    if let Some(label) = &s.label {
        out.push(("label", SettingValue::Text(label)));
    }
    if let Some(color) = s.color {
        out.push(("color", SettingValue::Text(color.as_str())));
    }
    if let Some(hidden) = s.hidden {
        out.push(("hidden", SettingValue::Flag(hidden)));
    }
    if let Some(owner) = &s.owner {
        out.push(("owner", SettingValue::Text(owner)));
    }
    Setting(out)
}

fn field_setting(s: &FieldSettings) -> Setting<'_> {
    let mut out = Vec::new();
    if let Some(label) = &s.label {
        out.push(("label", SettingValue::Text(label)));
    }
    if let Some(t) = s.field_type {
        out.push(("type", SettingValue::Text(t.as_str())));
    }
    if let Some(unit) = &s.unit {
        out.push(("unit", SettingValue::Text(unit)));
    }
    if let Some(filterable) = s.filterable {
        out.push(("filterable", SettingValue::Flag(filterable)));
    }
    Setting(out)
}

impl Serialize for Rule {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(None)?;
        map.serialize_entry("subject", self.subject.as_str())?;
        if self.subject == RuleSubject::Tag {
            given(&mut map, "tagKey", self.tag_key.as_deref())?;
        }
        map.serialize_entry("match", self.matcher.as_str())?;
        map.serialize_entry("value", &self.value)?;
        given(&mut map, "level", self.level.as_deref())?;
        given(&mut map, "category", self.category.as_deref())?;
        map.end()
    }
}

impl Serialize for Desired<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let schema = self.0;
        let mut map = s.serialize_map(None)?;
        if let Some(levels) = &schema.levels {
            map.serialize_entry("levels", &Entries(levels, level_setting))?;
        }
        if let Some(categories) = &schema.categories {
            map.serialize_entry("categories", &Entries(categories, category_setting))?;
        }
        if let Some(fields) = &schema.fields {
            map.serialize_entry("fields", &Entries(fields, field_setting))?;
        }
        if let Some(rules) = &schema.rules {
            map.serialize_entry("rules", rules)?;
        }
        map.end()
    }
}

struct Config<'a> {
    app: Option<&'a str>,
    schema: &'a Schema,
}

impl Serialize for Config<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(None)?;
        given(&mut map, "app", self.app)?;
        map.serialize_entry("schema", &Desired(self.schema))?;
        map.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The schema every SDK's fixtures hold: every setting once.
    pub(crate) fn sample() -> Schema {
        Schema::new()
            .level(
                "payment-failed",
                LevelSettings::new(Like::Error)
                    .label("Payment failed")
                    .color(Color::Crimson),
            )
            .level("slow-query", Like::Warning)
            .level("audit.read", LevelSettings::new(Like::Trace).severity(3))
            .level("page_me", LevelSettings::default().severity(22))
            .level(
                "error",
                LevelSettings::default().label("Error").color(Color::Red),
            )
            .level("info", Like::Info)
            .category(
                "billing",
                CategorySettings::new()
                    .label("Billing")
                    .color(Color::Plum)
                    .owner("ana@example.com"),
            )
            .category("auth", CategorySettings::new())
            .category("legacy", CategorySettings::new().hidden(true))
            .field(
                "route",
                FieldSettings::new().label("Route").filterable(true),
            )
            .field(
                "duration_ms",
                FieldSettings::new().number().unit("ms").label("Duration"),
            )
            .field(
                "Customer Tier",
                FieldSettings::new()
                    .field_type(FieldType::Text)
                    .filterable(false),
            )
            .rules([
                Rule::logger("payments").category("billing"),
                Rule::tag("db", "pg").starts().level("slow-query"),
                Rule::exception("Timeout")
                    .contains()
                    .level("error")
                    .category("auth"),
            ])
    }

    #[test]
    fn writes_the_desired_state_in_the_servers_shape() {
        let json = sample().to_json().unwrap();
        assert_eq!(
            json["levels"]["payment-failed"],
            json!({"like": "error", "label": "Payment failed", "color": "crimson"})
        );
        assert_eq!(json["levels"]["slow-query"], json!({"like": "warning"}));
        assert_eq!(
            json["levels"]["audit.read"],
            json!({"like": "trace", "severity": 3})
        );
        assert_eq!(json["levels"]["page_me"], json!({"severity": 22}));
        assert_eq!(json["categories"]["auth"], json!({}));
        assert_eq!(json["categories"]["legacy"], json!({"hidden": true}));
        assert_eq!(
            json["fields"]["duration_ms"],
            json!({"label": "Duration", "type": "number", "unit": "ms"})
        );
        assert_eq!(
            json["rules"][1],
            json!({"subject": "tag", "tagKey": "db", "match": "starts", "value": "pg", "level": "slow-query"})
        );
        assert_eq!(
            json["rules"][0],
            json!({"subject": "logger", "match": "is", "value": "payments", "category": "billing"})
        );
    }

    #[test]
    fn keeps_the_order_it_was_declared_in() {
        let text = sample().to_json_string().unwrap();
        let first = text.find("payment-failed").unwrap();
        let second = text.find("slow-query").unwrap();
        let third = text.find("audit.read").unwrap();
        assert!(first < second && second < third);
        assert!(text.find("\"levels\"").unwrap() < text.find("\"categories\"").unwrap());
    }

    #[test]
    fn leaves_out_the_kinds_the_code_says_nothing_of() {
        let json = Schema::new().level("a", Like::Info).to_json().unwrap();
        assert!(json.get("levels").is_some());
        assert!(json.get("categories").is_none());
        assert!(json.get("rules").is_none());
        let empty = Schema::new().rules([]).to_json().unwrap();
        assert_eq!(empty, json!({"rules": []}));
    }

    #[test]
    fn writes_the_cli_config() {
        let config = Schema::new()
            .level("a", Like::Info)
            .to_config_json(Some("web"))
            .unwrap();
        let value: Value = serde_json::from_str(&config).unwrap();
        assert_eq!(value["app"], "web");
        assert_eq!(value["schema"]["levels"]["a"]["like"], "info");
        let without = Schema::new().to_config_json(None).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&without).unwrap(),
            json!({"schema": {}})
        );
    }

    fn refused(schema: Schema) -> String {
        schema.validate().unwrap_err().to_string()
    }

    #[test]
    fn refuses_what_the_server_would() {
        assert!(refused(Schema::new().level("Bad Name", Like::Info)).contains("not a level name"));
        assert!(
            refused(Schema::new().level("a", Like::Info).level("a", Like::Info))
                .contains("named twice")
        );
        assert!(refused(Schema::new().level("critical", Like::Fatal)).contains("critical"));
        assert!(refused(Schema::new().level("x", LevelSettings::default())).contains("give `like`"));
        assert!(
            refused(Schema::new().level("x", LevelSettings::new(Like::Warning).severity(3)))
                .contains("not in the warning range")
        );
        assert!(
            refused(Schema::new().level("x", LevelSettings::default().severity(25)))
                .contains("1 to 24")
        );
        assert!(refused(Schema::new().level("error", Like::Warning))
            .contains("built-in level error ranks as error"));
        assert!(
            refused(Schema::new().level("fatal", LevelSettings::default().severity(22)))
                .contains("keeps severity 21")
        );
        assert!(
            refused(Schema::new().level("x", LevelSettings::new(Like::Info).label("  ")))
                .contains("is empty")
        );
        assert!(refused(
            Schema::new().level("x", LevelSettings::new(Like::Info).label("l".repeat(61)))
        )
        .contains("at most 60"));
        assert!(
            refused(Schema::new().category("Billing", CategorySettings::new()))
                .contains("not a category name")
        );
        assert!(
            refused(Schema::new().field("statoss.level", FieldSettings::new()))
                .contains("not a field key")
        );
        assert!(
            refused(Schema::new().field("f", FieldSettings::new().unit("u".repeat(17))))
                .contains("at most 16")
        );
    }

    #[test]
    fn refuses_rules_that_name_what_the_schema_lacks() {
        let base = Schema::new()
            .level("slow", Like::Warning)
            .category("billing", CategorySettings::new());
        assert!(base
            .clone()
            .rules([Rule::logger("p").category("billing")])
            .validate()
            .is_ok());
        assert!(base
            .clone()
            .rules([Rule::logger("p").level("error")])
            .validate()
            .is_ok());
        assert!(
            refused(base.clone().rules([Rule::logger("p").level("fast")]))
                .contains("not a level of the schema")
        );
        assert!(
            refused(base.clone().rules([Rule::logger("p").category("auth")]))
                .contains("not a category of the schema")
        );
        assert!(refused(base.clone().rules([Rule::logger("p")])).contains("sets a level"));
        assert!(
            refused(base.rules([Rule::tag("statoss.x", "v").level("slow")]))
                .contains("not a field key")
        );
    }

    #[test]
    fn refuses_more_than_the_server_keeps() {
        let many = (0..51).map(|i| (format!("l{i}"), Like::Info));
        assert!(refused(Schema::new().levels(many)).contains("at most 50"));
        let rules = (0..51).map(|_| Rule::logger("p").level("error"));
        assert!(refused(Schema::new().rules(rules)).contains("at most 50"));
    }

    #[test]
    fn reads_a_levels_range_and_severity() {
        let schema = sample();
        assert_eq!(schema.level_info("payment-failed"), Some((Like::Error, 17)));
        assert_eq!(schema.level_info("audit.read"), Some((Like::Trace, 3)));
        assert_eq!(schema.level_info("page_me"), Some((Like::Fatal, 22)));
        assert_eq!(schema.level_info("missing"), None);
        // Severity outside its range is not believed.
        let odd = Schema::new().level("x", LevelSettings::new(Like::Info).severity(20));
        assert_eq!(odd.level_info("x"), Some((Like::Info, 9)));
    }

    #[test]
    fn maps_ranges_to_sentry_levels() {
        assert_eq!(Like::Trace.sentry_level(), sentry::Level::Debug);
        assert_eq!(Like::Warning.sentry_level(), sentry::Level::Warning);
        for like in Like::ALL {
            let (low, high) = like.range();
            assert_eq!(Like::of_severity(low), like);
            assert_eq!(Like::of_severity(high), like);
        }
    }
}
