import { randomBytes } from "node:crypto";
import {
  type ClientRequest,
  type Server,
  createServer,
  request,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  brotliCompressSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  MemoryStore,
  NODE_KEY,
  PYTHON_KEY,
  appKey,
  envelopeFixture,
  until,
} from "./fixtures/helpers.ts";
import { BODY_BUDGET, Budget, PRE_AUTH_BUDGET } from "./decompress.ts";
import { type Deps, newStats } from "./ingest.ts";
import { Keys } from "./keys.ts";
import { Buckets, Quotas } from "./limits.ts";
import { Outcomes } from "./outcomes.ts";
import { TABLE } from "./rows.ts";
import { clientAddress, handler } from "./server.ts";
import { Writer } from "./writer.ts";

const NOW = Date.parse("2026-10-07T16:44:10Z");

let server: Server;
let base: string;
let store: MemoryStore;
let keys: Keys;
let deps: Deps;
let healthy = true;
let bodies: Budget;
let preAuth: Budget;
let firstLineMs: number | undefined;

beforeAll(async () => {
  server = createServer((req, res) =>
    handler({
      keys,
      deps,
      bodies,
      preAuth,
      firstLineMs,
      healthy: () => healthy,
      now: () => NOW,
    })(req, res),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  healthy = true;
  bodies = new Budget(BODY_BUDGET);
  preAuth = new Budget(PRE_AUTH_BUDGET);
  firstLineMs = undefined;
  store = new MemoryStore();
  keys = new Keys();
  keys.use("1", [
    appKey(),
    appKey({ key: PYTHON_KEY, appNum: 8, appId: "app_billing" }),
  ]);
  deps = {
    buckets: new Buckets(),
    quotas: new Quotas(),
    appQuotas: new Quotas(),
    writer: new Writer(store),
    outcomes: new Outcomes(),
    stats: newStats(),
  };
});

afterEach(() => {
  deps.writer.tick();
});

const auth = (key: string) => ({
  "x-sentry-auth": `Sentry sentry_key=${key}, sentry_version=7, sentry_client=sentry.python/2.71.0`,
});

async function post(
  path: string,
  body: Buffer | string,
  headers: Record<string, string> = {},
) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    // fetch's types take a plain Uint8Array, not a Buffer.
    body: typeof body === "string" ? body : new Uint8Array(body),
    headers,
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: () => JSON.parse(text),
  };
}

/** Lets the writer send what waits, and returns one table's rows. */
async function rows(table: string) {
  deps.writer.tick();
  await new Promise((r) => setTimeout(r, 0));
  return store.lines(table);
}

const outcomes = () =>
  deps.outcomes
    .take(NOW, true)
    .map((o) => [o.app, o.category, o.outcome, o.reason, o.quantity].join(" "));

function event(extra: Record<string, unknown> = {}) {
  const payload = JSON.stringify({
    event_id: "207b2d8d67144641861f15687ec52538",
    exception: { values: [{ type: "TypeError", value: "x is undefined" }] },
    ...extra,
  });
  return `{}\n{"type":"event"}\n${payload}\n`;
}

describe("routes", () => {
  it("answers health from ClickHouse and the keys", async () => {
    let res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    healthy = false;
    res = await fetch(`${base}/health`);
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("unavailable");
  });

  it("fails health when no key snapshot has loaded, whatever else says", async () => {
    keys = new Keys();
    healthy = true;
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("unavailable");
    const head = await fetch(`${base}/health`, { method: "HEAD" });
    expect(head.status).toBe(503);
  });

  it("answers browsers' preflight", async () => {
    const res = await fetch(`${base}/api/7/envelope/`, { method: "OPTIONS" });
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST",
      "access-control-allow-headers":
        "content-type, x-sentry-auth, sentry-trace, baggage",
      "access-control-max-age": "86400",
    });
  });

  it("takes both paths with and without the trailing slash", async () => {
    for (const path of [
      "/api/7/envelope/",
      "/api/7/envelope",
      "/api/7/store/",
      "/api/7/store",
    ]) {
      const body = path.includes("store") ? '{"message":"hi"}' : event();
      const res = await post(path, body, auth(NODE_KEY));
      expect(res.status, path).toBe(200);
    }
  });

  it("answers 404 elsewhere and 405 for other methods, as Sentry does", async () => {
    const missing = await post("/api/7/minidump/", "x", auth(NODE_KEY));
    expect(missing.status).toBe(404);
    expect(missing.json()).toEqual({ detail: "not found" });
    const get = await fetch(`${base}/api/7/envelope/`);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST, OPTIONS");
  });

  it("answers 503 until a key snapshot has loaded", async () => {
    keys = new Keys();
    const res = await post("/api/7/envelope/", event(), auth(NODE_KEY));
    expect(res.status).toBe(503);
  });
});

