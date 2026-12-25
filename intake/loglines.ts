import { randomFillSync } from "node:crypto";
import { cut } from "./normalize.ts";
import { FILTERED, isSensitiveKey, scrubCards, scrubUrl } from "./scrub.ts";

/**
 * A log line, and what it becomes in the table. Each way in
 * (Sentry's log items, OTLP, JSON and the drains, Heroku's logplex) reads
 * its own shape into a Draft; finishLine then picks the columns out of
 * the attributes, flattens and scrubs them, cuts what is too long and
 * counts the line's bytes, the same for every source.
 */

export type LogSource =
  "sentry" | "otlp" | "json" | "heroku" | "vercel" | "fly";

/** A time in nanoseconds since the epoch, as whole milliseconds and the nanoseconds past them. */
export interface LogTime {
  ms: number;
  ns: number;
}

/** A key and its value as sent, before it is flattened to text. */
export type Attr = [string, unknown];

/**
 * An object whose keys are kept in order and never set on a JavaScript
 * object (OTLP's kvlist, which may name `__proto__`).
 */
export class Pairs {
  readonly entries: Attr[];
  constructor(entries: Attr[]) {
    this.entries = entries;
  }
}

/** What a parser read from one line. */
export interface Draft {
  source: LogSource;
  /** The line's own time; null when it said none. */
  time: LogTime | null;
  /** OpenTelemetry's 1 to 24; 0 when the line said none. */
  severityNumber: number;
  /** The level as sent, a word or empty. */
  severityText: string;
  /** The message: text, or anything else, which is kept as JSON. */
  body: unknown;
  traceId: unknown;
  spanId: unknown;
  service: string;
  environment: string;
  release: string;
  /** Resource attributes first, then the line's own. */
  attributes: Attr[];
  /** Flattened keys a parser already read into a column. */
  drop?: readonly string[];
  /** How many levels of objects are flattened with dots; 1 unless said. */
  depth?: number;
}

export function draft(source: LogSource, over: Partial<Draft> = {}): Draft {
  return {
    source,
    time: null,
    severityNumber: 0,
    severityText: "",
    body: "",
    traceId: "",
    spanId: "",
    service: "",
    environment: "",
    release: "",
    attributes: [],
    ...over,
  };
}

/** A line as written to errors.logs. */
export interface LogRow {
  time: LogTime;
  severityNumber: number;
  severityText: string;
  body: string;
  service: string;
  environment: string;
  release: string;
  source: LogSource;
  traceId: string;
  spanId: string;
  attributes: [string, string][];
  /** The body plus the attribute keys and values, in UTF-8 bytes. */
  bytes: number;
}

// The limits

/** A body is cut here, in UTF-8 bytes, and `statoss.truncated` says how long it was. */
export const BODY_MAX = 64 * 1024;
export const ATTRIBUTES_MAX = 128;
export const KEY_MAX = 128;
/** An attribute's value, in UTF-8 bytes. */
export const VALUE_MAX = 8 * 1024;
/** Columns of a few words: service, environment, release, the level. */
const COLUMN_MAX = 200;
const LEVEL_MAX = 64;
/** Keys read before the 128 are chosen, so a line of a million keys costs little. */
const FLATTEN_MAX = 1024;
const DAY_MS = 86_400_000;

// Severity

/** OpenTelemetry's ranges by name, each at its start. */
export const SEVERITY = {
  trace: 1,
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
  fatal: 21,
} as const;

const RANGE_NAMES = ["trace", "debug", "info", "warn", "error", "fatal"];

/** The name of the range a number falls in, as Sentry and OpenTelemetry write it. */
export function rangeName(n: number): string {
  return RANGE_NAMES[Math.min(5, Math.max(0, Math.floor((n - 1) / 4)))];
}

/** Words loggers write, at their range's start. */
const WORDS: Record<string, number> = {
  trace: 1,
  silly: 1,
  finest: 1,
  finer: 5,
  fine: 5,
  verbose: 5,
  debug: 5,
  dbg: 5,
  info: 9,
  information: 9,
  informational: 9,
  notice: 9,
  log: 9,
  http: 9,
  warn: 13,
  warning: 13,
  err: 17,
  error: 17,
  severe: 17,
  crit: 21,
  critical: 21,
  alert: 21,
  emerg: 21,
  emergency: 21,
  panic: 21,
  dpanic: 21,
  fatal: 21,
};

/**
 * A level word's number: the words above, OpenTelemetry's own (`WARN2`,
 * `SEVERITY_NUMBER_ERROR3`) within their range, and digits as a number.
 * 0 when it is none of these.
 */
