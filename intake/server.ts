#!/usr/bin/env node
// The error intake: takes events from Sentry's SDKs and @statoss/sdk, and
// log lines from them, OpenTelemetry and the drains (logroutes.ts), and
// writes them to ClickHouse, whose tables it makes as it starts. The keys,
// the limits, the allowed websites and the days things are kept come from
// the app, through ClickHouse (keys.ts). Node 24 runs these .ts files as
// they are; nothing to install.
//
//   CLICKHOUSE_PASSWORD=... node server.ts
//
// PORT              8080
// CLICKHOUSE_URL    http://clickhouse:8123
// CLICKHOUSE_USER   statoss
// CLICKHOUSE_PASSWORD
// MAKE_TABLES       0 for a ClickHouse user that may not make tables
// CLIENT_IP_HEADER  x-forwarded-for: the header the proxy in front writes
//                   the visitor's address in; cf-connecting-ip behind
//                   Cloudflare

import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
} from "node:http";
import { type AddressInfo, isIP } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { keyFromDsn, requestKey } from "./auth.ts";
import { ClickHouse, type Store } from "./clickhouse.ts";
import {
  BODY_BUDGET,
  type Body,
  BodyError,
  Budget,
  MAX_BODY,
  PRE_AUTH_BUDGET,
  encodingOf,
  readBody,
} from "./decompress.ts";
import { type Envelope, EnvelopeError, parseEnvelope } from "./envelope.ts";
import {
  type Answer,
  type Deps,
  MapQueue,
  type Stats,
  ingestEnvelope,
  ingestStore,
  newStats,
} from "./ingest.ts";
import { type AppKey, KEYS_EVERY_MS, KEYS_STALE_MS, Keys } from "./keys.ts";
import { Buckets, DailyBytes, Quotas, dayStart, monthStart } from "./limits.ts";
import { handleLogs, logWay } from "./logroutes.ts";
import { FrameIds } from "./logplex.ts";
import {
  LOGS_BATCH_BYTES,
  LOGS_BATCH_ROWS,
  LOGS_BODY_BUDGET,
  LOGS_MAX_ROWS,
  LOGS_WRITER_BUDGET,
  type LogDeps,
  type LogStats,
  newLogStats,
} from "./logs.ts";
import { originAllowed } from "./origins.ts";
import { Outcomes } from "./outcomes.ts";
import { TABLE, outcomeLine } from "./rows.ts";
import { ClickHouseFiles, Symbolicator } from "./symbolicate.ts";
import { makeTables } from "./schema.ts";
import { Writer } from "./writer.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  // Without these a browser hides the rate limits from the SDK.
  "Access-Control-Expose-Headers":
    "x-sentry-error, x-sentry-rate-limits, retry-after",
};

const PREFLIGHT = {
  ...CORS,
  "Access-Control-Allow-Methods": "POST",
  "Access-Control-Allow-Headers":
    "content-type, x-sentry-auth, sentry-trace, baggage",
  "Access-Control-Max-Age": "86400",
};

/** The reason counted for a request from a website the key does not allow. */
export const ORIGIN_REASON = "origin_not_allowed";

const ROUTE = /^\/api\/(\d{1,10})\/(envelope|store)\/?$/;

export interface Intake {
  keys: Keys;
  deps: Deps;
  /** True while ClickHouse answers and a key snapshot is loaded. */
  healthy: () => boolean;
  /** Bytes the bodies being read may hold together; BODY_BUDGET if unset. */
  bodies?: Budget;
  /**
   * Bytes the reads that carry no key may hold until the envelope's first
   * line names it, apart from `bodies`; PRE_AUTH_BUDGET if unset.
   */
  preAuth?: Budget;
  /** How long such a read waits for that first line; FIRST_LINE_MS if unset. */
  firstLineMs?: number;
  /** The log paths; without them they answer 404. */
  logs?: LogDeps;
  /** Heroku frames already taken; one of its own if unset. */
  frames?: FrameIds;
  /** Where the proxy in front writes the visitor's address, lower case. */
  clientIpHeader?: string;
  now?: () => number;
  log?: (message: string) => void;
}

