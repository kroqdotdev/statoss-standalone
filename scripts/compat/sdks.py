"""
PagerDuty's and Opsgenie's official Python SDKs against a running
StatOSS: each opens, acknowledges and resolves an alert through its own
calls and reads our answers. Run by scripts/compat/check.sh.

STATOSS_BASE is the app (http://localhost:3222); STATOSS_KEY a source's key.
"""

import os
import sys

import opsgenie_sdk
import pagerduty

BASE = os.environ["STATOSS_BASE"].rstrip("/")
KEY = os.environ["STATOSS_KEY"]
GENIE = f"{KEY[:8]}-{KEY[8:12]}-{KEY[12:16]}-{KEY[16:20]}-{KEY[20:]}"


def check(what, ok):
    print(("ok   " if ok else "FAIL ") + what)
    if not ok:
        sys.exit(1)


# PagerDuty: the SDK only takes an https base URL, and the check runs over
# plain http on this machine, so the URL is set beneath its setter.
pd = pagerduty.EventsApiV2Client(KEY)
pd._url = f"{BASE}/api/intake/pagerduty"
key = pd.trigger(
    "Disk full on db2",
    "db2",
    dedup_key="py-disk",
    severity="error",
    custom_details={"disk": "/var 97%"},
)
check("pagerduty trigger returns the dedup key", key == "py-disk")
check("pagerduty acknowledge", pd.acknowledge("py-disk") == "py-disk")
check("pagerduty resolve", pd.resolve("py-disk") == "py-disk")
pd.send_change_event(payload={"summary": "Deployed 4.0.1 from Python", "source": "ci"})
check("pagerduty change event", True)

# Opsgenie: the base URL is the host the SDK adds /v2/alerts to.
conf = opsgenie_sdk.configuration.Configuration()
conf.api_key["Authorization"] = GENIE
conf.api_key_prefix["Authorization"] = "GenieKey"
conf.host = f"{BASE}/api/intake/opsgenie"
alerts = opsgenie_sdk.AlertApi(api_client=opsgenie_sdk.api_client.ApiClient(configuration=conf))

made = alerts.create_alert(
    create_alert_payload=opsgenie_sdk.CreateAlertPayload(
        message="Queue stuck on worker",
        alias="py-queue",
        priority="P2",
        entity="worker",
        description="Jobs waiting: 4,210",
        tags=["queue"],
    )
)
check("opsgenie create answers with a request id", bool(made.request_id))
status = alerts.get_request_status(request_id=made.request_id)
check("opsgenie request status says it was created", status.data.is_success and status.data.alias == "py-queue")
alerts.acknowledge_alert(
    identifier="py-queue",
    identifier_type="alias",
    acknowledge_alert_payload=opsgenie_sdk.AcknowledgeAlertPayload(user="py", note="On it"),
)
alerts.add_note(
    identifier="py-queue",
    identifier_type="alias",
    add_note_to_alert_payload=opsgenie_sdk.AddNoteToAlertPayload(note="Restarted the worker"),
)
closed = alerts.close_alert(
    identifier="py-queue",
    identifier_type="alias",
    close_alert_payload=opsgenie_sdk.CloseAlertPayload(note="Drained"),
)
status = alerts.get_request_status(request_id=closed.request_id)
check("opsgenie close by alias", status.data.is_success and status.data.status == "Closed")
