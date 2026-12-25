from __future__ import annotations

import logging
from typing import Any, Callable, Dict, List, Optional

import pytest
import sentry_sdk
from conftest import DSN, Capture

import statoss
from statoss import Category, Level, define_schema

Start = Callable[..., Capture]

SCHEMA = define_schema(
    levels={
        "payment-failed": Level(like="error", label="Payment failed"),
        "slow-query": "warning",
        "audit": "trace",
        "page-me": Level(severity=22),
        "error": Level(label="Error"),
    },
    categories={"billing": Category(label="Billing"), "auth": Category()},
)


def boom() -> ValueError:
    try:
        raise ValueError("card declined")
    except ValueError as error:
        return error


def ours(caplog: pytest.LogCaptureFixture) -> List[str]:
    return [r.getMessage() for r in caplog.records if r.name == "statoss"]


def tags(event: Dict[str, Any]) -> Dict[str, str]:
    return dict(event.get("tags") or {})


def test_an_exception_carries_its_own_level_category_and_fields(start: Start) -> None:
    sent = start(schema=SCHEMA)
    event_id = statoss.capture_exception(
        boom(), level="payment-failed", category="billing", fields={"route": "/pay"}
    )
    event = sent.event
    assert event["event_id"] == event_id
    assert event["level"] == "error"
    assert tags(event) == {
        "statoss.level": "payment-failed",
        "statoss.category": "billing",
        "route": "/pay",
    }
    assert event["exception"]["values"][0]["type"] == "ValueError"


def test_a_message_is_sent_as_the_nearest_sentry_level(start: Start) -> None:
    sent = start(schema=SCHEMA)
    statoss.capture_message("Search took 2.4 s", level="slow-query", fields={"duration_ms": 2400})
    event = sent.event
    assert event["message"] == "Search took 2.4 s"
    assert event["level"] == "warning"
    assert tags(event) == {"statoss.level": "slow-query", "duration_ms": "2400"}


@pytest.mark.parametrize(
    ("level", "sent_as", "own"),
    [
        ("audit", "debug", "audit"),
        ("page-me", "fatal", "page-me"),
        ("error", "error", None),
        ("warning", "warning", None),
        ("fatal", "fatal", None),
        ("critical", "critical", None),
        ("debug", "debug", None),
    ],
)
def test_levels(start: Start, level: str, sent_as: str, own: Optional[str]) -> None:
    sent = start(schema=SCHEMA)
    statoss.capture_message("x", level=level)
    assert sent.event["level"] == sent_as
    assert tags(sent.event).get("statoss.level") == own


def test_a_level_the_schema_lacks_is_sent_as_error_with_a_warning_in_debug(
    start: Start, caplog: pytest.LogCaptureFixture
) -> None:
    sent = start(schema=SCHEMA, debug=True)
    with caplog.at_level(logging.WARNING, logger="statoss"):
        statoss.capture_message("x", level="payment-faild")
    assert sent.event["level"] == "error"
    assert tags(sent.event) == {"statoss.level": "payment-faild"}
    assert "'payment-faild' is not in the schema" in caplog.text


def test_without_debug_nothing_is_logged(start: Start, caplog: pytest.LogCaptureFixture) -> None:
    sent = start(schema=SCHEMA)
    with caplog.at_level(logging.DEBUG, logger="statoss"):
        statoss.capture_message("x", level="payment-faild", category="Bad Category")
    assert sent.event["level"] == "error"
    assert ours(caplog) == []


def test_without_a_schema_an_own_level_is_sent_as_error_as_the_typescript_sdk_does(
    start: Start, caplog: pytest.LogCaptureFixture
) -> None:
    sent = start(debug=True)
    with caplog.at_level(logging.WARNING, logger="statoss"):
        statoss.capture_exception(boom(), level="payment-failed", category="billing")
    assert sent.event["level"] == "error"
    assert tags(sent.event) == {"statoss.level": "payment-failed", "statoss.category": "billing"}
    assert ours(caplog) == []


def test_a_name_that_is_no_name_is_ignored(start: Start, caplog: pytest.LogCaptureFixture) -> None:
    sent = start(schema=SCHEMA, debug=True)
    with caplog.at_level(logging.WARNING, logger="statoss"):
        statoss.capture_exception(boom(), level="Payment Failed", category="Billing!")
        statoss.capture_message("y", level="x" * 33)
    exception, message = sent.events
    assert exception["level"] == "error"
    assert message["level"] == "info"
    assert tags(exception) == {}
    assert tags(message) == {}
    assert "Ignored level 'Payment Failed'" in caplog.text
    assert "Ignored category 'Billing!'" in caplog.text