export function handler(
  intake: Intake,
): (req: IncomingMessage, res: ServerResponse) => void {
  const bodies = intake.bodies ?? new Budget(BODY_BUDGET);
  const preAuth = intake.preAuth ?? new Budget(PRE_AUTH_BUDGET);
  const logBodies = new Budget(LOGS_BODY_BUDGET, bodies);
  const frames = intake.frames ?? new FrameIds();
  return (req, res) => {
    const way = intake.logs ? logWay(req.url?.split("?")[0] ?? "/") : null;
    const work =
      way && intake.logs
        ? handleLogs(req, res, way, {
            keys: intake.keys,
            logs: intake.logs,
            bodies: logBodies,
            frames,
            received: (intake.now ?? Date.now)(),
          })
        : handle(req, res, intake, bodies, preAuth);
    work.catch((e: unknown) => {
      intake.log?.(`request failed: ${e instanceof Error ? e.name : "error"}`);
      if (!res.headersSent) reply(req, res, 500, "internal error");
      else res.destroy();
    });
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  intake: Intake,
  bodies: Budget,
  preAuth: Budget,
): Promise<void> {
  const received = (intake.now ?? Date.now)();
  const url = new URL(req.url ?? "/", "http://intake");
  if (url.pathname === "/health") {
    if (req.method !== "GET" && req.method !== "HEAD")
      return reply(req, res, 405, "method not allowed", { Allow: "GET, HEAD" });
    // Whatever else is said, without a key snapshot every request is 503.
    const ok = intake.healthy() && intake.keys.loaded;
    const text = ok ? "ok" : "unavailable";
    res.writeHead(ok ? 200 : 503, {
      "Content-Type": "text/plain",
      "Content-Length": String(text.length),
      "Cache-Control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : text);
    return;
  }
  const route = ROUTE.exec(url.pathname);
  if (!route) return reply(req, res, 404, "not found");
  if (req.method === "OPTIONS") {
    res.writeHead(200, { ...PREFLIGHT, "Content-Length": "0" });
    res.end();
    return;
  }
  if (req.method !== "POST")
    return reply(req, res, 405, "method not allowed", {
      Allow: "POST, OPTIONS",
    });
  const num = Number(route[1]);
  const store = route[2] === "store";
  const { keys, deps } = intake;
  // Without keys no key can be told good or bad; the SDK may try later.
  if (!keys.loaded) return reply(req, res, 503, "not ready");

  let key: AppKey | undefined;
  const given = requestKey(req.headers, url.searchParams);
  if (given) {
    key = keys.find(given, num);
    if (!key) return reply(req, res, 403, "unknown key for this app");
    // Before the body is read: a website the key does not allow costs nothing.
    const refused = refuseOrigin(req, key, deps, received);
    if (refused) return reply(req, res, 403, refused);
  }
  // Only an envelope can still name its key, in its own header.
  if (!key && store)
    return reply(req, res, 401, "missing authorization information");

  if (Number(req.headers["content-length"]) > MAX_BODY)
    return reply(req, res, 413, "request body too large");
  let body: Body;
  try {
    body = await readBody(req, encodingOf(req.headers["content-encoding"]), {
      budget: bodies,
      // Sent through a tunnel, the key is in the envelope's own header:
      // read that line alone and check it before the rest comes in. Until
      // it has, the read holds from its own small pool, not from `bodies`,
      // and gives up if the line is slow.
      preAuth,
      firstLineMs: intake.firstLineMs,
      firstLine: key
        ? undefined
        : (line) => {
            const named = keyFromEnvelopeHeader(line, num, keys);
            const refused = refuseOrigin(req, named, deps, received);
            if (refused) throw new BodyError(403, refused);
            key = named;
          },
    });
  } catch (e) {
    if (e instanceof BodyError)
      return reply(req, res, e.status, e.message, e.headers);
    throw e;
  }
  try {
    if (!key) return reply(req, res, 401, "missing authorization information");
    const clientIp = clientAddress(req, intake.clientIpHeader);
    let answer: Answer;
    if (store) {
      answer = ingestStore(body.data, { key, received, clientIp }, deps);
    } else {
      let envelope: Envelope;
      try {
        envelope = parseEnvelope(body.data);
      } catch (e) {
        if (e instanceof EnvelopeError)
          return reply(req, res, 400, `invalid envelope: ${e.message}`);
        throw e;
      }
      answer = ingestEnvelope(envelope, { key, received, clientIp }, deps);
    }
    send(res, answer.status, answer.body, answer.headers);
  } finally {
    body.release();
  }
}

/**
 * Why the request may not use the key, or null: its Origin, or Referer
 * without one, names a website the key's list does not hold (origins.ts).
 * Counted as filtered, origin_not_allowed, under errors.
 */
function refuseOrigin(
  req: IncomingMessage,
  key: AppKey,
  deps: Deps,
  received: number,
): string | null {
  if (originAllowed(key.allowedOrigins, req.headers)) return null;
  deps.outcomes.add(
    key.appNum,
    "error",
    "filtered",
    ORIGIN_REASON,
    1,
    received,
  );
  deps.stats.filtered++;
  return "this key is not allowed from this website";
}

/** The app key an envelope's header line names in its dsn, or a refusal. */
function keyFromEnvelopeHeader(line: Buffer, num: number, keys: Keys): AppKey {
  let header: unknown;
  try {
    header = JSON.parse(line.toString("utf8"));
  } catch {
    throw new BodyError(400, "invalid envelope: invalid envelope header");
  }
  const dsn =
    header && typeof header === "object"
      ? (header as Record<string, unknown>).dsn
      : undefined;
  const given = keyFromDsn(dsn);
  if (!given) throw new BodyError(401, "missing authorization information");
  const key = keys.find(given, num);
  if (!key) throw new BodyError(403, "unknown key for this app");
  return key;
}

/**
 * The visitor's address, for an event that asks for it. The last entry of
 * the header is the one the nearest proxy wrote; what is left of it the
 * sender may have made up. Without the header it is the connection's own.
 */
export function clientAddress(
  req: Pick<IncomingMessage, "headers" | "socket">,
  name = "x-forwarded-for",
): string {
  const value = req.headers[name];
  const text = Array.isArray(value) ? value.join(",") : (value ?? "");
  const last = text.split(",").at(-1)?.trim() ?? "";
  const address = last || (req.socket.remoteAddress ?? "");
  const bare = address.replace(/^::ffff:(?=\d+\.)/i, "");
  return isIP(bare) ? bare : "";
}

function send(
  res: ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    ...CORS,
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(body)),
    ...headers,
  });
  res.end(body);
}

