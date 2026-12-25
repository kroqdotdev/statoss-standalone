import {
  type Attr,
  type Draft,
  Pairs,
  draft,
  otelSeverity,
  timeOfNanos,
} from "./loglines.ts";
import { ProtoError, ProtoReader, ProtoWriter, WIRE } from "./protobuf.ts";

/**
 * OTLP/HTTP logs (opentelemetry.io/docs/specs/otlp): an
 * ExportLogsServiceRequest as protobuf or as OTLP's JSON, read into
 * drafts, and the answers the specification asks for. The messages, from
 * opentelemetry-proto's logs/v1, common/v1 and resource/v1:
 *
 *   ExportLogsServiceRequest { repeated ResourceLogs resource_logs = 1; }
 *   ResourceLogs { Resource resource = 1; repeated ScopeLogs scope_logs = 2; }
 *   Resource { repeated KeyValue attributes = 1; }
 *   ScopeLogs { InstrumentationScope scope = 1; repeated LogRecord log_records = 2; }
 *   InstrumentationScope { string name = 1; string version = 2; repeated KeyValue attributes = 3; }
 *   LogRecord { fixed64 time_unix_nano = 1; fixed64 observed_time_unix_nano = 11;
 *     SeverityNumber severity_number = 2; string severity_text = 3; AnyValue body = 5;
 *     repeated KeyValue attributes = 6; bytes trace_id = 9; bytes span_id = 10;
 *     string event_name = 12; }
 *   KeyValue { string key = 1; AnyValue value = 2; }
 *   AnyValue { oneof: string_value = 1; bool_value = 2; int64 int_value = 3;
 *     double double_value = 4; ArrayValue array_value = 5;
 *     KeyValueList kvlist_value = 6; bytes bytes_value = 7; }
 *   ArrayValue { repeated AnyValue values = 1; }  KeyValueList { repeated KeyValue values = 1; }
 *
 * Every other field is skipped. A request that does not read is "bad
 * data" (400); records past `max` are counted, not read.
 */

export class OtlpError extends Error {}

/** No time: OTLP's 0. */
const NONE = BigInt(0);

/** Values nested deeper than this read "[too deep]". */
export const ANY_DEPTH = 16;
/** Keys read from one list; the rest are skipped. */
export const KEYS_MAX = 1024;

export interface OtlpBatch {
  /** Records in the request, read or not. */
  total: number;
  /** The first `max` records. */
  lines: Draft[];
}

interface Scope {
  resource: Attr[];
  scope: Attr[];
}

// Protobuf

export function readOtlpProto(buf: Buffer, max: number): OtlpBatch {
  const out: OtlpBatch = { total: 0, lines: [] };
  try {
    const r = new ProtoReader(buf);
    while (!r.done) {
      const { field, wire } = r.tag();
      if (field === 1) {
        r.expect(wire, WIRE.bytes);
        resourceLogs(r.message(), out, max);
      } else r.skip(wire);
    }
  } catch (e) {
    if (e instanceof ProtoError)
      throw new OtlpError(`invalid protobuf: ${e.message}`);
    throw e;
  }
  return out;
}

function resourceLogs(r: ProtoReader, out: OtlpBatch, max: number): void {
  let resource: Attr[] = [];
  const scopes: ProtoReader[] = [];
  // The resource may come after its scopes; read it first.
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 1) {
      r.expect(wire, WIRE.bytes);
      const res = r.message();
      while (!res.done) {
        const t = res.tag();
        if (t.field === 1) {
          res.expect(t.wire, WIRE.bytes);
          keyValue(res.message(), resource, 0);
        } else res.skip(t.wire);
      }
    } else if (field === 2) {
      r.expect(wire, WIRE.bytes);
      scopes.push(r.message());
    } else r.skip(wire);
  }
  resource = capped(resource);
  for (const s of scopes) scopeLogs(s, resource, out, max);
}

function scopeLogs(
  r: ProtoReader,
  resource: Attr[],
  out: OtlpBatch,
  max: number,
): void {
  const at: Scope = { resource, scope: [] };
  const records: ProtoReader[] = [];
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 1) {
      r.expect(wire, WIRE.bytes);
      at.scope = scope(r.message());
    } else if (field === 2) {
      r.expect(wire, WIRE.bytes);
      out.total++;
      const m = r.message();
      if (out.lines.length + records.length < max) records.push(m);
    } else r.skip(wire);
  }
  for (const m of records) out.lines.push(logRecord(m, at));
}

