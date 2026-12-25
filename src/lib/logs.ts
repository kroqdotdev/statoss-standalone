import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import {
  issue as issueTable,
  issueHash,
  type App,
  type Issue,
} from "@/db/schema";
import { ApiError } from "./api";
import { SEVERITY_RANGES, cachedLookup, type SchemaLookup } from "./app-schema";
import {
  clickhouse,
  READ_MEMORY,
  READ_SECONDS,
  type ChParams,
} from "./clickhouse";
import { dashedId, eventIdOf } from "./issue-events";
import {
  LOG_LEVELS,
  logWhere,
  parseLogQuery,
  rangeOfSeverity,
  type LogLevelLike,
  type LogQuery,
} from "./log-query";
import { volumeStep } from "./volume";

export { volumeStep };

/**
 * Reading logs: the one data layer the Logs area, the API,
 * the MCP and the CLI (through the API) read lines with. Every query names
 * the apps' numbers, binds its values, bounds its time so ClickHouse reads
 * only the days it needs, caps the rows it answers with and stops after
 * QUERY_SECONDS. ClickHouse missing or failing is one 503 that says nothing
 * of the store; a search too heavy to answer in time is a 422 that says to
 * narrow it.
 */

// Limits

/**
 * Seconds ClickHouse may spend on any one query here: the client sends
 * every read with this limit (READ_SETTINGS in clickhouse.ts).
 */
export const QUERY_SECONDS = READ_SECONDS;
/** Apps one search covers at most; the caller resolves them. */
export const LOG_APPS_MAX = 50;
/** The longest time a search covers. */
export const LOG_RANGE_MAX_MS = 31 * 24 * 60 * 60_000;
export const LOG_LIMIT_DEFAULT = 50;
export const LOG_LIMIT_MAX = 100;
/** Lines a tail answers at most, and without a token, how many it starts with. */
export const TAIL_MAX = 500;
export const TAIL_FIRST = 50;
/**
 * How long after ClickHouse stamps a line (`observed`) the tail shows it:
 * longer than an insert takes to land, so a slower insert stamped before
 * a line already shown is not passed by. The slowest 8 MiB insert measured
 * took 564 ms.
 */
export const TAIL_SETTLE_MS = 3_000;
/** How far back a tail without a token looks for its first lines. */
export const TAIL_FIRST_WINDOW_MS = 60 * 60_000;
/** Facets read at most this many of the newest matching lines. */
export const FACET_SAMPLE = 100_000;
export const FACET_KEYS = 20;
export const FACET_KEY_VALUES = 10;
export const FACET_COLUMN_VALUES = 20;
export const PATTERNS_MAX = 50;
export const CONTEXT_LINES = 25;
export const ISSUE_LOGS_MAX = 100;
/** Without a trace, an issue shows its app's lines this long before its event. */
export const ISSUE_LOGS_BEFORE_MS = 5 * 60_000;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Facets list values of at most this many characters; longer ones count toward their key. */
const FACET_VALUE_MAX = 100;
/** How far either side of a line its trace's errors and lines are looked for. */
const TRACE_WINDOW_MS = DAY;
/** How far either side of a line its neighbours are looked for. */
const CONTEXT_WINDOW_MS = DAY;
const MAX_ID = "18446744073709551615";
const MAX_INT64 = BigInt("9223372036854775807");
const NS_PER_MS = BigInt(1_000_000);
const NS_PER_S = BigInt(1_000_000_000);

/** The filter bar's ranges, as the Logs area offers them. */
export const LOG_RANGES = ["15m", "1h", "24h", "7d", "14d", "30d"] as const;
export type LogRange = (typeof LOG_RANGES)[number];
export const LOG_DEFAULT_RANGE: LogRange = "24h";

const RANGE_MS: Record<LogRange, number> = {
  "15m": 15 * MINUTE,
  "1h": HOUR,
  "24h": DAY,
  "7d": 7 * DAY,
  "14d": 14 * DAY,
  "30d": 30 * DAY,
};

export function logRangeMs(range: LogRange): number {
  return RANGE_MS[range];
}

// Answers when something is wrong

export const LOGS_UNAVAILABLE =
  "Logs are not available right now. Try again shortly.";
export const LOGS_TOO_BROAD =
  "That search reads too many lines to answer in time. Narrow the range or the search.";

const bad = (message: string) => new ApiError(400, message, "bad_request");
const unavailable = () => new ApiError(503, LOGS_UNAVAILABLE, "unavailable");

/** Bytes of memory any one query here may take before ClickHouse stops it. */
export const QUERY_MEMORY = READ_MEMORY;

export const LOGS_BAD_REGEX =
  "That search's regular expression is not one this search reads.";

/**
 * ClickHouse's codes for a query stopped by its limits: too many rows,
 * too slow, out of time, out of memory.
 */
const TOO_BROAD = /\bCode: (158|159|160|241|396)\b/;

/** Whether ClickHouse stopped a query at its limits (time, rows, memory). */
export function isTooBroad(err: unknown): boolean {
  return TOO_BROAD.test(String(err));
}
/** And for a regular expression RE2 could not compile. */
const BAD_REGEX = /\bCode: 427\b/;

/**
 * One query, under the client's time and memory limits; a failure as one
 * of the answers: too broad, a regular expression that does not read, or
 * not available.
 */
async function read<T>(
  what: string,
  sql: string,
  params: ChParams,
): Promise<T[]> {
  const ch = clickhouse();
  if (!ch) throw unavailable();
  try {
    return await ch.query<T>(sql, params);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (isTooBroad(err)) throw new ApiError(422, LOGS_TOO_BROAD, "too_broad");
    if (BAD_REGEX.test(String(err))) throw bad(LOGS_BAD_REGEX);
    console.error(`[logs] ${what} not read`, err);
    throw unavailable();
  }
}

// The search

