import { randomUUID } from "node:crypto";
import type {
  StoredBreadcrumb,
  StoredEvent,
  StoredException,
  StoredFrame,
  StoredMechanism,
  StoredRequest,
  StoredSdk,
  StoredUser,
} from "./event.ts";
import { culpritFor, groupingFor, titleFor } from "./grouping.ts";
import {
  FILTERED,
  isSensitiveKey,
  scrubCardsDeep,
  scrubHeaders,
  scrubKeys,
  scrubQuery,
  scrubUrl,
} from "./scrub.ts";
import { browserOf, osOf } from "./useragent.ts";

/**
 * A Sentry event, in any of the shapes the SDKs send, made into the
 * StoredEvent StatOSS keeps: scrubbed, cut to size, titled and grouped.
 */

/** Strings are cut at this many bytes. */
export const STRING_MAX = 8 * 1024;
/** The stored event as JSON, at most. */
export const BODY_MAX = 1024 * 1024;
export const BREADCRUMBS_MAX = 100;
/** Frames a stack keeps: the first 10 and the last 240, as Sentry does. */
export const FRAMES_MAX = 250;
const FRAMES_HEAD = 10;
/** Exceptions an event keeps, the last ones: the chain ends in the one thrown. */
export const EXCEPTIONS_MAX = 10;
/** How deep extra, contexts and other free-form data may nest. */
export const DATA_DEPTH = 5;
/** Tag keys and values are cut at this many characters. */
export const TAG_MAX = 200;
export const TAGS_MAX = 100;
const DAY_MS = 86_400_000;
const TOO_DEEP = "[too deep]";

/**
 * Where symbolicate.ts keeps a mapped frame's minified place on the raw
 * frame. A symbol, so no SDK's JSON can set it.
 */
export const MINIFIED = Symbol("minified");

type Json = Record<string, unknown>;

export interface NormalizeContext {
  /** When intake took the event, in milliseconds. */
  received: number;
  /** The sender's address (CF-Connecting-IP), or empty. */
  clientIp: string;
  /** The envelope header's event id, used when the event has none. */
  eventId?: string;
}

export interface NormalizedEvent {
  event: StoredEvent;
  /** The event's time, clamped, in milliseconds. */
  ts: number;
  /** The stored event as JSON, within BODY_MAX. */
  body: string;
}

/** The event, or null when even trimmed it is over BODY_MAX. */
export function normalizeEvent(
  raw: Json,
  ctx: NormalizeContext,
): NormalizedEvent | null {
  const threads = stackedThreads(raw);
  let exceptions = exceptionsOf(raw, threads);
  let stacktrace = messageStack(raw, threads);
  const { message, template } = messageOf(raw);
  // The JavaScript SDKs send a message's stack as a made-up exception with
  // no type; that event is still a message.
  const only = exceptions.length === 1 ? exceptions[0] : null;
  if (only && !only.type && only.mechanism?.synthetic && message) {
    stacktrace = only.frames;
    exceptions = [];
  }

  const request = requestOf(raw);
  const contexts = contextsOf(raw, request);
  const parts = {
    level: normalizeLevel(raw.level),
    platform: str(raw.platform),
    environment: str(raw.environment),
    release: str(raw.release),
    dist: str(raw.dist),
    serverName: str(raw.server_name),
    transaction: str(raw.transaction),
    logger: str(raw.logger),
    message,
    template,
    exceptions,
    stacktrace,
    breadcrumbs: breadcrumbsOf(raw),
    contexts,
    request,
    user: userOf(raw, ctx.clientIp),
    tags: tagsOf(raw.tags),
    extra: dataObject(raw.extra),
    fingerprint: fingerprintOf(raw.fingerprint),
    sdk: sdkOf(raw.sdk),
    modules: modulesOf(raw.modules),
  };
  // Card numbers come out of every string before anything is derived.
  scrubCardsDeep(parts);

  const handled = handledOf(parts.exceptions);
  const title = titleFor(parts.exceptions, parts.message);
  const ts = clampTime(parseTime(raw.timestamp), ctx.received);
  const event: StoredEvent = {
    v: 1,
    eventId: hexId(raw.event_id) ?? hexId(ctx.eventId) ?? randomHexId(),
    timestamp: new Date(ts).toISOString(),
    received: new Date(ctx.received).toISOString(),
    level: parts.level,
    platform: parts.platform,
    environment: parts.environment,
    release: parts.release,
    dist: parts.dist,
    serverName: parts.serverName,
    transaction: parts.transaction,
    logger: parts.logger,
    type: parts.exceptions.length ? "error" : "default",
    title,
    culprit: culpritFor(parts.transaction, parts.exceptions, parts.stacktrace),
    message: parts.message || (parts.exceptions.at(-1)?.value ?? ""),
    exceptions: parts.exceptions,
    stacktrace: parts.stacktrace,
    breadcrumbs: parts.breadcrumbs,
    contexts: parts.contexts,
    request: parts.request,
    user: parts.user,
    tags: ownTags({ ...parts.tags, ...derivedTags(parts, handled) }),
    extra: parts.extra,
    fingerprint: parts.fingerprint,
    grouping: groupingFor({
      exceptions: parts.exceptions,
      fingerprint: parts.fingerprint,
      template: parts.template,
      message: parts.message,
      title,
    }),
    sdk: parts.sdk,
    modules: parts.modules,
    handled,
  };
  const body = fit(event);
  return body === null ? null : { event, ts, body };
}