/** An error as Sentry answers one: `{"detail": "..."}`. */
function reply(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  detail: string,
  headers: Record<string, string> = {},
): void {
  const extra: Record<string, string> = {
    "X-Sentry-Error": detail,
    ...headers,
  };
  // A body left unread is not read: the connection closes after this.
  if (!req.complete) extra.Connection = "close";
  send(res, status, JSON.stringify({ detail }), extra);
}

// The process

export interface Config {
  port: number;
  clickhouse: { url: string; user: string; password: string };
  makeTables: boolean;
  clientIpHeader: string;
}

export function readConfig(env: NodeJS.ProcessEnv): Config {
  return {
    port: Number(env.PORT) || 8080,
    clickhouse: {
      url: env.CLICKHOUSE_URL || "http://clickhouse:8123",
      user: env.CLICKHOUSE_USER || "statoss",
      password: env.CLICKHOUSE_PASSWORD ?? "",
    },
    makeTables: env.MAKE_TABLES !== "0",
    clientIpHeader:
      env.CLIENT_IP_HEADER?.trim().toLowerCase() || "x-forwarded-for",
  };
}

/**
 * The month's accepted errors and messages per team, and per app for its
 * share of the team's quota, from the outcomes already written, for the
 * quotas after a start and every 5 minutes.
 */