function scope(r: ProtoReader): Attr[] {
  let name = "";
  let version = "";
  const attrs: Attr[] = [];
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === WIRE.bytes) name = r.string();
    else if (field === 2 && wire === WIRE.bytes) version = r.string();
    else if (field === 3 && wire === WIRE.bytes)
      keyValue(r.message(), attrs, 0);
    else r.skip(wire);
  }
  return scopeAttrs(name, version, capped(attrs));
}

function logRecord(r: ProtoReader, at: Scope): Draft {
  let time = NONE;
  let observed = NONE;
  let severity = 0;
  let text = "";
  let body: unknown = "";
  const attrs: Attr[] = [];
  let traceId: unknown = "";
  let spanId: unknown = "";
  let eventName = "";
  while (!r.done) {
    const { field, wire } = r.tag();
    switch (field) {
      case 1:
        r.expect(wire, WIRE.fixed64);
        time = r.fixed64();
        break;
      case 11:
        r.expect(wire, WIRE.fixed64);
        observed = r.fixed64();
        break;
      case 2:
        r.expect(wire, WIRE.varint);
        severity = r.varint();
        break;
      case 3:
        r.expect(wire, WIRE.bytes);
        text = r.string();
        break;
      case 5:
        r.expect(wire, WIRE.bytes);
        body = anyValue(r.message(), 0);
        break;
      case 6:
        r.expect(wire, WIRE.bytes);
        keyValue(r.message(), attrs, 0);
        break;
      case 9:
        r.expect(wire, WIRE.bytes);
        traceId = r.bytes();
        break;
      case 10:
        r.expect(wire, WIRE.bytes);
        spanId = r.bytes();
        break;
      case 12:
        r.expect(wire, WIRE.bytes);
        eventName = r.string();
        break;
      default:
        r.skip(wire);
    }
  }
  return toDraft(at, {
    time,
    observed,
    severity,
    text,
    body,
    attrs: capped(attrs),
    traceId,
    spanId,
    eventName,
  });
}

/** A KeyValue onto `list`, until it holds KEYS_MAX (one more marks the overflow). */
function keyValue(r: ProtoReader, list: Attr[], depth: number): void {
  if (list.length > KEYS_MAX) return;
  let key = "";
  let value: unknown = null;
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === WIRE.bytes) key = r.string();
    else if (field === 2 && wire === WIRE.bytes)
      value = anyValue(r.message(), depth + 1);
    else r.skip(wire);
  }
  list.push([key, value]);
}

function anyValue(r: ProtoReader, depth: number): unknown {
  if (depth > ANY_DEPTH) return "[too deep]";
  let value: unknown = null;
  while (!r.done) {
    const { field, wire } = r.tag();
    switch (field) {
      case 1:
        r.expect(wire, WIRE.bytes);
        value = r.string();
        break;
      case 2:
        r.expect(wire, WIRE.varint);
        value = r.bool();
        break;
      case 3:
        r.expect(wire, WIRE.varint);
        value = r.int64();
        break;
      case 4:
        r.expect(wire, WIRE.fixed64);
        value = r.double();
        break;
      case 5: {
        r.expect(wire, WIRE.bytes);
        const a = r.message();
        const list: unknown[] = [];
        while (!a.done) {
          const t = a.tag();
          if (t.field === 1 && t.wire === WIRE.bytes) {
            const item = anyValue(a.message(), depth + 1);
            if (list.length < KEYS_MAX) list.push(item);
          } else a.skip(t.wire);
        }
        value = list;
        break;
      }
      case 6: {
        r.expect(wire, WIRE.bytes);
        const k = r.message();
        const list: Attr[] = [];
        while (!k.done) {
          const t = k.tag();
          if (t.field === 1 && t.wire === WIRE.bytes)
            keyValue(k.message(), list, depth);
          else k.skip(t.wire);
        }
        value = new Pairs(capped(list));
        break;
      }
      case 7:
        r.expect(wire, WIRE.bytes);
        value = r.bytes();
        break;
      default:
        r.skip(wire);
    }
  }
  return value;
}

/** A list of KEYS_MAX at most; the mark of one past it is dropped. */
function capped(list: Attr[]): Attr[] {
  return list.length > KEYS_MAX ? list.slice(0, KEYS_MAX) : list;
}