export function severityOfWord(word: string): number {
  const w = word
    .trim()
    .toLowerCase()
    .replace(/^severity_number_/, "");
  if (!w) return 0;
  const known = WORDS[w];
  if (known) return known;
  const step = /^(trace|debug|info|warn|error|fatal)([1-4])$/.exec(w);
  if (step)
    return SEVERITY[step[1] as keyof typeof SEVERITY] + Number(step[2]) - 1;
  if (/^\d{1,3}$/.test(w)) return severityOfLevelNumber(Number(w));
  return 0;
}

/** Syslog's severities 0 (emergency) to 7 (debug). */
export function severityOfSyslog(n: number): number {
  return [21, 21, 21, 17, 13, 9, 9, 5][n] ?? SEVERITY.info;
}

/**
 * A number a JSON logger wrote as its level: pino's and bunyan's 10 to
 * 60 (and custom levels between, at the range below), syslog's 0 to 7 as
 * GELF writes them.
 */
export function severityOfLevelNumber(n: number): number {
  if (!Number.isFinite(n)) return 0;
  if (n >= 0 && n <= 7 && Number.isInteger(n)) return severityOfSyslog(n);
  if (n < 10) return 0;
  if (n < 20) return SEVERITY.trace;
  if (n < 30) return SEVERITY.debug;
  if (n < 40) return SEVERITY.info;
  if (n < 50) return SEVERITY.warn;
  if (n < 60) return SEVERITY.error;
  return SEVERITY.fatal;
}

/** A severity number as OpenTelemetry has them, else 0. */
export function otelSeverity(v: unknown): number {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 24
    ? n
    : 0;
}

/** What a level field holds, as a number and the word to show. */
export function levelOf(v: unknown): { number: number; text: string } {
  if (typeof v === "number") {
    const n = severityOfLevelNumber(v);
    return n ? { number: n, text: rangeName(n) } : { number: 0, text: "" };
  }
  if (typeof v !== "string") return { number: 0, text: "" };
  const text = v.trim();
  return { number: severityOfWord(text), text };
}

// Times

/** Whole microseconds, which a float holds exactly for any time logs have. */
function timeOfMicros(us: number): LogTime {
  const ms = Math.floor(us / 1000);
  return { ms, ns: (us - ms * 1000) * 1000 };
}

export function timeOfMs(ms: number): LogTime {
  return Number.isInteger(ms)
    ? { ms, ns: 0 }
    : timeOfMicros(Math.round(ms * 1000));
}

const THOUSAND = BigInt(1000);
const MILLION = BigInt(1_000_000);

export function timeOfNanos(ns: bigint): LogTime {
  return { ms: Number(ns / MILLION), ns: Number(ns % MILLION) };
}

/** Seconds with a fraction, as Sentry sends them. */
export function timeOfSeconds(s: number): LogTime {
  return timeOfMicros(Math.round(s * 1e6));
}

/** Before 2000 a time is not a line's own (a counter, a duration). */
const EARLIEST_MS = Date.UTC(2000, 0, 1);

function plausible(t: LogTime | null): LogTime | null {
  return t && Number.isFinite(t.ms) && t.ms >= EARLIEST_MS ? t : null;
}

/**
 * A time as JSON loggers write it: seconds, milliseconds, microseconds or
 * nanoseconds (told apart by size), as a number or digits, or ISO 8601
 * text, with up to nine digits of fraction kept. Null when it is none.
 */
export function parseLogTime(v: unknown): LogTime | null {
  return plausible(readTime(v));
}

function readTime(v: unknown): LogTime | null {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) return null;
    if (v < 1e11) return timeOfSeconds(v);
    if (v < 1e14) return timeOfMs(v);
    if (v < 1e17) return timeOfMicros(Math.round(v));
    return timeOfMs(Math.floor(v / 1e6));
  }
  if (typeof v !== "string") return null;
  const t = v.trim();
  const digits = /^(\d{1,19})(?:\.(\d{1,9}))?$/.exec(t);
  if (digits) {
    const [, whole, frac = ""] = digits;
    if (whole.length <= 11) {
      const f = frac.padEnd(9, "0");
      return {
        ms: Number(whole) * 1000 + Number(f.slice(0, 3)),
        ns: Number(f.slice(3, 9)),
      };
    }
    if (whole.length <= 14)
      return timeOfMicros(
        Number(whole) * 1000 + Number(frac.padEnd(3, "0").slice(0, 3)),
      );
    if (whole.length <= 17) return timeOfNanos(BigInt(whole) * THOUSAND);
    return timeOfNanos(BigInt(whole));
  }
  return parseIsoTime(t);
}