// Values

function obj(v: unknown): Json | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}

/** Strings as they are, numbers and booleans as text, anything else empty. */
function str(v: unknown, max = STRING_MAX): string {
  if (typeof v === "string") return cut(v, max);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

function int(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null;
}

/** Cuts a string to `max` UTF-8 bytes, marking the cut with "...". */
export function cut(s: string, max = STRING_MAX): string {
  if (s.length * 3 <= max || Buffer.byteLength(s) <= max) return s;
  let lo = 0;
  let hi = Math.min(s.length, max);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(s.slice(0, mid)) <= max - 3) lo = mid;
    else hi = mid - 1;
  }
  let out = s.slice(0, lo);
  if (/[\ud800-\udbff]$/.test(out)) out = out.slice(0, -1);
  return `${out}...`;
}

function cutChars(s: string, max: number): string {
  if (s.length <= max) return s;
  const out = s.slice(0, max);
  return /[\ud800-\udbff]$/.test(out) ? out.slice(0, -1) : out;
}

/**
 * A JSON copy with strings cut and containers nested at most `levels`
 * deep; deeper ones read "[too deep]".
 */
export function clean(v: unknown, levels: number): unknown {
  if (typeof v === "string") return cut(v);
  if (typeof v === "number" || typeof v === "boolean" || v === null) return v;
  if (Array.isArray(v))
    return levels <= 0 ? TOO_DEEP : v.map((x) => clean(x, levels - 1));
  if (typeof v === "object") {
    if (levels <= 0) return TOO_DEEP;
    const out: Json = {};
    for (const [k, x] of Object.entries(v as Json))
      out[cut(k)] = clean(x, levels - 1);
    return out;
  }
  return null;
}

/**
 * A free-form object (extra, a context, breadcrumb data, frame variables),
 * scrubbed, with keys at most `levels` deep counting its own as the first.
 */
function dataObject(v: unknown, levels = DATA_DEPTH): Json {
  const o = obj(v);
  if (!o) return {};
  const out: Json = {};
  for (const [k, x] of Object.entries(o))
    out[cut(k)] = isSensitiveKey(k)
      ? FILTERED
      : scrubKeys(clean(x, levels - 1));
  return out;
}

// Times and ids

/** Float seconds, or RFC 3339 text (without a zone it is UTC). */
export function parseTime(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v * 1000 : null;
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t) return null;
  if (/^\d+(?:\.\d+)?$/.test(t)) return Number(t) * 1000;
  const zoned = /(?:z|[+-]\d\d:?\d\d)$/i.test(t) ? t : `${t}Z`;
  const ms = Date.parse(zoned);
  return Number.isFinite(ms) ? ms : null;
}

/** Within 30 days back and a minute ahead of arrival; arrival when unknown. */
export function clampTime(ms: number | null, received: number): number {
  if (ms === null) return received;
  return Math.min(Math.max(ms, received - 30 * DAY_MS), received + 60_000);
}

