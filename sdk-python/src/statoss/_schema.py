"""An app's levels, categories, fields and rules, declared in code.

The shape follows the server's desired schema (readDesired in
src/lib/app-schema.ts), and the checks follow what
the server accepts, so a schema that passes here passes there.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from types import MappingProxyType
from typing import (
    Any,
    Dict,
    Generic,
    List,
    Literal,
    Mapping,
    Optional,
    Sequence,
    Tuple,
    Union,
    get_args,
)

from typing_extensions import TypeVar

SentryLevel = Literal["fatal", "critical", "error", "warning", "info", "debug"]
"""The levels sentry-sdk sends. StatOSS reads critical as fatal."""

Like = Literal["fatal", "error", "warning", "info", "debug", "trace"]
"""OpenTelemetry's six severity ranges, which an app's own level ranks inside."""

SchemaColor = Literal[
    "crimson",
    "red",
    "orange",
    "amber",
    "yellow",
    "green",
    "aqua",
    "teal",
    "blue",
    "violet",
    "indigo",
    "magenta",
    "plum",
    "grey",
    "ink",
    "ash",
]

FieldType = Literal["text", "number"]
RuleSubject = Literal["tag", "logger", "exception", "culprit", "title", "message"]
RuleMatch = Literal["is", "starts", "contains"]

SENTRY_LEVELS: Tuple[str, ...] = get_args(SentryLevel)
LIKES: Tuple[str, ...] = get_args(Like)
SCHEMA_COLORS: Tuple[str, ...] = get_args(SchemaColor)
FIELD_TYPES: Tuple[str, ...] = get_args(FieldType)
RULE_SUBJECTS: Tuple[str, ...] = get_args(RuleSubject)
RULE_MATCHES: Tuple[str, ...] = get_args(RuleMatch)

LEVEL_TAG = "statoss.level"
CATEGORY_TAG = "statoss.category"

#: Each range's severity numbers, highest first.
SEVERITY_RANGES: Dict[str, Tuple[int, int]] = {
    "fatal": (21, 24),
    "error": (17, 20),
    "warning": (13, 16),
    "info": (9, 12),
    "debug": (5, 8),
    "trace": (1, 4),
}

#: Sentry's five levels: always on the server, with these severities.
BUILTIN_LEVELS: Dict[str, int] = {
    "fatal": 21,
    "error": 17,
    "warning": 13,
    "info": 9,
    "debug": 5,
}

#: The Sentry level an event of a level ranking like this is sent as.
NEAREST_SENTRY_LEVEL: Dict[str, str] = {
    "fatal": "fatal",
    "error": "error",
    "warning": "warning",
    "info": "info",
    "debug": "debug",
    "trace": "debug",
}

KEY_MAX = {"level": 32, "category": 64, "field": 200}
CAPS = {"level": 50, "category": 200, "field": 300}
RULES_MAX = 50
LABEL_MAX = 60
UNIT_MAX = 16
OWNER_MAX = 320
RULE_VALUE_MAX = 200

_LEVEL_NAME = re.compile(r"[a-z0-9._-]{1,32}")
_CATEGORY_NAME = re.compile(r"[a-z0-9._-]{1,64}")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")

# A schema's level and category names; str (any name) unless typed with Literal.
L = TypeVar("L", bound=str, default=str)
C = TypeVar("C", bound=str, default=str)


class SchemaError(ValueError):
    """A schema, or a part of one, that StatOSS would refuse."""


def is_level_name(value: object) -> bool:
    """1 to 32 lowercase letters, digits, dots, dashes or underscores."""
    return isinstance(value, str) and _LEVEL_NAME.fullmatch(value) is not None


def is_category_name(value: object) -> bool:
    """1 to 64 lowercase letters, digits, dots, dashes or underscores."""
    return isinstance(value, str) and _CATEGORY_NAME.fullmatch(value) is not None


def _text(value: object, most: int, what: str) -> None:
    if value is None:
        return
    if not isinstance(value, str):
        raise SchemaError(f"{what} must be text, not {type(value).__name__}.")
    text = value.strip()
    if text == "":
        raise SchemaError(f"{what} is empty; leave it out instead.")
    if len(text) > most:
        raise SchemaError(f"{what} is at most {most} characters.")
    if _CONTROL.search(text):
        raise SchemaError(f"{what} has a control character.")


def _one_of(value: object, options: Tuple[str, ...], what: str, required: bool = False) -> None:
    if (value is not None or required) and value not in options:
        raise SchemaError(f"{what} must be one of {', '.join(options)}; got {value!r}.")


def _flag(value: object, what: str) -> None:
    if value is not None and not isinstance(value, bool):
        raise SchemaError(f"{what} must be True or False.")


def _range_of(severity: int) -> str:
    for like, (low, high) in SEVERITY_RANGES.items():
        if low <= severity <= high:
            return like
    return "error"


@dataclass(frozen=True)
class Level:
    """A level of the app's own: the range it ranks like, and how it reads."""

    like: Optional[Like] = None
    label: Optional[str] = None
    color: Optional[SchemaColor] = None
    #: OpenTelemetry's severity number, 1 to 24, inside the range of `like`.
    severity: Optional[int] = None

    def __post_init__(self) -> None:
        _one_of(self.like, LIKES, "Level like")
        _text(self.label, LABEL_MAX, "Level label")
        _one_of(self.color, SCHEMA_COLORS, "Level color")
        s = self.severity
        if s is not None:
            if isinstance(s, bool) or not isinstance(s, int) or not 1 <= s <= 24:
                raise SchemaError("Level severity must be a whole number from 1 to 24.")
            if self.like is not None and _range_of(s) != self.like:
                low, high = SEVERITY_RANGES[self.like]
                raise SchemaError(
                    f"Level severity {s} is not in the {self.like} range; "
                    f"{self.like} runs {low} to {high}."
                )

    @property
    def ranks_like(self) -> Optional[str]:
        """The range it ranks in: `like`, else the range of `severity`."""
        if self.like is not None:
            return self.like
        if self.severity is not None:
            return _range_of(self.severity)
        return None

    def to_desired(self) -> Dict[str, Any]:
        return _given(like=self.like, label=self.label, color=self.color, severity=self.severity)