// JSON

type Json = Record<string, unknown>;

/** OTLP's JSON: lowerCamelCase names (snake_case read too), ids in hex, 64-bit numbers as text or numbers. */
export function readOtlpJson(buf: Buffer, max: number): OtlpBatch {
  let root: unknown;
  try {
    root = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new OtlpError("invalid JSON");
  }
  const request = obj(root);
  if (!request) throw new OtlpError("not an ExportLogsServiceRequest");
  const out: OtlpBatch = { total: 0, lines: [] };
  for (const rl of list(field(request, "resourceLogs", "resource_logs"))) {
    const o = obj(rl);
    if (!o) throw new OtlpError("invalid resourceLogs");
    const resource = jsonKeyValues(field(obj(o.resource) ?? {}, "attributes"));
    for (const sl of list(field(o, "scopeLogs", "scope_logs"))) {
      const s = obj(sl);
      if (!s) throw new OtlpError("invalid scopeLogs");
      const sc = obj(s.scope) ?? {};
      const at: Scope = {
        resource,
        scope: scopeAttrs(
          str(sc.name),
          str(sc.version),
          jsonKeyValues(sc.attributes),
        ),
      };
      for (const rec of list(field(s, "logRecords", "log_records"))) {
        out.total++;
        if (out.lines.length >= max) continue;
        const r = obj(rec);
        if (!r) throw new OtlpError("invalid logRecord");
        out.lines.push(jsonRecord(r, at));
      }
    }
  }
  return out;
}

/** One record in OTLP's JSON, as `otel_log` envelope items send it too. */
export function jsonRecord(
  r: Json,
  at: Scope = { resource: [], scope: [] },
): Draft {
  return toDraft(at, {
    time: nanos(field(r, "timeUnixNano", "time_unix_nano")),
    observed: nanos(
      field(r, "observedTimeUnixNano", "observed_time_unix_nano"),
    ),
    severity: severityField(field(r, "severityNumber", "severity_number")),
    text: str(field(r, "severityText", "severity_text")),
    body: jsonAny(r.body, 0),
    attrs: jsonKeyValues(r.attributes),
    traceId: field(r, "traceId", "trace_id") ?? "",
    spanId: field(r, "spanId", "span_id") ?? "",
    eventName: str(field(r, "eventName", "event_name")),
  });
}

function field(o: Json, camel: string, snake?: string): unknown {
  return o[camel] !== undefined ? o[camel] : snake ? o[snake] : undefined;
}

function obj(v: unknown): Json | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}

function list(v: unknown): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new OtlpError("a list is not a list");
  return v;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function nanos(v: unknown): bigint {
  if (typeof v === "string" && /^\d{1,20}$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isFinite(v) && v > 0)
    return BigInt(Math.floor(v));
  return NONE;
}

/** A severity number, or its enum name (`SEVERITY_NUMBER_WARN`). */
function severityField(v: unknown): number {
  if (typeof v === "string" && /^SEVERITY_NUMBER_/.test(v)) {
    const name = v.slice(16).toLowerCase();
    const base = {
      trace: 1,
      debug: 5,
      info: 9,
      warn: 13,
      error: 17,
      fatal: 21,
    }[name.replace(/[1-4]$/, "")];
    return base ? base + (Number(name.slice(-1)) || 1) - 1 : 0;
  }
  return otelSeverity(v);
}

function jsonKeyValues(v: unknown): Attr[] {
  if (!Array.isArray(v)) return [];
  const out: Attr[] = [];
  for (const kv of v) {
    if (out.length >= KEYS_MAX) break;
    const o = obj(kv);
    if (o && typeof o.key === "string") out.push([o.key, jsonAny(o.value, 1)]);
  }
  return out;
}

