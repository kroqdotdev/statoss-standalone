//! The names of levels, categories and fields, typed.
//!
//! [`schema!`](crate::schema!) makes an enum for each kind and implements
//! these traits for it, so a capture takes `Level::PaymentFailed` and a
//! misspelt level does not compile. Plain strings implement them too, for
//! code that has no schema or builds its names at run time.

use std::borrow::Cow;
use std::fmt;

use crate::schema::{Like, Schema};

/// A level of the app's own, or one of Sentry's five.
pub trait LevelId {
    /// The level's name: 1 to 32 lowercase letters, digits, dots, dashes or underscores.
    fn name(&self) -> &str;

    /// The range the level ranks like, when the type knows it. A name alone
    /// is looked up in the schema `init` was given.
    fn like(&self) -> Option<Like> {
        None
    }

    /// The severity the level was declared with, when the type knows it.
    fn severity(&self) -> Option<u8> {
        None
    }
}

/// A category of the app's own.
pub trait CategoryId {
    /// The category's name: 1 to 64 lowercase letters, digits, dots, dashes or underscores.
    fn name(&self) -> &str;
}

/// A field: a tag key that is not `statoss.` something.
pub trait FieldId {
    /// The tag key.
    fn name(&self) -> &str;
}

macro_rules! string_ids {
    ($($ty:ty),* $(,)?) => {$(
        impl LevelId for $ty {
            fn name(&self) -> &str {
                self
            }
        }
        impl CategoryId for $ty {
            fn name(&self) -> &str {
                self
            }
        }
        impl FieldId for $ty {
            fn name(&self) -> &str {
                self
            }
        }
    )*};
}

string_ids!(str, &str, String, &String, Cow<'_, str>);

/// A name that is only known at run time: what the untyped functions take.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Name(String);

impl Name {
    /// The name as text.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for Name {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<&str> for Name {
    fn from(s: &str) -> Self {
        Name(s.to_owned())
    }
}

impl From<String> for Name {
    fn from(s: String) -> Self {
        Name(s)
    }
}

impl From<&String> for Name {
    fn from(s: &String) -> Self {
        Name(s.clone())
    }
}

impl From<Cow<'_, str>> for Name {
    fn from(s: Cow<'_, str>) -> Self {
        Name(s.into_owned())
    }
}

impl LevelId for Name {
    fn name(&self) -> &str {
        &self.0
    }
}

impl CategoryId for Name {
    fn name(&self) -> &str {
        &self.0
    }
}

impl FieldId for Name {
    fn name(&self) -> &str {
        &self.0
    }
}

/// A schema whose names are enums, made by [`schema!`](crate::schema!).
///
/// [`Handle<S>`](crate::Handle) takes the schema's types, so a capture or a
/// log line names only what the schema declares.
pub trait SchemaDef {
    /// The schema's levels.
    type Level: LevelId;
    /// The schema's categories.
    type Category: CategoryId;
    /// The schema's fields.
    type Field: FieldId;

    /// The schema as data, to give to [`Options::schema`](crate::Options::schema)
    /// or to write as JSON.
    fn schema() -> Schema;
}

/// The schema of code that has none: any name goes, and is checked at run time.
#[derive(Clone, Copy, Debug, Default)]
pub struct Untyped;

impl SchemaDef for Untyped {
    type Level = Name;
    type Category = Name;
    type Field = Name;

    fn schema() -> Schema {
        Schema::new()
    }
}
