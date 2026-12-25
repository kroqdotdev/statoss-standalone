import type { Values } from "./args.ts";
import { appFor, connect, type Io } from "./context.ts";
import { CliError } from "./errors.ts";

/**
 * statoss logs tail and statoss logs search, through the REST API's
 * GET /api/v1/logs/tail and GET /api/v1/logs.
 */

/** A log line as the API answers it. */
export interface LogLine {
  id: string;
  appId: string;
  appSlug: string;
  /** ISO, with up to 9 fraction digits. */
  time: string;
  /** OpenTelemetry's 1 to 24. */
  severity: number;
  level: string;
  levelLabel: string;
  body: string;
  service: string | null;
  environment: string | null;
  release: string | null;
  source: string | null;
  traceId: string | null;
  spanId: string | null;
  attributes: Record<string, unknown>;
  pattern: string | null;
}

export const TAIL_EVERY_MS = 2000;
export const LIMIT_DEFAULT = 100;
export const LIMIT_MAX = 1000;
/** The most one page asks for; the API may answer with fewer. */
const PAGE = 100;
const SINCE_DEFAULT = "24h";
/** What the API takes as a range; other spans are sent as from and to. */
const RANGES = ["1h", "24h", "7d", "14d", "30d"];
/** The longest a search covers; the API refuses more. */
const SINCE_MAX_MS = 31 * 24 * 60 * 60_000;

// Colours by severity range: trace and debug dim, warn yellow, error red,
// fatal bold red.
const RESET = "\u001b[0m";
function shade(severity: number): string {
  if (severity >= 21) return "\u001b[1;31m";
  if (severity >= 17) return "\u001b[31m";
  if (severity >= 13) return "\u001b[33m";
  if (severity >= 9) return "\u001b[36m";
  return "\u001b[2m";
}

/**
 * Text from a log line, safe to print: control characters (escape
 * sequences, carriage returns) shown as \u001b and the like, so a line
 * cannot move the cursor or recolour the terminal. Tabs and line breaks stay.
 */