@dataclass(frozen=True)
class Category:
    """A category: how it reads, who owns it, and whether lists show it."""

    label: Optional[str] = None
    color: Optional[SchemaColor] = None
    hidden: Optional[bool] = None
    #: A team member's email.
    owner: Optional[str] = None

    def __post_init__(self) -> None:
        _text(self.label, LABEL_MAX, "Category label")
        _one_of(self.color, SCHEMA_COLORS, "Category color")
        _flag(self.hidden, "Category hidden")
        _text(self.owner, OWNER_MAX, "Category owner")

    def to_desired(self) -> Dict[str, Any]:
        return _given(label=self.label, color=self.color, hidden=self.hidden, owner=self.owner)


@dataclass(frozen=True)
class Field:
    """A tag key: how it reads, and whether filters offer it."""

    label: Optional[str] = None
    type: Optional[FieldType] = None
    unit: Optional[str] = None
    filterable: Optional[bool] = None

    def __post_init__(self) -> None:
        _text(self.label, LABEL_MAX, "Field label")
        _one_of(self.type, FIELD_TYPES, "Field type")
        _text(self.unit, UNIT_MAX, "Field unit")
        _flag(self.filterable, "Field filterable")

    def to_desired(self) -> Dict[str, Any]:
        return _given(label=self.label, type=self.type, unit=self.unit, filterable=self.filterable)


