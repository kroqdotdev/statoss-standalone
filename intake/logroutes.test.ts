import { readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BODY_BUDGET, Budget } from "./decompress.ts";
import {
  MemoryStore,
  NODE_KEY,
  PYTHON_KEY,
  appKey,
  envelopeFixture,
} from "./fixtures/helpers.ts";
import { type Deps, newStats } from "./ingest.ts";
import { Keys } from "./keys.ts";
import { Buckets, DailyBytes, Quotas } from "./limits.ts";
import { FrameIds } from "./logplex.ts";
import { LOG_LINES_MAX, type LogDeps, newLogStats } from "./logs.ts";
import { Outcomes } from "./outcomes.ts";
import { ProtoReader } from "./protobuf.ts";
import { TABLE } from "./rows.ts";
import { handler } from "./server.ts";
import { Writer } from "./writer.ts";

const NOW = Date.parse("2026-10-08T22:00:00Z");
const OFF_KEY = "11111111111111111111111111111111";

let server: Server;
let base: string;
let store: MemoryStore;
let keys: Keys;
let deps: Deps;
let logs: LogDeps;
let frames: FrameIds;

beforeAll(async () => {
  server = createServer((req, res) =>
    handler({
      keys,
      deps,
      logs,
      frames,
      bodies: new Budget(BODY_BUDGET),
      healthy: () => true,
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
  store = new MemoryStore();
  keys = new Keys();
  keys.use("1", [
    appKey(),
    appKey({ key: PYTHON_KEY, appNum: 8, appId: "app_billing" }),
    appKey({
      key: OFF_KEY,
      appNum: 9,
      appId: "app_off",
      teamId: "team_b",
      logsOn: false,
    }),
  ]);
  frames = new FrameIds();
  const outcomes = new Outcomes();
  const buckets = new Buckets();
  logs = {
    writer: new Writer(store, { batch: 20_000 }),
    daily: new DailyBytes(),
    buckets,
    outcomes,
    stats: newLogStats(),
  };
  deps = {
    buckets,
    quotas: new Quotas(),
    appQuotas: new Quotas(),
    writer: new Writer(store),
    outcomes,
    stats: newStats(),
    logs,
  };
});

async function post(
  path: string,
  body: Buffer | string,
  headers: Record<string, string> = {},
  method = "POST",
) {
  const res = await fetch(`${base}${path}`, {
    method,
    body:
      method === "POST"
        ? typeof body === "string"
          ? body
          : new Uint8Array(body)
        : undefined,
    headers,
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    headers: res.headers,
    bytes,
    text: bytes.toString(),
  };
}

async function lines() {
  logs.writer.tick();
  await new Promise((r) => setTimeout(r, 0));
  return store.lines(TABLE.logs);
}

const outcomes = () =>
  deps.outcomes
    .take(NOW, true)
    .map((o) => [o.app, o.category, o.outcome, o.reason, o.quantity].join(" "))
    .sort();

const bearer = (key = NODE_KEY) => ({ authorization: `Bearer ${key}` });
const json = { "content-type": "application/json" };
const proto = { "content-type": "application/x-protobuf" };
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

describe("the key", () => {
  it("is taken as Bearer, X-Statoss-Key, or HTTP Basic's password", async () => {
    const body = '{"msg":"hi"}';
    expect((await post("/logs", body, bearer())).status).toBe(200);
    expect(
      (await post("/logs", body, { "x-statoss-key": NODE_KEY.toUpperCase() }))
        .status,
    ).toBe(200);
    const basic = Buffer.from(`statoss:${PYTHON_KEY}`).toString("base64");
    expect(
      (await post("/logs", body, { authorization: `Basic ${basic}` })).status,
    ).toBe(200);
    const userOnly = Buffer.from(`${NODE_KEY}:`).toString("base64");
    expect(
      (await post("/logs", body, { authorization: `Basic ${userOnly}` }))
        .status,
    ).toBe(200);
    expect((await lines()).map((l) => l.app_num)).toEqual([7, 7, 8, 7]);
  });

  it("is 401 when missing, 403 when unknown or its team has no logs", async () => {
    const missing = await post("/logs", "{}", {
      "x-sentry-auth": `Sentry sentry_key=${NODE_KEY}`,
    });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("x-statoss-error")).toMatch(/Bearer/);
    expect(JSON.parse(missing.text).detail).toMatch(/missing authorization/);
    expect((await post("/logs", "{}", bearer("f".repeat(32)))).status).toBe(
      403,
    );
    const off = await post("/logs", "{}", bearer(OFF_KEY));
    expect(off.status).toBe(403);
    expect(JSON.parse(off.text).detail).toBe(
      "logs are off for this app's team",
    );
    expect(await lines()).toEqual([]);
  });

  it("holds the websites the key allows, and takes requests that name none", async () => {
    keys.use("2", [appKey({ allowedOrigins: ["shop.example"] })]);
    const body = '{"msg":"hi"}';
    const refused = await post("/logs", body, {
      ...bearer(),
      origin: "https://evil.example",
    });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.text).detail).toBe(
      "this key is not allowed from this website",
    );
    expect(await lines()).toEqual([]);
    expect(outcomes()).toEqual(["7 log_item filtered origin_not_allowed 1"]);
    const allowed: Record<string, string>[] = [
      { origin: "https://shop.example" },
      { referer: "https://shop.example/a" },
      {},
    ];
    for (const headers of allowed)
      expect(
        (await post("/logs", body, { ...bearer(), ...headers })).status,
      ).toBe(200);
  });

  it("waits for the keys", async () => {
    keys = new Keys();
    const res = await post("/v1/logs", "{}", { ...bearer(), ...json });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
  });
});

describe("POST /v1/logs", () => {
  it("takes the protobuf exporter's request and answers an empty ExportLogsServiceResponse", async () => {
    const res = await post("/v1/logs", fixture("otlp-proto.body"), {
      ...bearer(),
      ...proto,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-protobuf");
    expect(res.bytes).toHaveLength(0);
    const rows = await lines();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      app_num: 7,
      service: "checkout",
      source: "otlp",
      trace_id: "5b8efff798038103d269b633813fc60c",
    });
    expect(outcomes()).toContain("7 log_item accepted  3");
  });

  it("takes the JSON exporter's request, gzipped, and answers in JSON", async () => {
    const res = await post("/v1/logs", gzipSync(fixture("otlp-json.body")), {
      ...bearer(),
      ...json,
      "content-encoding": "gzip",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(res.text)).toEqual({});
    expect(await lines()).toHaveLength(3);
  });

  it("says what it dropped in partial_success", async () => {
    const record = { body: { stringValue: "x" } };
    const body = JSON.stringify({
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: Array.from(
                { length: LOG_LINES_MAX + 2 },
                () => record,
              ),
            },
          ],
        },
      ],
    });
    const res = await post("/v1/logs", body, { ...bearer(), ...json });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({
      partialSuccess: {
        rejectedLogRecords: "2",
        errorMessage: `more than ${LOG_LINES_MAX} lines`,
      },
    });
    expect((await lines()).length).toBe(LOG_LINES_MAX);
  });

  it("answers 400 with a Status for data that will never read", async () => {
    const res = await post("/v1/logs", Buffer.from([0x0a, 0x10, 0x01]), {
      ...bearer(),
      ...proto,
    });
    expect(res.status).toBe(400);
    const r = new ProtoReader(res.bytes);
    expect(r.tag()).toEqual({ field: 1, wire: 0 });
    expect(r.varint()).toBe(3);
    expect(r.tag().field).toBe(2);
    expect(r.string()).toMatch(/invalid protobuf/);
    const bad = await post("/v1/logs", "{", { ...bearer(), ...json });
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.text)).toEqual({ code: 3, message: "invalid JSON" });
  });

  it("answers 415 for other content types and encodings, 413 past 8 MiB, 405 for GET", async () => {
    expect(
      (
        await post("/v1/logs", "x", {
          ...bearer(),
          "content-type": "text/plain",
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await post("/v1/logs", "x", {
          ...bearer(),
          ...json,
          "content-encoding": "snappy",
        })
      ).status,
    ).toBe(415);
    const big = await post(
      "/v1/logs",
      Buffer.alloc(8 * 1024 * 1024 + 1, 0x20),
      { ...bearer(), ...json },
    );
    expect(big.status).toBe(413);
    expect(JSON.parse(big.text).code).toBe(3);
    expect((await post("/v1/logs", "", bearer(), "GET")).status).toBe(405);
  });

  it("answers 429 with Retry-After past the app's rate, and 503 past the writer's budget", async () => {
    const records = Array.from({ length: LOG_LINES_MAX }, () => ({
      body: { stringValue: "x" },
    }));
    const body = JSON.stringify({
      resourceLogs: [{ scopeLogs: [{ logRecords: records }] }],
    });
    for (let i = 0; i < 12; i++)
      expect(
        (await post("/v1/logs", body, { ...bearer(), ...json })).status,
      ).toBe(200);
    const limited = await post("/v1/logs", body, { ...bearer(), ...json });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("5");
    expect(JSON.parse(limited.text)).toEqual({
      code: 8,
      message: "rate limited",
    });
    logs.budget = 1;
    store.fail = 100;
    await post(
      "/v1/logs",
      '{"resourceLogs":[{"scopeLogs":[{"logRecords":[{}]}]}]}',
      { ...bearer(PYTHON_KEY), ...json },
    );
    logs.writer.tick();
    const busy = await post("/v1/logs", "{}", {
      ...bearer(PYTHON_KEY),
      ...json,
    });
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("1");
  });

  it("answers browsers' preflight", async () => {
    const res = await post("/v1/logs", "", {}, "OPTIONS");
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-headers")).toMatch(
      /authorization/,
    );
  });
});

