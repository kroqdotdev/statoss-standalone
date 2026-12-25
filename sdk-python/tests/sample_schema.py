"""A schema using every setting, and the constants the server must share.

`uv run python tests/sample_schema.py` writes both to tests/fixtures (then
`pnpm prettier --write sdk-python/tests/fixtures` from the repository root),
where test_schema.py checks them against the package and
src/lib/python-sdk-schema.test.ts against the server (readDesired and the
lists in src/lib/app-schema.ts), so the two stay in step.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict

import statoss
from statoss import _schema

FIXTURES = Path(__file__).parent / "fixtures"


def sample() -> statoss.Schema[str, str]:
    return statoss.define_schema(
        levels={
            "payment-failed": statoss.Level(like="error", label="Payment failed", color="crimson"),
            "slow-query": "warning",
            "audit.read": statoss.Level(like="trace", severity=3),
            "page_me": statoss.Level(severity=22),
            "error": statoss.Level(label="Error", color="red"),
            "info": "info",
        },
        categories={
            "billing": statoss.Category(label="Billing", color="plum", owner="ana@example.com"),
            "auth": statoss.Category(),
            "legacy": statoss.Category(hidden=True),
        },
        fields={
            "route": statoss.Field(label="Route", filterable=True),
            "duration_ms": statoss.Field(type="number", unit="ms", label="Duration"),
            "Customer Tier": statoss.Field(type="text", filterable=False),
        },
        rules=[
            statoss.Rule(subject="logger", value="payments", category="billing"),
            statoss.Rule(
                subject="tag", tag_key="db", match="starts", value="pg", level="slow-query"
            ),
            statoss.Rule(
                subject="exception",
                match="contains",
                value="Timeout",
                level="error",
                category="auth",
            ),
        ],
    )


def constants() -> Dict[str, Any]:
    return {
        "colors": list(_schema.SCHEMA_COLORS),
        "likes": list(_schema.LIKES),
        "severityRanges": {k: list(v) for k, v in _schema.SEVERITY_RANGES.items()},
        "builtinLevels": _schema.BUILTIN_LEVELS,
        "fieldTypes": list(_schema.FIELD_TYPES),
        "ruleSubjects": list(_schema.RULE_SUBJECTS),
        "ruleMatches": list(_schema.RULE_MATCHES),
        "keyMax": _schema.KEY_MAX,
        "caps": _schema.CAPS,
        "rulesMax": _schema.RULES_MAX,
        "labelMax": _schema.LABEL_MAX,
        "unitMax": _schema.UNIT_MAX,
        "ruleValueMax": _schema.RULE_VALUE_MAX,
        "levelTag": statoss.LEVEL_TAG,
        "categoryTag": statoss.CATEGORY_TAG,
    }


def write() -> None:
    FIXTURES.mkdir(exist_ok=True)
    for name, data in (("desired.json", sample().to_desired()), ("constants.json", constants())):
        (FIXTURES / name).write_text(json.dumps(data, indent=2) + "\n")


if __name__ == "__main__":
    write()
