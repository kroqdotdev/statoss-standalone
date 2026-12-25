import { describe, expect, it } from "vitest";
import { DrainError, jsonLine, readJsonLines, sourceOf } from "./drains.ts";
import { type Draft, finishLine } from "./loglines.ts";

const RECEIVED = Date.parse("2026-10-08T12:00:00Z");

function finish(d: Draft | null) {
  if (!d) throw new Error("no line");
  const row = finishLine(d, { received: RECEIVED, retentionDays: 14 });
  if (row === "too_old") throw new Error("too old");
  return row;
}

const read = (body: string, max = 5000) =>
  readJsonLines(Buffer.from(body), max);

// From vercel.com/docs/drains/reference/logs, a function's line and a
// request's.
const VERCEL_BUILD = {
  id: "1573817187330377061717300000",
  deploymentId: "dpl_233NRGRjVZX1caZrXWtz5g1TAksD",
  source: "build",
  host: "my-app-abc123.vercel.app",
  timestamp: 1791460740123,
  projectId: "gdufoJxB6b9b1fEqr1jUtFkyavUU",
  level: "info",
  message: "Build completed successfully",
  buildId: "bld_cotnkcr76",
  type: "stdout",
  projectName: "my-app",
};
const VERCEL_REQUEST = {
  id: "1573817250283254651097202070",
  deploymentId: "dpl_233NRGRjVZX1caZrXWtz5g1TAksD",
  source: "lambda",
  host: "my-app-abc123.vercel.app",
  timestamp: 1791460740283,
  projectId: "gdufoJxB6b9b1fEqr1jUtFkyavUU",
  level: "warning",
  entrypoint: "api/index.js",
  requestId: "643af4e3-975a-4cc7-9e7a-1eda11539d90",
  statusCode: 404,
  path: "/api/users",
  executionRegion: "sfo1",
  environment: "production",
  traceId: "1b02cd14bb8642fd092bc23f54c7ffcd",
  spanId: "f24e8631bd11faa7",
  "trace.id": "1b02cd14bb8642fd092bc23f54c7ffcd",
  "span.id": "f24e8631bd11faa7",
  proxy: {
    timestamp: 1791460740172,
    method: "GET",
    host: "my-app.vercel.app",
    path: "/api/users?page=1&token=abc",
    userAgent: ["Mozilla/5.0"],
    region: "sfo1",
    statusCode: 404,
    clientIp: "120.75.16.101",
  },
};

// Fly's log shipper (Vector, JSON) as it forwards an app's line.
const FLY = {
  event: { provider: "app" },
  fly: { app: { instance: "e2865071c55d86", name: "shop-api" }, region: "ams" },
  host: "a1b2",
  log: { level: "info" },
  message: "GET /health 200",
  timestamp: "2026-10-08T11:59:00.123456789Z",
};