describe("POST /logs", () => {
  it("takes NDJSON, says what it took, and refuses OTLP and logplex", async () => {
    const res = await post("/logs", '{"msg":"a"}\n{"msg":"b"}\n', {
      ...bearer(),
      "content-type": "application/x-ndjson",
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({ accepted: 2, rejected: 0 });
    expect((await post("/logs", "x", { ...bearer(), ...proto })).status).toBe(
      415,
    );
    expect(
      (
        await post("/logs", "x", {
          ...bearer(),
          "content-type": "application/logplex-1",
        })
      ).status,
    ).toBe(415);
  });

  it("answers OTLP's JSON sent to /logs with 415, storing nothing", async () => {
    const res = await post("/logs", fixture("otlp-json.body"), {
      ...bearer(),
      ...json,
    });
    expect(res.status).toBe(415);
    expect(JSON.parse(res.text)).toEqual({ detail: "OTLP goes to /v1/logs" });
    expect(res.headers.get("x-statoss-error")).toBe("OTLP goes to /v1/logs");
    expect(await lines()).toEqual([]);
  });

  it("answers 200 to an empty body, as Vercel's test of a new drain sends", async () => {
    const res = await post("/logs", "", bearer());
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({ accepted: 0, rejected: 0 });
  });

  it("answers 429 at the daily cap, until midnight or an hour", async () => {
    keys.use("2", [appKey({ logsDailyBytes: 1 })]);
    expect((await post("/logs", '{"msg":"over"}', bearer())).status).toBe(200);
    const res = await post("/logs", '{"msg":"again"}', bearer());
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(JSON.parse(res.text).detail).toBe("daily log cap reached");
  });

  it("answers 400 for an array that does not parse", async () => {
    expect((await post("/logs", "[{", bearer())).status).toBe(400);
  });
});

describe("POST /logs/heroku", () => {
  const frame = (msg: string) => `${Buffer.byteLength(msg)} ${msg}`;
  const body =
    frame("<190>1 2026-10-08T21:59:00+00:00 host app web.1 - one") +
    frame("<190>1 2026-10-08T21:59:01+00:00 host app web.1 - two");
  const heroku = (extra: Record<string, string> = {}) => ({
    authorization: `Basic ${Buffer.from(`statoss:${NODE_KEY}`).toString("base64")}`,
    "content-type": "application/logplex-1",
    "logplex-msg-count": "2",
    "logplex-frame-id": "09C557EAFCFB6CF2740EE62F75971339",
    ...extra,
  });

  it("answers 200 with no body, and keeps a batch sent again once", async () => {
    const res = await post("/logs/heroku", body, heroku());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("0");
    expect(res.bytes).toHaveLength(0);
    expect((await post("/logs/heroku", body, heroku())).status).toBe(200);
    expect((await lines()).map((l) => l.body)).toEqual(["one", "two"]);
    expect(
      (
        await post(
          "/logs/heroku",
          body,
          heroku({ "logplex-frame-id": "other" }),
        )
      ).status,
    ).toBe(200);
    expect(await lines()).toHaveLength(4);
  });

  it("does not remember a batch it refused", async () => {
    keys.use("2", [appKey({ logsDailyBytes: 1 })]);
    await post("/logs", '{"msg":"over"}', bearer());
    const refused = await post("/logs/heroku", body, heroku());
    expect(refused.status).toBe(429);
    expect(refused.bytes).toHaveLength(0);
    expect(refused.headers.get("x-statoss-error")).toBe(
      "daily log cap reached",
    );
    keys.use("3", [appKey()]);
    logs.daily = new DailyBytes();
    expect((await post("/logs/heroku", body, heroku())).status).toBe(200);
    expect(await lines()).toHaveLength(3);
  });

  it("checks Logplex-Msg-Count and the framing", async () => {
    const res = await post(
      "/logs/heroku",
      body,
      heroku({ "logplex-msg-count": "3" }),
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("x-statoss-error")).toBe(
      "Logplex-Msg-Count is 3, the body holds 2",
    );
    expect((await post("/logs/heroku", "12 <190>1", heroku())).status).toBe(
      400,
    );
    expect(
      (
        await post(
          "/logs/heroku",
          body,
          heroku({ "content-type": "application/json" }),
        )
      ).status,
    ).toBe(415);
  });
});

describe("Sentry envelopes with log items", () => {
  it("takes the Node SDK's log item", async () => {
    const res = await post("/api/7/envelope/", envelopeFixture("node-logs"), {
      "x-sentry-auth": `Sentry sentry_key=${NODE_KEY}, sentry_version=7`,
    });
    expect(res.status).toBe(200);
    const rows = await lines();
    expect(rows).toHaveLength(6);
    const bytes = rows.reduce((n, r) => n + Number(r.bytes), 0);
    expect(outcomes()).toEqual([
      `7 log_byte accepted  ${bytes}`,
      "7 log_item accepted  6",
    ]);
  });

  it("drops them as before when the team has no logs", async () => {
    keys.use("2", [appKey({ logsOn: false })]);
    const res = await post("/api/7/envelope/", envelopeFixture("node-logs"), {
      "x-sentry-auth": `Sentry sentry_key=${NODE_KEY}, sentry_version=7`,
    });
    expect(res.status).toBe(200);
    expect(await lines()).toEqual([]);
    expect(outcomes()).toEqual(["7 log_item filtered logs_off 6"]);
  });

  it("tells the SDK to back off log_item at the daily cap", async () => {
    keys.use("2", [appKey({ logsDailyBytes: 1 })]);
    const send = () =>
      post("/api/7/envelope/", envelopeFixture("node-logs"), {
        "x-sentry-auth": `Sentry sentry_key=${NODE_KEY}, sentry_version=7`,
      });
    expect((await send()).status).toBe(200);
    const res = await send();
    expect(res.status).toBe(429);
    expect(res.headers.get("x-sentry-rate-limits")).toBe(
      "3600:log_item:organization:daily_cap",
    );
    expect(JSON.parse(res.text).detail).toBe("daily log cap reached");
  });

  it("reads the Python SDK's log item, with its length header", async () => {
    const res = await post("/api/9/envelope/", envelopeFixture("python-logs"), {
      "x-sentry-auth": `Sentry sentry_key=${OFF_KEY}, sentry_version=7`,
    });
    expect(res.status).toBe(200);
    keys.use("2", [appKey({ key: PYTHON_KEY, appNum: 8 })]);
    await post("/api/8/envelope/", envelopeFixture("python-logs"), {
      "x-sentry-auth": `Sentry sentry_key=${PYTHON_KEY}, sentry_version=7`,
    });
    expect((await lines()).map((l) => l.severity_number)).toEqual([
      9, 13, 17, 13,
    ]);
  });
});
