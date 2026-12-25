import { isLevelName, isSentryLevel, LEVEL_RULE } from "./levels.js";
import type { Logger } from "./logger.js";
import type { LevelOf, SchemaSpec } from "./schema.js";
import type { SentryLevel } from "./types.js";
import { isObject, normalize, safely, safeString } from "./utils.js";

/**
 * Log lines, as Sentry's logger sends them: `log` items in envelopes, each
 * line with a level, a body and typed attributes
 * (https://develop.sentry.dev/sdk/telemetry/logs/).
 */

/** The levels of a log line: OpenTelemetry's six ranges, as Sentry's logger names them. */
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export const LOG_LEVELS: readonly LogLevel[] = [
  "trace",
  "debug",
  "info",
  "warn",
  "error",
  "fatal",
];

/** What intake keeps of a line, in UTF-8 bytes: a body, and an attribute's value. */
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_ATTRIBUTE_BYTES = 8 * 1024;
/** A cut body's size in bytes before the cut, as intake records it. */
export const TRUNCATED = "statoss.truncated";

/** Each level's severity number: the start of its OpenTelemetry range. */
export const LOG_SEVERITY: Readonly<Record<LogLevel, number>> = {
  trace: 1,
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
  fatal: 21,
};

export function isLogLevel(value: unknown): value is LogLevel {
  return (
    typeof value === "string" &&
    (LOG_LEVELS as readonly string[]).includes(value)
  );
}

/** The level a range (a schema's `like`) or a Sentry level is logged at. */
export function logLevelOf(range: string): LogLevel | undefined {
  if (range === "warning") return "warn";
  return isLogLevel(range) ? range : undefined;
}

/** The range a severity number falls in. */
export function rangeOfSeverity(severity: number): LogLevel {
  if (severity >= 21) return "fatal";
  if (severity >= 17) return "error";
  if (severity >= 13) return "warn";
  if (severity >= 9) return "info";
  if (severity >= 5) return "debug";
  return "trace";
}

/** A message made by `logger.fmt`: the text, and the template and values it came from. */
export interface LogMessage {
  /** The message, its values filled in. */
  readonly text: string;
  /** The template, each value written %s, as Sentry's logger writes it. */
  readonly template: string;
  readonly values: readonly unknown[];
  toString(): string;
}

/**
 * A message with parameters: logger.info(logger.fmt`Paid ${amount} for ${order}`).
 * The line's body is the text; the template and each value go along as
 * the attributes sentry.message.template and sentry.message.parameter.<n>.
 */
export function fmt(
  strings: TemplateStringsArray,
  ...values: unknown[]
): LogMessage {
  const parts = Array.from(strings, (s, i) => s ?? strings.raw[i]);
  let text = parts[0];
  for (let i = 1; i < parts.length; i++)
    text += `${bodyOf(values[i - 1])}${parts[i]}`;
  return Object.freeze({
    text,
    template: parts.map((s) => s.replace(/%/g, "%%")).join("%s"),
    values: Object.freeze([...values]),
    toString: () => text,
  });
}

export function isLogMessage(value: unknown): value is LogMessage {
  return (
    isObject(value) &&
    typeof value.text === "string" &&
    typeof value.template === "string" &&
    Array.isArray(value.values)
  );
}

/** A line's attributes: strings, numbers and booleans are sent as they are, anything else as JSON. */
export type LogAttributes = Record<string, unknown>;

/** A log line before it is sent, as beforeSendLog sees it. */
export interface Log {
  level: LogLevel;
  /** The message, with its values filled in. */
  message: string;
  attributes: LogAttributes;
  /** 1 to 24, inside the level's range. */
  severityNumber: number;
  /** Seconds since the epoch, with fractions. */
  timestamp: number;
}

export type LogAttributeValue =
  | { value: string; type: "string" }
  | { value: number; type: "integer" }
  | { value: number; type: "double" }
  | { value: boolean; type: "boolean" };

/** A log line as an envelope's log item holds it. */
export interface SerializedLog {
  timestamp: number;
  level: LogLevel;
  body: string;
  /** 32 lower-case hex digits; Sentry's Relay drops a line without one. */
  trace_id: string;
  severity_number: number;
  attributes: Record<string, LogAttributeValue>;
}

/** An attribute's value as Sentry types it; undefined and null are left out. */
export function serializeAttribute(
  value: unknown,
): LogAttributeValue | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string")
    return { value: cutBytes(value, MAX_ATTRIBUTE_BYTES), type: "string" };
  if (typeof value === "boolean") return { value, type: "boolean" };
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      return { value: safeString(value), type: "string" };
    return Number.isInteger(value)
      ? { value, type: "integer" }
      : { value, type: "double" };
  }
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isSafeInteger(n)
      ? { value: n, type: "integer" }
      : { value: value.toString(), type: "string" };
  }
  const text =
    value instanceof String
      ? String(value)
      : (safely(() => JSON.stringify(normalize(value, 4, 1024, 100))) ??
        safeString(value));
  return { value: cutBytes(text, MAX_ATTRIBUTE_BYTES), type: "string" };
}

/** UTF-8 bytes of one UTF-16 unit at i, and how many units it takes. */
function utf8At(s: string, i: number): [bytes: number, units: number] {
  const c = s.charCodeAt(i);
  if (c < 0x80) return [1, 1];
  if (c < 0x800) return [2, 1];
  if (
    c >= 0xd800 &&
    c <= 0xdbff &&
    i + 1 < s.length &&
    (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00
  )
    return [4, 2];
  // A lone surrogate is written as U+FFFD, three bytes.
  return [3, 1];
}

/** A string's length in UTF-8 bytes. */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length;) {
    const [bytes, units] = utf8At(s, i);
    n += bytes;
    i += units;
  }
  return n;
}