/** The search box read, or a 400 saying what does not read. */
export function readLogSearch(text: string): LogQuery {
  const parsed = parseLogQuery(text);
  if (!parsed.ok) throw bad(parsed.error);
  return parsed.query;
}

export type LogApp = Pick<App, "id" | "num" | "slug">;

/** Which lines: the apps, an environment and the search. */
export interface LogScope {
  /** Resolved by the caller to the apps it may read; at most LOG_APPS_MAX. */
  apps: LogApp[];
  /** An environment's name; empty or null for every one. */
  environment?: string | null;
  query?: LogQuery | null;
}

/** When: from and to (ms, to not included), or a range back from now. */
export interface LogWindowInput {
  range?: LogRange | null;
  from?: number | null;
  to?: number | null;
}

const given = (v: unknown) => v !== undefined && v !== null;

/** The times a search covers: at most 31 days, from before to. */
export function logWindow(
  w: LogWindowInput,
  now: number,
): { from: number; to: number } {
  if (given(w.from) || given(w.to)) {
    const to = w.to ?? now;
    const from = w.from ?? to - RANGE_MS[LOG_DEFAULT_RANGE];
    if (
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to) ||
      from < 0 ||
      to < 0
    )
      throw bad("from and to are times.");
    if (from >= to) throw bad("from is before to.");
    if (to - from > LOG_RANGE_MAX_MS)
      throw bad("A search covers at most 31 days.");
    return { from, to };
  }
  const range = w.range ?? LOG_DEFAULT_RANGE;
  if (!(LOG_RANGES as readonly string[]).includes(range))
    throw bad(`range is one of ${LOG_RANGES.join(", ")}.`);
  return { from: now - RANGE_MS[range], to: now };
}

/** The apps once each, held to the most a query names. */
function scopeApps<A extends LogApp>(apps: A[], most = LOG_APPS_MAX): A[] {
  const out = new Map<number, A>();
  for (const a of apps) out.set(a.num, a);
  if (out.size > most) throw bad(`Search at most ${most} apps at once.`);
  return [...out.values()];
}

function environmentOf(value: string | null | undefined): string {
  const v = (value ?? "").trim();
  if (v.length > 64) throw bad("environment is at most 64 characters.");
  return v;
}

/** The WHERE for the apps, the environment and the search. */
function scopeSql(
  apps: LogApp[],
  s: LogScope,
): { sql: string; params: ChParams } {
  const w = logWhere(s.query ?? { clauses: [] });
  return {
    sql: `app_num IN {apps:Array(UInt32)}
       AND ({env:String} = '' OR environment = {env:String})
       AND (${w.sql})`,
    params: {
      ...w.params,
      apps: apps.map((a) => a.num),
      env: environmentOf(s.environment),
    },
  };
}

const SPAN = `ts >= fromUnixTimestamp64Milli({from:Int64})
       AND ts < fromUnixTimestamp64Milli({to:Int64})`;

// Lines

/** A line as a list answers it. */
export interface LogResource {
  /** `<ts in nanoseconds>-<id as 16 hex>`. */
  id: string;
  appId: string;
  appSlug: string;
  /** ISO 8601 to the nanosecond. */
  time: string;
  /** OpenTelemetry's 1 to 24. */
  severity: number;
  /** As sent, else the range's word: fatal, error, warning, info, debug, trace. */
  level: string;
  /** The app's own label for the level when it has the level, else the range's name. */
  levelLabel: string;
  body: string;
  service: string;
  environment: string;
  release: string;
  source: string;
  traceId: string;
  spanId: string;
  attributes: Record<string, string>;
  /** The pattern's hash as a decimal string, as `pattern:` takes it. */
  pattern: string;
}

interface LineRow {
  app_num: number;
  lid: string;
  tsn: string;
  sev: number;
  stext: string;
  body: string;
  service: string;
  environment: string;
  release: string;
  source: string;
  trace_id: string;
  span_id: string;
  attributes: Record<string, string>;
  ph: string;
}

/** Aliases that hide no column the WHERE names. */
const LINE = `app_num, toString(id) AS lid,
       toString(toUnixTimestamp64Nano(ts)) AS tsn,
       severity_number AS sev, severity_text AS stext, body, service,
       environment, release, source, trace_id, span_id, attributes,
       toString(pattern_hash) AS ph`;

/** A line's public id from its time in nanoseconds and its id. */
export function logId(tsn: string, id: string): string {
  return `${tsn}-${BigInt(id).toString(16).padStart(16, "0")}`;
}

/** A line's id as its time in nanoseconds and its id, both decimal; null when it does not read. */
export function parseLogId(value: string): { tsn: string; id: string } | null {
  const m = /^(\d{1,19})-([0-9a-f]{16})$/.exec(value.trim().toLowerCase());
  if (!m || BigInt(m[1]) > MAX_INT64) return null;
  return { tsn: BigInt(m[1]).toString(), id: BigInt(`0x${m[2]}`).toString() };
}

/** Nanoseconds since 1970 as ISO 8601 with all nine digits. */
export function nanoIso(tsn: string): string {
  const n = BigInt(tsn);
  const frac = (n % NS_PER_S).toString().padStart(9, "0");
  const secs = new Date(Number(n / NS_PER_MS)).toISOString().slice(0, 19);
  return `${secs}.${frac}Z`;
}

const nanoMs = (tsn: string) => Number(BigInt(tsn) / NS_PER_MS);

const RANGE_NAMES: Record<LogLevelLike, string> = Object.fromEntries(
  SEVERITY_RANGES.map((r) => [r.like, r.name]),
) as Record<LogLevelLike, string>;

