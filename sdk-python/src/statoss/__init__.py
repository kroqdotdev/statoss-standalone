"""Error tracking and logs for StatOSS: sentry-sdk with the app's own levels, categories, fields."""

from sentry_sdk import add_breadcrumb, flush, set_context, set_tag, set_user

from ._client import (
    Client,
    FieldValue,
    capture_exception,
    capture_message,
    init,
    set_category,
)
from ._client import default_logger as logger
from ._logs import Logger, LogLevel
from ._schema import (
    CATEGORY_TAG,
    LEVEL_TAG,
    Category,
    Field,
    FieldType,
    Level,
    Like,
    Rule,
    RuleMatch,
    RuleSubject,
    Schema,
    SchemaColor,
    SchemaError,
    SentryLevel,
    define_schema,
)

__version__ = "0.3.0"

__all__ = [
    "CATEGORY_TAG",
    "LEVEL_TAG",
    "Category",
    "Client",
    "Field",
    "FieldType",
    "FieldValue",
    "Level",
    "Like",
    "LogLevel",
    "Logger",
    "Rule",
    "RuleMatch",
    "RuleSubject",
    "Schema",
    "SchemaColor",
    "SchemaError",
    "SentryLevel",
    "add_breadcrumb",
    "capture_exception",
    "capture_message",
    "define_schema",
    "flush",
    "init",
    "logger",
    "set_category",
    "set_context",
    "set_tag",
    "set_user",
]
