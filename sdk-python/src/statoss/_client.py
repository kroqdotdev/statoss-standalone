"""init and the capture functions: sentry-sdk's, with StatOSS levels and categories.

On the wire an event carries the nearest Sentry level, its own level as the
tag statoss.level and its category as statoss.category, as @statoss/sdk
sends them (sdk/src/levels.ts), so any Sentry-compatible tool reads it.
"""

from __future__ import annotations

import logging
from typing import (
    Any,
    Callable,
    Dict,
    Generic,
    Mapping,
    Optional,
    Tuple,
    Union,
    overload,
)

import sentry_sdk

from ._logs import Logger
from ._schema import (
    BUILTIN_LEVELS,
    CATEGORY_TAG,
    LEVEL_TAG,
    SENTRY_LEVELS,
    C,
    L,
    Schema,
    SentryLevel,
    is_category_name,
    is_level_name,
)

logger = logging.getLogger("statoss")

FieldValue = Union[str, int, float, bool, None]
"""A field's value; it travels as a tag, so as text."""

Error = Union[BaseException, Tuple[Any, Any, Any], None]


def _debug() -> bool:
    try:
        return bool(sentry_sdk.get_client().options.get("debug"))
    except Exception:
        return False


def _warn(message: str, *args: object) -> None:
    if _debug():
        logger.warning(message, *args)


def _tag_text(value: object) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return value if isinstance(value, str) else str(value)


class Client(Generic[L, C]):
    """The capture functions, typed by a schema's level and category names.

    `init` hands one back. With a schema made as
    `Schema[Literal["payment-failed"], Literal["billing"]]`, a type checker
    refuses `level="payment-faild"`.
    """

    def __init__(self, schema: Optional[Schema[L, C]] = None) -> None:
        self.schema = schema
        #: Log lines at the schema's levels; sent when init has enable_logs=True.
        self.logger: Logger[L] = Logger(lambda: self)

    def _level(self, level: Optional[str]) -> Tuple[Optional[str], Dict[str, str]]:
        """The Sentry level to send, and the tag naming the app's own level."""
        if level is None:
            return None, {}
        if not is_level_name(level) and level not in SENTRY_LEVELS:
            _warn(
                "Ignored level %r: use a Sentry level or 1 to 32 lowercase letters, "
                "digits, dots, dashes or underscores.",
                level,
            )
            return None, {}
        if level in BUILTIN_LEVELS:
            return level, {}
        schema = self.schema
        sent_as = schema.sentry_level(level) if schema is not None else None
        if sent_as is not None:
            return sent_as, {LEVEL_TAG: level}
        if level in SENTRY_LEVELS:
            return level, {}
        if schema is not None:
            _warn("Level %r is not in the schema, so it is sent as error.", level)
        return "error", {LEVEL_TAG: level}

    def _tags(
        self,
        level: Optional[str],
        category: Optional[str],
        fields: Optional[Mapping[str, FieldValue]],
    ) -> Tuple[Optional[str], Dict[str, str]]:
        tags: Dict[str, str] = {}
        for key, value in (fields or {}).items():
            if not isinstance(key, str) or key == "" or key.startswith("statoss."):
                _warn("Ignored field %r: a field is a tag key not starting statoss.", key)
            elif value is not None:
                tags[key] = _tag_text(value)
        sentry_level, level_tags = self._level(level)
        tags.update(level_tags)
        name = self._category(category)
        if name is not None:
            tags[CATEGORY_TAG] = name
        return sentry_level, tags

    def _category(self, category: Optional[str]) -> Optional[str]:
        if category is None:
            return None
        if not is_category_name(category):
            _warn(
                "Ignored category %r: use 1 to 64 lowercase letters, digits, dots, "
                "dashes or underscores.",
                category,
            )
            return None
        schema = self.schema
        if schema is not None and category not in schema.categories:
            _warn("Category %r is not in the schema; it is sent all the same.", category)
        return category

    def capture_exception(
        self,
        error: Error = None,
        level: Union[L, SentryLevel, None] = None,
        category: Optional[C] = None,
        fields: Optional[Mapping[str, FieldValue]] = None,
        **scope_kwargs: Any,
    ) -> Optional[str]:
        """sentry_sdk.capture_exception with a level, a category and fields.

        Without an error, the one being handled is captured. Returns the
        event id, or None when nothing was sent.
        """
        sentry_level, tags = self._tags(level, category, fields)
        return sentry_sdk.capture_exception(error, **_with(scope_kwargs, sentry_level, tags))

    def capture_message(
        self,
        message: str,
        level: Union[L, SentryLevel, None] = None,
        category: Optional[C] = None,
        fields: Optional[Mapping[str, FieldValue]] = None,
        **scope_kwargs: Any,
    ) -> Optional[str]:
        """sentry_sdk.capture_message with a level, a category and fields."""
        sentry_level, tags = self._tags(level, category, fields)
        return sentry_sdk.capture_message(message, **_with(scope_kwargs, sentry_level, tags))

    def set_category(self, category: Optional[C], scope: Optional[sentry_sdk.Scope] = None) -> None:
        """Gives later events a category: on `scope`, else the isolation scope
        as sentry_sdk.set_tag does. None takes it off."""
        target = scope if scope is not None else sentry_sdk.Scope.get_isolation_scope()
        if category is None:
            target.remove_tag(CATEGORY_TAG)
            return
        name = self._category(category)
        if name is not None:
            target.set_tag(CATEGORY_TAG, name)

    def _before_send(self, event: Dict[str, Any], hint: Any) -> Dict[str, Any]:
        """Sends an event whose level is one of the schema's own (as
        scope.set_level or sentry_sdk.capture_message can leave it) as its
        Sentry level with the statoss.level tag."""
        level = event.get("level")
        schema = self.schema
        if isinstance(level, str) and schema is not None:
            sent_as = schema.sentry_level(level)
            if sent_as is not None:
                event["level"] = sent_as
                tags = event.get("tags")
                event["tags"] = {**(tags if isinstance(tags, dict) else {}), LEVEL_TAG: level}
        return event