def test_a_category_the_schema_lacks_is_sent_with_a_warning_in_debug(
    start: Start, caplog: pytest.LogCaptureFixture
) -> None:
    sent = start(schema=SCHEMA, debug=True)
    with caplog.at_level(logging.WARNING, logger="statoss"):
        statoss.capture_message("x", category="search")
    assert tags(sent.event) == {"statoss.category": "search"}
    assert "Category 'search' is not in the schema" in caplog.text


def test_fields_travel_as_text_tags(start: Start, caplog: pytest.LogCaptureFixture) -> None:
    sent = start(debug=True)
    with caplog.at_level(logging.WARNING, logger="statoss"):
        statoss.capture_message(
            "x",
            fields={
                "route": "/pay",
                "duration_ms": 2400,
                "ratio": 0.5,
                "retried": True,
                "cached": False,
                "none": None,
                "statoss.level": "sneaky",
            },
        )
    assert tags(sent.event) == {
        "route": "/pay",
        "duration_ms": "2400",
        "ratio": "0.5",
        "retried": "true",
        "cached": "false",
    }
    assert "Ignored field 'statoss.level'" in caplog.text


def test_the_level_given_wins_over_a_scopes(start: Start) -> None:
    sent = start(schema=SCHEMA)
    sentry_sdk.set_level("info")
    statoss.capture_message("x", level="payment-failed")
    statoss.capture_message("y", level="warning")
    statoss.capture_message("z")
    first, second, third = sent.events
    assert first["level"] == "error"
    assert second["level"] == "warning"
    assert third["level"] == "info"


def test_scope_arguments_pass_through_and_tags_merge(start: Start) -> None:
    sent = start(schema=SCHEMA)
    sentry_sdk.set_tag("region", "eu")
    statoss.capture_exception(
        boom(),
        level="payment-failed",
        tags={"order": "42", "statoss.level": "overridden"},
        extras={"cart": 3},
        user={"id": "u1"},
        fingerprint=["card"],
    )
    event = sent.event
    assert tags(event) == {"region": "eu", "order": "42", "statoss.level": "payment-failed"}
    assert event["extra"] == {"cart": 3}
    assert event["user"] == {"id": "u1"}
    assert event["fingerprint"] == ["card"]


def test_a_scope_argument_is_kept_beside_the_level(start: Start) -> None:
    sent = start(schema=SCHEMA)
    scope = sentry_sdk.Scope()
    scope.set_tag("order", "42")
    statoss.capture_exception(boom(), level="slow-query", category="auth", scope=scope)
    statoss.capture_message("x", level="audit", scope=lambda s: s.set_tag("job", "nightly"))
    statoss.capture_message("y", scope=scope)
    exception, message, plain = sent.events
    assert exception["level"] == "warning"
    assert tags(exception) == {
        "order": "42",
        "statoss.level": "slow-query",
        "statoss.category": "auth",
    }
    assert message["level"] == "debug"
    assert tags(message) == {"job": "nightly", "statoss.level": "audit"}
    assert tags(plain) == {"order": "42"}


def test_a_scope_and_scope_arguments_together_are_refused_as_sentry_refuses_them(
    start: Start,
) -> None:
    start(schema=SCHEMA)
    with pytest.raises(TypeError):
        statoss.capture_message("x", level="audit", scope=sentry_sdk.Scope(), tags={"a": "b"})
    with pytest.raises(TypeError):
        sentry_sdk.capture_message("x", scope=sentry_sdk.Scope(), tags={"a": "b"})


def test_set_category_reaches_later_events_and_none_takes_it_off(start: Start) -> None:
    sent = start(schema=SCHEMA)
    statoss.set_category("billing")
    statoss.capture_message("a")
    statoss.capture_message("b", category="auth")
    statoss.set_category(None)
    statoss.capture_message("c")
    first, second, third = sent.events
    assert tags(first) == {"statoss.category": "billing"}
    assert tags(second) == {"statoss.category": "auth"}
    assert tags(third) == {}


def test_set_category_on_a_scope(start: Start) -> None:
    sent = start(schema=SCHEMA)
    with sentry_sdk.new_scope() as scope:
        statoss.set_category("auth", scope=scope)
        statoss.capture_message("inside")
    statoss.capture_message("outside")
    inside, outside = sent.events
    assert tags(inside) == {"statoss.category": "auth"}
    assert tags(outside) == {}