export async function loadQuotas(
  store: Store,
  keys: Keys,
  quotas: Quotas,
  now: number,
  appQuotas?: Quotas,
): Promise<void> {
  const rows = await store.select(
    "SELECT app_num, sum(quantity) AS n FROM errors.outcomes WHERE minute >= toDateTime({start:UInt32}, 'UTC') AND outcome = 'accepted' AND category IN ('error', 'default') GROUP BY app_num FORMAT JSONEachRow",
    { start: String(monthStart(now) / 1000) },
  );
  const counts = new Map<string, number>();
  const apps = new Map<string, number>();
  for (const row of rows) {
    const team = keys.teamOf(Number(row.app_num));
    if (!team) continue;
    counts.set(team, (counts.get(team) ?? 0) + Number(row.n));
    apps.set(String(Number(row.app_num)), Number(row.n));
  }
  quotas.load(counts, now);
  appQuotas?.load(apps, now);
}

/**
 * Today's accepted log bytes per team (UTC, by arrival), from the outcomes
 * already written, for the daily caps after a start and every 5 minutes.
 */
export async function loadLogBytes(
  store: Store,
  keys: Keys,
  daily: DailyBytes,
  now: number,
): Promise<void> {
  const rows = await store.select(
    "SELECT app_num, sum(quantity) AS n FROM errors.outcomes WHERE minute >= toDateTime({start:UInt32}, 'UTC') AND outcome = 'accepted' AND category = 'log_byte' GROUP BY app_num FORMAT JSONEachRow",
    { start: String(dayStart(now) / 1000) },
  );
  const counts = new Map<string, number>();
  for (const row of rows) {
    const team = keys.teamOf(Number(row.app_num));
    if (team) counts.set(team, (counts.get(team) ?? 0) + Number(row.n));
  }
  daily.load(counts, now);
}

const QUOTAS_EVERY_MS = 5 * 60_000;
const FLUSH_EVERY_MS = 1_000;
const SUMMARY_EVERY_MS = 60_000;
/** How long a stop waits for ClickHouse to take what is waiting. */
const DRAIN_MS = 20_000;
/** And, within that, for the events waiting for their source maps. */
const MAP_DRAIN_MS = 5_000;

function logSummary(s: LogStats, writer: Writer): string {
  return `logs: ${s.lines} lines (${s.bytes} bytes), ${s.refused} refused, ${s.busy} busy, ${s.invalid} invalid, ${s.filtered} filtered; ${writer.waiting} rows waiting`;
}

function summary(stats: Stats, writer: Writer): string {
  return `minute: ${stats.accepted} events, ${stats.refused} refused, ${stats.invalid} invalid, ${stats.feedback} feedback, ${stats.checkIns} check-ins, ${stats.filtered} filtered; source maps: ${stats.mapped} mapped, ${stats.unmapped} not, ${stats.mapQueueFull} past the queue; ${writer.waiting} rows waiting`;
}