/** Labels lines' levels through each app's schema, each app looked up once. */
function labeler(db: Db) {
  const seen = new Map<string, SchemaLookup>();
  return (appId: string, level: string, severity: number): string => {
    let lookup = seen.get(appId);
    if (!lookup) {
      lookup = cachedLookup(db, appId);
      seen.set(appId, lookup);
    }
    return level !== "" && lookup.knowsLevel(level)
      ? lookup.level(level).label
      : RANGE_NAMES[rangeOfSeverity(severity).like];
  };
}

function lines(db: Db, rows: LineRow[], apps: LogApp[]): LogResource[] {
  const byNum = new Map(apps.map((a) => [a.num, a]));
  const label = labeler(db);
  const out: LogResource[] = [];
  for (const r of rows) {
    const a = byNum.get(Number(r.app_num));
    if (!a) continue;
    const severity = Number(r.sev);
    const level = r.stext !== "" ? r.stext : rangeOfSeverity(severity).like;
    out.push({
      id: logId(r.tsn, r.lid),
      appId: a.id,
      appSlug: a.slug,
      time: nanoIso(r.tsn),
      severity,
      level,
      levelLabel: label(a.id, level, severity),
      body: r.body,
      service: r.service,
      environment: r.environment,
      release: r.release,
      source: r.source,
      traceId: r.trace_id,
      spanId: r.span_id,
      attributes: r.attributes ?? {},
      pattern: r.ph,
    });
  }
  return out;
}

// Tokens: opaque to callers, base64url JSON here.

function encodeToken(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function decodeToken(
  value: string | null | undefined,
  refused: () => ApiError,
): Record<string, unknown> | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 200) throw refused();
  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // Refused below.
  }
  throw refused();
}

const isId = (v: unknown): v is string =>
  typeof v === "string" && /^\d{1,20}$/.test(v) && BigInt(v) <= BigInt(MAX_ID);

/** Where a newest-first list goes on from: before this line, by time then id. */
function readCursor(value: string | null | undefined) {
  const refused = () =>
    bad("That cursor does not read: pass the one a list gave, as it was.");
  const c = decodeToken(value, refused);
  if (c === null) return null;
  if (
    typeof c.t !== "string" ||
    !/^\d{1,19}$/.test(c.t) ||
    BigInt(c.t) > MAX_INT64 ||
    !isId(c.i)
  )
    throw refused();
  return { tsn: c.t, id: c.i };
}

/**
 * The cursor that goes on below a line, by its id: the Logs area pages
 * older from the last line it still lists. Null when the id does not read.
 */
export function cursorBefore(lineId: string): string | null {
  const at = parseLogId(lineId);
  return at ? encodeToken({ t: at.tsn, i: at.id }) : null;
}

/** Where a tail goes on from: after this write time (ms) and, at it, this id. */
function readTailToken(value: string | null | undefined) {
  const refused = () =>
    bad("That tail token does not read: pass the one a tail gave, as it was.");
  const c = decodeToken(value, refused);
  if (c === null) return null;
  if (!Number.isSafeInteger(c.o) || (c.o as number) < 0 || !isId(c.i))
    throw refused();
  return { observed: c.o as number, id: c.i };
}

function limitOf(
  value: number | null | undefined,
  fallback: number,
  most: number,
) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > most)
    throw bad(`limit is a whole number from 1 to ${most}.`);
  return value;
}

// Search

export interface LogSearch extends LogScope, LogWindowInput {
  /** The cursor the page before gave. */
  cursor?: string | null;
  /** 1 to 100; 50 when left out. */
  limit?: number | null;
  now?: number;
}

export interface LogList {
  /** Newest first. */
  logs: LogResource[];
  /** For the next page; null after the last. */
  cursor: string | null;
}

/**
 * Where a newest-first search looks, newest first: the last hour, day
 * and week below `top`, then the rest down to `from`. Most searches fill
 * a page from the first, so the rest of the range is never read.
 */
function windowsBelow(top: number, from: number): number[] {
  return [
    ...[HOUR, DAY, 7 * DAY].map((s) => top - s).filter((lo) => lo > from),
    from,
  ];
}

/** Lines that match, newest first, a page at a time by time then id. */
export async function searchLogs(db: Db, s: LogSearch): Promise<LogList> {
  const limit = limitOf(s.limit, LOG_LIMIT_DEFAULT, LOG_LIMIT_MAX);
  const { from, to } = logWindow(s, s.now ?? Date.now());
  const before = readCursor(s.cursor);
  const apps = scopeApps(s.apps);
  if (apps.length === 0) return { logs: [], cursor: null };
  const scope = scopeSql(apps, s);
  const want = limit + 1;
  const found: LineRow[] = [];
  // The cursor's millisecond is read whole; its line and those before it
  // in that millisecond are left out by time then id.
  let hi = before ? Math.min(to, nanoMs(before.tsn) + 1) : to;
  for (const lo of windowsBelow(hi, from)) {
    if (hi <= from) break;
    const rows = await read<LineRow>(
      "log search",
      `SELECT ${LINE}
       FROM errors.logs
       WHERE ${scope.sql}
         AND ${SPAN}
         ${before ? KEYSET_BEFORE : ""}
       ORDER BY ts DESC, id DESC
       LIMIT {lim:UInt32}`,
      {
        ...scope.params,
        from: lo,
        to: hi,
        lim: want - found.length,
        ...(before ? { cts: before.tsn, cid: before.id } : {}),
      },
    );
    found.push(...rows);
    if (found.length >= want) break;
    hi = lo;
  }
  const page = found.slice(0, limit);
  const last = page[page.length - 1];
  return {
    logs: lines(db, page, apps),
    cursor:
      found.length > limit && last
        ? encodeToken({ t: last.tsn, i: last.lid })
        : null,
  };
}

const KEYSET_BEFORE = `AND ts <= fromUnixTimestamp64Nano({cts:Int64})
         AND (ts < fromUnixTimestamp64Nano({cts:Int64}) OR id < {cid:UInt64})`;

// Live tail