@dataclass(frozen=True)
class Rule:
    """Sets a level, a category or both on events where one thing matches.

    `subject` is what is tested: a tag (named by `tag_key`), the logger, the
    exception type, the culprit, the title or the message.
    """

    subject: RuleSubject
    value: str
    match: RuleMatch = "is"
    level: Optional[str] = None
    category: Optional[str] = None
    tag_key: Optional[str] = None

    def __post_init__(self) -> None:
        _one_of(self.subject, RULE_SUBJECTS, "Rule subject", required=True)
        _one_of(self.match, RULE_MATCHES, "Rule match", required=True)
        if self.value is None:
            raise SchemaError("Rule value is required.")
        _text(self.value, RULE_VALUE_MAX, "Rule value")
        if self.subject == "tag":
            if self.tag_key is None:
                raise SchemaError('Rule tag_key is required when the subject is "tag".')
            _field_key(self.tag_key, "Rule tag_key")
        elif self.tag_key is not None:
            raise SchemaError('Rule tag_key is only for the subject "tag".')
        if self.level is None and self.category is None:
            raise SchemaError("A rule sets a level, a category or both.")
        if self.level is not None and not is_level_name(self.level):
            raise SchemaError(f"Rule level {self.level!r} is not a level name: {_LEVEL_HELP}")
        if self.category is not None and not is_category_name(self.category):
            raise SchemaError(
                f"Rule category {self.category!r} is not a category name: {_CATEGORY_HELP}"
            )

    def to_desired(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"subject": self.subject}
        if self.subject == "tag":
            out["tagKey"] = self.tag_key
        out["match"] = self.match
        out["value"] = self.value
        out.update(_given(level=self.level, category=self.category))
        return out


_LEVEL_HELP = "use 1 to 32 lowercase letters, digits, dots, dashes or underscores."
_CATEGORY_HELP = "use 1 to 64 lowercase letters, digits, dots, dashes or underscores."


def _given(**settings: Any) -> Dict[str, Any]:
    return {k: v for k, v in settings.items() if v is not None}


def _field_key(key: object, what: str) -> None:
    if not isinstance(key, str):
        raise SchemaError(f"{what} must be text, not {type(key).__name__}.")
    if key != key.strip():
        raise SchemaError(f"{what} {key!r} has spaces around it.")
    if key == "":
        raise SchemaError(f"{what} is empty.")
    if len(key) > KEY_MAX["field"]:
        raise SchemaError(f"{what} is at most {KEY_MAX['field']} characters.")
    if _CONTROL.search(key):
        raise SchemaError(f"{what} has a control character.")
    if key.startswith("statoss."):
        raise SchemaError(f"{what} {key!r}: tags starting with statoss. are not fields.")


class Schema(Generic[L, C]):
    """A schema made by `define_schema`. Level names are typed `L`, categories `C`."""

    def __init__(
        self,
        levels: Dict[str, Level],
        categories: Dict[str, Category],
        fields: Dict[str, Field],
        rules: Optional[Tuple[Rule, ...]],
        given: Tuple[bool, bool, bool],
    ) -> None:
        self.levels: Mapping[str, Level] = MappingProxyType(levels)
        self.categories: Mapping[str, Category] = MappingProxyType(categories)
        self.fields: Mapping[str, Field] = MappingProxyType(fields)
        #: None when the code says nothing of rules, so the server leaves them be.
        self.rules = rules
        self._given = given
        self._sent_as = {
            name: NEAREST_SENTRY_LEVEL[level.ranks_like or "error"]
            for name, level in levels.items()
            if name not in BUILTIN_LEVELS
        }

    def sentry_level(self, name: str) -> Optional[str]:
        """The Sentry level an app's own level is sent as; None for others."""
        return self._sent_as.get(name)

    def to_desired(self) -> Dict[str, Any]:
        """The schema as the server's desired state, ready for JSON."""
        out: Dict[str, Any] = {}
        has_levels, has_categories, has_fields = self._given
        if has_levels:
            out["levels"] = {k: v.to_desired() for k, v in self.levels.items()}
        if has_categories:
            out["categories"] = {k: v.to_desired() for k, v in self.categories.items()}
        if has_fields:
            out["fields"] = {k: v.to_desired() for k, v in self.fields.items()}
        if self.rules is not None:
            out["rules"] = [r.to_desired() for r in self.rules]
        return out

    def __repr__(self) -> str:
        return f"Schema({self.to_desired()!r})"

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Schema) and other.to_desired() == self.to_desired()

    __hash__ = None  # type: ignore[assignment]


