import type { IncomingMessage, ServerResponse } from "node:http";
import { logKey } from "./auth.ts";
import {
  type Body,
  BodyError,
  type Budget,
  MAX_BODY,
  encodingOf,
  readBody,
} from "./decompress.ts";
import { DrainError, readJsonLines } from "./drains.ts";
import type { Keys } from "./keys.ts";
import { FrameIds, LogplexError, readLogplex } from "./logplex.ts";
import { originAllowed } from "./origins.ts";
import {
  LOG_LINES_MAX,
  type LogBatch,
  type LogDeps,
  type LogResult,
  busyRefusal,
  logsBusy,
  takeLogs,
} from "./logs.ts";
import {
  OTLP_TYPES,
  OtlpError,
  type OtlpEncoding,
  exportResponse,
  otlpEncoding,
  readOtlpJson,
  readOtlpProto,
  statusBody,
} from "./otlp.ts";

/**
 * The log paths: `POST /v1/logs` (OTLP/HTTP),
 * `POST /logs` (JSON, NDJSON) and `POST /logs/heroku` (logplex). Each
 * takes the app's key alone, since a key names one app, and answers in
 * its sender's terms: OTLP with an ExportLogsServiceResponse or a Status,
 * /logs with JSON, Heroku with an empty body.
 */

export type LogWay = "otlp" | "json" | "heroku";

const PATHS: Record<string, LogWay> = {
  "/v1/logs": "otlp",
  "/logs": "json",
  "/logs/heroku": "heroku",
};

/** The way in a path names, with or without a trailing slash. */
export function logWay(pathname: string): LogWay | null {
  return PATHS[pathname.replace(/\/+$/, "")] ?? null;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "retry-after, x-statoss-error",
};

const PREFLIGHT = {
  ...CORS,
  "Access-Control-Allow-Methods": "POST",
  "Access-Control-Allow-Headers":
    "content-type, content-encoding, authorization, x-statoss-key",
  "Access-Control-Max-Age": "86400",
};

export interface LogContext {
  keys: Keys;
  logs: LogDeps;
  /** Log bodies' share of the bodies' budget. */
  bodies: Budget;
  frames: FrameIds;
  received: number;
}