def test_an_own_level_left_on_the_event_is_sent_as_its_sentry_level(start: Start) -> None:
    sent = start(schema=SCHEMA)
    sentry_sdk.capture_message("raw", level="payment-failed")  # type: ignore[arg-type]
    with sentry_sdk.new_scope() as scope:
        scope.set_level("slow-query")  # type: ignore[arg-type]
        sentry_sdk.capture_exception(boom())
    sentry_sdk.capture_message("other", level="notice")  # type: ignore[arg-type]
    raw, scoped, other = sent.events
    assert raw["level"] == "error"
    assert tags(raw) == {"statoss.level": "payment-failed"}
    assert scoped["level"] == "warning"
    assert tags(scoped) == {"statoss.level": "slow-query"}
    # A word the schema does not hold is left as sentry-sdk sent it.
    assert other["level"] == "notice"
    assert tags(other) == {}


def test_your_before_send_runs_first_and_may_drop(start: Start) -> None:
    seen = []

    def before_send(event: Dict[str, Any], hint: Any) -> Optional[Dict[str, Any]]:
        seen.append(event["level"])
        return None if event.get("message") == "drop" else event

    sent = start(schema=SCHEMA, before_send=before_send)
    statoss.capture_message("keep", level="payment-failed")
    statoss.capture_message("drop", level="payment-failed")
    sentry_sdk.capture_message("raw", level="slow-query")  # type: ignore[arg-type]
    assert seen == ["error", "error", "slow-query"]
    assert [e["message"] for e in sent.events] == ["keep", "raw"]
    assert sent.events[1]["level"] == "warning"


def test_the_client_init_returns_captures_with_its_schema(start: Start) -> None:
    transport = Capture()
    client = statoss.init(DSN, schema=SCHEMA, transport=transport, default_integrations=False)
    assert client.schema is SCHEMA
    client.capture_exception(boom(), level="payment-failed", category="billing")
    client.capture_message("x", "slow-query", "auth", {"route": "/"})
    client.set_category("billing")
    client.capture_message("y")
    exception, message, later = transport.events
    assert exception["level"] == "error"
    assert tags(message) == {
        "route": "/",
        "statoss.level": "slow-query",
        "statoss.category": "auth",
    }
    assert message["level"] == "warning"
    assert tags(later) == {"statoss.category": "billing"}


def test_the_exception_being_handled_is_captured_without_one(start: Start) -> None:
    sent = start(schema=SCHEMA)
    try:
        raise KeyError("sku")
    except KeyError:
        statoss.capture_exception(level="payment-failed")
    assert sent.event["exception"]["values"][0]["type"] == "KeyError"
    assert sent.event["level"] == "error"


def test_before_init_nothing_is_sent_and_nothing_breaks() -> None:
    assert statoss.capture_message("x", level="payment-failed") is None
    assert statoss.capture_exception(boom(), category="billing") is None
    statoss.set_category("billing")


def test_without_a_schema_init_is_sentry_sdks_init() -> None:
    def before_send(event: Dict[str, Any], hint: Any) -> Dict[str, Any]:
        return event

    def capture_with(init: Callable[..., Any]) -> Dict[str, Any]:
        transport = Capture()
        init(
            DSN,
            transport=transport,
            environment="staging",
            release="shop@1.4.0",
            before_send=before_send,
        )
        assert sentry_sdk.get_client().options["before_send"] is before_send
        sentry_sdk.set_tag("region", "eu")
        sentry_sdk.capture_exception(boom())
        sentry_sdk.get_client().close()
        sentry_sdk.Scope.get_isolation_scope().clear()
        return transport.event

    ours = capture_with(statoss.init)
    theirs = capture_with(sentry_sdk.init)
    for event in (ours, theirs):
        for key in ("event_id", "timestamp", "contexts", "modules", "extra", "breadcrumbs"):
            event.pop(key, None)
        for frame in event["exception"]["values"][0]["stacktrace"]["frames"]:
            frame.pop("vars", None)
    assert ours == theirs
    assert ours["environment"] == "staging"
    assert ours["release"] == "shop@1.4.0"
    assert ours["level"] == "error"
    assert tags(ours) == {"region": "eu"}


def test_the_re_exports_are_sentry_sdks() -> None:
    assert statoss.flush is sentry_sdk.flush
    assert statoss.set_user is sentry_sdk.set_user
    assert statoss.set_tag is sentry_sdk.set_tag
    assert statoss.set_context is sentry_sdk.set_context
    assert statoss.add_breadcrumb is sentry_sdk.add_breadcrumb
