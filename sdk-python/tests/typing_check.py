"""Checked by mypy --strict in test_typing.py, never run.

Each `type: ignore` marks a line that must fail to type check; mypy's
warn_unused_ignores fails the test if one of them passes. The rest must pass.
"""

from __future__ import annotations

from typing import Literal

import statoss

LevelName = Literal["payment-failed", "slow-query"]
CategoryName = Literal["billing", "auth"]

schema: statoss.Schema[LevelName, CategoryName] = statoss.define_schema(
    levels={
        "payment-failed": statoss.Level(like="error", label="Payment failed"),
        "slow-query": "warning",
    },
    categories=["billing", "auth"],
    fields={"route": statoss.Field(filterable=True)},
    rules=[statoss.Rule(subject="logger", value="payments", category="billing")],
)

client = statoss.init(dsn=None, schema=schema)
client.capture_exception(ValueError(), level="payment-failed", category="billing")
client.capture_exception(ValueError(), level="error", fields={"route": "/pay", "ms": 2400})
client.capture_message("Search took 2.4 s", "slow-query", "auth")
client.capture_message("Search took 2.4 s", level="warning")
client.set_category("auth")
client.set_category(None)

client.logger.log("payment-failed", "Card {last4} declined", last4="4242")
client.logger.log("warning", "Slow", attributes={"ms": 2400})
client.logger.log("warn", "Slow")
client.logger.log("trace", "Entered")
client.logger.info("Paid {amount}", amount=12, attributes={"order": 7})
client.logger.warning("Slow")
statoss.logger.log("anything", "Read")

client.logger.log("payment-faild", "Card declined")  # type: ignore[arg-type]
client.logger.log("verbose", "Entered")  # type: ignore[arg-type]
client.capture_exception(ValueError(), level="payment-faild")  # type: ignore[arg-type]
client.capture_exception(ValueError(), category="biling")  # type: ignore[arg-type]
client.capture_message("x", "slow")  # type: ignore[arg-type]
client.set_category("search")  # type: ignore[arg-type]

Typed = statoss.Schema[LevelName, CategoryName]
level_misspelt: Typed = statoss.define_schema(levels={"payment-faild": "error"})  # type: ignore[dict-item]
category_misspelt: Typed = statoss.define_schema(categories=["billing", "authh"])  # type: ignore[list-item]

statoss.Level(like="loud")  # type: ignore[arg-type]
statoss.Level(like="error", color="pink")  # type: ignore[arg-type]
statoss.Field(type="json")  # type: ignore[arg-type]
statoss.Rule(subject="path", value="x", level="error")  # type: ignore[arg-type]
statoss.define_schema(levels={"x": "loud"})  # type: ignore[dict-item]

# Without the Literal names, any name passes, as at run time.
loose = statoss.init(schema=statoss.define_schema(levels={"payment-failed": "error"}))
loose.capture_message("x", level="anything")
plain = statoss.init("https://key@ingest.example.com/1", debug=True, environment="staging")
plain.capture_message("x", level="anything", category="anything")
statoss.capture_exception(ValueError(), level="anything", category="anything")
