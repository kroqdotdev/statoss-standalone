import type { AppKey } from "./keys.ts";
import { type Buckets, type DailyBytes, dailyCapRetry } from "./limits.ts";
import { type Draft, type LogRow, finishLine } from "./loglines.ts";
import type { Outcomes } from "./outcomes.ts";
import { TABLE, logLine } from "./rows.ts";
import type { Writer } from "./writer.ts";

/**
 * What every way in does with the lines it read: a
 * team's daily cap, the logs' own writer
 * budget and the app's rate are decided before a line is normalized, so
 * refused lines cost little; then each line is finished, written and
 * counted. Outcomes count `log_item`
 * (lines) and `log_byte` (bytes as stored when taken, as sent when
 * refused).
 */

/** Lines read from one body; the rest are counted as invalid, too_many_lines. */
export const LOG_LINES_MAX = 5_000;
/** Lines a minute per app. */
export const LOGS_RATE_PER_MINUTE = 60_000;
/**
 * Bytes of rows the logs' writer may hold, apart from the errors' 128 MiB
 * (writer.ts); past it intake answers 503, so a flood of logs never
 * pushes out error events.
 */
export const LOGS_WRITER_BUDGET = 64 * 1024 * 1024;
/** Of the 96 MiB of bodies being read (decompress.ts), what log bodies may hold. */
export const LOGS_BODY_BUDGET = 48 * 1024 * 1024;
/**
 * Batches suited to logs: many small rows, once a second. 8 MiB rather
 * than the errors' 16, since live tail shows a row once its `observed`
 * (stamped as the insert runs) is TAIL_SETTLE_MS old, so an insert must
 * end well within that: a 16 MiB insert took up to
 * 941 ms, an 8 MiB one up to 564 ms. Below about
 * 8 MiB a second (700 GB a day) batches are cut by the second anyway.
 */
export const LOGS_BATCH_ROWS = 20_000;
export const LOGS_BATCH_BYTES = 8 * 1024 * 1024;
export const LOGS_MAX_ROWS = 500_000;

export interface LogStats {
  lines: number;
  bytes: number;
  refused: number;
  invalid: number;
  filtered: number;
  busy: number;
}

export function newLogStats(): LogStats {
  return { lines: 0, bytes: 0, refused: 0, invalid: 0, filtered: 0, busy: 0 };
}

export interface LogDeps {
  /** The logs' own writer, apart from the errors'. */
  writer: Writer;
  daily: DailyBytes;
  buckets: Buckets;
  outcomes: Outcomes;
  stats: LogStats;
  /** LOGS_WRITER_BUDGET unless set (the tests). */
  budget?: number;
}

export interface LogBatch {
  /** Lines the body or item held, read or not. */
  total: number;
  /** The lines read, at most LOG_LINES_MAX; null for one that did not read. */
  lines: (Draft | null)[];
  /** The body's (or item's) size as sent, for refused lines' log_byte. */
  rawBytes: number;
}

export type LogRefusal = {
  status: 429 | 503;
  reason: "daily_cap" | "rate" | "busy";
  retryAfter: number;
  detail: string;
};

export interface LogResult {
  accepted: number;
  /** Lines not kept: past the line limit, unreadable or too old. */
  rejected: number;
  /** Why, for OTLP's partial_success. */
  why: string;
  refusal: LogRefusal | null;
}

export interface LogOptions {
  received: number;
  /** Count busy refusals as lost (Sentry's SDKs do not send them again). */
  countBusy?: boolean;
}

/** True when the logs' writer already holds its budget: answer 503 unread. */
export function logsBusy(deps: LogDeps): boolean {
  return deps.writer.bytes >= (deps.budget ?? LOGS_WRITER_BUDGET);
}

export function busyRefusal(): LogRefusal {
  return {
    status: 503,
    reason: "busy",
    retryAfter: 1,
    detail: "busy, try again shortly",
  };
}

export function takeLogs(
  batch: LogBatch,
  key: AppKey,
  deps: LogDeps,
  options: LogOptions,
): LogResult {
  const { received } = options;
  const { outcomes, stats } = deps;
  const app = key.appNum;
  const count = (
    category: string,
    outcome: string,
    reason: string,
    n: number,
  ) => outcomes.add(app, category, outcome, reason, n, received);
  const read = batch.lines.length;
  const over = Math.max(0, batch.total - read);
  if (over) {
    count("log_item", "invalid", "too_many_lines", over);
    stats.invalid += over;
  }
  const refuse = (refusal: LogRefusal, counted: boolean): LogResult => {
    if (counted) {
      count("log_item", "rate_limited", refusal.reason, read);
      count("log_byte", "rate_limited", refusal.reason, batch.rawBytes);
      stats.refused += read;
    } else stats.busy += read;
    return { accepted: 0, rejected: over, why: "", refusal };
  };
  if (read === 0)
    return {
      accepted: 0,
      rejected: over,
      why: over ? `more than ${LOG_LINES_MAX} lines` : "",
      refusal: null,
    };

  if (!deps.daily.allows(key.teamId, key.logsDailyBytes, received))
    return refuse(
      {
        status: 429,
        reason: "daily_cap",
        retryAfter: dailyCapRetry(received),
        detail: "daily log cap reached",
      },
      true,
    );
  if (logsBusy(deps)) return refuse(busyRefusal(), options.countBusy ?? false);
  const bucket = `${app}:logs`;
  const wait = deps.buckets.takeMany(
    bucket,
    LOGS_RATE_PER_MINUTE,
    read,
    received,
  );
  if (wait)
    return refuse(
      { status: 429, reason: "rate", retryAfter: wait, detail: "rate limited" },
      true,
    );

  const rows: string[] = [];
  let bytes = 0;
  let rowBytes = 0;
  let invalid = 0;
  let old = 0;
  const ctx = { received, retentionDays: key.logsRetentionDays };
  for (const d of batch.lines) {
    if (!d) {
      invalid++;
      continue;
    }
    const row: LogRow | "too_old" = finishLine(d, ctx);
    if (row === "too_old") {
      old++;
      continue;
    }
    const line = logLine(key, row);
    rows.push(line);
    bytes += row.bytes;
    rowBytes += line.length;
  }

  // The budget again, now that the rows' size is known; the first batch
  // into an empty writer always goes.
  const budget = deps.budget ?? LOGS_WRITER_BUDGET;
  if (deps.writer.bytes > 0 && deps.writer.bytes + rowBytes > budget) {
    deps.buckets.giveBack(bucket, LOGS_RATE_PER_MINUTE, read);
    return refuse(busyRefusal(), options.countBusy ?? false);
  }

  for (const line of rows)
    deps.writer.push(TABLE.logs, { line, app, category: "log_item" });
  if (rows.length) {
    count("log_item", "accepted", "", rows.length);
    count("log_byte", "accepted", "", bytes);
    deps.daily.add(key.teamId, bytes, received);
  }
  if (invalid) count("log_item", "invalid", "invalid_line", invalid);
  if (old) count("log_item", "filtered", "too_old", old);
  stats.lines += rows.length;
  stats.bytes += bytes;
  stats.invalid += invalid;
  stats.filtered += old;
  const why = [
    over ? `more than ${LOG_LINES_MAX} lines` : "",
    invalid ? `${invalid} unreadable` : "",
    old ? `${old} older than the team keeps` : "",
  ]
    .filter(Boolean)
    .join("; ");
  return {
    accepted: rows.length,
    rejected: over + invalid + old,
    why,
    refusal: null,
  };
}