def _with(
    scope_kwargs: Dict[str, Any], level: Optional[str], tags: Dict[str, str]
) -> Dict[str, Any]:
    """The caller's scope arguments with the level and tags put last.

    They go on through a scope callback, which sentry-sdk applies to the
    event's scope after the current ones, so the level given here wins
    over one set on a scope, as in @statoss/sdk.
    """
    if level is None and not tags:
        return scope_kwargs
    kwargs = dict(scope_kwargs)
    scope = kwargs.pop("scope", None)
    if scope is not None and kwargs:
        raise TypeError("cannot provide scope and kwargs")

    def apply(final: sentry_sdk.Scope) -> None:
        if scope is None:
            final.update_from_kwargs(**kwargs)
        elif callable(scope):
            scope(final)
        else:
            final.update_from_scope(scope)
        final.update_from_kwargs(level=level, tags=tags)  # type: ignore[arg-type]

    return {"scope": apply}


_current: Client[Any, Any] = Client()


@overload
def init(
    dsn: Optional[str] = None, schema: None = None, **sentry_options: Any
) -> Client[str, str]: ...
@overload
def init(dsn: Optional[str], schema: Schema[L, C], **sentry_options: Any) -> Client[L, C]: ...
@overload
def init(
    dsn: Optional[str] = None, *, schema: Schema[L, C], **sentry_options: Any
) -> Client[L, C]: ...
def init(
    dsn: Optional[str] = None, schema: Optional[Schema[Any, Any]] = None, **sentry_options: Any
) -> Client[Any, Any]:
    """sentry_sdk.init, and the capture functions for the schema's levels.

    The options are sentry-sdk's; enable_logs=True sends log lines. The DSN
    is on the app's setup page in StatOSS:
    https://<key>@ingest.example.com/<app number>.
    """
    global _current
    client: Client[Any, Any] = Client(schema)
    if schema is not None and schema._sent_as:
        sentry_options["before_send"] = _then(
            sentry_options.get("before_send"), client._before_send
        )
    sentry_sdk.init(dsn, **sentry_options)
    _current = client
    return client


def _then(
    first: Optional[Callable[[Any, Any], Any]], second: Callable[[Any, Any], Any]
) -> Callable[[Any, Any], Any]:
    if first is None:
        return second

    def before_send(event: Any, hint: Any) -> Any:
        event = first(event, hint)
        return None if event is None else second(event, hint)

    return before_send


def capture_exception(
    error: Error = None,
    level: Optional[str] = None,
    category: Optional[str] = None,
    fields: Optional[Mapping[str, FieldValue]] = None,
    **scope_kwargs: Any,
) -> Optional[str]:
    """Captures an exception (the one being handled, without one) with a
    level, a category and fields. Returns the event id."""
    return _current.capture_exception(error, level, category, fields, **scope_kwargs)


def capture_message(
    message: str,
    level: Optional[str] = None,
    category: Optional[str] = None,
    fields: Optional[Mapping[str, FieldValue]] = None,
    **scope_kwargs: Any,
) -> Optional[str]:
    """Captures a message with a level, a category and fields."""
    return _current.capture_message(message, level, category, fields, **scope_kwargs)


def set_category(category: Optional[str], scope: Optional[sentry_sdk.Scope] = None) -> None:
    """Gives later events a category; None takes it off."""
    _current.set_category(category, scope)


default_logger: Logger[str] = Logger(lambda: _current)
"""Log lines at any level, read against the schema init was given."""