describe("keys", () => {
  it("takes the key from X-Sentry-Auth", async () => {
    const res = await post(
      "/api/7/envelope/",
      event(),
      auth(NODE_KEY.toUpperCase()),
    );
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ id: "207b2d8d67144641861f15687ec52538" });
  });

  it("takes the key from the query, as browsers send it", async () => {
    const res = await post(
      `/api/7/envelope/?sentry_version=7&sentry_key=${NODE_KEY}&sentry_client=sentry.javascript.browser%2F11.4.0`,
      event(),
    );
    expect(res.status).toBe(200);
  });

  it("takes the key from an Authorization: Sentry header", async () => {
    const res = await post("/api/7/envelope/", event(), {
      authorization: `Sentry sentry_key=${NODE_KEY}, sentry_version=7`,
    });
    expect(res.status).toBe(200);
  });

  it("takes the key from the envelope's dsn, as tunnels send it", async () => {
    const res = await post(
      "/api/7/envelope/",
      `{"dsn":"https://${NODE_KEY}@status.example.com/7"}\n{"type":"event"}\n{"message":"via tunnel"}`,
    );
    expect(res.status).toBe(200);
    expect((await rows(TABLE.events))[0].title).toBe("via tunnel");
  });

  it("answers 401 without a key", async () => {
    for (const [path, body] of [
      ["/api/7/envelope/", event()],
      ["/api/7/store/", '{"message":"x"}'],
      ["/api/7/envelope/", '{"dsn":"not a dsn"}\n'],
    ]) {
      const res = await post(path, body);
      expect(res.status).toBe(401);
      expect(res.json()).toEqual({
        detail: "missing authorization information",
      });
      expect(res.headers.get("x-sentry-error")).toBe(
        "missing authorization information",
      );
    }
  });

  it("answers 403 for an unknown key, or another app's", async () => {
    const unknown = await post(
      "/api/7/envelope/",
      event(),
      auth("f".repeat(32)),
    );
    expect(unknown.status).toBe(403);
    expect(unknown.json()).toEqual({ detail: "unknown key for this app" });
    const other = await post("/api/8/envelope/", event(), auth(NODE_KEY));
    expect(other.status).toBe(403);
    const viaDsn = await post(
      "/api/8/envelope/",
      `{"dsn":"https://${NODE_KEY}@status.example.com/7"}\n`,
    );
    expect(viaDsn.status).toBe(403);
    expect(outcomes()).toEqual([]);
  });
});

describe("reads before the key is known", () => {
  const MIB = 1024 * 1024;
  /** Base64 has no newline: the first line of this brotli body never ends. */
  const noLine = brotliCompressSync(
    Buffer.from(randomBytes(30_000).toString("base64")),
  );

  /** A request with no key that sends `first` and is left open. */
  function slow(encoding: string, first: Buffer | string) {
    const out: { status: number; error: string; req: ClientRequest } = {
      status: 0,
      error: "",
      req: request(
        `${base}/api/7/envelope/`,
        {
          method: "POST",
          headers: encoding ? { "content-encoding": encoding } : {},
        },
        (res) => {
          res.resume();
          out.status = res.statusCode ?? 0;
          out.error = String(res.headers["x-sentry-error"] ?? "");
        },
      ),
    };
    out.req.on("error", () => undefined);
    out.req.write(first);
    return out;
  }

  it("does not let slow reads without a key use up the budget of those with one", async () => {
    // Room for two brotli decoders and a little over.
    bodies = new Budget(36 * MIB);
    const held = [
      slow("br", noLine.subarray(0, 2000)),
      slow("br", noLine.subarray(0, 2000)),
    ];
    await until(() => preAuth.used >= 34 * MIB);
    // A third finds the pre-auth pool full and is turned away on its own.
    const third = slow("br", noLine.subarray(0, 2000));
    await until(() => third.status !== 0);
    expect(third.status).toBe(503);
    // None of it came out of the shared budget, so a request with a key
    // that needs a decoder of its own is read.
    expect(bodies.used).toBe(0);
    expect(bodies.peak).toBe(0);
    const ok = await post(
      "/api/8/envelope/",
      brotliCompressSync(envelopeFixture("python-exception")),
      { ...auth(PYTHON_KEY), "content-encoding": "br" },
    );
    expect(ok.status).toBe(200);
    for (const h of [...held, third]) h.req.destroy();
    await until(() => preAuth.used === 0);
    expect(bodies.used).toBe(0);
  });

  it("answers 408 to a first line that is late, and frees what it held", async () => {
    firstLineMs = 100;
    const late = slow("", '{"dsn":"https://');
    await until(() => late.status !== 0);
    expect(late.status).toBe(408);
    expect(late.error).toBe("timed out waiting for the envelope header");
    expect(preAuth.used).toBe(0);
    expect(bodies.peak).toBe(0);
    late.req.destroy();
  });

  it("reads a tunnel's envelope whose first line comes in two pieces", async () => {
    firstLineMs = 1000;
    const dsn = `{"dsn":"https://${NODE_KEY}@status.example.com/7"}`;
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        `${base}/api/7/envelope/`,
        { method: "POST" },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.write(dsn.slice(0, 20));
      setTimeout(
        () =>
          req.end(
            `${dsn.slice(20)}\n{"type":"event"}\n{"message":"slow tunnel"}`,
          ),
        50,
      );
    });
    expect(status).toBe(200);
    expect(preAuth.used).toBe(0);
    expect(bodies.peak).toBeGreaterThan(0);
    expect(bodies.used).toBe(0);
    expect((await rows(TABLE.events))[0].title).toBe("slow tunnel");
  });

  it("keeps the usual path for a request that sends its key", async () => {
    const res = await post(
      "/api/8/envelope/",
      gzipSync(envelopeFixture("python-exception")),
      { ...auth(PYTHON_KEY), "content-encoding": "gzip" },
    );
    expect(res.status).toBe(200);
    expect(preAuth.peak).toBe(0);
    expect(bodies.peak).toBeGreaterThan(0);
  });
});