/**
 * A string cut to at most `max` UTF-8 bytes, the cut marked "...", as
 * intake's cut writes it (intake/normalize.ts), never inside a character.
 */
export function cutBytes(s: string, max: number): string {
  if (s.length * 3 <= max || utf8Length(s) <= max) return s;
  let n = 0;
  let i = 0;
  while (i < s.length) {
    const [bytes, units] = utf8At(s, i);
    if (n + bytes > max - 3) break;
    n += bytes;
    i += units;
  }
  // As intake: a lone high surrogate does not end a cut.
  if (i > 0 && /[\ud800-\udbff]/.test(s[i - 1])) i--;
  return `${s.slice(0, i)}...`;
}

/**
 * A body past 64 KiB is cut there, with its size in bytes as
 * statoss.truncated, as intake cuts it and records it: one huge line must
 * not take the batch it is sent in down with it.
 */
export function cutBody(
  body: string,
  attributes: Record<string, LogAttributeValue>,
): string {
  if (body.length * 3 <= MAX_BODY_BYTES) return body;
  const size = utf8Length(body);
  if (size <= MAX_BODY_BYTES) return body;
  attributes[TRUNCATED] = { value: size, type: "integer" };
  return cutBytes(body, MAX_BODY_BYTES);
}

/** The message, or a value in it, as text: objects as JSON. */
export function bodyOf(message: unknown): string {
  if (typeof message === "string") return message;
  if (isLogMessage(message)) return message.text;
  if (message instanceof String) return String(message);
  if (isObject(message) && !(message instanceof Error)) {
    const json = safely(() => JSON.stringify(normalize(message, 4)));
    if (json !== undefined) return json;
  }
  return safeString(message);
}

/** A level of the app's own, as a line is logged at it. */
export interface OwnLogLevel {
  level: LogLevel;
  severity: number;
}

export interface LogLevelChoice {
  level: LogLevel;
  severity: number;
  /** The app's own level, when the line names one. */
  custom?: string;
}

/**
 * The level a line is logged at. One of the six (or a Sentry level) is
 * itself; an app's own level is its range's, with its severity and its
 * name for statoss.level; a name nobody declared ranks as error, as an
 * event's does. Anything else is logged as info.
 */
export function chooseLogLevel(
  level: unknown,
  own: Record<string, OwnLogLevel>,
  logger: Logger,
): LogLevelChoice {
  if (isLogLevel(level)) return { level, severity: LOG_SEVERITY[level] };
  if (isSentryLevel(level)) {
    const as = logLevelOf(level) ?? "error";
    return { level: as, severity: LOG_SEVERITY[as] };
  }
  if (isLevelName(level)) {
    const found = own[level];
    if (found) return { ...found, custom: level };
    logger.warn(
      `Level "${level}" is not in the schema or \`levels\`, so the line is logged as error.`,
    );
    return { level: "error", severity: LOG_SEVERITY.error, custom: level };
  }
  logger.warn(
    `Logged "${safeString(level)}" as info: use trace, debug, info, warn, error, fatal or a level name (${LEVEL_RULE}).`,
  );
  return { level: "info", severity: LOG_SEVERITY.info };
}

/** The ranges of init's `levels`: a Sentry level each. */
export function ownLevelsFromSentry(
  levels: Record<string, SentryLevel>,
): Record<string, OwnLogLevel> {
  const out: Record<string, OwnLogLevel> = {};
  for (const [name, sentAs] of Object.entries(levels)) {
    const level = logLevelOf(sentAs) ?? "error";
    out[name] = { level, severity: LOG_SEVERITY[level] };
  }
  return out;
}

/** What `logger` and the handle's `logger` take as a level, typed by the schema. */
export type LogLevelOf<S = SchemaSpec> = LogLevel | LevelOf<S>;

/** The logger: one method per level, any level by name, and templates. */
export interface AppLogger<S = SchemaSpec> {
  trace(message: string | LogMessage, attributes?: LogAttributes): void;
  debug(message: string | LogMessage, attributes?: LogAttributes): void;
  info(message: string | LogMessage, attributes?: LogAttributes): void;
  warn(message: string | LogMessage, attributes?: LogAttributes): void;
  error(message: string | LogMessage, attributes?: LogAttributes): void;
  fatal(message: string | LogMessage, attributes?: LogAttributes): void;
  /**
   * A line at a level by name: one of the six, a Sentry level, or one of
   * the app's own (with a schema, only its names). An own level is sent at
   * its range's level with the attribute statoss.level.
   */
  log(
    level: LogLevelOf<S>,
    message: string | LogMessage,
    attributes?: LogAttributes,
  ): void;
  /** A message with parameters: logger.fmt`Paid ${amount}`. */
  fmt(strings: TemplateStringsArray, ...values: unknown[]): LogMessage;
}

/** A logger that hands each line to `capture`. */
export function makeAppLogger(
  capture: (
    level: unknown,
    message: unknown,
    attributes: LogAttributes | undefined,
  ) => void,
): AppLogger {
  const at =
    (level: LogLevel) => (message: unknown, attributes?: LogAttributes) =>
      capture(level, message, attributes);
  return Object.freeze({
    trace: at("trace"),
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    fatal: at("fatal"),
    log: (level: unknown, message: unknown, attributes?: LogAttributes) =>
      capture(level, message, attributes),
    fmt,
  });
}
