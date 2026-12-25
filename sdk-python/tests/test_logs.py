from __future__ import annotations

from typing import Any, Callable, Dict, List, Optional, Tuple

import pytest
import sentry_sdk
from conftest import Capture

import statoss
from statoss import Level, define_schema

Start = Callable[..., Capture]

SCHEMA = define_schema(
    levels={
        "payment-failed": Level(like="error", label="Payment failed"),
        "slow-query": "warning",
        "audit": "trace",
        "page-me": Level(severity=22),
        "cache.miss": Level(like="debug", severity=6),
        "error": Level(label="Error"),
    },
)


def attrs(line: Dict[str, Any]) -> Dict[str, Any]:
    """A line's attributes as plain values."""
    return {k: v["value"] for k, v in line["attributes"].items()}


def sent(capture: Capture) -> List[Dict[str, Any]]:
    sentry_sdk.flush()
    return capture.logs


def ours(caplog: pytest.LogCaptureFixture) -> List[str]:
    return [r.getMessage() for r in caplog.records if r.name == "statoss"]


def test_a_line_goes_out_as_sentry_sdk_sends_it(start: Start) -> None:
    capture = start(enable_logs=True)
    statoss.logger.info(
        "Paid {amount} for {order}", amount=12, order="A-7", attributes={"card": True}
    )
    [line] = sent(capture)
    [item] = capture.log_items
    assert item["headers"]["type"] == "log"
    assert item["headers"]["item_count"] == 1
    assert item["headers"]["content_type"] == "application/vnd.sentry.items.log+json"
    assert line["level"] == "info"
    assert line["body"] == "Paid 12 for A-7"
    assert attrs(line)["card"] is True
    assert attrs(line)["sentry.message.template"] == "Paid {amount} for {order}"
    assert attrs(line)["sentry.message.parameter.amount"] == 12
    assert attrs(line)["sentry.message.parameter.order"] == "A-7"
    assert attrs(line)["sentry.severity_number"] == 9
    assert "statoss.level" not in attrs(line)


def test_nothing_is_sent_without_enable_logs(start: Start) -> None:
    capture = start()
    statoss.logger.info("Not sent")
    statoss.logger.log("payment-failed", "Not sent either")
    assert sent(capture) == []


def test_enable_logs_in_experiments_counts_too(start: Start) -> None:
    capture = start(_experiments={"enable_logs": True})
    statoss.logger.warning("Sent")
    assert [line["body"] for line in sent(capture)] == ["Sent"]


def test_each_method_logs_at_its_level(start: Start) -> None:
    capture = start(enable_logs=True)
    log = statoss.logger
    log.trace("t")
    log.debug("d")
    log.info("i")
    log.warning("w")
    log.error("e")
    log.fatal("f")
    lines = sent(capture)
    assert [
        (line["body"], line["level"], attrs(line)["sentry.severity_number"]) for line in lines
    ] == [
        ("t", "trace", 1),
        ("d", "debug", 5),
        ("i", "info", 9),
        ("w", "warn", 13),
        ("e", "error", 17),
        ("f", "fatal", 21),
    ]


@pytest.mark.parametrize(
    ("level", "sent_as", "severity", "own"),
    [
        ("payment-failed", "error", 17, "payment-failed"),
        ("slow-query", "warn", 13, "slow-query"),
        ("audit", "trace", 1, "audit"),
        ("page-me", "fatal", 22, "page-me"),
        ("cache.miss", "debug", 6, "cache.miss"),
        ("error", "error", 17, None),
        ("warning", "warn", 13, None),
        ("warn", "warn", 13, None),
        ("critical", "fatal", 21, None),
        ("trace", "trace", 1, None),
    ],
)
def test_own_levels_go_at_their_range_with_statoss_level(
    start: Start, level: str, sent_as: str, severity: int, own: Optional[str]
) -> None:
    capture = start(schema=SCHEMA, enable_logs=True)
    statoss.logger.log(level, "A line")
    [line] = sent(capture)
    assert line["level"] == sent_as
    assert attrs(line)["sentry.severity_number"] == severity
    assert attrs(line).get("statoss.level") == own


def test_the_client_logger_reads_its_schema() -> None:
    capture = Capture()
    client = statoss.init(
        "https://0123456789abcdef0123456789abcdef@ingest.statoss.test/42",
        schema=SCHEMA,
        enable_logs=True,
        transport=capture,
        default_integrations=False,
    )
    client.logger.log(
        "payment-failed", "Card {last4} declined", last4="4242", attributes={"order": 7}
    )
    [line] = sent(capture)
    assert line["level"] == "error"
    assert line["body"] == "Card 4242 declined"
    assert attrs(line)["statoss.level"] == "payment-failed"
    assert attrs(line)["order"] == 7


def test_a_name_the_schema_lacks_is_logged_as_error_with_a_warning_in_debug(
    start: Start, caplog: pytest.LogCaptureFixture
) -> None:
    capture = start(schema=SCHEMA, enable_logs=True, debug=True)
    statoss.logger.log("payment-faild", "Card declined")
    statoss.logger.log("Not A Level", "Bad name")
    lines = sent(capture)
    assert [(line["level"], attrs(line).get("statoss.level")) for line in lines] == [
        ("error", "payment-faild"),
        ("info", None),
    ]
    assert ours(caplog) == [
        "Level 'payment-faild' is not in the schema, so the line is logged as error.",
        "Logged 'Not A Level' as info: use trace, debug, info, warning, error, fatal or a "
        "level name of 1 to 32 lowercase letters, digits, dots, dashes or underscores.",
    ]


def test_without_a_schema_an_own_level_is_logged_as_error(start: Start) -> None:
    capture = start(enable_logs=True)
    statoss.logger.log("payment-failed", "Card declined")
    [line] = sent(capture)
    assert (line["level"], attrs(line)["statoss.level"]) == ("error", "payment-failed")


def test_before_send_log_sees_the_own_level(start: Start) -> None:
    seen: List[Tuple[str, Any]] = []

    def before_send_log(log: Any, hint: Any) -> Any:
        seen.append((log["severity_text"], log["attributes"].get("statoss.level")))
        return None if "secret" in log["body"] else log

    capture = start(schema=SCHEMA, enable_logs=True, before_send_log=before_send_log)
    statoss.logger.log("slow-query", "Slow")
    statoss.logger.info("a secret")
    assert [line["body"] for line in sent(capture)] == ["Slow"]
    assert seen == [("warn", "slow-query"), ("info", None)]


def test_a_line_s_own_attributes_stay_but_statoss_level_is_the_level_s(start: Start) -> None:
    capture = start(schema=SCHEMA, enable_logs=True)
    statoss.logger.log(
        "slow-query", "Slow", attributes={"statoss.level": "other", "sentry.environment": "preview"}
    )
    [line] = sent(capture)
    assert attrs(line)["statoss.level"] == "slow-query"
    assert attrs(line)["sentry.environment"] == "preview"