function jsonAny(v: unknown, depth: number): unknown {
  const o = obj(v);
  if (!o) return typeof v === "string" ? v : null;
  if (depth > ANY_DEPTH) return "[too deep]";
  const s = field(o, "stringValue", "string_value");
  if (s !== undefined) return typeof s === "string" ? s : String(s);
  const b = field(o, "boolValue", "bool_value");
  if (b !== undefined) return b === true || b === "true";
  const i = field(o, "intValue", "int_value");
  if (i !== undefined)
    return typeof i === "string" && /^-?\d{1,20}$/.test(i)
      ? BigInt.asIntN(64, BigInt(i))
      : typeof i === "number"
        ? i
        : null;
  const d = field(o, "doubleValue", "double_value");
  if (d !== undefined)
    return typeof d === "number" ? d : typeof d === "string" ? Number(d) : null;
  const a = obj(field(o, "arrayValue", "array_value"));
  if (a)
    return (Array.isArray(a.values) ? a.values.slice(0, KEYS_MAX) : []).map(
      (x) => jsonAny(x, depth + 1),
    );
  const kv = obj(field(o, "kvlistValue", "kvlist_value"));
  if (kv) {
    const pairs: Attr[] = [];
    if (Array.isArray(kv.values))
      for (const x of kv.values) {
        if (pairs.length >= KEYS_MAX) break;
        const e = obj(x);
        if (e && typeof e.key === "string")
          pairs.push([e.key, jsonAny(e.value, depth + 1)]);
      }
    return new Pairs(pairs);
  }
  const bytes = field(o, "bytesValue", "bytes_value");
  if (typeof bytes === "string") return Buffer.from(bytes, "base64");
  return null;
}

// Both

function scopeAttrs(name: string, version: string, attrs: Attr[]): Attr[] {
  const out: Attr[] = [];
  if (name) out.push(["otel.scope.name", name]);
  if (version) out.push(["otel.scope.version", version]);
  return out.concat(attrs);
}

function toDraft(
  at: Scope,
  r: {
    time: bigint;
    observed: bigint;
    severity: number;
    text: string;
    body: unknown;
    attrs: Attr[];
    traceId: unknown;
    spanId: unknown;
    eventName: string;
  },
): Draft {
  const ns = r.time > NONE ? r.time : r.observed;
  const attributes = at.resource.concat(at.scope, r.attrs);
  if (r.eventName) attributes.push(["event.name", r.eventName]);
  return draft("otlp", {
    time: ns > NONE ? timeOfNanos(ns) : null,
    severityNumber: otelSeverity(r.severity),
    severityText: r.text,
    body: r.body ?? "",
    traceId: r.traceId,
    spanId: r.spanId,
    attributes,
  });
}

// Answers

export type OtlpEncoding = "proto" | "json";

export const OTLP_TYPES: Record<OtlpEncoding, string> = {
  proto: "application/x-protobuf",
  json: "application/json",
};

/** The encoding a Content-Type names, or null for one OTLP does not use. */
export function otlpEncoding(
  contentType: string | undefined,
): OtlpEncoding | null {
  const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (type === "application/x-protobuf" || type === "application/protobuf")
    return "proto";
  if (type === "application/json") return "json";
  return null;
}

/** ExportLogsServiceResponse: empty, or partial_success { rejected_log_records = 1; error_message = 2; } in field 1. */
export function exportResponse(
  encoding: OtlpEncoding,
  rejected: number,
  message: string,
): Buffer {
  if (encoding === "json")
    return Buffer.from(
      JSON.stringify(
        rejected > 0
          ? {
              partialSuccess: {
                rejectedLogRecords: String(rejected),
                errorMessage: message,
              },
            }
          : {},
      ),
    );
  if (rejected <= 0) return Buffer.alloc(0);
  const partial = new ProtoWriter()
    .uint(1, rejected)
    .string(2, message)
    .finish();
  return new ProtoWriter().bytes(1, partial).finish();
}

/** gRPC's codes for the HTTP statuses intake answers with. */
const GRPC_CODE: Record<number, number> = {
  400: 3, // INVALID_ARGUMENT
  401: 16, // UNAUTHENTICATED
  403: 7, // PERMISSION_DENIED
  404: 5, // NOT_FOUND
  405: 12, // UNIMPLEMENTED
  413: 3,
  415: 3,
  429: 8, // RESOURCE_EXHAUSTED
  500: 13, // INTERNAL
  503: 14, // UNAVAILABLE
};

/** google.rpc.Status { int32 code = 1; string message = 2; }, for a failed request. */
export function statusBody(
  encoding: OtlpEncoding,
  http: number,
  message: string,
): Buffer {
  const code = GRPC_CODE[http] ?? 2;
  if (encoding === "json")
    return Buffer.from(JSON.stringify({ code, message }));
  return new ProtoWriter().uint(1, code).string(2, message).finish();
}
