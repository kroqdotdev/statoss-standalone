from __future__ import annotations

from typing import Any, Callable, Dict, Iterator, List

import pytest
import sentry_sdk
import sentry_sdk.scope
from sentry_sdk.envelope import Envelope
from sentry_sdk.transport import Transport

import statoss
import statoss._client

DSN = "https://0123456789abcdef0123456789abcdef@ingest.statoss.test/42"


class Capture(Transport):
    """Keeps each event, and each log item's header and lines, instead of sending them."""

    def __init__(self) -> None:
        super().__init__()
        self.events: List[Dict[str, Any]] = []
        self.log_items: List[Dict[str, Any]] = []

    def capture_envelope(self, envelope: Envelope) -> None:
        event = envelope.get_event()
        if event is not None:
            self.events.append(event)
        for item in envelope.items:
            if item.type == "log":
                self.log_items.append({"headers": item.headers, "payload": item.payload.json})

    @property
    def logs(self) -> List[Dict[str, Any]]:
        """Every log line sent, in order."""
        return [line for item in self.log_items for line in item["payload"]["items"]]

    @property
    def event(self) -> Dict[str, Any]:
        assert len(self.events) == 1, self.events
        return self.events[0]


@pytest.fixture(autouse=True)
def fresh_sdk() -> Iterator[None]:
    """Each test starts with no client and empty scopes."""
    yield
    sentry_sdk.get_client().close()
    sentry_sdk.scope._global_scope = None
    sentry_sdk.scope._isolation_scope.set(None)
    sentry_sdk.scope._current_scope.set(None)
    statoss._client._current = statoss.Client()


@pytest.fixture
def start() -> Callable[..., Capture]:
    """statoss.init with a capturing transport; returns the transport."""

    def start(**options: Any) -> Capture:
        transport = Capture()
        options.setdefault("default_integrations", False)
        statoss.init(DSN, transport=transport, **options)
        return transport

    return start
