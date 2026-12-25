import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDsn } from "../src/dsn.js";
import { eventEnvelope } from "../src/envelope.js";
import { captureMessage, flush } from "../src/index.js";
import { makeLogger } from "../src/logger.js";
import {
  isRateLimited,
  parseRetryAfter,
  updateRateLimits,
} from "../src/ratelimit.js";
import { CONCURRENCY, QUEUE_LIMIT, Sender } from "../src/transport.js";
import type { TransportRequest, TransportResponse } from "../src/types.js";
import { DSN, reset, start } from "./helpers.js";

afterEach(async () => {
  vi.useRealTimers();
  await reset();
});

describe("rate limit parsing", () => {
  const now = 1_000_000;

  it("reads per-category limits, including the organization quota", () => {
    const limits = updateRateLimits(
      {},
      429,
      "3600:error;default:organization:usage_exceeded, 60:transaction:key:rate_limited",
      "60",
      now,
    );
    expect(limits).toEqual({
      error: now + 3_600_000,
      default: now + 3_600_000,
      transaction: now + 60_000,
    });
    expect(isRateLimited(limits, "error", now + 3_599_999)).toBe(true);
    expect(isRateLimited(limits, "error", now + 3_600_000)).toBe(false);
    expect(isRateLimited(limits, "internal", now)).toBe(false);
  });

  it("treats an empty category list as all categories", () => {
    const limits = updateRateLimits({}, 429, "30::organization", null, now);
    expect(limits).toEqual({ all: now + 30_000 });
    expect(isRateLimited(limits, "internal", now + 1)).toBe(true);
  });

  it("falls back to Retry-After, then to 60 s for a bare 429", () => {
    expect(updateRateLimits({}, 429, null, "15", now)).toEqual({
      all: now + 15_000,
    });
    expect(updateRateLimits({}, 429, null, null, now)).toEqual({
      all: now + 60_000,
    });
    expect(updateRateLimits({}, 200, null, null, now)).toEqual({});
    expect(
      parseRetryAfter(new Date(now + 5_000).toUTCString(), now),
    ).toBeGreaterThan(4_000);
    expect(parseRetryAfter("soon", now)).toBe(60_000);
  });

  it("honours limits sent with a 200 too, as Sentry does", () => {
    expect(updateRateLimits({}, 200, "10:error:key", null, now)).toEqual({
      error: now + 10_000,
    });
  });
});

describe("sending", () => {
  it("uses the key header and the envelope content type outside browsers", async () => {
    const h = start();
    captureMessage("x");
    await flush();
    expect(h.requests[0]).toMatchObject({
      url: "https://ingest.example.com/api/42/envelope/",
      headers: {
        "Content-Type": "application/x-sentry-envelope",
        "X-Sentry-Auth":
          "Sentry sentry_version=7, sentry_key=0123456789abcdef0123456789abcdef, sentry_client=statoss.javascript/0.5.0",
      },
      keepalive: false,
    });
  });

  it("backs off after a 429 and counts what it holds back", async () => {
    let first = true;
    const h = start({}, () => {
      if (!first) return { status: 200 };
      first = false;
      return {
        status: 429,
        headers: {
          "Retry-After": "3600",
          "X-Sentry-Rate-Limits":
            "3600:error;default:organization:usage_exceeded",
        },
      };
    });
    captureMessage("over quota");
    await flush();
    captureMessage("held back 1");
    captureMessage("held back 2");
    await flush();
    // The rejected one was counted by the server; the two held back by the SDK.
    expect(h.events().map((e) => e.message)).toEqual(["over quota"]);
    expect(h.reports()).toHaveLength(1);
    expect(h.reports()[0].discarded_events).toEqual([
      { reason: "ratelimit_backoff", category: "error", quantity: 2 },
    ]);
  });

  it("sends again once the limit has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-07T09:00:00Z"));
    let calls = 0;
    const h = start({}, () =>
      calls++ === 0
        ? {
            status: 429,
            headers: {
              get: (n: string) =>
                n === "x-sentry-rate-limits" ? "60:error:key" : null,
            },
          }
        : { status: 200 },
    );
    captureMessage("limited");
    await flush();
    captureMessage("dropped");
    await flush();
    vi.setSystemTime(new Date("2026-10-07T09:01:01Z"));
    captureMessage("after the minute");
    await flush();
    expect(h.events().map((e) => e.message)).toEqual([
      "limited",
      "after the minute",
    ]);
  });

  it("counts network errors and 413s, and never throws", async () => {
    const h = start({}, async (request) => {
      if (request.body.includes("lost on the network"))
        throw new TypeError("fetch failed");
      if (request.body.includes("too large")) return { status: 413 };
      return { status: 200 };
    });
    captureMessage("lost on the network");
    expect(await flush()).toBe(true);
    captureMessage("too large");
    await flush();
    expect(h.reports().flatMap((r) => r.discarded_events)).toEqual([
      { reason: "network_error", category: "error", quantity: 1 },
      { reason: "send_error", category: "error", quantity: 1 },
    ]);
  });
});