export interface LogTailInput extends LogScope {
  /** The token the tail before gave; none to start. */
  after?: string | null;
  /** 1 to 500; 500 with a token, 50 without. */
  limit?: number | null;
}

export interface LogTail {
  /** Oldest first. */
  logs: LogResource[];
  /** For the next call. */
  after: string;
}

interface TailRow extends LineRow {
  om: string;
}

/**
 * Lines ClickHouse wrote after the token, in the order it wrote them,
 * oldest first. Without a token, the newest lines of the last hour and a
 * token to go on from. Lines written at one moment are taken in id order,
 * so a token in the middle of a batch goes on where it stopped.
 */
export async function tailLogs(db: Db, t: LogTailInput): Promise<LogTail> {
  const after = readTailToken(t.after);
  const limit = limitOf(t.limit, after ? TAIL_MAX : TAIL_FIRST, TAIL_MAX);
  const apps = scopeApps(t.apps);
  const scope = scopeSql(apps, t);
  const token = (r: { om: string | number; lid: string }) =>
    encodeToken({ o: Number(r.om), i: r.lid });
  if (after === null) {
    const [clock] = await read<{ now: string }>(
      "clock",
      "SELECT toUnixTimestamp64Milli(now64(3)) AS now",
      {},
    );
    const upto = Number(clock?.now ?? Date.now()) - TAIL_SETTLE_MS;
    const start = { om: upto, lid: MAX_ID };
    if (apps.length === 0) return { logs: [], after: token(start) };
    const rows = await read<TailRow>(
      "log tail",
      `SELECT ${LINE}, toUnixTimestamp64Milli(observed) AS om
       FROM errors.logs
       WHERE ${scope.sql}
         AND observed >= fromUnixTimestamp64Milli({since:Int64})
         AND observed <= fromUnixTimestamp64Milli({upto:Int64})
       ORDER BY observed DESC, id DESC
       LIMIT {lim:UInt32}`,
      {
        ...scope.params,
        since: upto - TAIL_FIRST_WINDOW_MS,
        upto,
        lim: limit,
      },
    );
    rows.reverse();
    return {
      logs: lines(db, rows, apps),
      after: token(rows[rows.length - 1] ?? start),
    };
  }
  if (apps.length === 0) return { logs: [], after: t.after! };
  const rows = await read<TailRow>(
    "log tail",
    `SELECT ${LINE}, toUnixTimestamp64Milli(observed) AS om
     FROM errors.logs
     WHERE ${scope.sql}
       AND observed >= fromUnixTimestamp64Milli({o:Int64})
       AND (observed > fromUnixTimestamp64Milli({o:Int64}) OR id > {oid:UInt64})
       AND observed <= now64(3) - toIntervalMillisecond({settle:UInt32})
     ORDER BY observed ASC, id ASC
     LIMIT {lim:UInt32}`,
    {
      ...scope.params,
      o: after.observed,
      oid: after.id,
      settle: TAIL_SETTLE_MS,
      lim: limit,
    },
  );
  const last = rows[rows.length - 1];
  return {
    logs: lines(db, rows, apps),
    after: last ? token(last) : t.after!,
  };
}

// Volume

/** Line counts by severity range. */
export type LevelCounts = Record<LogLevelLike, number>;

export interface LogVolume {
  /** The buckets' span: the range asked, widened to whole buckets. */
  from: string;
  to: string;
  /** Seconds a bucket covers. */
  interval: number;
  /** Read from the per-minute sums, or from the lines when there is a search. */
  source: "volume" | "lines";
  total: number;
  levels: LevelCounts;
  /** Oldest first, every bucket there, empty ones as zeros. */
  buckets: Array<{ time: string; total: number; levels: LevelCounts }>;
}

/** Severity ranges as logs_volume numbers them: 1 trace to 6 fatal. */
const RANGE_SQL = "least(intDiv(greatest(severity_number, 1) - 1, 4) + 1, 6)";
const BY_RANGE: readonly LogLevelLike[] = [
  "trace",
  "trace",
  "debug",
  "info",
  "warning",
  "error",
  "fatal",
];

const noCounts = (): LevelCounts => ({
  fatal: 0,
  error: 0,
  warning: 0,
  info: 0,
  debug: 0,
  trace: 0,
});

export interface LogVolumeInput extends LogScope, LogWindowInput {
  now?: number;
}

/**
 * Lines per bucket by severity range: from errors.logs_volume when there
 * is no search and the buckets are whole minutes, else from the lines.
 */
export async function logVolume(v: LogVolumeInput): Promise<LogVolume> {
  const { from, to } = logWindow(v, v.now ?? Date.now());
  const apps = scopeApps(v.apps);
  const step = volumeStep(to - from);
  const stepMs = step * 1000;
  const lo = Math.floor(from / stepMs) * stepMs;
  const hi = Math.ceil(to / stepMs) * stepMs;
  const searched = (v.query?.clauses.length ?? 0) > 0;
  const source = step >= 60 && !searched ? "volume" : "lines";
  const scope = scopeSql(apps, v);
  const sql =
    source === "volume"
      ? `SELECT intDiv(toUnixTimestamp(minute) * 1000, {step:Int64}) AS b,
           least(severity_range, 6) AS r, sum(lines) AS n
         FROM errors.logs_volume
         WHERE app_num IN {apps:Array(UInt32)}
           AND ({env:String} = '' OR environment = {env:String})
           AND minute >= toDateTime(intDiv({from:Int64}, 1000), 'UTC')
           AND minute < toDateTime(intDiv({to:Int64}, 1000), 'UTC')
         GROUP BY b, r
         LIMIT 10000`
      : `SELECT intDiv(toUnixTimestamp64Milli(ts), {step:Int64}) AS b,
           ${RANGE_SQL} AS r, count() AS n
         FROM errors.logs
         WHERE ${scope.sql}
           AND ${SPAN}
         GROUP BY b, r
         LIMIT 10000`;
  const rows =
    apps.length === 0
      ? []
      : await read<{ b: string; r: number; n: string }>("log volume", sql, {
          ...(source === "volume"
            ? { apps: scope.params.apps, env: scope.params.env }
            : scope.params),
          from: lo,
          to: hi,
          step: stepMs,
        });
  const count = Math.round((hi - lo) / stepMs);
  const buckets = Array.from({ length: count }, (_, i) => ({
    time: new Date(lo + i * stepMs).toISOString(),
    total: 0,
    levels: noCounts(),
  }));
  const levels = noCounts();
  let total = 0;
  for (const r of rows) {
    const i = Number(r.b) - lo / stepMs;
    const bucket = buckets[i];
    if (!bucket) continue;
    const like = BY_RANGE[Math.min(6, Math.max(1, Number(r.r)))];
    const n = Number(r.n);
    bucket.levels[like] += n;
    bucket.total += n;
    levels[like] += n;
    total += n;
  }
  return {
    from: new Date(lo).toISOString(),
    to: new Date(hi).toISOString(),
    interval: step,
    source,
    total,
    levels,
    buckets,
  };
}

