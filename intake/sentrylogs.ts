import {
  type Attr,
  type Draft,
  draft,
  otelSeverity,
  parseLogTime,
} from "./loglines.ts";
import { jsonRecord } from "./otlp.ts";

/**
 * Sentry's logs (develop.sentry.dev/sdk/telemetry/logs): a `log` envelope
 * item holds `{"items": [...]}`, each line with `timestamp` (seconds),
 * `trace_id`, `span_id`, `level`, `body`, `severity_number` and
 * `attributes` as `{"key": {"value": ..., "type": "string"}}`. The older
 * `otel_log` item holds one record in OpenTelemetry's JSON.
 */

/** Lines a `log` item may hold, as the protocol says. */
export const LOG_ITEM_MAX = 100;

type Json = Record<string, unknown>;

/** A `log` item's lines, or null when it is not one; the first `max` are read. */
export function readSentryLogs(
  payload: Buffer,
  max: number,
): { total: number; lines: (Draft | null)[] } | null {
  let root: unknown;
  try {
    root = JSON.parse(payload.toString("utf8"));
  } catch {
    return null;
  }
  const items = obj(root)?.items;
  if (!Array.isArray(items)) return null;
  const lines: (Draft | null)[] = [];
  for (const item of items.slice(0, max)) {
    const o = obj(item);
    lines.push(o ? sentryLine(o) : null);
  }
  return { total: items.length, lines };
}

/** One `otel_log` item, or null when it does not read. */
export function readOtelLog(payload: Buffer): Draft | null {
  let root: unknown;
  try {
    root = JSON.parse(payload.toString("utf8"));
  } catch {
    return null;
  }
  const o = obj(root);
  if (!o) return null;
  const d = jsonRecord(o);
  d.source = "sentry";
  return d;
}

export function sentryLine(o: Json): Draft {
  const attributes: Attr[] = [];
  let severityNumber = otelSeverity(o.severity_number);
  const raw = obj(o.attributes);
  if (raw)
    for (const key of Object.keys(raw)) {
      const value = attributeValue(raw[key]);
      // The Python SDK's copies of the level, which the columns hold.
      if (key === "sentry.severity_number") {
        if (!severityNumber) severityNumber = otelSeverity(value);
        continue;
      }
      if (key === "sentry.severity_text") continue;
      // The SDK's own ordering counter for lines sharing a timestamp.
      if (key === "sentry.timestamp.sequence") continue;
      attributes.push([key, value]);
    }
  return draft("sentry", {
    time: parseLogTime(o.timestamp),
    severityNumber,
    severityText: typeof o.level === "string" ? o.level : "",
    body: o.body ?? "",
    traceId: o.trace_id ?? "",
    spanId: o.span_id ?? "",
    attributes,
  });
}

/** `{"value": v, "type": t}` as `v`; a plain value as it is. */
function attributeValue(v: unknown): unknown {
  const o = obj(v);
  return o && "value" in o ? o.value : v;
}

function obj(v: unknown): Json | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}
