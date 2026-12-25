from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Callable

import pytest
from sample_schema import FIXTURES, constants, sample

import statoss
from statoss import Category, Field, Level, Rule, SchemaError, define_schema


def test_the_design_example_gives_the_servers_desired_shape() -> None:
    schema = define_schema(
        levels={
            "payment-failed": Level(like="error", label="Payment failed"),
            "slow-query": "warning",
        },
        categories={"billing": Category(label="Billing", color="plum"), "auth": Category()},
        fields={
            "route": Field(label="Route", filterable=True),
            "duration_ms": Field(type="number", unit="ms", label="Duration"),
        },
        rules=[Rule(subject="logger", value="payments", category="billing")],
    )
    assert schema.to_desired() == {
        "levels": {
            "payment-failed": {"like": "error", "label": "Payment failed"},
            "slow-query": {"like": "warning"},
        },
        "categories": {"billing": {"label": "Billing", "color": "plum"}, "auth": {}},
        "fields": {
            "route": {"label": "Route", "filterable": True},
            "duration_ms": {"label": "Duration", "type": "number", "unit": "ms"},
        },
        "rules": [{"subject": "logger", "match": "is", "value": "payments", "category": "billing"}],
    }


def test_names_alone_are_enough_for_categories_and_fields() -> None:
    schema = define_schema(categories=["billing", "auth"], fields=("route",))
    assert schema.to_desired() == {
        "categories": {"billing": {}, "auth": {}},
        "fields": {"route": {}},
    }


def test_what_the_code_leaves_out_is_left_out() -> None:
    assert define_schema().to_desired() == {}
    # No rules said is not the same as no rules: the server leaves rules be
    # for the first and, with prune, removes them for the second.
    assert define_schema(rules=[]).to_desired() == {"rules": []}
    assert define_schema(levels={}).to_desired() == {"levels": {}}


def test_a_tag_rule_names_its_key() -> None:
    rule = Rule(subject="tag", tag_key="db", match="contains", value="pg", level="slow-query")
    assert rule.to_desired() == {
        "subject": "tag",
        "tagKey": "db",
        "match": "contains",
        "value": "pg",
        "level": "slow-query",
    }


def test_each_level_is_sent_as_the_nearest_sentry_level() -> None:
    schema = define_schema(
        levels={
            "payment-failed": "error",
            "page-me": "fatal",
            "slow-query": Level(like="warning", severity=16),
            "audit": "trace",
            "loud": Level(severity=22),
            "error": Level(label="Oops"),
        }
    )
    assert schema.sentry_level("payment-failed") == "error"
    assert schema.sentry_level("page-me") == "fatal"
    assert schema.sentry_level("slow-query") == "warning"
    assert schema.sentry_level("audit") == "debug"
    assert schema.sentry_level("loud") == "fatal"
    # Built-in levels and names the schema lacks are not its own levels.
    assert schema.sentry_level("error") is None
    assert schema.sentry_level("other") is None


def test_built_in_levels_take_a_label_and_colour() -> None:
    schema = define_schema(
        levels={"error": Level(label="Error", color="red"), "warning": "warning"}
    )
    assert schema.to_desired() == {
        "levels": {"error": {"label": "Error", "color": "red"}, "warning": {"like": "warning"}}
    }


def test_the_fixtures_match_the_package() -> None:
    """Regenerate with `uv run python tests/sample_schema.py` when this fails on purpose."""
    desired = json.loads((FIXTURES / "desired.json").read_text())
    assert desired == sample().to_desired()
    assert json.loads((FIXTURES / "constants.json").read_text()) == constants()


def test_a_schema_compares_by_what_it_declares() -> None:
    assert define_schema(categories=["a"]) == define_schema(categories={"a": Category()})
    assert define_schema(categories=["a"]) != define_schema(categories=["b"])
    assert "billing" in repr(define_schema(categories=["billing"]))


def _refused(make: Callable[[], Any], message: str) -> None:
    with pytest.raises(SchemaError) as info:
        make()
    assert message in str(info.value), str(info.value)


