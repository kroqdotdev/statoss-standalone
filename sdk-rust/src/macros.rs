/// Declares an app's levels, categories and fields once, as enums.
///
/// The macro makes a module with an enum for each kind (`Level`, `Category`,
/// `Field`), a marker type `Schema` that implements [`SchemaDef`](crate::SchemaDef),
/// a function `schema()` that gives the declaration as a [`Schema`](crate::Schema)
/// to send to StatOSS as JSON, and `handle()`, `capture_error`,
/// `capture_message`, `logger` and `set_category` that take only these enums.
/// A level or category that is not declared does not compile.
///
/// Each section is optional and they come in this order: `levels`,
/// `categories`, `fields`, `rules`. A section that is left out is one the
/// code says nothing of, and StatOSS leaves it as the dashboard has it; an empty
/// one (`levels {}`) says there are none.
///
/// ```
/// statoss::schema! {
///     /// The shop's levels, categories and fields.
///     pub mod shop {
///         levels {
///             PaymentFailed = "payment-failed"
///                 => LevelSettings::new(Like::Error).label("Payment failed").color(Color::Crimson),
///             SlowQuery = "slow-query" => Like::Warning,
///         }
///         categories {
///             Billing = "billing" => CategorySettings::new().label("Billing").color(Color::Plum),
///             Auth = "auth",
///         }
///         fields {
///             Route = "route" => FieldSettings::new().label("Route").filterable(true),
///             DurationMs = "duration_ms" => FieldSettings::new().number().unit("ms"),
///         }
///         rules {
///             Rule::logger("payments").category(Category::Billing),
///             Rule::tag("db", "pg").starts().level(Level::SlowQuery),
///         }
///     }
/// }
///
/// assert_eq!(shop::Level::PaymentFailed.name(), "payment-failed");
/// let json = shop::schema().to_json().unwrap();
/// assert_eq!(json["levels"]["slow-query"]["like"], "warning");
/// assert_eq!(json["rules"][0]["category"], "billing");
/// ```
///
/// After each `Variant = "name"`, `=> settings` says how it reads: a
/// [`LevelSettings`](crate::LevelSettings) (or a [`Like`](crate::Like) alone)
/// for a level, a [`CategorySettings`](crate::CategorySettings), a
/// [`FieldSettings`](crate::FieldSettings). Names are checked as the code
/// compiles: a level is 1 to 32 characters and a category 1 to 64 of
/// lowercase letters, digits, dots, dashes and underscores. The rest
/// (labels, severities, rules that name what the schema lacks) is checked by
/// [`Schema::validate`](crate::Schema::validate), which a test can call:
/// `shop::schema().validate().unwrap()`.
///
/// Inside the module, the settings types are in scope without an import:
/// `LevelSettings`, `CategorySettings`, `FieldSettings`, `FieldType`, `Like`,
/// `Color` and `Rule`, and so are the module's own `Level`, `Category` and
/// `Field`. A rule is any expression for a [`Rule`](crate::Rule), so it names a
/// level or category by variant.
#[macro_export]
macro_rules! schema {
    (
        $(#[$meta:meta])*
        $vis:vis mod $module:ident {
            $( levels { $($levels:tt)* } )?
            $( categories { $($categories:tt)* } )?
            $( fields { $($fields:tt)* } )?
            $( rules { $($rule:expr),* $(,)? } )?
        }
    ) => {
        $(#[$meta])*
        $vis mod $module {
            #![allow(unused_imports, dead_code)]
            use $crate::{CategorySettings, Color, FieldSettings, FieldType, LevelSettings, Like, Rule};

            $crate::__schema_kind! {
                Level, LevelSettings, "level", $crate::is_level_name;
                $( $($levels)* )?
            }
            $crate::__schema_kind! {
                Category, CategorySettings, "category", $crate::is_category_name;
                $( $($categories)* )?
            }
            $crate::__schema_kind! {
                Field, FieldSettings, "field", $crate::__any_name;
                $( $($fields)* )?
            }

            impl $crate::LevelId for Level {
                fn name(&self) -> &str {
                    Level::name(self)
                }
                fn like(&self) -> ::std::option::Option<$crate::Like> {
                    self.settings().ranks_like()
                }
                fn severity(&self) -> ::std::option::Option<u8> {
                    self.settings().severity_number()
                }
            }
            impl $crate::CategoryId for Category {
                fn name(&self) -> &str {
                    Category::name(self)
                }
            }
            impl $crate::FieldId for Field {
                fn name(&self) -> &str {
                    Field::name(self)
                }
            }

            /// Marks this schema: `Handle<Schema>` takes only its enums.
            #[derive(Clone, Copy, Debug, Default)]
            pub struct Schema;

            impl $crate::SchemaDef for Schema {
                type Level = Level;
                type Category = Category;
                type Field = Field;

                fn schema() -> $crate::Schema {
                    schema()
                }
            }

            /// The declaration as data: `.to_json_string()` is what `statoss schema` reads.
            pub fn schema() -> $crate::Schema {
                let levels_declared = false $( || $crate::__yes!($($levels)*) )?;
                let categories_declared = false $( || $crate::__yes!($($categories)*) )?;
                let fields_declared = false $( || $crate::__yes!($($fields)*) )?;
                let rules_declared = false $( || $crate::__yes!($($rule),*) )?;
                let mut schema = $crate::Schema::new();
                if levels_declared {
                    schema = schema.levels(Level::ALL.iter().map(|v| (v.name(), v.settings())));
                }
                if categories_declared {
                    schema = schema.categories(Category::ALL.iter().map(|v| (v.name(), v.settings())));
                }
                if fields_declared {
                    schema = schema.fields(Field::ALL.iter().map(|v| (v.name(), v.settings())));
                }
                if rules_declared {
                    let rules: ::std::vec::Vec<Rule> = ::std::vec![ $( $($rule),* )? ];
                    schema = schema.rules(rules);
                }
                schema
            }

            /// The handle whose captures and logger take only this schema's names.
            pub const fn handle() -> $crate::Handle<Schema> {
                $crate::Handle::new()
            }

            /// An error, with the chain of what caused it, to give this schema's level, category and fields.
            pub fn capture_error<E: ::std::error::Error + ?Sized>(error: &E) -> $crate::Capture<Schema> {
                handle().capture_error(error)
            }

            /// A message, to give this schema's level, category and fields.
            pub fn capture_message(message: impl ::std::convert::Into<::std::string::String>) -> $crate::Capture<Schema> {
                handle().capture_message(message)
            }

            /// The logger for this schema's levels.
            pub const fn logger() -> $crate::Logger<Schema> {
                $crate::Logger::new()
            }

            /// Gives every later event in the current scope a category.
            pub fn set_category(category: Category) {
                handle().set_category(category);
            }
        }
    };
}

/// One kind of a schema: its enum, and what the enum knows.
#[doc(hidden)]
#[macro_export]
macro_rules! __schema_kind {
    (
        $enum:ident, $settings:ident, $what:literal, $check:path;
        $( $(#[$m:meta])* $variant:ident = $name:literal $(=> $s:expr)? ),* $(,)?
    ) => {
        #[doc = concat!("The schema's ", $what, "s, by name.")]
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum $enum {
            $( $(#[$m])* $variant ),*
        }

        impl $enum {
            /// All of them, in the order declared.
            pub const ALL: &'static [$enum] = &[ $( $enum::$variant ),* ];

            /// The name StatOSS knows it by.
            pub const fn name(&self) -> &'static str {
                match *self {
                    $( $enum::$variant => $name ),*
                }
            }

            /// How the schema declares it.
            pub fn settings(&self) -> $crate::$settings {
                match *self {
                    $( $enum::$variant => $crate::__settings!($crate::$settings $(, $s)?) ),*
                }
            }
        }

        impl ::std::fmt::Display for $enum {
            fn fmt(&self, f: &mut ::std::fmt::Formatter<'_>) -> ::std::fmt::Result {
                f.write_str($enum::name(self))
            }
        }

        impl ::std::convert::AsRef<str> for $enum {
            fn as_ref(&self) -> &str {
                $enum::name(self)
            }
        }

        $(
            const _: () = ::std::assert!(
                $check($name),
                concat!("not a valid ", $what, " name: ", $name)
            );
        )*
    };
}

/// The settings a variant is given, or none.
#[doc(hidden)]
#[macro_export]
macro_rules! __settings {
    ($ty:path) => {
        <$ty as ::std::default::Default>::default()
    };
    ($ty:path, $value:expr) => {
        ::std::convert::Into::<$ty>::into($value)
    };
}

/// True, whatever it is given: a section that is present in the call.
#[doc(hidden)]
#[macro_export]
macro_rules! __yes {
    ($($tokens:tt)*) => {
        true
    };
}

#[cfg(test)]
mod tests {
    use crate::{CategoryId, FieldId, LevelId, Like, SchemaDef};

    crate::schema! {
        mod shop {
            levels {
                PaymentFailed = "payment-failed"
                    => LevelSettings::new(Like::Error).label("Payment failed").color(Color::Crimson),
                SlowQuery = "slow-query" => Like::Warning,
                AuditRead = "audit.read" => LevelSettings::new(Like::Trace).severity(3),
                PageMe = "page_me" => LevelSettings::default().severity(22),
                Error = "error" => LevelSettings::default().label("Error").color(Color::Red),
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

    crate::schema! {
        mod only_levels {
            levels { Slow = "slow" => Like::Warning }
        }
    }

    crate::schema! {
        mod nothing {}
    }

    crate::schema! {
        mod cleared {
            levels {}
            rules {}
        }
    }

    #[test]
    fn the_enums_know_their_names_and_settings() {
        assert_eq!(shop::Level::PaymentFailed.name(), "payment-failed");
        assert_eq!(shop::Level::PaymentFailed.to_string(), "payment-failed");
        assert_eq!(shop::Level::ALL.len(), 5);
        assert_eq!(shop::Category::Billing.name(), "billing");
        assert_eq!(shop::Field::DurationMs.name(), "duration_ms");
        assert_eq!(LevelId::like(&shop::Level::SlowQuery), Some(Like::Warning));
        assert_eq!(LevelId::like(&shop::Level::PageMe), Some(Like::Fatal));
        assert_eq!(LevelId::severity(&shop::Level::AuditRead), Some(3));
        assert_eq!(LevelId::like(&shop::Level::Error), None);
        assert_eq!(CategoryId::name(&shop::Category::Auth), "auth");
        assert_eq!(FieldId::name(&shop::Field::Route), "route");
    }

    #[test]
    fn the_declaration_is_a_schema_that_validates() {
        let schema = shop::Schema::schema();
        schema.validate().unwrap();
        let json = schema.to_json().unwrap();
        assert_eq!(json["levels"]["payment-failed"]["color"], "crimson");
        assert_eq!(json["levels"]["page_me"]["severity"], 22);
        assert_eq!(json["categories"]["auth"], serde_json::json!({}));
        assert_eq!(json["fields"]["duration_ms"]["unit"], "ms");
        assert_eq!(json["rules"][1]["tagKey"], "db");
        assert_eq!(json["rules"][1]["level"], "slow-query");
    }

    #[test]
    fn a_section_left_out_is_left_out_of_the_json() {
        let json = only_levels::schema().to_json().unwrap();
        assert!(json.get("levels").is_some());
        assert!(json.get("categories").is_none());
        assert!(json.get("fields").is_none());
        assert!(json.get("rules").is_none());
        assert_eq!(nothing::schema().to_json().unwrap(), serde_json::json!({}));
        assert_eq!(
            cleared::schema().to_json().unwrap(),
            serde_json::json!({"levels": {}, "rules": []})
        );
    }

    #[test]
    fn a_module_with_no_variants_still_has_its_enums() {
        assert!(nothing::Level::ALL.is_empty());
        assert!(nothing::Category::ALL.is_empty());
        assert!(nothing::Field::ALL.is_empty());
    }

    #[test]
    fn the_modules_functions_take_only_its_names() {
        let sent = sentry::test::with_captured_events(|| {
            shop::capture_message("x")
                .level(shop::Level::SlowQuery)
                .category(shop::Category::Billing)
                .field(shop::Field::Route, "/pay")
                .send();
        });
        assert_eq!(sent[0].level, sentry::Level::Warning);
        assert_eq!(sent[0].tags["statoss.level"], "slow-query");
        assert_eq!(sent[0].tags["statoss.category"], "billing");
        assert_eq!(sent[0].tags["route"], "/pay");
    }
}