describe("bodies", () => {
  it("reads a JSON array, NDJSON and one object", () => {
    expect(read(JSON.stringify([VERCEL_BUILD, VERCEL_REQUEST])).total).toBe(2);
    const nd = read(
      `${JSON.stringify(VERCEL_BUILD)}\n\n${JSON.stringify(VERCEL_REQUEST)}\r\n`,
    );
    expect(nd.total).toBe(2);
    expect(nd.lines.every(Boolean)).toBe(true);
    expect(read(JSON.stringify(FLY, null, 2)).total).toBe(1);
  });

  it("takes an empty body (Vercel's test of a new drain) as no lines", () => {
    expect(read("")).toEqual({ total: 0, lines: [] });
    expect(read("  \n")).toEqual({ total: 0, lines: [] });
    expect(read("[]")).toEqual({ total: 0, lines: [] });
  });

  it("keeps NDJSON lines that are not JSON as text", () => {
    const { lines } = read('plain words\n{"msg":"ok"}\n{broken\n');
    expect(lines.map((l) => finish(l).body)).toEqual([
      "plain words",
      "ok",
      "{broken",
    ]);
  });

  it("counts lines past the limit without reading them", () => {
    const body = Array.from({ length: 12 }, (_, i) =>
      JSON.stringify({ msg: `l${i}` }),
    ).join("\n");
    const batch = read(body, 10);
    expect(batch.total).toBe(12);
    expect(batch.lines).toHaveLength(10);
    expect(
      read(JSON.stringify(Array.from({ length: 12 }, () => ({ msg: "x" }))), 10)
        .lines,
    ).toHaveLength(10);
  });

  it("marks an array's elements that are not lines", () => {
    const { lines } = read('[{"msg":"a"}, 3, null, ["x"], "text"]');
    expect(lines.map((l) => (l ? finish(l).body : null))).toEqual([
      "a",
      null,
      null,
      null,
      "text",
    ]);
  });

  it("sends OTLP's JSON to /v1/logs with 415, whole or a request a line", () => {
    const request = {
      resourceLogs: [
        { scopeLogs: [{ logRecords: [{ body: { stringValue: "x" } }] }] },
      ],
    };
    for (const body of [
      JSON.stringify(request),
      JSON.stringify({ resource_logs: [] }),
      `${JSON.stringify(request)}\n${JSON.stringify(request)}\n`,
    ]) {
      let error: unknown;
      try {
        read(body);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(DrainError);
      expect(error).toMatchObject({
        status: 415,
        message: "OTLP goes to /v1/logs",
      });
    }
    // A line that merely names it is a line.
    expect(read('{"msg":"resourceLogs were empty"}').total).toBe(1);
  });

  it("refuses an array that does not parse", () => {
    expect(() => read('[{"msg": "a"},')).toThrow(DrainError);
  });
});

describe("Vercel", () => {
  it("reads a function's line", () => {
    const row = finish(jsonLine(VERCEL_BUILD));
    expect(row).toMatchObject({
      source: "vercel",
      service: "my-app",
      severityNumber: 9,
      severityText: "info",
      body: "Build completed successfully",
      time: { ms: 1791460740123, ns: 0 },
    });
    expect(Object.fromEntries(row.attributes)).toEqual({
      id: "1573817187330377061717300000",
      deploymentId: "dpl_233NRGRjVZX1caZrXWtz5g1TAksD",
      host: "my-app-abc123.vercel.app",
      projectId: "gdufoJxB6b9b1fEqr1jUtFkyavUU",
      buildId: "bld_cotnkcr76",
      type: "stdout",
      "vercel.source": "build",
    });
  });

  it("reads a request's line, its trace, and says what it was when it has no message", () => {
    const row = finish(jsonLine(VERCEL_REQUEST));
    expect(row).toMatchObject({
      source: "vercel",
      environment: "production",
      severityNumber: 13,
      body: "GET /api/users?page=1&token=[Filtered] 404",
      traceId: "1b02cd14bb8642fd092bc23f54c7ffcd",
      spanId: "f24e8631bd11faa7",
    });
    const attrs = Object.fromEntries(row.attributes);
    expect(attrs["proxy.method"]).toBe("GET");
    expect(attrs["proxy.userAgent"]).toBe('["Mozilla/5.0"]');
    expect(attrs["proxy.path"]).toBe("/api/users?page=1&token=[Filtered]");
    expect(attrs["trace.id"]).toBeUndefined();
    expect(attrs.traceId).toBeUndefined();
  });

  it("prefers a custom environment's slug", () => {
    expect(
      finish(
        jsonLine({
          ...VERCEL_BUILD,
          environment: "preview",
          customEnvironment: "staging",
        }),
      ).environment,
    ).toBe("staging");
  });

  it("reads a JSON logger's line written to stdout", () => {
    const row = finish(
      jsonLine({
        ...VERCEL_BUILD,
        source: "lambda",
        level: "info",
        message: JSON.stringify({
          level: 50,
          time: 1791460740999,
          msg: "charge failed",
          orderId: 7,
          err: { type: "StripeCardError" },
        }),
      }),
    );
    expect(row).toMatchObject({
      body: "charge failed",
      severityNumber: 17,
      severityText: "error",
      time: { ms: 1791460740999, ns: 0 },
      service: "my-app",
    });
    const attrs = Object.fromEntries(row.attributes);
    expect(attrs.orderId).toBe("7");
    expect(attrs["err.type"]).toBe("StripeCardError");
  });
});

describe("Fly", () => {
  it("reads the shipper's nested fields", () => {
    expect(sourceOf(FLY)).toBe("fly");
    const row = finish(jsonLine(FLY));
    expect(row).toMatchObject({
      source: "fly",
      service: "shop-api",
      severityNumber: 9,
      severityText: "info",
      body: "GET /health 200",
      time: { ms: Date.parse("2026-10-08T11:59:00.123Z"), ns: 456789 },
    });
    expect(Object.fromEntries(row.attributes)).toEqual({
      "event.provider": "app",
      "fly.app.instance": "e2865071c55d86",
      "fly.region": "ams",
      host: "a1b2",
    });
  });

  it("reads them flat too", () => {
    const row = finish(
      jsonLine({
        "fly.app.name": "shop",
        "log.level": "error",
        message: "x",
        "fly.region": "fra",
      }),
    );
    expect(row).toMatchObject({
      source: "fly",
      service: "shop",
      severityNumber: 17,
    });
    expect(Object.fromEntries(row.attributes)).toEqual({ "fly.region": "fra" });
  });
});

describe("loggers", () => {
  it("reads pino", () => {
    const row = finish(
      jsonLine({
        level: 40,
        time: 1791460740123,
        pid: 7,
        hostname: "web-1",
        name: "api",
        msg: "slow",
        reqId: "r1",
      }),
    );
    expect(row).toMatchObject({
      source: "json",
      service: "api",
      severityNumber: 13,
      severityText: "warn",
      body: "slow",
    });
    expect(Object.fromEntries(row.attributes)).toEqual({
      pid: "7",
      hostname: "web-1",
      reqId: "r1",
    });
  });

  it("reads bunyan", () => {
    const row = finish(
      jsonLine({
        name: "billing",
        hostname: "w",
        pid: 1,
        level: 50,
        msg: "boom",
        time: "2026-10-08T11:59:00.000Z",
        v: 0,
      }),
    );
    expect(row).toMatchObject({
      service: "billing",
      severityNumber: 17,
      body: "boom",
    });
    expect(row.time.ms).toBe(Date.parse("2026-10-08T11:59:00Z"));
  });

  it("reads winston", () => {
    const row = finish(
      jsonLine({
        level: "warn",
        message: "low stock",
        service: "inventory",
        timestamp: "2026-10-08T11:59:00.000Z",
        sku: "A1",
      }),
    );
    expect(row).toMatchObject({
      service: "inventory",
      severityNumber: 13,
      body: "low stock",
    });
    expect(row.attributes).toEqual([["sku", "A1"]]);
  });

  it("reads Python's levelname and an OpenTelemetry severity number", () => {
    expect(
      finish(jsonLine({ levelname: "CRITICAL", message: "x" })),
    ).toMatchObject({ severityNumber: 21, severityText: "CRITICAL" });
    expect(finish(jsonLine({ severity_number: 18, body: "x" }))).toMatchObject({
      severityNumber: 18,
      severityText: "error",
    });
    expect(finish(jsonLine({ lvl: "dbg", text: "x" }))).toMatchObject({
      severityNumber: 5,
    });
    expect(
      finish(jsonLine({ "log.level": "warning", log: "line" })),
    ).toMatchObject({ severityNumber: 13, body: "line" });
  });

  it("reads any shape: the message, time and columns by their common names", () => {
    const row = finish(
      jsonLine({
        "@timestamp": "2026-10-08T11:59:00Z",
        severity: "ERROR",
        msg: "failed",
        env: "staging",
        release: "1.2.3",
        trace_id: "5b8efff798038103d269b633813fc60c",
        user: { id: 9, email: "a@example.com" },
      }),
    );
    expect(row).toMatchObject({
      severityNumber: 17,
      body: "failed",
      environment: "staging",
      release: "1.2.3",
      traceId: "5b8efff798038103d269b633813fc60c",
      time: { ms: Date.parse("2026-10-08T11:59:00Z"), ns: 0 },
    });
    expect(Object.fromEntries(row.attributes)).toEqual({
      "user.id": "9",
      "user.email": "a@example.com",
    });
  });

  it("keeps a message that is not text as JSON, and a line with none", () => {
    expect(finish(jsonLine({ message: { a: 1 } })).body).toBe('{"a":1}');
    expect(finish(jsonLine({ a: 1 }))).toMatchObject({
      body: "",
      attributes: [["a", "1"]],
    });
  });
});