// Facets

export interface FacetValue {
  value: string;
  count: number;
}

export interface LogFacets {
  /** Lines the facets were counted over: exact. */
  lines: number;
  /**
   * True when those are the newest of the range's lines, not all of them:
   * with no search, the newest minutes that hold about FACET_SAMPLE lines.
   */
  sampled: boolean;
  /** Exact. */
  levels: Array<{ level: LogLevelLike; label: string; count: number }>;
  /** The apps the lines came from, most lines first. Exact. */
  apps: Array<{ appId: string; appSlug: string; count: number }>;
  /** The commonest, their counts approximate (exact when there are few values). */
  services: FacetValue[];
  environments: FacetValue[];
  /**
   * The commonest attribute keys, each with the lines that carry it
   * (exact) and its commonest values (counts approximate, as above).
   */
  attributes: Array<{ key: string; count: number; values: FacetValue[] }>;
}

export interface LogFacetsInput extends LogScope, LogWindowInput {
  now?: number;
}

/** approx_top_k's answer: the commonest values with their counts. */
type TopK = Array<{ item: string; count: string }>;

/** The values of a top-k answer, most first, without the sentinel for long ones. */
function topValues(top: TopK, most: number): FacetValue[] {
  return top
    .filter((t) => t.item !== "\u0000")
    .map((t) => ({ value: t.item, count: Number(t.count) }))
    .sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : 1))
    .slice(0, most);
}

/**
 * Where facets start, and whether older lines in the range are left out:
 * with no search, the start of the newest minutes (from the per-minute
 * sums) that hold FACET_SAMPLE lines; with one, the time of the
 * FACET_SAMPLE-th newest line that matches it. Facets then read the
 * attributes of those lines only, as they do without a search.
 */
async function facetStart(
  apps: LogApp[],
  f: LogFacetsInput,
  from: number,
  to: number,
): Promise<{ start: number; sampled: boolean }> {
  if ((f.query?.clauses.length ?? 0) > 0)
    return searchFacetStart(apps, f, from, to);
  const [cut] = await read<{ start: string; acc: string; total: string }>(
    "log facets window",
    `SELECT toUnixTimestamp(m) * 1000 AS start, acc, total
     FROM (
       SELECT minute AS m,
         sum(sum(lines)) OVER (ORDER BY minute DESC
           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS acc,
         sum(sum(lines)) OVER () AS total
       FROM errors.logs_volume
       WHERE app_num IN {apps:Array(UInt32)}
         AND ({env:String} = '' OR environment = {env:String})
         AND minute >= toDateTime(intDiv({from:Int64}, 60000) * 60, 'UTC')
         AND minute < toDateTime(intDiv({to:Int64} + 59999, 60000) * 60, 'UTC')
       GROUP BY minute
     )
     WHERE acc >= {sample:UInt64}
     ORDER BY m DESC
     LIMIT 1`,
    {
      apps: apps.map((a) => a.num),
      env: environmentOf(f.environment),
      from,
      to,
      sample: FACET_SAMPLE,
    },
  );
  if (!cut || Number(cut.start) <= from) return { start: from, sampled: false };
  return {
    start: Number(cut.start),
    sampled: Number(cut.total) > Number(cut.acc),
  };
}

/**
 * With a search: the newest FACET_SAMPLE matching lines by the time of the
 * last of them. The newest FACET_SAMPLE + 1 times only are kept (ts is all
 * this reads besides what the search tests), so a second row says there
 * are older lines, and fewer than two says every matching line is read.
 */
async function searchFacetStart(
  apps: LogApp[],
  f: LogFacetsInput,
  from: number,
  to: number,
): Promise<{ start: number; sampled: boolean }> {
  const scope = scopeSql(apps, f);
  const cut = await read<{ start: string }>(
    "log facets window",
    `SELECT toUnixTimestamp64Milli(ts) AS start
     FROM errors.logs
     WHERE ${scope.sql}
       AND ${SPAN}
     ORDER BY ts DESC
     LIMIT 2 OFFSET {skip:UInt64}`,
    { ...scope.params, from, to, skip: FACET_SAMPLE - 1 },
  );
  if (cut.length < 2) return { start: from, sampled: false };
  return { start: Math.max(from, Number(cut[0].start)), sampled: true };
}

/**
 * Counts by level range, service and environment, and the commonest
 * attribute keys with their commonest values. Over the newest lines that
 * match, about FACET_SAMPLE of them: without a search the newest minutes
 * (from the per-minute sums), with one the newest matching lines,
 * under the time limit. Every query
 * streams the lines once with state of a bounded size: the commonest
 * values come from approx_top_k, the commonest keys first, then the
 * values of those keys only. Values over FACET_VALUE_MAX characters are
 * counted toward their key but not listed.
 */