export function main(): Server {
  const log = (message: string) => console.log(message);
  const config = readConfig(process.env);
  if (!config.clickhouse.password)
    log("CLICKHOUSE_PASSWORD is not set: signing in without one");
  const store = new ClickHouse(config.clickhouse);
  const keys = new Keys();
  const outcomes = new Outcomes();
  const writer = new Writer(store, {
    log,
    // Rows dropped for room are counted like any other loss.
    onDrop: (table, gone) => {
      if (table === TABLE.outcomes) return;
      for (const e of gone)
        outcomes.add(
          e.app,
          e.category,
          "invalid",
          "buffer_full",
          1,
          Date.now(),
        );
    },
  });
  // The logs' own writer and budget, so logs never push out error events.
  const logWriter = new Writer(store, {
    log,
    batch: LOGS_BATCH_ROWS,
    batchBytes: LOGS_BATCH_BYTES,
    maxRows: LOGS_MAX_ROWS,
    maxBytes: LOGS_WRITER_BUDGET,
    onDrop: (_table, gone) => {
      for (const e of gone)
        outcomes.add(
          e.app,
          "log_item",
          "invalid",
          "buffer_full",
          1,
          Date.now(),
        );
    },
  });
  const mapper = new MapQueue(new Symbolicator(new ClickHouseFiles(store)), {
    log,
  });
  const deps: Deps = {
    buckets: new Buckets(),
    quotas: new Quotas(),
    appQuotas: new Quotas(),
    writer,
    outcomes,
    stats: newStats(),
    mapper,
  };
  const logs: LogDeps = {
    writer: logWriter,
    daily: new DailyBytes(),
    buckets: deps.buckets,
    outcomes,
    stats: newLogStats(),
  };
  deps.logs = logs;
  const healthy = () =>
    keys.loaded && Date.now() - keys.lastAnswer < KEYS_STALE_MS;
  const server = createServer(
    handler({
      keys,
      deps,
      healthy,
      log,
      logs,
      clientIpHeader: config.clientIpHeader,
    }),
  );
  // Longer than proxies keep their idle connections (90 to 120 s), so they
  // are never surprised by a close.
  server.keepAliveTimeout = 130_000;
  server.headersTimeout = 135_000;
  server.requestTimeout = 60_000;

  let failing = false;
  let tablesMade = !config.makeTables;
  let polling = false;
  let quotasLoaded = false;
  const quotasNow = async () => {
    try {
      await loadQuotas(store, keys, deps.quotas, Date.now(), deps.appQuotas);
      await loadLogBytes(store, keys, logs.daily, Date.now());
      quotasLoaded = true;
    } catch (e) {
      log(`quotas: ${e instanceof Error ? e.message : "error"}`);
    }
  };
  const pollKeys = async () => {
    // A slow ClickHouse, or the tables being made, outlasts one look.
    if (polling) return;
    polling = true;
    try {
      if (!tablesMade) {
        await makeTables(store);
        tablesMade = true;
        log("clickhouse: the tables are there");
      }
      const changed = await keys.poll(store, Date.now());
      if (failing) log("clickhouse: answering again");
      failing = false;
      if (changed) log(`keys: snapshot ${keys.snapshot}, ${keys.size} keys`);
      if (changed && !quotasLoaded) await quotasNow();
    } catch (e) {
      if (!failing) log(`keys: ${e instanceof Error ? e.message : "error"}`);
      failing = true;
    } finally {
      polling = false;
    }
  };
  const flush = () => {
    for (const row of outcomes.take(Date.now()))
      writer.push(TABLE.outcomes, {
        line: outcomeLine(row),
        app: row.app,
        category: row.category,
      });
    writer.tick();
    logWriter.tick();
  };
  const timers = [
    setInterval(pollKeys, KEYS_EVERY_MS),
    setInterval(quotasNow, QUOTAS_EVERY_MS),
    setInterval(flush, FLUSH_EVERY_MS),
    setInterval(() => {
      // A quiet minute says nothing.
      const s = deps.stats;
      if (
        s.accepted +
          s.refused +
          s.invalid +
          s.feedback +
          s.checkIns +
          s.filtered ||
        writer.waiting
      )
        log(summary(s, writer));
      const l = logs.stats;
      if (
        l.lines + l.refused + l.busy + l.invalid + l.filtered ||
        logWriter.waiting
      )
        log(logSummary(l, logWriter));
      Object.assign(logs.stats, newLogStats());
      if (outcomes.overflow) {
        log(`outcomes: ${outcomes.overflow} counted past the row caps`);
        outcomes.overflow = 0;
      }
      Object.assign(deps.stats, newStats());
      deps.buckets.prune(Date.now());
    }, SUMMARY_EVERY_MS),
  ];
  void pollKeys();

  server.listen(config.port, () =>
    log(`intake listening on ${(server.address() as AddressInfo).port}`),
  );

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`${signal}: stopping`);
    for (const t of timers) clearInterval(t);
    // Requests under way finish; idle connections close now.
    await new Promise<void>((done) => {
      const force = setTimeout(() => {
        server.closeAllConnections();
        done();
      }, 5_000);
      server.close(() => {
        clearTimeout(force);
        done();
      });
      server.closeIdleConnections();
    });
    const deadline = Date.now() + DRAIN_MS;
    await mapper.drain(Date.now() + MAP_DRAIN_MS);
    for (const row of outcomes.take(Date.now(), true))
      writer.push(TABLE.outcomes, {
        line: outcomeLine(row),
        app: row.app,
        category: row.category,
      });
    const [all, allLogs] = await Promise.all([
      writer.drain(deadline),
      logWriter.drain(deadline),
    ]);
    log(
      all && allLogs
        ? "stopped, every row written"
        : `stopped, ${writer.waiting + logWriter.waiting} rows not written`,
    );
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
  return server;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main();
