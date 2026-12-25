import {
  type Attr,
  type Draft,
  type LogSource,
  draft,
  levelOf,
  otelSeverity,
  parseLogTime,
} from "./loglines.ts";

/**
 * `POST /logs`: a JSON array, NDJSON, or one object, from Vercel's drains,
 * Fly's log shipper (Vector), JSON loggers (pino, winston, bunyan) or any
 * code. Each object is one line; a line of NDJSON that is not JSON is kept
 * as a line of text.
 */

/** A body /logs will not take, with the status to answer (400 unless said). */
export class DrainError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** OTLP's JSON (`{"resourceLogs": [...]}`), which belongs at /v1/logs. */
function otlpRequest(v: unknown): boolean {
  const o = obj(v);
  return Boolean(o && ("resourceLogs" in o || "resource_logs" in o));
}

const wrongPath = () => new DrainError("OTLP goes to /v1/logs", 415);

type Json = Record<string, unknown>;

/** The body's lines, the first `max` read and the rest counted. */
export function readJsonLines(
  buf: Buffer,
  max: number,
): { total: number; lines: (Draft | null)[] } {
  const text = buf.toString("utf8").replace(/^﻿/, "");
  const start = text.search(/\S/);
  if (start === -1) return { total: 0, lines: [] };
  let whole: unknown;
  let parsed = false;
  try {
    whole = JSON.parse(text);
    parsed = true;
  } catch {
    // NDJSON, or text lines.
  }
  if (parsed) {
    if (otlpRequest(whole)) throw wrongPath();
    if (Array.isArray(whole))
      return {
        total: whole.length,
        lines: whole.slice(0, max).map(lineOf),
      };
    if (whole && typeof whole === "object")
      return { total: 1, lines: [lineOf(whole)] };
    // A lone string or number.
    return { total: 1, lines: [lineOf(whole)] };
  }
  if (text[start] === "[") throw new DrainError("invalid JSON array");
  const lines: (Draft | null)[] = [];
  let total = 0;
  let pos = 0;
  while (pos < text.length) {
    let end = text.indexOf("\n", pos);
    if (end === -1) end = text.length;
    const line = text.slice(pos, end).trim();
    pos = end + 1;
    if (!line) continue;
    total++;
    if (lines.length >= max) continue;
    let value: unknown = line;
    if (line[0] === "{")
      try {
        value = JSON.parse(line);
      } catch {
        // Kept as text.
      }
    // An OpenTelemetry Collector's file of requests, one a line.
    if (otlpRequest(value)) throw wrongPath();
    lines.push(lineOf(value));
  }
  return { total, lines };
}

/** One element: an object, or text; anything else does not read. */
function lineOf(v: unknown): Draft | null {
  if (typeof v === "string")
    return v.trim() ? draft("json", { body: v }) : null;
  const o = obj(v);
  return o ? jsonLine(o) : null;
}

const MESSAGE = ["message", "msg", "body", "log", "text"];
const LEVEL = ["level", "severity", "log.level", "lvl", "levelname"];
const TIME = ["timestamp", "time", "ts", "@timestamp", "date"];

/** Which platform sent an object, by the fields only it writes. */
export function sourceOf(o: Json): LogSource {
  if (typeof o.deploymentId === "string" && ("projectId" in o || "source" in o))
    return "vercel";
  if (obj(obj(o.fly)?.app) || typeof o["fly.app.name"] === "string")
    return "fly";
  return "json";
}