export async function logFacets(f: LogFacetsInput): Promise<LogFacets> {
  const { from, to } = logWindow(f, f.now ?? Date.now());
  const apps = scopeApps(f.apps);
  const out: LogFacets = {
    lines: 0,
    sampled: false,
    levels: [],
    apps: [],
    services: [],
    environments: [],
    attributes: [],
  };
  if (apps.length === 0) return out;
  const { start, sampled } = await facetStart(apps, f, from, to);
  const scope = scopeSql(apps, f);
  const params = { ...scope.params, from: start, to };
  const lines = `SELECT attributes FROM errors.logs
       WHERE ${scope.sql}
         AND ${SPAN}`;
  const [columns, keys] = await Promise.all([
    read<{
      lines: string;
      l1: string;
      l2: string;
      l3: string;
      l4: string;
      l5: string;
      l6: string;
      apps: TopK;
      services: TopK;
      environments: TopK;
    }>(
      "log facets",
      `SELECT count() AS lines,
         countIf(${RANGE_SQL} = 1) AS l1, countIf(${RANGE_SQL} = 2) AS l2,
         countIf(${RANGE_SQL} = 3) AS l3, countIf(${RANGE_SQL} = 4) AS l4,
         countIf(${RANGE_SQL} = 5) AS l5, countIf(${RANGE_SQL} = 6) AS l6,
         approx_top_k(${LOG_APPS_MAX}, ${LOG_APPS_MAX * 3})(toString(app_num)) AS apps,
         approx_top_k(${FACET_COLUMN_VALUES}, ${FACET_COLUMN_VALUES * 3})(toString(service)) AS services,
         approx_top_k(${FACET_COLUMN_VALUES}, ${FACET_COLUMN_VALUES * 3})(toString(environment)) AS environments
       FROM errors.logs
       WHERE ${scope.sql}
         AND ${SPAN}`,
      params,
    ),
    read<{ top: TopK }>(
      "log facet keys",
      `SELECT approx_top_k(${FACET_KEYS}, ${FACET_KEYS * 10})(toString(k)) AS top
       FROM (${lines})
       ARRAY JOIN mapKeys(attributes) AS k`,
      params,
    ),
  ]);
  const c = columns[0];
  if (!c || Number(c.lines) === 0) return out;
  out.lines = Number(c.lines);
  out.sampled = sampled;
  const counts = [c.l1, c.l2, c.l3, c.l4, c.l5, c.l6].map(Number);
  out.levels = LOG_LEVELS.map((l) => l.like as LogLevelLike)
    .map((like) => ({
      level: like,
      label: RANGE_NAMES[like],
      count: counts[BY_RANGE.lastIndexOf(like) - 1] ?? 0,
    }))
    .filter((l) => l.count > 0);
  // A query names at most LOG_APPS_MAX apps and the state holds three
  // times that, so every app is counted and the counts are exact.
  const byNum = new Map(apps.map((a) => [String(a.num), a]));
  out.apps = topValues(c.apps ?? [], LOG_APPS_MAX).flatMap((v) => {
    const a = byNum.get(v.value);
    return a ? [{ appId: a.id, appSlug: a.slug, count: v.count }] : [];
  });
  out.services = topValues(c.services ?? [], FACET_COLUMN_VALUES);
  out.environments = topValues(c.environments ?? [], FACET_COLUMN_VALUES);
  const wanted = (keys[0]?.top ?? []).map((t) => t.item);
  if (wanted.length === 0) return out;
  // The values of the commonest keys only: one key's state at a time is
  // FACET_KEY_VALUES * 3 values of at most FACET_VALUE_MAX characters.
  const values = await read<{ k: string; n: string; top: TopK }>(
    "log facet values",
    `SELECT k, count() AS n,
       approx_top_k(${FACET_KEY_VALUES + 1}, ${(FACET_KEY_VALUES + 1) * 3})(
         if(lengthUTF8(v) <= {vmax:UInt32}, v, char(0))) AS top
     FROM (${lines})
     ARRAY JOIN mapKeys(attributes) AS k, mapValues(attributes) AS v
     WHERE k IN {keys:Array(String)}
     GROUP BY k
     ORDER BY n DESC, k
     LIMIT {most:UInt32}`,
    { ...params, keys: wanted, vmax: FACET_VALUE_MAX, most: FACET_KEYS },
  );
  out.attributes = values.map((r) => ({
    key: r.k,
    count: Number(r.n),
    values: topValues(r.top ?? [], FACET_KEY_VALUES),
  }));
  return out;
}

// Patterns

export interface LogPattern {
  /** The pattern's hash as a decimal string, as `pattern:` takes it. */
  hash: string;
  /** The body with what varies masked as <*>. */
  text: string;
  /** The newest line's body, its id and its app. */
  sample: string;
  sampleId: string;
  sampleAppId: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  levels: LevelCounts;
}

export interface LogPatternsInput extends LogScope, LogWindowInput {
  now?: number;
  /** 1 to 50; 50 when left out. */
  limit?: number | null;
}