describe("the queue", () => {
  function sender(
    transport: (r: TransportRequest) => Promise<TransportResponse>,
  ) {
    const losses: [string, string][] = [];
    const s = new Sender({
      url: "https://ingest.example.com/api/42/envelope/",
      headers: {},
      browserLike: false,
      transport,
      recordLoss: (reason, category) => losses.push([reason, category]),
      logger: makeLogger(false),
    });
    return { s, losses };
  }
  const dsn = parseDsn(DSN).dsn!;
  const envelope = (n: number) =>
    eventEnvelope({ event_id: n.toString(16).padStart(32, "0") }, dsn);

  it(`holds ${QUEUE_LIMIT} at most, ${CONCURRENCY} in flight, and drops the rest`, async () => {
    const releases: (() => void)[] = [];
    let inFlight = 0;
    let most = 0;
    const { s, losses } = sender(
      () =>
        new Promise((resolve) => {
          inFlight++;
          most = Math.max(most, inFlight);
          releases.push(() => {
            inFlight--;
            resolve({ status: 200 });
          });
        }),
    );
    for (let n = 0; n < QUEUE_LIMIT + 5; n++) s.send(envelope(n));
    expect(losses).toEqual(
      Array.from({ length: 5 }, () => ["queue_overflow", "error"]),
    );
    expect(await s.flush(20)).toBe(false);
    while (releases.length) {
      releases.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(await s.flush(1000)).toBe(true);
    expect(most).toBe(CONCURRENCY);
  });

  it("uses keepalive in browsers for small bodies only", async () => {
    const seen: [number, boolean][] = [];
    const s = new Sender({
      url: "u",
      headers: {},
      browserLike: true,
      transport: async (r) => {
        seen.push([r.body.length, r.keepalive]);
        return { status: 200 };
      },
      recordLoss: () => undefined,
      logger: makeLogger(false),
    });
    s.send(envelope(1));
    s.send(
      eventEnvelope(
        { event_id: "f".repeat(32), extra: { blob: "x".repeat(70_000) } },
        dsn,
      ),
    );
    await s.flush(1000);
    expect(seen.map(([, keepalive]) => keepalive)).toEqual([true, false]);
  });
});

describe("client reports", () => {
  it("go out on their own within 30 seconds of a loss", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = start({ sampleRate: 0 });
    captureMessage("sampled out");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(h.reports()).toHaveLength(0);
    captureMessage("sampled out too");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.reports()).toHaveLength(1);
    expect(h.reports()[0].discarded_events).toEqual([
      { reason: "sample_rate", category: "error", quantity: 2 },
    ]);
    expect(h.envelopes()[0].header).toMatchObject({
      dsn: DSN,
      sdk: { name: "statoss.javascript" },
    });
  });

  it("are not sent when there is nothing to report", async () => {
    const h = start();
    captureMessage("fine");
    await flush();
    await flush();
    expect(h.reports()).toHaveLength(0);
  });
});
