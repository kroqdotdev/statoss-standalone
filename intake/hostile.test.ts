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
} from "./fixtures/helpers.ts";
import { type Deps, newStats } from "./ingest.ts";
import { Keys } from "./keys.ts";
import { Buckets, Quotas } from "./limits.ts";
import { Outcomes } from "./outcomes.ts";
import { TABLE } from "./rows.ts";
import { handler } from "./server.ts";
import { Writer } from "./writer.ts";

/**
 * What a sender who means harm can do with a public DSN key, or with none:
 * the cases the review of 7 October 2026 found, each now cheap to refuse.
 */

const NOW = Date.parse("2026-10-07T16:44:10Z");

let server: Server;
let base: string;
let store: MemoryStore;
let keys: Keys;
let deps: Deps;
let bodies: Budget;

beforeAll(async () => {
  server = createServer((req, res) =>
    handler({ keys, deps, bodies, healthy: () => true, now: () => NOW })(
      req,
      res,
    ),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  bodies = new Budget(BODY_BUDGET);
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

const auth = (key: string) => ({
  "x-sentry-auth": `Sentry sentry_key=${key}, sentry_version=7`,
});

async function post(
  path: string,
  body: Buffer | string,
  headers: Record<string, string> = {},
) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    body: typeof body === "string" ? body : new Uint8Array(body),
    headers,
  });
  await res.text();
  return res;
}

const outcomes = () =>
  deps.outcomes
    .take(NOW, true)
    .map((o) => [o.app, o.category, o.outcome, o.reason, o.quantity].join(" "));

const event = (payload: object = { exception: [{ type: "E" }] }) =>
  `{}\n{"type":"event"}\n${JSON.stringify(payload)}\n`;

/** "{}\n" (or `header`) and then empty items, `n` of them. */
const flood = (n: number, header = "{}") =>
  gzipSync(
    Buffer.concat([Buffer.from(`${header}\n`), Buffer.alloc(n * 4, "{}\n\n")]),
  );

describe("without a key", () => {
  it("refuses a 19 KB envelope bomb after its first line", async () => {
    const bomb = flood(5_000_000);
    expect(bomb.length).toBeLessThan(64 * 1024);
    const heap = process.memoryUsage().heapUsed;
    const res = await post("/api/7/envelope/", bomb, {
      "content-encoding": "gzip",
    });
    expect(res.status).toBe(401);
    // A decoder's worth was decompressed and held, never the 19 MiB.
    expect(bodies.peak).toBeLessThan(256 * 1024);
    expect(bodies.used).toBe(0);
    expect(process.memoryUsage().heapUsed - heap).toBeLessThan(
      32 * 1024 * 1024,
    );
  });

  it("checks the envelope's dsn before reading the rest", async () => {
    const dsn = (key: string) =>
      `{"dsn":"https://${key}@status.example.com/7"}`;
    const refused = await post(
      "/api/7/envelope/",
      flood(5_000_000, dsn("f".repeat(32))),
      { "content-encoding": "gzip" },
    );
    expect(refused.status).toBe(403);
    expect(bodies.peak).toBeLessThan(256 * 1024);
    // With a good key the rest is read, and stopped at 8 MiB.
    const taken = await post(
      "/api/7/envelope/",
      flood(5_000_000, dsn(NODE_KEY)),
      { "content-encoding": "gzip" },
    );
    expect(taken.status).toBe(413);
    expect(bodies.used).toBe(0);
  });
});

describe("with a key", () => {
  it("reads 100 items of a big envelope and counts the rest once", async () => {
    const res = await post("/api/7/envelope/", flood(1_500_000), {
      ...auth(NODE_KEY),
      "content-encoding": "gzip",
    });
    expect(res.status).toBe(200);
    expect(outcomes()).toEqual([
      "7 other filtered not_stored 100",
      "7 other invalid too_many_items 1",
    ]);
  });

  it("answers 503 with Retry-After while the bodies in flight are full", async () => {
    bodies = new Budget(1024);
    const res = await post(
      "/api/7/envelope/",
      event({ message: "x".repeat(4096) }),
      auth(NODE_KEY),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
    expect(bodies.used).toBe(0);
  });

  it("decides the rate before reading an event", async () => {
    keys.use("2", [appKey({ ratePerMinute: 1 })]);
    await post("/api/7/envelope/", event(), auth(NODE_KEY));
    // Refused unread: not counted as the invalid JSON it is.
    const res = await post(
      "/api/7/envelope/",
      '{}\n{"type":"event"}\n{"exception": not json at all\n',
      auth(NODE_KEY),
    );
    expect(res.status).toBe(429);
    expect(outcomes()).toEqual([
      "7 error accepted  1",
      "7 error rate_limited rate_limited 1",
    ]);
  });

  it("formats a zero-padded template quickly", async () => {
    keys.use("2", [appKey({ ratePerMinute: 5 })]);
    const hostile = {
      logentry: { message: `%${"0".repeat(8100)}`, params: [1] },
    };
    const started = performance.now();
    for (let i = 0; i < 20; i++)
      await post("/api/7/envelope/", event(hostile), auth(NODE_KEY));
    expect(performance.now() - started).toBeLessThan(2000);
    expect(outcomes()).toEqual([
      "7 default accepted  5",
      "7 default rate_limited rate_limited 15",
    ]);
    expect(store.inserted.size).toBe(0);
    deps.writer.tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.lines(TABLE.events)).toHaveLength(5);
  });

  it("keeps a client report flood from touching other counts", async () => {
    await post("/api/7/envelope/", event(), auth(NODE_KEY));
    for (let i = 0; i < 200; i++) {
      const entries = Array.from({ length: 50 }, (_, j) => ({
        reason: `made_up_${i}_${j}`,
        category: `cat_${j}`,
        quantity: 1,
      }));
      await post(
        "/api/8/envelope/",
        `{}\n{"type":"client_report"}\n${JSON.stringify({ discarded_events: entries })}\n`,
        auth(PYTHON_KEY),
      );
    }
    await post("/api/7/envelope/", event(), auth(NODE_KEY));
    // 60 reports a minute were read, every made-up word as one "other".
    expect(outcomes()).toEqual([
      "7 error accepted  2",
      "8 other client_discard other 3000",
    ]);
  }, 30_000);
});