export async function handleLogs(
  req: IncomingMessage,
  res: ServerResponse,
  way: LogWay,
  ctx: LogContext,
): Promise<void> {
  const type = (req.headers["content-type"] ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const encoding: OtlpEncoding =
    way === "otlp" ? (otlpEncoding(type) ?? "json") : "json";
  const fail = (
    status: number,
    detail: string,
    headers: Record<string, string> = {},
  ) => failure(req, res, way, encoding, status, detail, headers);

  if (req.method === "OPTIONS" && way !== "heroku") {
    res.writeHead(200, { ...PREFLIGHT, "Content-Length": "0" });
    res.end();
    return;
  }
  if (req.method !== "POST")
    return fail(405, "method not allowed", {
      Allow: way === "heroku" ? "POST" : "POST, OPTIONS",
    });
  if (!ctx.keys.loaded) return fail(503, "not ready", { "Retry-After": "10" });
  const given = logKey(req.headers);
  if (!given)
    return fail(
      401,
      "missing authorization: send the app's key as Authorization: Bearer, X-Statoss-Key or HTTP Basic",
    );
  const key = ctx.keys.byKeyOnly(given);
  if (!key) return fail(403, "unknown key");
  // The key is the errors key too: the websites it allows hold here as well.
  if (!originAllowed(key.allowedOrigins, req.headers)) {
    ctx.logs.outcomes.add(
      key.appNum,
      "log_item",
      "filtered",
      "origin_not_allowed",
      1,
      ctx.received,
    );
    ctx.logs.stats.filtered++;
    return fail(403, "this key is not allowed from this website");
  }
  if (!key.logsOn) return fail(403, "logs are off for this app's team");

  if (way === "otlp" && !otlpEncoding(type))
    return fail(
      415,
      "Content-Type must be application/x-protobuf or application/json",
    );
  if (way === "heroku" && type && type !== "application/logplex-1")
    return fail(415, "Content-Type must be application/logplex-1");
  if (
    way === "json" &&
    (otlpEncoding(type) === "proto" || type === "application/logplex-1")
  )
    return fail(
      415,
      type === "application/logplex-1"
        ? "logplex goes to /logs/heroku"
        : "OTLP goes to /v1/logs",
    );
  if (Number(req.headers["content-length"]) > MAX_BODY)
    return fail(413, "request body too large");
  if (logsBusy(ctx.logs)) {
    const busy = busyRefusal();
    return fail(busy.status, busy.detail, {
      "Retry-After": String(busy.retryAfter),
    });
  }

  let body: Body;
  try {
    body = await readBody(req, encodingOf(header(req, "content-encoding")), {
      budget: ctx.bodies,
    });
  } catch (e) {
    if (e instanceof BodyError) return fail(e.status, e.message, e.headers);
    throw e;
  }
  try {
    let batch: LogBatch;
    const frameId = header(req, "logplex-frame-id").slice(0, 200);
    try {
      batch = read(way, encoding, body.data, req);
    } catch (e) {
      if (e instanceof DrainError) return fail(e.status, e.message);
      if (e instanceof OtlpError || e instanceof LogplexError)
        return fail(400, e.message);
      throw e;
    }
    // A batch Heroku sends again after a failure is already kept.
    if (
      way === "heroku" &&
      frameId &&
      ctx.frames.has(key.appNum, frameId, ctx.received)
    )
      return answer(res, way, encoding, null);
    const result = takeLogs(batch, key, ctx.logs, { received: ctx.received });
    if (result.refusal) {
      const r = result.refusal;
      return fail(r.status, r.detail, { "Retry-After": String(r.retryAfter) });
    }
    if (way === "heroku" && frameId)
      ctx.frames.add(key.appNum, frameId, ctx.received);
    answer(res, way, encoding, result);
  } finally {
    body.release();
  }
}

function read(
  way: LogWay,
  encoding: OtlpEncoding,
  data: Buffer,
  req: IncomingMessage,
): LogBatch {
  if (way === "otlp") {
    const b =
      encoding === "proto"
        ? readOtlpProto(data, LOG_LINES_MAX)
        : readOtlpJson(data, LOG_LINES_MAX);
    return { total: b.total, lines: b.lines, rawBytes: data.length };
  }
  if (way === "json")
    return { ...readJsonLines(data, LOG_LINES_MAX), rawBytes: data.length };
  const b = readLogplex(data, LOG_LINES_MAX);
  const said = header(req, "logplex-msg-count");
  if (said && Number(said) !== b.total)
    throw new LogplexError(
      `Logplex-Msg-Count is ${said.slice(0, 10)}, the body holds ${b.total}`,
    );
  return { ...b, rawBytes: data.length };
}

/** The answer to lines taken: in OTLP's terms, as JSON, or empty for Heroku. */
function answer(
  res: ServerResponse,
  way: LogWay,
  encoding: OtlpEncoding,
  result: LogResult | null,
): void {
  if (way === "heroku") {
    res.writeHead(200, { "Content-Length": "0" });
    res.end();
    return;
  }
  const body =
    way === "otlp"
      ? exportResponse(encoding, result?.rejected ?? 0, result?.why ?? "")
      : Buffer.from(
          JSON.stringify({
            accepted: result?.accepted ?? 0,
            rejected: result?.rejected ?? 0,
          }),
        );
  res.writeHead(200, {
    ...CORS,
    "Content-Type": way === "otlp" ? OTLP_TYPES[encoding] : "application/json",
    "Content-Length": String(body.length),
  });
  res.end(body);
}

/** A refusal: OTLP's Status, `{"detail"}`, or for Heroku nothing; the words in X-Statoss-Error. */
function failure(
  req: IncomingMessage,
  res: ServerResponse,
  way: LogWay,
  encoding: OtlpEncoding,
  status: number,
  detail: string,
  headers: Record<string, string>,
): void {
  const body =
    way === "heroku"
      ? Buffer.alloc(0)
      : way === "otlp"
        ? statusBody(encoding, status, detail)
        : Buffer.from(JSON.stringify({ detail }));
  const extra: Record<string, string> = {
    "X-Statoss-Error": detail,
    ...headers,
  };
  // A body left unread is not read: the connection closes after this.
  if (!req.complete) extra.Connection = "close";
  res.writeHead(status, {
    ...(way === "heroku" ? {} : CORS),
    ...(way === "heroku"
      ? {}
      : {
          "Content-Type":
            way === "otlp" ? OTLP_TYPES[encoding] : "application/json",
        }),
    "Content-Length": String(body.length),
    ...extra,
  });
  res.end(body);
}

function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}