/** The range's commonest patterns among the lines that match, most lines first. */
export async function logPatterns(
  p: LogPatternsInput,
): Promise<{ patterns: LogPattern[] }> {
  const limit = limitOf(p.limit, PATTERNS_MAX, PATTERNS_MAX);
  const { from, to } = logWindow(p, p.now ?? Date.now());
  const apps = scopeApps(p.apps);
  if (apps.length === 0) return { patterns: [] };
  const scope = scopeSql(apps, p);
  const counts = await read<{
    ph: string;
    n: string;
    first_ms: string;
    last_ns: string;
    last_app: number;
    last_id: string;
    l1: string;
    l2: string;
    l3: string;
    l4: string;
    l5: string;
    l6: string;
  }>(
    "log patterns",
    `SELECT toString(pattern_hash) AS ph, count() AS n,
       toUnixTimestamp64Milli(min(ts)) AS first_ms,
       toString(toUnixTimestamp64Nano(max(ts))) AS last_ns,
       -- One argMax, so the app and the id are of the same newest line.
       argMax((app_num, id), ts) AS last_line,
       tupleElement(last_line, 1) AS last_app,
       toString(tupleElement(last_line, 2)) AS last_id,
       countIf(${RANGE_SQL} = 1) AS l1, countIf(${RANGE_SQL} = 2) AS l2,
       countIf(${RANGE_SQL} = 3) AS l3, countIf(${RANGE_SQL} = 4) AS l4,
       countIf(${RANGE_SQL} = 5) AS l5, countIf(${RANGE_SQL} = 6) AS l6
     FROM errors.logs
     WHERE ${scope.sql}
       AND ${SPAN}
     GROUP BY pattern_hash
     ORDER BY n DESC, ph
     LIMIT {lim:UInt32}`,
    { ...scope.params, from, to, lim: limit },
  );
  if (counts.length === 0) return { patterns: [] };
  // Each pattern's newest line, found by its place in the key.
  const params: ChParams = {};
  const ors = counts.map((c, i) => {
    params[`a${i}`] = Number(c.last_app);
    params[`t${i}`] = c.last_ns;
    params[`i${i}`] = c.last_id;
    return `(app_num = {a${i}:UInt32} AND ts = fromUnixTimestamp64Nano({t${i}:Int64}) AND id = {i${i}:UInt64})`;
  });
  const samples = await read<{
    app_num: number;
    lid: string;
    tsn: string;
    body: string;
    pattern: string;
  }>(
    "log pattern samples",
    `SELECT app_num, toString(id) AS lid,
       toString(toUnixTimestamp64Nano(ts)) AS tsn, body, pattern
     FROM errors.logs
     WHERE ${ors.join("\n        OR ")}
     LIMIT {lim:UInt32}`,
    { ...params, lim: counts.length },
  );
  const byKey = new Map(samples.map((s) => [`${s.app_num}:${s.lid}`, s]));
  const appOf = new Map(apps.map((a) => [a.num, a]));
  return {
    patterns: counts.map((c) => {
      const s = byKey.get(`${Number(c.last_app)}:${c.last_id}`);
      return {
        hash: c.ph,
        text: s?.pattern ?? "",
        sample: s?.body ?? "",
        sampleId: logId(c.last_ns, c.last_id),
        sampleAppId: appOf.get(Number(c.last_app))?.id ?? "",
        count: Number(c.n),
        firstSeen: new Date(Number(c.first_ms)).toISOString(),
        lastSeen: nanoIso(c.last_ns),
        levels: {
          fatal: Number(c.l6),
          error: Number(c.l5),
          warning: Number(c.l4),
          info: Number(c.l3),
          debug: Number(c.l2),
          trace: Number(c.l1),
        },
      };
    }),
  };
}

// One line and what is around it

/** One line of an app by its id; null when there is none. */
export async function getLog(
  db: Db,
  app: LogApp,
  id: string,
): Promise<LogResource | null> {
  const at = parseLogId(id);
  if (!at) return null;
  const rows = await read<LineRow>(
    "log line",
    `SELECT ${LINE}
     FROM errors.logs
     WHERE app_num = {app:UInt32}
       AND ts = fromUnixTimestamp64Nano({tsn:Int64})
       AND id = {id:UInt64}
     LIMIT 1`,
    { app: app.num, tsn: at.tsn, id: at.id },
  );
  return lines(db, rows, [app])[0] ?? null;
}

/**
 * The 25 lines before a line and the 25 after it, from its app and
 * service by time then id, each list oldest first.
 */
export async function logContext(
  db: Db,
  app: LogApp,
  line: Pick<LogResource, "id" | "service">,
): Promise<{ before: LogResource[]; after: LogResource[] }> {
  const at = parseLogId(line.id);
  if (!at) return { before: [], after: [] };
  const params = {
    app: app.num,
    svc: line.service,
    tsn: at.tsn,
    id: at.id,
    span: CONTEXT_WINDOW_MS,
    lim: CONTEXT_LINES,
  };
  const scope = `app_num = {app:UInt32} AND service = {svc:String}`;
  const [before, after] = await Promise.all([
    read<LineRow>(
      "log context",
      `SELECT ${LINE}
       FROM errors.logs
       WHERE ${scope}
         AND ts >= fromUnixTimestamp64Nano({tsn:Int64}) - toIntervalMillisecond({span:UInt32})
         AND ts <= fromUnixTimestamp64Nano({tsn:Int64})
         AND (ts < fromUnixTimestamp64Nano({tsn:Int64}) OR id < {id:UInt64})
       ORDER BY ts DESC, id DESC
       LIMIT {lim:UInt32}`,
      params,
    ),
    read<LineRow>(
      "log context",
      `SELECT ${LINE}
       FROM errors.logs
       WHERE ${scope}
         AND ts <= fromUnixTimestamp64Nano({tsn:Int64}) + toIntervalMillisecond({span:UInt32})
         AND ts >= fromUnixTimestamp64Nano({tsn:Int64})
         AND (ts > fromUnixTimestamp64Nano({tsn:Int64}) OR id > {id:UInt64})
       ORDER BY ts ASC, id ASC
       LIMIT {lim:UInt32}`,
      params,
    ),
  ]);
  before.reverse();
  return { before: lines(db, before, [app]), after: lines(db, after, [app]) };
}

// Logs and issues

const TRACE = /^[0-9a-f]{1,64}$/;
const TRACE_ISSUES_MAX = 20;

/**
 * The issues whose events carry a trace, among some apps, the trace's
 * latest event first: a line's errors. `at` is the line's time (ms); the
 * events are looked for within a day of it.
 */
