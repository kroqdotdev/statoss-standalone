import type { AppKey } from "./keys.ts";
import { type LogRow, chTime9, randomLogId, traceHex } from "./loglines.ts";
import { type NormalizedEvent, userKey } from "./normalize.ts";
import type { OutcomeRow } from "./outcomes.ts";

/**
 * Rows as ClickHouse's JSONEachRow reads them, one JSON object per line,
 * for the tables in schema.sql.
 */

export const TABLE = {
  events: "errors.events",
  feedback: "errors.feedback",
  checkIns: "errors.check_ins",
  outcomes: "errors.outcomes",
  logs: "errors.logs",
} as const;

/** DateTime64(3, 'UTC') as text: `2026-10-07 16:26:03.673`. */
export function chTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 23).replace("T", " ");
}

/** DateTime('UTC') at the start of the minute. */
export function chMinute(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}:00`;
}

/** 32 hex digits as a UUID with dashes. */
export function uuid(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function eventLine(key: AppKey, n: NormalizedEvent): string {
  const e = n.event;
  const handled = e.handled === null ? 2 : e.handled ? 1 : 0;
  return JSON.stringify({
    app_num: key.appNum,
    event_id: uuid(e.eventId),
    // A UInt64 is past what a JS number holds exactly; ClickHouse reads
    // the decimal text.
    group_hash: e.grouping.hash,
    ts: chTime(n.ts),
    received: chTime(Date.parse(e.received)),
    level: e.level,
    type: e.type,
    platform: e.platform,
    environment: e.environment,
    release: e.release,
    title: e.title,
    culprit: e.culprit,
    message: e.message,
    exception_type: e.exceptions.at(-1)?.type ?? "",
    handled,
    user_key: userKey(e.user),
    tags: e.tags,
    sdk_name: e.sdk?.name ?? "",
    sdk_version: e.sdk?.version ?? "",
    retention_days: key.retentionDays,
    body: n.body,
    trace_id: traceOf(e.contexts),
  });
}

/** contexts.trace.trace_id as 32 lower-case hex digits, or empty. */
export function traceOf(contexts: Record<string, unknown>): string {
  const trace = contexts.trace;
  return trace && typeof trace === "object"
    ? traceHex((trace as Record<string, unknown>).trace_id)
    : "";
}

/**
 * A line for errors.logs. `observed`, `pattern` and `pattern_hash` are
 * left to ClickHouse; `id` is random, as decimal text for the UInt64.
 */
export function logLine(key: AppKey, r: LogRow): string {
  return JSON.stringify({
    app_num: key.appNum,
    id: randomLogId(),
    ts: chTime9(r.time),
    severity_number: r.severityNumber,
    severity_text: r.severityText,
    body: r.body,
    service: r.service,
    environment: r.environment,
    release: r.release,
    source: r.source,
    trace_id: r.traceId,
    span_id: r.spanId,
    attributes: Object.fromEntries(r.attributes),
    bytes: r.bytes,
    retention_days: key.logsRetentionDays,
  });
}

export interface FeedbackRow {
  feedbackId: string;
  eventId: string;
  ts: number;
  name: string;
  email: string;
  message: string;
  url: string;
  environment: string;
  release: string;
}

export function feedbackLine(key: AppKey, f: FeedbackRow): string {
  return JSON.stringify({
    app_num: key.appNum,
    feedback_id: uuid(f.feedbackId),
    event_id: f.eventId,
    ts: chTime(f.ts),
    name: f.name,
    email: f.email,
    message: f.message,
    url: f.url,
    environment: f.environment,
    release: f.release,
    retention_days: key.retentionDays,
  });
}

export interface CheckInRow {
  ts: number;
  checkInId: string;
  monitorSlug: string;
  status: string;
  durationSeconds: number;
  environment: string;
}

export function checkInLine(key: AppKey, c: CheckInRow): string {
  return JSON.stringify({
    app_num: key.appNum,
    ts: chTime(c.ts),
    check_in_id: c.checkInId,
    monitor_slug: c.monitorSlug,
    status: c.status,
    duration_seconds: c.durationSeconds,
    environment: c.environment,
    retention_days: key.retentionDays,
  });
}

export function outcomeLine(o: OutcomeRow): string {
  return JSON.stringify({
    app_num: o.app,
    minute: chMinute(o.minute),
    category: o.category,
    outcome: o.outcome,
    reason: o.reason,
    quantity: o.quantity,
  });
}