/** ISO 8601 or RFC 3339, a space for the T and a comma for the point too; UTC without a zone. */
export function parseIsoTime(t: string): LogTime | null {
  const m =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(?:[.,](\d+))?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(
      t,
    );
  if (!m) {
    if (t.length > 64 || !/\d:\d/.test(t)) return null;
    const ms = Date.parse(t);
    return Number.isFinite(ms) ? { ms, ns: 0 } : null;
  }
  const [, date, clock, frac = "", zone = "Z"] = m;
  const f = frac.padEnd(9, "0");
  const z =
    zone.toUpperCase() === "Z"
      ? "Z"
      : zone.length === 3
        ? `${zone}:00`
        : zone.includes(":")
          ? zone
          : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const ms = Date.parse(
    `${date}T${clock.length === 5 ? `${clock}:00` : clock}.${f.slice(0, 3)}${z}`,
  );
  return Number.isFinite(ms) ? { ms, ns: Number(f.slice(3, 9)) } : null;
}

/** DateTime64(9, 'UTC') as text: `2026-10-08 12:00:00.123456789`. */
export function chTime9(t: LogTime): string {
  return `${new Date(t.ms).toISOString().slice(0, 23).replace("T", " ")}${String(t.ns).padStart(6, "0")}`;
}

// Ids

const HEX32 = /^[0-9a-f]{32}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const BASE64_16 = /^[A-Za-z0-9+/]{22}==$/;
const BASE64_8 = /^[A-Za-z0-9+/]{11}=$/;

/** A trace id as 32 lower-case hex digits, from hex, a UUID, base64 or bytes; empty for none. */
export function traceHex(v: unknown): string {
  return idHex(v, 16, HEX32, BASE64_16);
}

/** A span id as 16 lower-case hex digits; empty for none. */
export function spanHex(v: unknown): string {
  return idHex(v, 8, HEX16, BASE64_8);
}

function idHex(v: unknown, size: number, hex: RegExp, b64: RegExp): string {
  let out = "";
  if (v instanceof Uint8Array) {
    if (v.length === size) out = Buffer.from(v).toString("hex");
  } else if (typeof v === "string") {
    const s = v.trim();
    const h = s.replace(/-/g, "").toLowerCase();
    if (hex.test(h)) out = h;
    else if (b64.test(s)) out = Buffer.from(s, "base64").toString("hex");
  }
  return /^0+$/.test(out) ? "" : out;
}

/** Random UInt64s as decimal text, taken from a pool filled 4,096 at a time. */
const idPool = new BigUint64Array(4096);
let idNext = idPool.length;

export function randomLogId(): string {
  if (idNext >= idPool.length) {
    randomFillSync(idPool);
    idNext = 0;
  }
  return idPool[idNext++].toString();
}

// Values

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** A value as JSON, Pairs as objects, bytes as base64 and big integers past 2^53 as text. */
export function jsonOf(v: unknown): string {
  return (
    JSON.stringify(v, (_k, x: unknown) => {
      if (x instanceof Pairs) return Object.fromEntries(x.entries);
      // A 64-bit integer stays a number while a double holds it exactly.
      if (typeof x === "bigint")
        return x >= -MAX_SAFE && x <= MAX_SAFE ? Number(x) : x.toString();
      if (x instanceof Uint8Array) return Buffer.from(x).toString("base64");
      if (
        x &&
        typeof x === "object" &&
        (x as { type?: unknown }).type === "Buffer" &&
        Array.isArray((x as { data?: unknown }).data)
      )
        return Buffer.from((x as { data: number[] }).data).toString("base64");
      return x;
    }) ?? ""
  );
}

/** Containers nested deeper than this are not kept (a real line is never this deep). */
const SECRET_DEPTH = 64;

/**
 * A copy of `v` with the values under secret keys (the test events use,
 * scrub.ts) filtered at every depth, in objects, lists and Pairs, for
 * whatever is about to be stored as JSON: a body that is not text, and
 * objects and lists past the flatten depth, where the final key test on
 * flattened names no longer sees the keys.
 */