@pytest.mark.parametrize(
    ("make", "message"),
    [
        (lambda: define_schema(levels={"Payment": "error"}), "levels['Payment']: not a level name"),
        (lambda: define_schema(levels={"a" * 33: "error"}), "1 to 32 lowercase"),
        (lambda: define_schema(levels={"": "error"}), "not a level name"),
        (lambda: define_schema(levels={"slow query": "warning"}), "not a level name"),
        (lambda: define_schema(levels={"critical": "fatal"}), "read as fatal"),
        (lambda: define_schema(levels={"x": "loud"}), "levels['x']: like must be one of"),
        (lambda: define_schema(levels={"x": Level()}), "levels['x']: give like"),
        (lambda: define_schema(levels={"x": Level(label="X")}), "give like"),
        (lambda: define_schema(levels={"x": Category()}), "give a Level"),
        (lambda: define_schema(levels={"error": "warning"}), "ranks as error"),
        (lambda: define_schema(levels={"error": Level(severity=18)}), "keeps severity 17"),
        (lambda: define_schema(levels=["x"]), "levels must be a dict"),
        (
            lambda: define_schema(levels={f"l{i}": "error" for i in range(51)}),
            "at most 50 levels",
        ),
        (lambda: Level(like="loud"), "Level like must be one of"),  # type: ignore[arg-type]
        (lambda: Level(like="error", severity=13), "not in the error range; error runs 17 to 20"),
        (lambda: Level(severity=0), "from 1 to 24"),
        (lambda: Level(severity=25), "from 1 to 24"),
        (lambda: Level(severity=True), "from 1 to 24"),
        (lambda: Level(severity=17.5), "from 1 to 24"),  # type: ignore[arg-type]
        (lambda: Level(like="error", label="x" * 61), "at most 60 characters"),
        (lambda: Level(like="error", label="  "), "label is empty"),
        (lambda: Level(like="error", label="a\nb"), "control character"),
        (lambda: Level(like="error", label=3), "label must be text"),  # type: ignore[arg-type]
        (lambda: Level(like="error", color="pink"), "color must be one of"),  # type: ignore[arg-type]
        (
            lambda: define_schema(categories=["Billing"]),
            "categories['Billing']: not a category name",
        ),
        (lambda: define_schema(categories=["b" * 65]), "1 to 64 lowercase"),
        (lambda: define_schema(categories=["a", "a"]), "categories['a'] is named twice"),
        (lambda: define_schema(categories="billing"), "categories must be a list"),
        (lambda: define_schema(categories={"a": Field()}), "give a Category"),
        (
            lambda: define_schema(categories=[f"c{i}" for i in range(201)]),
            "at most 200 categories",
        ),
        (lambda: Category(hidden="yes"), "hidden must be True or False"),  # type: ignore[arg-type]
        (lambda: Category(owner="x" * 321), "owner is at most 320"),
        (lambda: Category(color="plum", label=""), "label is empty"),
        (lambda: define_schema(fields={"statoss.level": Field()}), "starting with statoss."),
        (lambda: define_schema(fields=["route "]), "has spaces around it"),
        (lambda: define_schema(fields=[""]), "is empty"),
        (lambda: define_schema(fields=["f" * 201]), "at most 200 characters"),
        (lambda: define_schema(fields=["a\tb"]), "control character"),
        (lambda: define_schema(fields={"a": Category()}), "give a Field"),
        (lambda: define_schema(fields=[f"f{i}" for i in range(301)]), "at most 300 fields"),
        (lambda: Field(type="json"), "type must be one of text, number"),  # type: ignore[arg-type]
        (lambda: Field(unit="u" * 17), "unit is at most 16"),
        (lambda: Field(filterable=1), "filterable must be True or False"),  # type: ignore[arg-type]
        (lambda: Rule(subject="path", value="x", level="error"), "subject must be one of"),  # type: ignore[arg-type]
        (
            lambda: Rule(subject="logger", value="x", match="equals", level="error"),
            "match must be one of",
        ),  # type: ignore[arg-type]
        (lambda: Rule(subject="logger", value="", level="error"), "value is empty"),
        (lambda: Rule(subject="logger", value="x" * 201, level="error"), "at most 200"),
        (lambda: Rule(subject="logger", value=None, level="error"), "value is required"),  # type: ignore[arg-type]
        (lambda: Rule(subject="logger", value="x"), "sets a level, a category or both"),
        (lambda: Rule(subject="tag", value="x", level="error"), "tag_key is required"),
        (
            lambda: Rule(subject="logger", value="x", level="error", tag_key="a"),
            "only for the subject",
        ),
        (
            lambda: Rule(subject="tag", tag_key="statoss.level", value="x", level="error"),
            "statoss.",
        ),
        (lambda: Rule(subject="logger", value="x", level="Bad Level"), "is not a level name"),
        (lambda: Rule(subject="logger", value="x", category="Bad"), "is not a category name"),
        (lambda: define_schema(rules=[{"subject": "logger"}]), "rules[0]: give a Rule"),  # type: ignore[list-item]
        (
            lambda: define_schema(rules=Rule(subject="logger", value="x", level="error")),
            "rules must be a list",
        ),  # type: ignore[arg-type]
        (
            lambda: define_schema(
                rules=[Rule(subject="logger", value=str(i), level="error") for i in range(51)]
            ),
            "at most 50 rules",
        ),
    ],
)
def test_refuses_what_the_server_would_refuse(make: Callable[[], Any], message: str) -> None:
    _refused(make, message)


def test_a_schema_error_is_a_value_error() -> None:
    assert issubclass(SchemaError, ValueError)


def test_settings_cannot_change_after_creation() -> None:
    level = Level(like="error")
    with pytest.raises(AttributeError):
        level.like = "warning"  # type: ignore[misc]


def test_the_version_is_the_packages() -> None:
    pyproject = (Path(__file__).parent.parent / "pyproject.toml").read_text()
    version = re.search(r'^version = "([^"]+)"', pyproject, re.M)
    assert version is not None
    assert statoss.__version__ == version.group(1)


def test_a_rule_names_only_the_schemas_own_levels_and_categories() -> None:
    define_schema(
        levels={"slow-query": "warning"},
        categories=["billing"],
        rules=[
            Rule(subject="logger", value="db", level="slow-query"),
            Rule(subject="logger", value="pay", level="error", category="billing"),
        ],
    )
    with pytest.raises(SchemaError, match=r"rules\[0\]: 'ops' is not a category of the schema\."):
        define_schema(
            categories=["billing"],
            rules=[Rule(subject="logger", value="x", category="ops")],
        )
    with pytest.raises(SchemaError, match=r"rules\[0\]: 'gone' is not a level of the schema\."):
        define_schema(rules=[Rule(subject="logger", value="x", level="gone")])