export function printable(text: unknown): string {
  const s = typeof text === "string" ? text : text == null ? "" : String(text);
  return s.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** The time to the millisecond: 2026-10-08T09:41:07.123Z. */
function timeOf(time: string): string {
  return printable(time).replace(/(\.\d{3})\d+/, "$1");
}

/** One log line as the terminal shows it: time, level, service, body. */
export function formatLine(line: LogLine, color: boolean): string {
  const level = printable(line.level || "info").padEnd(5);
  const where = printable(line.service || line.appSlug || "");
  const time = timeOf(line.time);
  const parts = color
    ? [`\u001b[2m${time}${RESET}`, `${shade(line.severity)}${level}${RESET}`]
    : [time, level];
  if (where) parts.push(color ? `\u001b[1m${where}${RESET}` : where);
  parts.push(printable(line.body));
  return parts.join(" ");
}

/** The lines of an answer, or a CliError when it holds none. */
function linesOf(page: unknown): LogLine[] {
  const logs = (page as { logs?: unknown } | null)?.logs;
  if (!Array.isArray(logs))
    throw new CliError("StatOSS answered without a list of lines.");
  return logs.filter((l): l is LogLine => typeof l === "object" && l !== null);
}

/**
 * A line, or any answer, as one line of JSON, safe to print:
 * JSON.stringify escapes only what is below U+0020, so DEL and the C1
 * controls (U+0080 to U+009F, CSI among them) are escaped here, as \u009b
 * and the like.
 */
export function jsonLine(line: unknown): string {
  return JSON.stringify(line).replace(
    /[\u007f-\u009f]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function print(io: Io, lines: LogLine[], values: Values): void {
  for (const line of lines)
    io.out(values.json ? jsonLine(line) : formatLine(line, io.color === true));
}

/** The query string the filters and the search make. */
async function filters(
  query: string | undefined,
  values: Values,
  io: Io,
): Promise<URLSearchParams> {
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  const { app } = await appFor(values, io, false);
  if (app) params.set("apps", app);
  const env = values.env?.trim();
  if (env) params.set("environment", env);
  return params;
}

/** --since as the API takes it: a range, or from and to. */
export function sinceParams(
  since: string | undefined,
  now: number,
): Record<string, string> {
  const raw = (since ?? SINCE_DEFAULT).trim();
  if (RANGES.includes(raw)) return { range: raw };
  const m = /^(\d{1,6})(s|m|h|d)$/.exec(raw);
  let from: number;
  if (m) {
    const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[
      m[2] as "s" | "m" | "h" | "d"
    ];
    from = now - Number(m[1]) * unit;
  } else if (/^\d{4}-\d\d-\d\d/.test(raw) && !Number.isNaN(Date.parse(raw))) {
    from = Date.parse(raw);
  } else {
    throw new CliError(
      `--since takes a span such as 15m, 1h or 7d, or a time such as 2026-10-08T09:00:00Z; not ${raw}.`,
    );
  }
  if (from >= now) throw new CliError("--since is in the future.");
  if (now - from > SINCE_MAX_MS)
    throw new CliError("A search covers at most 31 days.");
  return {
    from: new Date(from).toISOString(),
    to: new Date(now).toISOString(),
  };
}

function limitOf(raw: string | undefined): number {
  if (raw === undefined) return LIMIT_DEFAULT;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > LIMIT_MAX)
    throw new CliError(
      `--limit is a whole number from 1 to ${LIMIT_MAX}; not ${raw}.`,
    );
  return n;
}

/**
 * statoss logs search: the lines a search finds, newest first, following
 * the API's cursor until --limit lines are printed.
 */
export async function logsSearch(
  query: string,
  values: Values,
  io: Io,
  now = Date.now(),
): Promise<number> {
  const limit = limitOf(values.limit);
  const params = await filters(query, values, io);
  for (const [k, v] of Object.entries(sinceParams(values.since, now)))
    params.set(k, v);
  const client = connect(values, io, "any");
  let printed = 0;
  let cursor: string | null = null;
  do {
    params.set("limit", String(Math.min(PAGE, limit - printed)));
    if (cursor) params.set("cursor", cursor);
    const page: { logs: LogLine[]; cursor: string | null } =
      await client.request("GET", `/api/v1/logs?${params}`, {
        idempotent: true,
      });
    const lines = linesOf(page).slice(0, limit - printed);
    print(io, lines, values);
    printed += lines.length;
    cursor =
      lines.length > 0 && typeof page.cursor === "string" ? page.cursor : null;
  } while (cursor && printed < limit);
  if (printed === 0 && !values.json) io.err("No lines found.");
  return 0;
}

/** Waits ms, or less when the signal aborts. */
function pause(io: Io, ms: number): Promise<void> {
  if (io.sleep) return io.sleep(ms);
  const signal = io.signal;
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

/** Whether an error ends the tail: a refusal does, the network or the server's trouble does not. */
function ends(err: unknown): boolean {
  if (!(err instanceof CliError)) return true;
  const status = err.status;
  return (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

/**
 * statoss logs tail: the newest 50 lines, oldest first, then the lines
 * after them every 2 seconds until Ctrl-C. A failed poll is reported and
 * tried again; a refusal (a bad key, a bad search) ends it.
 */
export async function logsTail(
  query: string | undefined,
  values: Values,
  io: Io,
): Promise<number> {
  const params = await filters(query, values, io);
  const client = connect(values, io, "any");
  let after: string | null = null;
  let failing = false;
  while (!io.signal?.aborted) {
    if (after) params.set("after", after);
    try {
      const page: { logs: LogLine[]; after: string } = await client.request(
        "GET",
        `/api/v1/logs/tail?${params}`,
        { idempotent: true, timeoutMs: 30_000, signal: io.signal },
      );
      print(io, linesOf(page), values);
      if (typeof page.after === "string" && page.after) after = page.after;
      if (failing) io.err("Reached StatOSS again.");
      failing = false;
    } catch (err) {
      if (io.signal?.aborted) break;
      if (ends(err)) throw err;
      if (!failing)
        io.err(
          `${err instanceof Error ? err.message : String(err)} Trying again every ${TAIL_EVERY_MS / 1000} seconds.`,
        );
      failing = true;
    }
    await pause(io, TAIL_EVERY_MS);
  }
  return 0;
}