export function filterSecrets(v: unknown, level = 0): unknown {
  if (v === null || typeof v !== "object" || v instanceof Uint8Array) return v;
  if (level >= SECRET_DEPTH) return "[Truncated]";
  const next = level + 1;
  if (Array.isArray(v)) return v.map((x) => filterSecrets(x, next));
  if (v instanceof Pairs)
    return new Pairs(
      v.entries.map(([k, x]): Attr => [
        k,
        isSensitiveKey(k) ? FILTERED : filterSecrets(x, next),
      ]),
    );
  // Built from entries, which never set a prototype (a key `__proto__`).
  return Object.fromEntries(
    Object.keys(v).map((k) => [
      k,
      isSensitiveKey(k)
        ? FILTERED
        : filterSecrets((v as Record<string, unknown>)[k], next),
    ]),
  );
}

/** A plain value as text; null for one that is not plain (or is null). */
function plain(v: unknown): string | null {
  switch (typeof v) {
    case "string":
      return v;
    case "number":
    case "boolean":
    case "bigint":
      return String(v);
    default:
      if (v instanceof Uint8Array) return Buffer.from(v).toString("base64");
      return null;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    !(v instanceof Uint8Array) &&
    !(v instanceof Pairs)
  );
}

/**
 * Attributes as text, objects flattened with dots to `depth` levels,
 * lists and deeper objects as JSON; nulls left out; later keys over
 * earlier ones in the earlier one's place. At most FLATTEN_MAX keys are
 * read; `over` counts the rest.
 */
function flatten(
  attrs: readonly Attr[],
  depth: number,
): { map: Map<string, string>; over: number } {
  const map = new Map<string, string>();
  let over = 0;
  const add = (key: string, v: unknown, level: number) => {
    if (v === null || v === undefined || key === "") return;
    const p = plain(v);
    if (p !== null) {
      if (map.size >= FLATTEN_MAX && !map.has(key)) over++;
      else map.set(key, p);
      return;
    }
    if (level < depth) {
      if (v instanceof Pairs) {
        for (const [k, x] of v.entries) add(`${key}.${k}`, x, level + 1);
        return;
      }
      if (isObject(v)) {
        for (const k in v)
          if (Object.hasOwn(v, k)) add(`${key}.${k}`, v[k], level + 1);
        return;
      }
    }
    if (map.size >= FLATTEN_MAX && !map.has(key)) over++;
    else map.set(key, jsonOf(filterSecrets(v)));
  };
  for (const [k, v] of attrs) add(k, v, 0);
  return { map, over };
}

/** Which flattened keys fill a column when the line's own fields did not. */
const PICK = {
  service: ["service.name"],
  environment: [
    "deployment.environment.name",
    "deployment.environment",
    "sentry.environment",
    "environment",
    "env",
  ],
  release: ["service.version", "sentry.release", "release"],
  traceId: ["traceId", "trace.id", "trace_id"],
  spanId: ["spanId", "span.id", "span_id"],
} as const;

/**
 * The first of `keys` that holds a value, taken out, with the others
 * holding the same value (Vercel sends both traceId and trace.id).
 */
function take(map: Map<string, string>, keys: readonly string[]): string {
  for (const k of keys) {
    const v = map.get(k)?.trim();
    if (v) {
      for (const other of keys)
        if (map.get(other)?.trim() === v) map.delete(other);
      return v;
    }
  }
  return "";
}

/** The first of `keys` holding a valid id, taken out; others stay attributes. */
function takeId(
  map: Map<string, string>,
  keys: readonly string[],
  read: (v: unknown) => string,
): string {
  for (const k of keys) {
    const v = map.get(k);
    const id = v === undefined ? "" : read(v);
    if (id) {
      for (const other of keys) {
        const x = map.get(other);
        if (x !== undefined && read(x) === id) map.delete(other);
      }
      return id;
    }
  }
  return "";
}

function cutChars(s: string, max: number): string {
  if (s.length <= max) return s;
  const out = s.slice(0, max);
  return /[\ud800-\udbff]$/.test(out) ? out.slice(0, -1) : out;
}

/**
 * The pieces of text a URL can be in: what lies between whitespace, quotes,
 * angle brackets and `#`, which end a URL (a fragment may hold its own).
 */