/** 32 lowercase hex digits from a UUID with or without dashes. */
export function hexId(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const hex = v.replace(/-/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? hex : null;
}

export function randomHexId(): string {
  return randomUUID().replace(/-/g, "");
}

export function normalizeLevel(v: unknown, fallback = "error"): string {
  const level = str(v).trim().toLowerCase();
  if (!level) return fallback;
  if (level === "warn") return "warning";
  if (level === "critical") return "fatal";
  if (level === "log") return "info";
  return cutChars(level, 32);
}

// Exceptions and frames

/**
 * `{values: [...]}` or a list, of objects; at most the last `max` of
 * them, found from the end so a list of millions costs only its tail.
 */
export function listOf(v: unknown, max = Infinity): Json[] {
  const list = Array.isArray(v) ? v : (obj(v)?.values ?? []);
  if (!Array.isArray(list)) return [];
  const out: Json[] = [];
  for (let i = list.length - 1; i >= 0 && out.length < max; i--) {
    const o = obj(list[i]);
    if (o) out.push(o);
  }
  return out.reverse();
}

/** `exception` as `{values: [...]}`, a list, or a lone exception. */
export function exceptionValues(raw: Json, max = Infinity): Json[] {
  const e = obj(raw.exception);
  return e && !Array.isArray(e.values) && ("type" in e || "value" in e)
    ? [e]
    : listOf(raw.exception, max);
}

/** The event's threads that have a stack, read once. */
function stackedThreads(raw: Json): Json[] {
  return listOf(raw.threads).filter((t) => obj(t.stacktrace));
}

function exceptionsOf(raw: Json, threads: Json[]): StoredException[] {
  const values = exceptionValues(raw, EXCEPTIONS_MAX);
  const out: StoredException[] = [];
  for (const x of values) {
    let frames = framesOf(x.stacktrace);
    if (!frames.length) frames = framesOf(x.raw_stacktrace);
    if (!frames.length)
      frames = framesOf(threadFor(threads, x.thread_id, values.length === 1));
    const value =
      typeof x.value === "string"
        ? cut(x.value)
        : x.value === undefined || x.value === null
          ? ""
          : cut(JSON.stringify(x.value) ?? "");
    const exception: StoredException = {
      type: str(x.type),
      value,
      module: str(x.module),
      mechanism: mechanismOf(x.mechanism),
      frames,
    };
    if (exception.type || exception.value || frames.length) out.push(exception);
  }
  return out;
}

/**
 * The stack of an exception that came without one: its thread's, by id,
 * or, for a lone exception, the crashed or current thread's.
 */
function threadFor(withStack: Json[], id: unknown, lone: boolean): unknown {
  if (id !== undefined && id !== null) {
    const match = withStack.find((t) => String(t.id) === String(id));
    if (match) return match.stacktrace;
  }
  if (!lone) return undefined;
  const pick =
    withStack.find((t) => t.crashed === true) ??
    withStack.find((t) => t.current === true) ??
    (withStack.length === 1 ? withStack[0] : undefined);
  return pick?.stacktrace;
}

/** A message's own stack: `stacktrace`, or its crashed or current thread. */
function messageStack(raw: Json, threads: Json[]): StoredFrame[] {
  const own = framesOf(raw.stacktrace);
  if (own.length) return own;
  return framesOf(threadFor(threads, undefined, true));
}

function framesOf(stacktrace: unknown): StoredFrame[] {
  const frames = obj(stacktrace)?.frames;
  if (!Array.isArray(frames)) return [];
  return keepFrames(frames)
    .map(obj)
    .filter((f): f is Json => f !== null)
    .map(frameOf);
}

/**
 * The frames kept of a list, cut before any is read: the first 10 and the
 * last 240, so a list of millions of empty frames costs nothing.
 */
function keepFrames<T>(frames: T[]): T[] {
  return frames.length > FRAMES_MAX
    ? [
        ...frames.slice(0, FRAMES_HEAD),
        ...frames.slice(FRAMES_HEAD - FRAMES_MAX),
      ]
    : frames;
}

function frameOf(f: Json): StoredFrame {
  const frame: StoredFrame = {
    file: str(f.filename),
    path: str(f.abs_path),
    module: str(f.module),
    function: str(f.function) || str(f.raw_function) || str(f.symbol),
    line: int(f.lineno),
    column: int(f.colno),
    inApp: f.in_app === true,
  };
  const pre = linesOf(f.pre_context);
  if (pre.length) frame.preContext = pre;
  if (typeof f.context_line === "string")
    frame.contextLine = cut(f.context_line);
  const post = linesOf(f.post_context);
  if (post.length) frame.postContext = post;
  const vars = obj(f.vars);
  if (vars && Object.keys(vars).length) frame.vars = dataObject(vars);
  const minified = obj((f as Record<symbol, unknown>)[MINIFIED]);
  if (minified)
    frame.minified = {
      path: str(minified.path),
      line: int(minified.line),
      column: int(minified.column),
      function: str(minified.function),
      ...(minified.unnamed === true ? { unnamed: true } : {}),
    };
  return frame;
}

function linesOf(v: unknown): string[] {
  return Array.isArray(v) ? v.map((line) => str(line)) : [];
}

function mechanismOf(v: unknown): StoredMechanism | null {
  const m = obj(v);
  if (!m) return null;
  return {
    type: str(m.type),
    handled: typeof m.handled === "boolean" ? m.handled : null,
    synthetic: m.synthetic === true,
  };
}

function handledOf(exceptions: StoredException[]): boolean | null {
  const said = exceptions
    .map((e) => e.mechanism?.handled)
    .filter((h): h is boolean => typeof h === "boolean");
  if (said.includes(false)) return false;
  return said.length ? true : null;
}

// Message

/**
 * The formatted message and its template. `logentry` is the template and
 * its parameters; `message` is plain text, or the same object in older
 * SDKs.
 */
function messageOf(raw: Json): { message: string; template: string } {
  const entry = obj(raw.logentry) ?? obj(raw.message);
  const template = entry ? str(entry.message) : "";
  const plain = typeof raw.message === "string" ? cut(raw.message) : "";
  const message =
    (entry ? str(entry.formatted) : "") ||
    plain ||
    (template ? cut(formatTemplate(template, entry?.params)) : "");
  return { message, template };
}

/** `%s`-style templates, and `%(name)s` with named parameters. */
export function formatTemplate(template: string, params: unknown): string {
  const list = Array.isArray(params) ? params : [];
  const named = obj(params);
  if (!list.length && !named) return template;
  let next = 0;
  // Flags and widths are bounded: unbounded, `[-#0 +]*` and `\d*` share
  // the zeros of "%000..." and cost quadratic time.
  return template.replace(
    /%(?:\((\w{1,64})\))?[-#0 +]{0,5}\d{0,3}(?:\.\d{1,3})?([sdifrx%])/g,
    (match, name: string | undefined, kind: string) => {
      if (kind === "%") return "%";
      const value = name ? named?.[name] : list[next++];
      if (value === undefined) return match;
      return typeof value === "string" ? value : JSON.stringify(value);
    },
  );
}

// The rest of the event

function breadcrumbsOf(raw: Json): StoredBreadcrumb[] {
  return listOf(raw.breadcrumbs)
    .slice(-BREADCRUMBS_MAX)
    .map((c) => {
      const time = parseTime(c.timestamp);
      const crumb: StoredBreadcrumb = {
        timestamp: time === null ? "" : new Date(time).toISOString(),
        type: str(c.type),
        category: str(c.category),
        level: c.level === undefined ? "" : normalizeLevel(c.level, ""),
        message: str(c.message),
      };
      const data = dataObject(c.data);
      if (Object.keys(data).length) crumb.data = data;
      return crumb;
    });
}

function contextsOf(raw: Json, request: StoredRequest | null): Json {
  const contexts: Json = {};
  for (const [name, value] of Object.entries(obj(raw.contexts) ?? {})) {
    // A context is itself the first level.
    if (obj(value)) contexts[cut(name)] = dataObject(value, DATA_DEPTH - 1);
  }
  // Browser SDKs leave the browser and OS to the server.
  const ua = request && headerValue(request.headers, "user-agent");
  if (ua) {
    const browser = browserOf(ua);
    if (browser && !contexts.browser)
      contexts.browser = { ...browser, type: "browser" };
    const os = osOf(ua);
    if (os && !contexts.os) contexts.os = { ...os, type: "os" };
  }
  return contexts;
}

function headerValue(headers: Record<string, string>, name: string): string {
  for (const [k, v] of Object.entries(headers))
    if (k.toLowerCase() === name) return v;
  return "";
}

function requestOf(raw: Json): StoredRequest | null {
  const r = obj(raw.request);
  if (!r) return null;
  const request: StoredRequest = {
    url: scrubUrl(str(r.url)),
    method: str(r.method).toUpperCase(),
    query: scrubQuery(queryOf(r.query_string)),
    headers: scrubHeaders(pairsOf(r.headers)),
  };
  if (r.data !== undefined && r.data !== null)
    request.data = requestData(r.data);
  return request;
}

/** Form or JSON bodies sent as text are read, so their keys are scrubbed. */
function requestData(data: unknown): unknown {
  if (typeof data === "string") {
    const text = data.trim();
    if (text.startsWith("{") || text.startsWith("[")) {
      try {
        return scrubKeys(clean(JSON.parse(text), DATA_DEPTH));
      } catch {
        // Not JSON after all: kept as text.
      }
    } else if (/^[^=&\s]+=[^&\s]*(?:&[^=&\s]+=[^&\s]*)*$/.test(text)) {
      return cut(scrubQuery(text));
    }
    return cut(data);
  }
  return scrubKeys(clean(data, DATA_DEPTH));
}

function queryOf(v: unknown): string {
  if (typeof v === "string") return cut(v.replace(/^\?/, ""));
  const pairs = pairsOf(v);
  return cut(
    Object.entries(pairs)
      .map(([k, x]) => `${k}=${x}`)
      .join("&"),
  );
}

/** Headers and the like, sent as an object or as [name, value] pairs. */
function pairsOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const entries: [unknown, unknown][] = Array.isArray(v)
    ? v.filter(
        (p): p is [unknown, unknown] => Array.isArray(p) && p.length === 2,
      )
    : Object.entries(obj(v) ?? {});
  for (const [k, x] of entries) {
    if (typeof k !== "string" || !k) continue;
    const value = Array.isArray(x) ? x.map((y) => str(y)).join(", ") : str(x);
    out[cut(k)] = value;
  }
  return out;
}

function userOf(raw: Json, clientIp: string): StoredUser | null {
  const u = obj(raw.user) ?? {};
  let ip = str(u.ip_address);
  // `{{auto}}`, or the newer SDKs' infer_ip, asks for the sender's address.
  const infer = obj(obj(raw.sdk)?.settings)?.infer_ip === "auto";
  if (ip === "{{auto}}" || (!ip && infer)) ip = clientIp;
  const user: StoredUser = {
    id: str(u.id),
    email: str(u.email),
    username: str(u.username),
    ip,
    name: str(u.name),
  };
  return Object.values(user).some(Boolean) ? user : null;
}

/** String values only; keys and values cut, sensitive ones filtered. */
function tagsOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const entries: [unknown, unknown][] = Array.isArray(v)
    ? v.filter(
        (p): p is [unknown, unknown] => Array.isArray(p) && p.length === 2,
      )
    : Object.entries(obj(v) ?? {});
  let count = 0;
  for (const [k, x] of entries) {
    if (count >= TAGS_MAX) break;
    const key = typeof k === "string" ? k.trim() : "";
    if (!key) continue;
    const value =
      typeof x === "string"
        ? x
        : typeof x === "number" || typeof x === "boolean"
          ? String(x)
          : null;
    if (value === null) continue;
    const name = cutChars(key, TAG_MAX);
    out[name] = isSensitiveKey(key)
      ? FILTERED
      : (scrubKeys(cutChars(value, TAG_MAX)) as string);
    count++;
  }
  return out;
}