export async function traceIssues<A extends LogApp>(
  db: Db,
  apps: A[],
  traceId: string,
  at: number,
): Promise<Array<{ issue: Issue; app: A }>> {
  const trace = traceId.trim().toLowerCase();
  const scoped = scopeApps(apps, 100);
  if (!TRACE.test(trace) || scoped.length === 0) return [];
  const rows = await read<{ app_num: number; hash: string; last: string }>(
    "trace issues",
    `SELECT app_num, toString(group_hash) AS hash,
       toUnixTimestamp64Milli(max(ts)) AS last
     FROM errors.events
     WHERE app_num IN {apps:Array(UInt32)}
       AND trace_id = {trace:String}
       AND ${SPAN}
     GROUP BY app_num, group_hash
     ORDER BY last DESC
     LIMIT 100`,
    {
      apps: scoped.map((a) => a.num),
      trace,
      from: at - TRACE_WINDOW_MS,
      to: at + TRACE_WINDOW_MS,
    },
  );
  // Each app's hashes as one lookup, then the issues in the order seen.
  const byNum = new Map(scoped.map((a) => [a.num, a]));
  const hashesOf = new Map<number, string[]>();
  for (const r of rows)
    hashesOf.set(Number(r.app_num), [
      ...(hashesOf.get(Number(r.app_num)) ?? []),
      r.hash,
    ]);
  const issueOf = new Map<string, Issue>();
  for (const [num, hashes] of hashesOf) {
    const a = byNum.get(num);
    if (!a) continue;
    for (const r of db
      .select({ hash: issueHash.groupHash, issue: issueTable })
      .from(issueHash)
      .innerJoin(issueTable, eq(issueTable.id, issueHash.issueId))
      .where(
        and(eq(issueHash.appId, a.id), inArray(issueHash.groupHash, hashes)),
      )
      .all())
      issueOf.set(`${num}:${r.hash}`, r.issue);
  }
  const out: Array<{ issue: Issue; app: A }> = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const it = issueOf.get(`${Number(r.app_num)}:${r.hash}`);
    const a = byNum.get(Number(r.app_num));
    if (!it || !a || seen.has(it.id)) continue;
    seen.add(it.id);
    out.push({ issue: it, app: a });
    if (out.length >= TRACE_ISSUES_MAX) break;
  }
  return out;
}

export interface IssueLogs {
  /** The event the logs are for: the one asked, else the issue's latest. */
  event: {
    id: string;
    time: string;
    traceId: string;
    environment: string;
  } | null;
  /** The event's trace, or its app's lines in the five minutes before it. */
  by: "trace" | "before" | null;
  /** Oldest first, the newest ISSUE_LOGS_MAX. */
  logs: LogResource[];
}

/**
 * The logs of an issue's event (the one asked, else its latest): the
 * lines of its trace in its app and in `apps` (the others a trace may
 * cross), else its app's lines in the five minutes before it, in its
 * environment when it has one.
 */
export async function issueLogs<A extends LogApp>(
  db: Db,
  app: A,
  hashes: string[],
  opts: { eventId?: string | null; apps?: LogApp[] } = {},
): Promise<IssueLogs> {
  const none: IssueLogs = { event: null, by: null, logs: [] };
  if (hashes.length === 0) return none;
  const eventId = opts.eventId ? eventIdOf(opts.eventId) : null;
  if (opts.eventId && !eventId) return none;
  const [event] = await read<{
    eid: string;
    at: string;
    trace_id: string;
    environment: string;
  }>(
    "issue event trace",
    `SELECT toString(event_id) AS eid, toUnixTimestamp64Milli(ts) AS at,
       trace_id, environment
     FROM errors.events
     WHERE app_num = {app:UInt32}
       AND group_hash IN {hashes:Array(UInt64)}
       ${eventId ? "AND event_id = toUUID({eid:String})" : ""}
     ORDER BY ts DESC, toString(event_id) DESC
     LIMIT 1`,
    {
      app: app.num,
      hashes: hashes.map((h) => BigInt(h)),
      ...(eventId ? { eid: dashedId(eventId) } : {}),
    },
  );
  if (!event) return none;
  const at = Number(event.at);
  const shown = {
    id: event.eid.replace(/-/g, ""),
    time: new Date(at).toISOString(),
    traceId: event.trace_id,
    environment: event.environment,
  };
  const trace = event.trace_id.toLowerCase();
  if (TRACE.test(trace)) {
    const apps = scopeApps([app, ...(opts.apps ?? [])], 100);
    const rows = await read<LineRow>(
      "issue trace logs",
      `SELECT ${LINE}
       FROM errors.logs
       WHERE app_num IN {apps:Array(UInt32)}
         AND trace_id = {trace:String}
         AND ${SPAN}
       ORDER BY ts DESC, id DESC
       LIMIT {lim:UInt32}`,
      {
        apps: apps.map((a) => a.num),
        trace,
        from: at - TRACE_WINDOW_MS,
        to: at + TRACE_WINDOW_MS,
        lim: ISSUE_LOGS_MAX,
      },
    );
    if (rows.length > 0) {
      rows.reverse();
      return { event: shown, by: "trace", logs: lines(db, rows, apps) };
    }
  }
  const rows = await read<LineRow>(
    "issue logs before",
    `SELECT ${LINE}
     FROM errors.logs
     WHERE app_num = {app:UInt32}
       AND ({env:String} = '' OR environment = {env:String})
       AND ${SPAN}
     ORDER BY ts DESC, id DESC
     LIMIT {lim:UInt32}`,
    {
      app: app.num,
      env: event.environment,
      from: at - ISSUE_LOGS_BEFORE_MS,
      to: at + 1,
      lim: ISSUE_LOGS_MAX,
    },
  );
  rows.reverse();
  return { event: shown, by: "before", logs: lines(db, rows, [app]) };
}