const TOKEN = /[^\s#"'<>]+/g;

const SCHEME_CHAR = /[a-z0-9+.-]/i;
const LETTER = /[a-z]/i;
/** What a path's slash may not follow: `a/b` is not the start of a path. */
const IN_WORD = /[\w/.~-]/;

/**
 * Where a URL or a path starts in a token whose last "?" is at `last`: the
 * leftmost `scheme://` or lone "/" before it, or -1. One pass over the
 * token, so a long run of candidates costs no more than its length.
 */
function urlStart(token: string, last: number): number {
  let end = last;
  // A scheme: letters, digits and + . - (at most 31) before "://".
  for (
    let at = token.indexOf("://");
    at !== -1 && at < last;
    at = token.indexOf("://", at + 1)
  ) {
    let from = at;
    while (from > 0 && at - from < 31 && SCHEME_CHAR.test(token[from - 1]))
      from--;
    while (from < at && !LETTER.test(token[from])) from++;
    if (from < at) {
      end = from;
      break;
    }
  }
  for (let i = 0; i < end; i++)
    if (token[i] === "/" && (i === 0 || !IN_WORD.test(token[i - 1]))) return i;
  return end < last ? end : -1;
}

/**
 * Text as stored: query values under sensitive keys filtered in the URLs
 * and paths it holds, card numbers taken out. A URL runs to the end of its
 * token, as scrubUrl reads it; no pattern is tried at every "/", so the
 * time is linear in the text.
 */
export function scrubText(s: string): string {
  let out = s;
  if (out.includes("?") && out.includes("="))
    out = out.replace(TOKEN, (token) => {
      const last = token.lastIndexOf("?");
      if (last === -1) return token;
      const start = urlStart(token, last);
      return start === -1
        ? token
        : token.slice(0, start) + scrubUrl(token.slice(start));
    });
  return scrubCards(out);
}

export interface FinishContext {
  /** When intake took the line, in milliseconds. */
  received: number;
  /** The team's retention; older lines are not kept. */
  retentionDays: number;
}

/**
 * The row a draft becomes, or "too_old" for a line older than the team
 * keeps lines. Columns the line did not fill are picked out of its
 * attributes; the rest are flattened, cut and scrubbed.
 */
export function finishLine(d: Draft, ctx: FinishContext): LogRow | "too_old" {
  const { map, over } = flatten(d.attributes, d.depth ?? 1);
  if (d.drop) for (const k of d.drop) map.delete(k);

  const service = d.service || take(map, PICK.service);
  const environment = d.environment || take(map, PICK.environment);
  const release = d.release || take(map, PICK.release);
  const traceId = traceHex(d.traceId) || takeId(map, PICK.traceId, traceHex);
  const spanId = spanHex(d.spanId) || takeId(map, PICK.spanId, spanHex);

  // The level: the line's number, else its word, else info; an app's own
  // level (statoss.level) is the word shown.
  let number = otelSeverity(d.severityNumber);
  let text = d.severityText.trim();
  if (!number && text) number = severityOfWord(text);
  if (!number) number = SEVERITY.info;
  const own = map.get("statoss.level")?.trim();
  if (own) text = own.toLowerCase();
  if (!text) text = rangeName(number);

  // The time: the line's own, unless it is more than a day ahead.
  let time = d.time;
  if (!time || !Number.isFinite(time.ms) || time.ms > ctx.received + DAY_MS)
    time = { ms: ctx.received, ns: 0 };
  if (time.ms < ctx.received - Math.max(1, ctx.retentionDays) * DAY_MS)
    return "too_old";

  let body =
    typeof d.body === "string"
      ? d.body
      : d.body == null
        ? ""
        : jsonOf(filterSecrets(d.body));
  let truncated = 0;
  if (body.length * 3 > BODY_MAX) {
    const size = Buffer.byteLength(body);
    if (size > BODY_MAX) {
      truncated = size;
      body = cut(body, BODY_MAX);
    }
  }
  body = scrubText(body);

  const attributes: [string, string][] = [];
  let dropped = over;
  let bytes = Buffer.byteLength(body);
  for (const [k, v] of map) {
    if (attributes.length >= ATTRIBUTES_MAX) {
      dropped++;
      continue;
    }
    const key = cutChars(k, KEY_MAX);
    const value = isSensitiveKey(key) ? FILTERED : scrubText(cut(v, VALUE_MAX));
    attributes.push([key, value]);
    bytes += Buffer.byteLength(key) + Buffer.byteLength(value);
  }
  const extra: [string, string][] = [];
  if (truncated) extra.push(["statoss.truncated", String(truncated)]);
  if (dropped) extra.push(["statoss.dropped_attributes", String(dropped)]);
  for (const [k, v] of extra) {
    attributes.push([k, v]);
    bytes += k.length + v.length;
  }

  return {
    time,
    severityNumber: number,
    severityText: cutChars(text, LEVEL_MAX),
    body,
    service: cutChars(service, COLUMN_MAX),
    environment: cutChars(environment, COLUMN_MAX),
    release: cutChars(release, COLUMN_MAX),
    source: d.source,
    traceId,
    spanId,
    attributes,
    bytes,
  };
}