function fingerprintOf(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => str(x))
    .filter(Boolean)
    .slice(0, 50);
}

function sdkOf(v: unknown): StoredSdk | null {
  const sdk = obj(v);
  if (!sdk) return null;
  return { name: str(sdk.name), version: str(sdk.version) };
}

function modulesOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(obj(v) ?? {}))
    if (typeof x === "string") out[cut(k)] = cut(x);
  return out;
}

/**
 * The tags every event gets from its own fields, over any the SDK set
 * under the same names.
 */
function derivedTags(
  e: {
    environment: string;
    release: string;
    level: string;
    logger: string;
    contexts: Json;
    request: StoredRequest | null;
    exceptions: StoredException[];
  },
  handled: boolean | null,
): Record<string, string> {
  const tags: Record<string, string> = {};
  const set = (name: string, value: string) => {
    if (value) tags[name] = cutChars(value, TAG_MAX);
  };
  set("environment", e.environment);
  set("release", e.release);
  set("level", e.level);
  set("browser", nameVersion(e.contexts.browser));
  set("os", nameVersion(e.contexts.os) || nameVersion(e.contexts.client_os));
  set("runtime", nameVersion(e.contexts.runtime));
  set("url", e.request ? e.request.url.split(/[?#]/)[0] : "");
  set("handled", handled === null ? "" : handled ? "yes" : "no");
  set("mechanism", e.exceptions.at(-1)?.mechanism?.type ?? "");
  set("logger", e.logger);
  return tags;
}

/**
 * The app's own level and category, trimmed, the
 * level in lowercase and both cut to what the schema keeps; empty ones go.
 */
function ownTags(tags: Record<string, string>): Record<string, string> {
  for (const [name, max, lower] of [
    ["statoss.level", 32, true],
    ["statoss.category", 64, false],
  ] as const) {
    if (!(name in tags)) continue;
    const value = cutChars(
      lower ? tags[name].trim().toLowerCase() : tags[name].trim(),
      max,
    );
    if (value) tags[name] = value;
    else delete tags[name];
  }
  return tags;
}

function nameVersion(context: unknown): string {
  const c = obj(context);
  if (!c) return "";
  return `${str(c.name)} ${str(c.version)}`.trim();
}

/** The value for a user count: id, else email, username or address. */
export function userKey(user: StoredUser | null): string {
  if (!user) return "";
  if (user.id) return `id:${user.id}`;
  if (user.email) return `email:${user.email}`;
  if (user.username) return `username:${user.username}`;
  if (user.ip) return `ip:${user.ip}`;
  return "";
}

// Size

/**
 * The event as JSON within BODY_MAX: breadcrumbs go first, oldest first,
 * then the frames' source lines, then what is left of the free-form data,
 * then the middle of long stacks. Null when that is still not enough.
 */
export function fit(event: StoredEvent): string | null {
  // What is cheap to bound comes before the first JSON.stringify, so an
  // event built to be huge is never written out whole.
  event.exceptions = event.exceptions.slice(-EXCEPTIONS_MAX);
  for (const e of event.exceptions) e.frames = keepFrames(e.frames);
  event.stacktrace = keepFrames(event.stacktrace);
  event.breadcrumbs = event.breadcrumbs.slice(-BREADCRUMBS_MAX);
  let body = JSON.stringify(event);
  const fits = () => Buffer.byteLength(body) <= BODY_MAX;
  while (!fits() && event.breadcrumbs.length) {
    event.breadcrumbs = event.breadcrumbs.slice(
      Math.ceil(event.breadcrumbs.length / 2),
    );
    body = JSON.stringify(event);
  }
  const frames = () => [
    ...event.exceptions.flatMap((e) => e.frames),
    ...event.stacktrace,
  ];
  const steps: (() => void)[] = [
    () => {
      for (const f of frames()) {
        delete f.preContext;
        delete f.contextLine;
        delete f.postContext;
      }
    },
    () => {
      for (const f of frames()) delete f.vars;
    },
    () => {
      event.extra = {};
      if (event.request) delete event.request.data;
      event.modules = {};
    },
    () => {
      event.contexts = {};
    },
    () => {
      const keep = (list: StoredFrame[]) =>
        list.length > 50 ? [...list.slice(0, 10), ...list.slice(-40)] : list;
      for (const e of event.exceptions) e.frames = keep(e.frames);
      event.stacktrace = keep(event.stacktrace);
    },
  ];
  for (const step of steps) {
    if (fits()) break;
    step();
    body = JSON.stringify(event);
  }
  return fits() ? body : null;
}
