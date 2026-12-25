#!/usr/bin/env bash
# The compatibility check: real senders against a running StatOSS. Real
# Prometheus Alertmanager fires and resolves an alert through its
# PagerDuty and Opsgenie receivers, pointed at our URLs, then PagerDuty's
# and Opsgenie's official Python SDKs go through their calls
# (scripts/compat/sdks.py). Each must leave the alerts it should.
#
# Needs: STATOSS_BASE (the app, e.g. http://localhost:3222), STATOSS_KEY (a
# source's key, from scripts/compat/source.ts), DB_PATH (the app's
# database, to read the outcome), ALERTMANAGER (the binary) and PYTHON (a
# Python with opsgenie-sdk and pagerduty installed).
set -euo pipefail

: "${STATOSS_BASE:?}" "${STATOSS_KEY:?}" "${DB_PATH:?}" "${ALERTMANAGER:?}" "${PYTHON:?}"
key=$STATOSS_KEY
genie="${key:0:8}-${key:8:4}-${key:12:4}-${key:16:4}-${key:20}"
work=$(mktemp -d)
trap 'kill "${am_pid:-}" 2>/dev/null || true; rm -rf "$work"' EXIT

# Reads the alerts table: the number of rows matching a WHERE clause.
count() {
  node -e '
    const db = new (require("better-sqlite3"))(process.argv[1], { readonly: true });
    console.log(db.prepare("SELECT COUNT(*) AS n FROM alert WHERE " + process.argv[2]).get().n);
  ' "$DB_PATH" "$1"
}

# Waits up to 20 seconds for a WHERE clause to match a row.
wait_for() {
  for _ in $(seq 1 40); do
    [ "$(count "$1")" -gt 0 ] && { echo "ok   $2"; return 0; }
    sleep 0.5
  done
  echo "FAIL $2"
  exit 1
}

cat > "$work/am.yml" <<YAML
route:
  receiver: statoss
  group_wait: 1s
  group_interval: 2s
  repeat_interval: 1h
receivers:
  - name: statoss
    pagerduty_configs:
      - routing_key: ${key}
        url: ${STATOSS_BASE}/api/intake/pagerduty/v2/enqueue
    opsgenie_configs:
      - api_key: ${genie}
        api_url: ${STATOSS_BASE}/api/intake/opsgenie/
        update_alerts: true
YAML
"$ALERTMANAGER" --config.file="$work/am.yml" --storage.path="$work/data" \
  --web.listen-address=127.0.0.1:19093 --cluster.listen-address= \
  >"$work/am.log" 2>&1 &
am_pid=$!
for _ in $(seq 1 40); do
  curl -sf http://127.0.0.1:19093/-/ready >/dev/null && break
  sleep 0.5
done

fire() {
  curl -sf -X POST http://127.0.0.1:19093/api/v2/alerts \
    -H 'content-type: application/json' \
    -d "[{\"labels\":{\"alertname\":\"CompatCheck\",\"severity\":\"critical\"},\"annotations\":{\"summary\":\"Latency over 2s\"},\"$1\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}]" >/dev/null
}

fire startsAt
wait_for "via IN ('pagerduty','opsgenie') AND summary LIKE '%CompatCheck%' AND status = 'triggered'" \
  "alertmanager opens an alert"
# Both receivers send under the same group key, so they meet on one alert.
wait_for "summary LIKE '%CompatCheck%' AND count >= 2" \
  "alertmanager's pagerduty and opsgenie receivers both reach it"
fire endsAt
wait_for "summary LIKE '%CompatCheck%' AND status = 'resolved'" \
  "alertmanager resolves it"
if grep -q 'level=ERROR' "$work/am.log"; then
  grep 'level=ERROR' "$work/am.log"
  echo "FAIL alertmanager logged errors"
  exit 1
fi

"$PYTHON" "$(dirname "$0")/sdks.py"
wait_for "dedup_key = 'py-disk' AND status = 'resolved'" "the pagerduty sdk's alert is resolved"
wait_for "dedup_key = 'py-queue' AND status = 'resolved'" "the opsgenie sdk's alert is closed"