describe("bodies", () => {
  const body = envelopeFixture("python-exception");

  it.each([
    ["gzip", gzipSync],
    ["deflate", deflateSync],
    ["br", brotliCompressSync],
    ["zstd", zstdCompressSync],
  ] as const)("reads %s", async (encoding, compress) => {
    const res = await post("/api/8/envelope/", compress(body), {
      ...auth(PYTHON_KEY),
      "content-encoding": encoding,
    });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ id: "b81e9b5a44114a1ca067249effb57a80" });
  });

  it("answers 413 past 20 MiB after decompression", async () => {
    const bomb = gzipSync(Buffer.alloc(30 * 1024 * 1024, " "));
    const res = await post("/api/8/envelope/", bomb, {
      ...auth(PYTHON_KEY),
      "content-encoding": "gzip",
    });
    expect(res.status).toBe(413);
    expect(res.json()).toEqual({ detail: "request body too large" });
  });

  it("answers 413 at once for a declared length past 20 MiB", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        `${base}/api/8/envelope/`,
        {
          method: "POST",
          headers: {
            ...auth(PYTHON_KEY),
            "content-length": String(21 * 1024 * 1024),
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.write("{}\n");
    });
    expect(status).toBe(413);
  });

  it("answers 415 for an encoding it does not read, 400 for a bad envelope", async () => {
    const enc = await post("/api/8/envelope/", body, {
      ...auth(PYTHON_KEY),
      "content-encoding": "compress",
    });
    expect(enc.status).toBe(415);
    const bad = await post(
      "/api/8/envelope/",
      "not an envelope",
      auth(PYTHON_KEY),
    );
    expect(bad.status).toBe(400);
    expect(bad.json()).toEqual({
      detail: "invalid envelope: invalid envelope header",
    });
    const corrupt = await post("/api/8/envelope/", body, {
      ...auth(PYTHON_KEY),
      "content-encoding": "gzip",
    });
    expect(corrupt.status).toBe(400);
  });
});

