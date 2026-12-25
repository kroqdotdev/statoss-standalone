"""Log lines: sentry-sdk's logger, with the app's own levels.

A line at one of the app's own levels is sent at its range's level, with
its severity when the schema gives one, and its name as the attribute
statoss.level, as @statoss/sdk sends it (sdk/src/logs.ts).
"""

from __future__ import annotations

from typing import (
    TYPE_CHECKING,
    Any,
    Callable,
    Dict,
    Generic,
    Literal,
    Mapping,
    Optional,
    Tuple,
    Union,
    get_args,
)

import sentry_sdk
from sentry_sdk import logger as sentry_logger

from ._schema import LEVEL_TAG, SEVERITY_RANGES, L, SentryLevel, is_level_name

if TYPE_CHECKING:
    from ._client import Client

LogLevel = Literal["trace", "debug", "info", "warn", "warning", "error", "fatal"]
"""The levels of a log line: OpenTelemetry's six ranges, warn also written warning."""

LOG_LEVELS: Tuple[str, ...] = get_args(LogLevel)

#: The range a level name or a schema's `like` is logged at.
_RANGE: Dict[str, str] = {
    "trace": "trace",
    "debug": "debug",
    "info": "info",
    "warn": "warning",
    "warning": "warning",
    "error": "error",
    "fatal": "fatal",
    "critical": "fatal",
}

#: sentry-sdk's logger function for each range.
_SEND: Dict[str, Callable[..., None]] = {
    "trace": sentry_logger.trace,
    "debug": sentry_logger.debug,
    "info": sentry_logger.info,
    "warning": sentry_logger.warning,
    "error": sentry_logger.error,
    "fatal": sentry_logger.fatal,
}

SEVERITY_ATTRIBUTE = "sentry.severity_number"


def _first(like: str) -> int:
    return SEVERITY_RANGES[like][0]


def logs_enabled() -> bool:
    """Whether init turned logs on (enable_logs=True, or in _experiments)."""
    try:
        options = sentry_sdk.get_client().options
    except Exception:
        return False
    experiments = options.get("_experiments") or {}
    return bool(options.get("enable_logs") or experiments.get("enable_logs"))


class Logger(Generic[L]):
    """sentry-sdk's logger, with a schema's levels.

    Templates take named values as sentry-sdk's do:
    `logger.info("Paid {amount}", amount=12)` sends "Paid 12" with the
    template and each value as attributes. `attributes=` adds more.
    Nothing is sent unless init has enable_logs=True.
    """

    def __init__(self, client: Callable[[], Client[Any, Any]]) -> None:
        self._client = client

    def trace(
        self, template: str, /, *, attributes: Optional[Mapping[str, Any]] = None, **params: Any
    ) -> None:
        self._send("trace", _first("trace"), None, template, attributes, params)

    def debug(
        self, template: str, /, *, attributes: Optional[Mapping[str, Any]] = None, **params: Any
    ) -> None:
        self._send("debug", _first("debug"), None, template, attributes, params)

    def info(
        self, template: str, /, *, attributes: Optional[Mapping[str, Any]] = None, **params: Any
    ) -> None:
        self._send("info", _first("info"), None, template, attributes, params)

    def warning(
        self, template: str, /, *, attributes: Optional[Mapping[str, Any]] = None, **params: Any
    ) -> None:
        self._send("warning", _first("warning"), None, template, attributes, params)

    def error(
        self, template: str, /, *, attributes: Optional[Mapping[str, Any]] = None, **params: Any
    ) -> None:
        self._send("error", _first("error"), None, template, attributes, params)

    def fatal(
        self, template: str, /, *, attributes: Optional[Mapping[str, Any]] = None, **params: Any
    ) -> None:
        self._send("fatal", _first("fatal"), None, template, attributes, params)

    def log(
        self,
        level: Union[L, LogLevel, SentryLevel],
        template: str,
        /,
        *,
        attributes: Optional[Mapping[str, Any]] = None,
        **params: Any,
    ) -> None:
        """A line at a level by name: one of the six, a Sentry level, or one
        of the app's own, sent at its range's level with statoss.level."""
        like, severity, own = self._level(level)
        self._send(like, severity, own, template, attributes, params)

    def _level(self, level: object) -> Tuple[str, int, Optional[str]]:
        """The range a line goes at, its severity, and the app's own level."""
        from ._client import _warn

        if isinstance(level, str) and level in _RANGE:
            return _RANGE[level], _first(_RANGE[level]), None
        if not isinstance(level, str) or not is_level_name(level):
            _warn(
                "Logged %r as info: use trace, debug, info, warning, error, fatal or a "
                "level name of 1 to 32 lowercase letters, digits, dots, dashes or underscores.",
                level,
            )
            return "info", _first("info"), None
        schema = self._client().schema
        found = schema.levels.get(level) if schema is not None else None
        like = found.ranks_like if found is not None else None
        if found is None or like is None:
            if schema is not None:
                _warn("Level %r is not in the schema, so the line is logged as error.", level)
            return "error", _first("error"), level
        severity = found.severity
        low, high = SEVERITY_RANGES[like]
        if severity is None or not low <= severity <= high:
            severity = low
        return like, severity, level

    def _send(
        self,
        like: str,
        severity: int,
        own: Optional[str],
        template: str,
        attributes: Optional[Mapping[str, Any]],
        params: Dict[str, Any],
    ) -> None:
        if not logs_enabled():
            return
        attrs: Dict[str, Any] = dict(attributes or {})
        if severity != _first(like):
            attrs[SEVERITY_ATTRIBUTE] = severity
        if own is not None:
            attrs[LEVEL_TAG] = own
        _SEND[like](template, attributes=attrs, **params)