def define_schema(
    levels: Optional[Mapping[L, Union[Level, Like]]] = None,
    categories: Union[Mapping[C, Category], Sequence[C], None] = None,
    fields: Union[Mapping[str, Field], Sequence[str], None] = None,
    rules: Optional[Sequence[Rule]] = None,
) -> Schema[L, C]:
    """An app's levels, categories, fields and rules, checked as the server checks them.

    A level may be given as the range it ranks like (`"slow-query": "warning"`),
    categories and fields as a list of names. Raises SchemaError naming the
    place of the first problem.
    """
    level_map = _levels(levels)
    category_map = _names("category", categories)
    rule_list = _rules(rules)
    # A rule names the schema's own levels and categories, as the
    # TypeScript types require: one it does not hold could not be pruned.
    for i, rule in enumerate(rule_list or ()):
        if (
            rule.level is not None
            and rule.level not in SENTRY_LEVELS
            and rule.level not in level_map
        ):
            raise SchemaError(f"rules[{i}]: {rule.level!r} is not a level of the schema.")
        if rule.category is not None and rule.category not in category_map:
            raise SchemaError(f"rules[{i}]: {rule.category!r} is not a category of the schema.")
    return Schema(
        level_map,
        category_map,
        _names("field", fields),
        rule_list,
        (levels is not None, categories is not None, fields is not None),
    )


def _levels(raw: object) -> Dict[str, Level]:
    out: Dict[str, Level] = {}
    if raw is None:
        return out
    if not isinstance(raw, Mapping):
        raise SchemaError(
            'levels must be a dict of names, such as {"payment-failed": Level(like="error")}.'
        )
    if len(raw) > CAPS["level"]:
        raise SchemaError(f"levels holds at most {CAPS['level']} levels.")
    for name, value in raw.items():
        where = f"levels[{name!r}]"
        if not is_level_name(name):
            raise SchemaError(f"{where}: not a level name; {_LEVEL_HELP}")
        if name == "critical":
            raise SchemaError(f"{where}: critical is sent as a Sentry level and read as fatal.")
        if isinstance(value, str):
            if value not in LIKES:
                raise SchemaError(
                    f"{where}: like must be one of {', '.join(LIKES)}; got {value!r}."
                )
            value = Level(like=value)  # type: ignore[arg-type]
        elif not isinstance(value, Level):
            raise SchemaError(f"{where}: give a Level or the range it ranks like, such as 'error'.")
        if name in BUILTIN_LEVELS:
            if value.like is not None and value.like != name:
                raise SchemaError(f"{where}: the built-in level {name} ranks as {name}.")
            if value.severity is not None and value.severity != BUILTIN_LEVELS[name]:
                raise SchemaError(
                    f"{where}: the built-in level {name} keeps severity {BUILTIN_LEVELS[name]}."
                )
        elif value.ranks_like is None:
            raise SchemaError(f"{where}: give like, the range it ranks like ({', '.join(LIKES)}).")
        out[name] = value
    return out


def _names(kind: str, raw: object) -> Dict[str, Any]:
    plural = "categories" if kind == "category" else "fields"
    settings_type = Category if kind == "category" else Field
    out: Dict[str, Any] = {}
    if raw is None:
        return out
    entries: List[Tuple[object, object]]
    if isinstance(raw, Mapping):
        entries = list(raw.items())
    elif isinstance(raw, (list, tuple)):
        entries = [(name, settings_type()) for name in raw]
    else:
        raise SchemaError(
            f"{plural} must be a list of names or a dict of names and "
            f"{settings_type.__name__} settings."
        )
    if len(entries) > CAPS[kind]:
        raise SchemaError(f"{plural} holds at most {CAPS[kind]} {plural}.")
    for name, value in entries:
        where = f"{plural}[{name!r}]"
        if kind == "category":
            if not is_category_name(name):
                raise SchemaError(f"{where}: not a category name; {_CATEGORY_HELP}")
        else:
            _field_key(name, where)
        if not isinstance(value, settings_type):
            raise SchemaError(f"{where}: give a {settings_type.__name__}.")
        if name in out:
            raise SchemaError(f"{where} is named twice.")
        out[name] = value  # type: ignore[index]
    return out


def _rules(raw: object) -> Optional[Tuple[Rule, ...]]:
    if raw is None:
        return None
    if not isinstance(raw, (list, tuple)):
        raise SchemaError("rules must be a list of Rule.")
    if len(raw) > RULES_MAX:
        raise SchemaError(f"rules holds at most {RULES_MAX} rules.")
    for i, rule in enumerate(raw):
        if not isinstance(rule, Rule):
            raise SchemaError(f"rules[{i}]: give a Rule.")
    return tuple(raw)