describe("items", () => {
  it("stores an event as its row", async () => {
    const res = await post(
      "/api/8/envelope/",
      envelopeFixture("python-exception"),
      {
        ...auth(PYTHON_KEY),
        "cf-connecting-ip": "203.0.113.9",
      },
    );
    expect(res.json()).toEqual({ id: "b81e9b5a44114a1ca067249effb57a80" });
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-expose-headers")).toBe(
      "x-sentry-error, x-sentry-rate-limits, retry-after",
    );
    const [row] = await rows(TABLE.events);
    expect(row).toMatchObject({
      app_num: 8,
      event_id: "b81e9b5a-4411-4a1c-a067-249effb57a80",
      ts: "2026-10-07 16:44:08.703",
      received: "2026-10-07 16:44:10.000",
      level: "error",
      type: "error",
      platform: "python",
      environment: "production",
      release: "billing@3.1.0",
      title: "PaymentDeclined: card declined for amount 1250",
      culprit: "charge (python_sdk.py)",
      message: "card declined for amount 1250",
      exception_type: "PaymentDeclined",
      handled: 1,
      user_key: "id:99",
      sdk_name: "sentry.python",
      sdk_version: "2.71.0",
      retention_days: 30,
    });
    expect(row.group_hash).toMatch(/^\d+$/);
    expect(typeof row.body).toBe("string");
    expect(JSON.parse(row.body as string).grouping.hash).toBe(row.group_hash);
    expect(outcomes()).toEqual(["8 error accepted  1"]);
  });

  it("stores the store endpoint's one event", async () => {
    const res = await post(
      "/api/7/store/",
      JSON.stringify({
        event_id: "29b8771bf53142eb8ac4d4871d9d1177",
        message: "old SDK",
      }),
      auth(NODE_KEY),
    );
    expect(res.json()).toEqual({ id: "29b8771bf53142eb8ac4d4871d9d1177" });
    expect((await rows(TABLE.events))[0]).toMatchObject({
      type: "default",
      title: "old SDK",
    });
    expect(outcomes()).toEqual(["7 default accepted  1"]);
  });

  it("answers {} when the envelope had no event", async () => {
    const res = await post(
      "/api/7/envelope/",
      envelopeFixture("node-check-in"),
      auth(NODE_KEY),
    );
    expect(res.json()).toEqual({});
  });

  it("stores check-ins", async () => {
    await post(
      "/api/7/envelope/",
      envelopeFixture("node-check-in"),
      auth(NODE_KEY),
    );
    await post(
      "/api/8/envelope/",
      envelopeFixture("python-check-in"),
      auth(PYTHON_KEY),
    );
    expect(await rows(TABLE.checkIns)).toEqual([
      {
        app_num: 7,
        ts: "2026-10-07 16:44:10.000",
        check_in_id: "44dda90388dd486ea5abbe36798be91a",
        monitor_slug: "nightly-report",
        status: "ok",
        duration_seconds: 1.25,
        environment: "production",
        retention_days: 30,
      },
      {
        app_num: 8,
        ts: "2026-10-07 16:44:10.000",
        check_in_id: "f0c0a0c483434b079541de289b45d15b",
        monitor_slug: "invoice-run",
        status: "ok",
        duration_seconds: 2.5,
        environment: "production",
        retention_days: 30,
      },
    ]);
    expect(outcomes()).toEqual([
      "7 monitor accepted  1",
      "8 monitor accepted  1",
    ]);
  });

  it("stores feedback, new and old", async () => {
    await post(
      "/api/7/envelope/",
      envelopeFixture("node-feedback"),
      auth(NODE_KEY),
    );
    await post(
      "/api/7/envelope/",
      '{}\n{"type":"user_report"}\n{"event_id":"0d22d0ba16ec49f089722002f540b431","name":"Bo","email":"bo@example.com","comments":"It broke at 4111 1111 1111 1111"}\n',
      auth(NODE_KEY),
    );
    const [fresh, old] = await rows(TABLE.feedback);
    expect(fresh).toMatchObject({
      app_num: 7,
      event_id: "",
      name: "Ann",
      email: "ann@example.com",
      message: "The button does nothing",
      environment: "production",
      release: "checkout@1.4.2",
    });
    expect(fresh.feedback_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(old).toMatchObject({
      event_id: "0d22d0ba16ec49f089722002f540b431",
      name: "Bo",
      message: "It broke at [Filtered]",
      ts: "2026-10-07 16:44:10.000",
    });
    expect(outcomes()).toEqual(["7 feedback accepted  2"]);
  });

  it("adds a client report's discarded counts to the outcomes", async () => {
    await post(
      "/api/7/envelope/",
      envelopeFixture("node-client-report"),
      auth(NODE_KEY),
    );
    await post(
      "/api/8/envelope/",
      envelopeFixture("python-client-report"),
      auth(PYTHON_KEY),
    );
    await post(
      "/api/7/envelope/",
      '{}\n{"type":"client_report"}\n{"discarded_events":[{"reason":"queue_overflow","category":"error","quantity":3},{"reason":"Bad Reason!","category":"error","quantity":1},{"reason":"sample_rate","category":"made_up","quantity":2},{"reason":"x","category":"error","quantity":-2},{"reason":"send_error","category":"span","quantity":5000000000}]}',
      auth(NODE_KEY),
    );
    // Sentry's reasons and categories only, anything else as "other", and
    // a sane count.
    expect(outcomes()).toEqual([
      "7 error client_discard before_send 1",
      "8 error client_discard before_send 1",
      "7 error client_discard queue_overflow 3",
      "7 error client_discard other 1",
      "7 other client_discard sample_rate 2",
      "7 span client_discard send_error 1000000",
    ]);
  });

  it("takes and drops what it does not keep, counted as filtered", async () => {
    const res = await post(
      "/api/7/envelope/",
      [
        "{}",
        '{"type":"session"}',
        '{"sid":"1"}',
        '{"type":"transaction"}',
        '{"type":"transaction"}',
        '{"type":"attachment","length":3}',
        "a\nb",
        '{"type":"log","item_count":4}',
        '{"items":[]}',
        '{"type":"span","item_count":99999999}',
        "{}",
        '{"type":"something_new"}',
        "{}",
      ].join("\n"),
      auth(NODE_KEY),
    );
    expect(res.json()).toEqual({});
    expect(outcomes()).toEqual([
      "7 session filtered not_stored 1",
      "7 transaction filtered not_stored 1",
      "7 attachment filtered not_stored 1",
      "7 log_item filtered not_stored 4",
      "7 span filtered not_stored 1000",
      "7 other filtered not_stored 1",
    ]);
    expect(await rows(TABLE.events)).toEqual([]);
  });

  it("counts Sentry 11's metrics items as trace_metric, dropped", async () => {
    const res = await post(
      "/api/7/envelope/",
      [
        "{}",
        '{"type":"trace_metric","item_count":3,"content_type":"application/vnd.sentry.items.trace-metric+json"}',
        '{"items":[]}',
        '{"type":"client_report"}',
        '{"discarded_events":[{"reason":"ratelimit_backoff","category":"trace_metric","quantity":4}]}',
      ].join("\n"),
      auth(NODE_KEY),
    );
    expect(res.status).toBe(200);
    expect(outcomes()).toEqual([
      "7 trace_metric filtered not_stored 3",
      "7 trace_metric client_discard ratelimit_backoff 4",
    ]);
  });

  it("answers with the envelope header's event id when no event came with it", async () => {
    const id = "207b2d8d67144641861f15687ec52538";
    const reportOnly = await post(
      "/api/7/envelope/",
      `{"event_id":"${id}"}\n{"type":"client_report"}\n{"discarded_events":[]}`,
      auth(NODE_KEY),
    );
    expect(reportOnly.json()).toEqual({ id });
    const dashed = await post(
      "/api/7/envelope/",
      `{"event_id":"207b2d8d-6714-4641-861f-15687ec52538"}\n{"type":"session"}\n{"sid":"1"}`,
      auth(NODE_KEY),
    );
    expect(dashed.json()).toEqual({ id });
    // Not an id: nothing to answer with.
    const bad = await post(
      "/api/7/envelope/",
      '{"event_id":"nope"}\n{"type":"session"}\n{"sid":"1"}',
      auth(NODE_KEY),
    );
    expect(bad.json()).toEqual({});
    // An event keeps answering with its own id.
    const own = await post(
      "/api/7/envelope/",
      `{"event_id":"${id}"}\n{"type":"event"}\n{"event_id":"0d22d0ba16ec49f089722002f540b431","message":"x"}`,
      auth(NODE_KEY),
    );
    expect(own.json()).toEqual({ id: "0d22d0ba16ec49f089722002f540b431" });
  });

  it("counts unreadable, oversized and second events as invalid", async () => {
    const big = JSON.stringify({ message: "x".repeat(1024 * 1024) });
    const res = await post(
      "/api/7/envelope/",
      `{"event_id":"207b2d8d67144641861f15687ec52538"}\n{"type":"event"}\n${big}\n{"type":"event"}\n{"exception":{"values":[{"type":"E"}]}}\n`,
      auth(NODE_KEY),
    );
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ id: "207b2d8d67144641861f15687ec52538" });
    await post("/api/7/envelope/", '{}\n{"type":"event"}\nnot json\n', {
      ...auth(NODE_KEY),
    });
    // Sentry takes one event an envelope.
    expect(outcomes()).toEqual([
      "7 default invalid too_large 1",
      "7 error invalid duplicate_item 1",
      "7 default invalid invalid_json 1",
    ]);
  });

  it("reads 100 items of an envelope and counts the rest once", async () => {
    const items = Array.from(
      { length: 150 },
      (_, i) => `{"type":"check_in"}\n{"monitor_slug":"m${i}","status":"ok"}`,
    );
    await post("/api/7/envelope/", ["{}", ...items].join("\n"), auth(NODE_KEY));
    expect(await rows(TABLE.checkIns)).toHaveLength(100);
    expect(outcomes()).toEqual([
      "7 monitor accepted  100",
      "7 other invalid too_many_items 1",
    ]);
  });

  it("leaves `inserted` to ClickHouse's default", async () => {
    await post("/api/7/envelope/", event(), auth(NODE_KEY));
    const [row] = await rows(TABLE.events);
    expect(Object.keys(row).sort()).toEqual(
      [
        "app_num",
        "body",
        "culprit",
        "environment",
        "event_id",
        "exception_type",
        "group_hash",
        "handled",
        "level",
        "message",
        "platform",
        "received",
        "release",
        "retention_days",
        "sdk_name",
        "sdk_version",
        "tags",
        "title",
        "trace_id",
        "ts",
        "type",
        "user_key",
      ].sort(),
    );
  });

  it("keeps the event's trace from contexts.trace", async () => {
    await post(
      "/api/7/envelope/",
      event({
        contexts: {
          trace: {
            trace_id: "5B8EFFF798038103D269B633813FC60C",
            span_id: "b0e6f15b45c36b12",
          },
        },
      }),
      auth(NODE_KEY),
    );
    await post(
      "/api/7/envelope/",
      event({ contexts: { trace: { trace_id: "nope" } } }),
      auth(NODE_KEY),
    );
    const [traced, bad] = await rows(TABLE.events);
    expect(traced.trace_id).toBe("5b8efff798038103d269b633813fc60c");
    expect(bad.trace_id).toBe("");
  });

  it("uses the address the nearest proxy wrote for {{auto}} only", async () => {
    await post(
      "/api/7/envelope/",
      event({ user: { ip_address: "{{auto}}" } }),
      {
        ...auth(NODE_KEY),
        "x-forwarded-for": "10.0.0.1, 198.51.100.4",
      },
    );
    await post("/api/7/envelope/", event({ user: { id: "u1" } }), {
      ...auth(NODE_KEY),
      "x-forwarded-for": "198.51.100.4",
    });
    const [auto, plain] = (await rows(TABLE.events)).map(
      (r) => JSON.parse(r.body as string).user,
    );
    expect(auto.ip).toBe("198.51.100.4");
    expect(plain.ip).toBe("");
  });

  it("reads another header when told to, and the connection's address without one", () => {
    const from = (headers: Record<string, string>, remoteAddress?: string) =>
      ({ headers, socket: { remoteAddress } }) as Parameters<
        typeof clientAddress
      >[0];
    expect(
      clientAddress(
        from({
          "cf-connecting-ip": "203.0.113.9",
          "x-forwarded-for": "1.1.1.1",
        }),
        "cf-connecting-ip",
      ),
    ).toBe("203.0.113.9");
    expect(clientAddress(from({}, "::ffff:203.0.113.9"))).toBe("203.0.113.9");
    expect(clientAddress(from({ "x-forwarded-for": "junk" }))).toBe("");
  });
});