/** A JSON object as a line, by its platform's fields or a logger's. */
export function jsonLine(o: Json): Draft {
  const source = sourceOf(o);
  const used = new Set<string>();
  const d = draft(source);

  // The message: the first of the names that is text, else the first there.
  let body: unknown;
  for (const k of MESSAGE)
    if (typeof o[k] === "string") {
      body = o[k];
      used.add(k);
      break;
    }
  if (body === undefined)
    for (const k of MESSAGE)
      if (o[k] !== undefined && o[k] !== null) {
        body = o[k];
        used.add(k);
        break;
      }

  // The level: a word, a logger's number, or OpenTelemetry's.
  for (const k of LEVEL) {
    const v = k === "log.level" ? (o[k] ?? obj(o.log)?.level) : o[k];
    if (v === undefined || v === null) continue;
    const level = levelOf(v);
    if (level.number || level.text) {
      d.severityNumber = level.number;
      d.severityText = level.text;
      if (k === "log.level" && !(k in o))
        d.drop = [...(d.drop ?? []), "log.level"];
      else used.add(k);
      break;
    }
  }
  const sn = otelSeverity(o.severity_number ?? o.severityNumber);
  if (sn) {
    d.severityNumber = sn;
    used.add(
      o.severity_number !== undefined ? "severity_number" : "severityNumber",
    );
  }

  for (const k of TIME) {
    const t = parseLogTime(o[k]);
    if (t) {
      d.time = t;
      used.add(k);
      break;
    }
  }

  if (source === "vercel") vercel(o, d, used);
  else if (source === "fly") fly(o, d, used);
  else logger(o, d, used);

  if (body === undefined && source === "vercel") body = vercelRequest(o);
  d.body = body ?? "";
  if (typeof d.body === "string" && source !== "json") embedded(d);

  const attributes: Attr[] = [];
  for (const k of Object.keys(o)) if (!used.has(k)) attributes.push([k, o[k]]);
  d.attributes = attributes.concat(d.attributes);
  return d;
}

/** Vercel's drain (vercel.com/docs/drains/reference/logs). */
function vercel(o: Json, d: Draft, used: Set<string>): void {
  if (typeof o.projectName === "string") {
    d.service = o.projectName;
    used.add("projectName");
  }
  const custom =
    typeof o.customEnvironment === "string" ? o.customEnvironment : "";
  if (custom) {
    d.environment = custom;
    used.add("customEnvironment");
    used.add("environment");
  }
  // Its `source` (lambda, edge, build) is not the line's source.
  if ("source" in o) {
    used.add("source");
    d.attributes.push(["vercel.source", o.source]);
  }
}

/** A request line without a message, as Vercel sends for static files and the edge. */
function vercelRequest(o: Json): string {
  const p = obj(o.proxy);
  if (!p) return "";
  return [p.method, p.path, p.statusCode ?? o.statusCode]
    .filter((x) => typeof x === "string" || typeof x === "number")
    .join(" ");
}

/** Fly's log shipper: `fly.app.name`, `fly.app.instance`, `fly.region`, `log.level`. */
function fly(o: Json, d: Draft, used: Set<string>): void {
  const flat = typeof o["fly.app.name"] === "string" ? o["fly.app.name"] : "";
  const name = flat || obj(obj(o.fly)?.app)?.name;
  if (typeof name === "string") d.service = name;
  if (flat) used.add("fly.app.name");
  else d.drop = [...(d.drop ?? []), "fly.app.name"];
  // fly.app.instance is two levels down.
  d.depth = 2;
}

/** pino, bunyan and winston; `service` (winston's defaultMeta) names the service. */
function logger(o: Json, d: Draft, used: Set<string>): void {
  if (typeof o.service === "string") {
    d.service = o.service;
    used.add("service");
    return;
  }
  // pino and bunyan name the logger `name`, with a number for the level.
  if (
    typeof o.name === "string" &&
    typeof o.level === "number" &&
    ("pid" in o || "hostname" in o)
  ) {
    d.service = o.name;
    used.add("name");
  }
}

/**
 * A message that is itself a JSON object: an app writing JSON lines to
 * stdout behind a drain. Its fields add to the line's, its message, level
 * and time over the platform's.
 */
export function embedded(d: Draft): void {
  const s = (d.body as string).trim();
  if (
    s.length < 2 ||
    s.length > 64 * 1024 ||
    s[0] !== "{" ||
    s[s.length - 1] !== "}"
  )
    return;
  let inner: unknown;
  try {
    inner = JSON.parse(s);
  } catch {
    return;
  }
  const o = obj(inner);
  if (!o) return;
  const line = jsonLine(o);
  d.body = line.body;
  if (line.severityNumber || line.severityText) {
    d.severityNumber = line.severityNumber;
    d.severityText = line.severityText;
  }
  if (line.time) d.time = line.time;
  if (line.service && !d.service) d.service = line.service;
  d.attributes = d.attributes.concat(line.attributes);
  if (line.drop) d.drop = [...(d.drop ?? []), ...line.drop];
}

function obj(v: unknown): Json | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}