describe("limits", () => {
  it("answers 429 past the app's rate, with Sentry's headers", async () => {
    keys.use("2", [appKey({ ratePerMinute: 2 })]);
    expect(
      (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
    ).toBe(200);
    expect(
      (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
    ).toBe(200);
    const res = await post("/api/7/envelope/", event(), auth(NODE_KEY));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(res.headers.get("x-sentry-rate-limits")).toBe(
      "60:error;default:key:rate_limited",
    );
    expect(res.json()).toEqual({ detail: "rate limited" });
    expect(outcomes()).toEqual([
      "7 error accepted  2",
      "7 error rate_limited rate_limited 1",
    ]);
    expect(await rows(TABLE.events)).toHaveLength(2);
  });

  it("keeps check-ins and feedback apart from the errors' bucket", async () => {
    keys.use("2", [appKey({ ratePerMinute: 1 })]);
    await post("/api/7/envelope/", event(), auth(NODE_KEY));
    expect(
      (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
    ).toBe(429);
    expect(
      (
        await post(
          "/api/7/envelope/",
          envelopeFixture("node-check-in"),
          auth(NODE_KEY),
        )
      ).status,
    ).toBe(200);
    const second = await post(
      "/api/7/envelope/",
      envelopeFixture("node-check-in"),
      auth(NODE_KEY),
    );
    expect(second.status).toBe(429);
    expect(second.headers.get("x-sentry-rate-limits")).toBe(
      "60:monitor:key:rate_limited",
    );
  });

  it("answers 429 past the team's monthly quota", async () => {
    keys.use("2", [
      appKey({ monthlyQuota: 1 }),
      appKey({ key: PYTHON_KEY, appNum: 8, monthlyQuota: 1 }),
    ]);
    expect(
      (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
    ).toBe(200);
    // Another app of the same team shares the quota.
    const res = await post("/api/8/envelope/", event(), auth(PYTHON_KEY));
    expect(res.status).toBe(429);
    // 16:44:10 on 7 October: an hour is sooner than the month's end.
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(res.headers.get("x-sentry-rate-limits")).toBe(
      "3600:error;default:organization:usage_exceeded",
    );
    expect(res.json()).toEqual({ detail: "monthly quota reached" });
    expect(outcomes()).toEqual([
      "7 error accepted  1",
      "8 error rate_limited usage_exceeded 1",
    ]);
    // Check-ins are not errors: the quota does not hold them.
    expect(
      (
        await post(
          "/api/8/envelope/",
          envelopeFixture("python-check-in"),
          auth(PYTHON_KEY),
        )
      ).status,
    ).toBe(200);
  });
});

describe("limits per key and per app", () => {
  it("gives each key its own rate, even within one app", async () => {
    keys.use("2", [
      appKey({ ratePerMinute: 1 }),
      appKey({ key: PYTHON_KEY, ratePerMinute: 3 }),
    ]);
    expect(
      (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
    ).toBe(200);
    expect(
      (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
    ).toBe(429);
    // The second key of the same app is not held by the first's bucket.
    for (let i = 0; i < 3; i++)
      expect(
        (await post("/api/7/envelope/", event(), auth(PYTHON_KEY))).status,
      ).toBe(200);
    const res = await post("/api/7/envelope/", event(), auth(PYTHON_KEY));
    expect(res.status).toBe(429);
    expect(res.headers.get("x-sentry-rate-limits")).toBe(
      "60:error;default:key:rate_limited",
    );
  });

  it("holds the app's keys to one rate between them", async () => {
    deps.appRate = 3;
    keys.use("2", [
      appKey({ ratePerMinute: 2 }),
      appKey({ key: PYTHON_KEY, ratePerMinute: 2 }),
    ]);
    for (const key of [NODE_KEY, NODE_KEY, PYTHON_KEY])
      expect((await post("/api/7/envelope/", event(), auth(key))).status).toBe(
        200,
      );
    // Each key has a token left, and the app none.
    const res = await post("/api/7/envelope/", event(), auth(PYTHON_KEY));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(res.headers.get("x-sentry-rate-limits")).toBe(
      "60:error;default:project:rate_limited",
    );
    expect(res.json()).toEqual({ detail: "rate limited" });
    expect(outcomes()).toEqual([
      "7 error accepted  3",
      "7 error rate_limited rate_limited 1",
    ]);
    expect(await rows(TABLE.events)).toHaveLength(3);
  });

  it("takes nothing from the app's rate for an event the key refuses", async () => {
    deps.appRate = 3;
    keys.use("2", [
      appKey({ ratePerMinute: 1 }),
      appKey({ key: PYTHON_KEY, ratePerMinute: 5 }),
    ]);
    expect(
      (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
    ).toBe(200);
    for (let i = 0; i < 4; i++) {
      const refused = await post("/api/7/envelope/", event(), auth(NODE_KEY));
      expect(refused.status).toBe(429);
      expect(refused.headers.get("x-sentry-rate-limits")).toBe(
        "60:error;default:key:rate_limited",
      );
    }
    // Two of the app's three are left for the other key, however often the
    // first one was refused.
    for (let i = 0; i < 2; i++)
      expect(
        (await post("/api/7/envelope/", event(), auth(PYTHON_KEY))).status,
      ).toBe(200);
    expect(
      (await post("/api/7/envelope/", event(), auth(PYTHON_KEY))).status,
    ).toBe(429);
  });

  it("keeps the app's rate for check-ins apart from its events, and holds them to it too", async () => {
    deps.appRate = 1;
    keys.use("2", [
      appKey({ ratePerMinute: 5 }),
      appKey({ key: PYTHON_KEY, ratePerMinute: 5 }),
    ]);
    expect(
      (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
    ).toBe(200);
    expect(
      (await post("/api/7/envelope/", event(), auth(PYTHON_KEY))).status,
    ).toBe(429);
    // The check-ins' bucket is the app's own.
    expect(
      (
        await post(
          "/api/7/envelope/",
          envelopeFixture("node-check-in"),
          auth(NODE_KEY),
        )
      ).status,
    ).toBe(200);
    const second = await post(
      "/api/7/envelope/",
      envelopeFixture("node-check-in"),
      auth(PYTHON_KEY),
    );
    expect(second.status).toBe(429);
    expect(second.headers.get("x-sentry-rate-limits")).toBe(
      "60:monitor:project:rate_limited",
    );
  });

  it("holds another app of the team to its own rate", async () => {
    deps.appRate = 1;
    expect(
      (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
    ).toBe(200);
    expect(
      (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
    ).toBe(429);
    expect(
      (await post("/api/8/envelope/", event(), auth(PYTHON_KEY))).status,
    ).toBe(200);
  });

  it("holds an app whose key has no rate of its own to the app's", async () => {
    deps.appRate = 2;
    keys.use("2", [appKey({ ratePerMinute: 0 })]);
    for (let i = 0; i < 2; i++)
      expect(
        (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
      ).toBe(200);
    expect(
      (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
    ).toBe(429);
  });

  it("refuses past the app's share of the team's month, with a limit of its own", async () => {
    // 4 a month for the team, half of it for app 7.
    keys.use("2", [
      appKey({ monthlyQuota: 4, appShare: 50 }),
      appKey({ key: PYTHON_KEY, appNum: 8, monthlyQuota: 4, appShare: 100 }),
    ]);
    for (let i = 0; i < 2; i++)
      expect(
        (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
      ).toBe(200);
    const res = await post("/api/7/envelope/", event(), auth(NODE_KEY));
    expect(res.status).toBe(429);
    // 16:44:10 on 7 October: an hour is sooner than the month's end.
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(res.headers.get("x-sentry-rate-limits")).toBe(
      "3600:error;default:project:app_quota",
    );
    expect(res.json()).toEqual({
      detail: "app's share of the monthly quota reached",
    });
    // The other app of the team goes on, to the team's own quota.
    for (let i = 0; i < 2; i++)
      expect(
        (await post("/api/8/envelope/", event(), auth(PYTHON_KEY))).status,
      ).toBe(200);
    const team = await post("/api/8/envelope/", event(), auth(PYTHON_KEY));
    expect(team.status).toBe(429);
    expect(team.headers.get("x-sentry-rate-limits")).toBe(
      "3600:error;default:organization:usage_exceeded",
    );
    expect(outcomes().sort()).toEqual([
      "7 error accepted  2",
      "7 error rate_limited app_quota 1",
      "8 error accepted  2",
      "8 error rate_limited usage_exceeded 1",
    ]);
    expect(await rows(TABLE.events)).toHaveLength(4);
  });

  it("holds no share where the row says 100, as rows without the column do, or the team has no quota", async () => {
    keys.use("2", [
      appKey({ monthlyQuota: 2, appShare: 100 }),
      appKey({ key: PYTHON_KEY, appNum: 8, monthlyQuota: 0, appShare: 50 }),
    ]);
    for (let i = 0; i < 2; i++)
      expect(
        (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
      ).toBe(200);
    for (let i = 0; i < 5; i++)
      expect(
        (await post("/api/8/envelope/", event(), auth(PYTHON_KEY))).status,
      ).toBe(200);
  });

  it("leaves check-ins out of the app's share, as the team's quota does", async () => {
    keys.use("2", [appKey({ monthlyQuota: 2, appShare: 50 })]);
    await post("/api/7/envelope/", event(), auth(NODE_KEY));
    expect(
      (await post("/api/7/envelope/", event(), auth(NODE_KEY))).status,
    ).toBe(429);
    expect(
      (
        await post(
          "/api/7/envelope/",
          envelopeFixture("node-check-in"),
          auth(NODE_KEY),
        )
      ).status,
    ).toBe(200);
  });
});

describe("allowed websites", () => {
  const SHOP = ["shop.example", "*.shop.example"];

  beforeEach(() => {
    keys.use("2", [appKey({ allowedOrigins: SHOP })]);
  });

  it("refuses an Origin that is not on the list with 403, and counts it as filtered", async () => {
    const res = await post("/api/7/envelope/", event(), {
      ...auth(NODE_KEY),
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
    expect(res.json()).toEqual({
      detail: "this key is not allowed from this website",
    });
    expect(res.headers.get("x-sentry-error")).toBe(
      "this key is not allowed from this website",
    );
    // Browsers can read the refusal.
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-expose-headers")).toMatch(
      /x-sentry-error/,
    );
    expect(await rows(TABLE.events)).toHaveLength(0);
    expect(outcomes()).toEqual(["7 error filtered origin_not_allowed 1"]);
  });

  it("refuses a Referer that is not on the list when there is no Origin", async () => {
    const res = await post("/api/7/envelope/", event(), {
      ...auth(NODE_KEY),
      referer: "https://evil.example/page",
    });
    expect(res.status).toBe(403);
    expect(outcomes()).toEqual(["7 error filtered origin_not_allowed 1"]);
  });

  it("takes the listed host, a host below a wildcard, and any port or path", async () => {
    const allowed: Record<string, string>[] = [
      { origin: "https://shop.example" },
      { origin: "https://app.shop.example" },
      { origin: "https://a.b.shop.example:8443" },
      { referer: "https://shop.example/dashboard?x=1" },
    ];
    for (const headers of allowed)
      expect(
        (
          await post("/api/7/envelope/", event(), {
            ...auth(NODE_KEY),
            ...headers,
          })
        ).status,
        JSON.stringify(headers),
      ).toBe(200);
    expect(await rows(TABLE.events)).toHaveLength(4);
  });

  it("refuses hosts that only look like a listed one", async () => {
    keys.use("2", [appKey({ allowedOrigins: ["*.shop.example"] })]);
    for (const origin of [
      "https://shop.example",
      "https://evilshop.example",
      "https://shop.example.evil.example",
      "https://shop.example@evil.example",
      "null",
    ])
      expect(
        (
          await post("/api/7/envelope/", event(), {
            ...auth(NODE_KEY),
            origin,
          })
        ).status,
        origin,
      ).toBe(403);
  });

  it("takes a request with neither header, as a server SDK sends it", async () => {
    const res = await post("/api/7/envelope/", event(), auth(NODE_KEY));
    expect(res.status).toBe(200);
    expect(outcomes()).toEqual(["7 error accepted  1"]);
  });

  it("takes any website where the key's list is empty", async () => {
    keys.use("2", [appKey({ allowedOrigins: [] })]);
    for (const origin of ["https://evil.example", "null"])
      expect(
        (
          await post("/api/7/envelope/", event(), {
            ...auth(NODE_KEY),
            origin,
          })
        ).status,
      ).toBe(200);
  });

  it("holds per key: another key of the same app keeps its own list", async () => {
    keys.use("2", [
      appKey({ allowedOrigins: SHOP }),
      appKey({ key: PYTHON_KEY, allowedOrigins: [] }),
    ]);
    const origin = "https://evil.example";
    expect(
      (
        await post("/api/7/envelope/", event(), {
          ...auth(NODE_KEY),
          origin,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await post("/api/7/envelope/", event(), {
          ...auth(PYTHON_KEY),
          origin,
        })
      ).status,
    ).toBe(200);
  });

  it("holds on the store endpoint and for a key sent in the query", async () => {
    const store = await post(
      `/api/7/store/?sentry_key=${NODE_KEY}`,
      '{"message":"hi"}',
      { origin: "https://evil.example" },
    );
    expect(store.status).toBe(403);
    const ok = await post(`/api/7/envelope/?sentry_key=${NODE_KEY}`, event(), {
      origin: "https://app.shop.example",
    });
    expect(ok.status).toBe(200);
  });

  it("holds for a key the envelope's own dsn names, as a tunnel sends it", async () => {
    const body = `{"dsn":"https://${NODE_KEY}@status.example.com/7"}\n{"type":"event"}\n{"message":"via tunnel"}`;
    const refused = await post("/api/7/envelope/", body, {
      origin: "https://evil.example",
    });
    expect(refused.status).toBe(403);
    expect(outcomes()).toEqual(["7 error filtered origin_not_allowed 1"]);
    // A tunnel on the owner's own server sends no Origin.
    const ok = await post("/api/7/envelope/", body);
    expect(ok.status).toBe(200);
    expect((await rows(TABLE.events))[0].title).toBe("via tunnel");
  });

  it("still answers the preflight, so a browser can read the refusal", async () => {
    const res = await fetch(`${base}/api/7/envelope/`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});
