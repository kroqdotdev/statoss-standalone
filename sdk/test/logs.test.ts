import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureMessage,
  close,
  defineSchema,
  flush,
  init,
  logger,
  setUser,
  withScope,
} from "../src/index.js";
import { cut as intakeCut } from "../../intake/normalize.js";
import { cutBody, cutBytes, utf8Length } from "../src/logs.js";
import { LOG_QUEUE_LIMIT } from "../src/transport.js";
import { SDK_VERSION } from "../src/version.js";
import {
  DSN,
  KEY,
  NO_INTEGRATIONS,
  recorder,
  reset,
  start,
} from "./helpers.js";

afterEach(async () => {
  vi.useRealTimers();
  await reset();
});

const schema = defineSchema({
  levels: {
    "payment-failed": { like: "error", label: "Payment failed" },
    "slow-query": "warning",
    "cache.miss": { like: "trace", severity: 2 },
    "page-me": { severity: 22 },
    audit: "info",
    error: { label: "Error" },
  },
});

const SDK_ATTRIBUTES = {
  "sentry.environment": { value: "production", type: "string" },
  "sentry.sdk.name": { value: "statoss.javascript", type: "string" },
  "sentry.sdk.version": { value: SDK_VERSION, type: "string" },
};

describe("log lines", () => {
  it("go out as a log item, as Sentry's logger sends them", async () => {
    const h = start({ logs: true, serverName: "web-1" });
    logger.info("Paid", {
      orderId: 7,
      amount: 12.5,
      card: true,
      tags: ["a", "b"],
      note: null,
      missing: undefined,
    });
    expect(h.requests).toHaveLength(0);
    expect(await flush()).toBe(true);

    expect(h.envelopes()).toHaveLength(1);
    const [envelope] = h.envelopes();
    expect(Object.keys(envelope.header)).toEqual(["sent_at", "dsn", "sdk"]);
    expect(envelope.header.dsn).toBe(DSN);
    expect(envelope.items[0][0]).toEqual({
      type: "log",
      item_count: 1,
      content_type: "application/vnd.sentry.items.log+json",
    });
    expect(envelope.items[0][1].version).toBe(2);
    expect(h.requests[0].headers["X-Sentry-Auth"]).toContain(KEY);

    const [line] = h.logs();
    expect(Object.keys(line)).toEqual([
      "timestamp",
      "level",
      "body",
      "trace_id",
      "severity_number",
      "attributes",
    ]);
    expect(line.timestamp).toBeCloseTo(Date.now() / 1000, -1);
    expect(line).toMatchObject({
      level: "info",
      body: "Paid",
      severity_number: 9,
    });
    expect(line.attributes).toEqual({
      orderId: { value: 7, type: "integer" },
      amount: { value: 12.5, type: "double" },
      card: { value: true, type: "boolean" },
      tags: { value: '["a","b"]', type: "string" },
      ...SDK_ATTRIBUTES,
      "server.address": { value: "web-1", type: "string" },
    });
  });

  it("carry a 32-hex trace_id, one per client, as Sentry's Relay requires", async () => {
    const h = start({ logs: true });
    logger.info("first");
    await flush();
    logger.warn("second");
    logger.log("error", "third");
    await flush();
    expect(h.logItems()).toHaveLength(2);
    const ids = h.logs().map((l) => l.trace_id);
    expect(ids).toHaveLength(3);
    expect(ids[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).not.toBe("0".repeat(32));

    await reset();
    const next = start({ logs: true });
    logger.info("again");
    await flush();
    const [line] = next.logs();
    expect(line.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(line.trace_id).not.toBe(ids[0]);
  });

  it("keep the client's trace_id when beforeSendLog changes the line", async () => {
    const h = start({
      logs: true,
      beforeSendLog: (log) => ({ ...log, message: "changed" }),
    });
    logger.info("kept");
    logger.info("kept too");
    await flush();
    const ids = h.logs().map((l) => l.trace_id);
    expect(ids[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(ids[1]).toBe(ids[0]);
  });

  it("each method logs at its level and its range's first severity", async () => {
    const h = start({ logs: true });
    logger.trace("t");
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    logger.fatal("f");
    logger.log("warning", "w2");
    logger.log("info", "i2");
    await flush();
    expect(h.logItems()).toHaveLength(1);
    expect(h.logItems()[0].header.item_count).toBe(8);
    expect(h.logs().map((l) => [l.body, l.level, l.severity_number])).toEqual([
      ["t", "trace", 1],
      ["d", "debug", 5],
      ["i", "info", 9],
      ["w", "warn", 13],
      ["e", "error", 17],
      ["f", "fatal", 21],
      ["w2", "warn", 13],
      ["i2", "info", 9],
    ]);
  });

  it("fills a template's values in, and sends the template and each value", async () => {
    const h = start({ logs: true });
    const ms = 2400;
    logger.warn(
      logger.fmt`Search for ${"shoes"} took ${ms} ms (${{ page: 2 }}, 100%)`,
    );
    await flush();
    const [line] = h.logs();
    expect(line.body).toBe('Search for shoes took 2400 ms ({"page":2}, 100%)');
    expect(line.attributes).toMatchObject({
      "sentry.message.template": {
        value: "Search for %s took %s ms (%s, 100%%)",
        type: "string",
      },
      "sentry.message.parameter.0": { value: "shoes", type: "string" },
      "sentry.message.parameter.1": { value: 2400, type: "integer" },
      "sentry.message.parameter.2": { value: '{"page":2}', type: "string" },
    });
  });

  it("sends the app's own levels at their range, with statoss.level", async () => {
    const h = start({ logs: true, schema });
    logger.log("payment-failed", "Card declined");
    logger.log("slow-query", "Slow");
    logger.log("cache.miss", "Missed");
    logger.log("page-me", "Down");
    logger.log("audit", "Read");
    logger.log("error", "Built in");
    logger.log("nope", "Not declared");
    logger.log("Not A Level", "Bad name");
    await flush();
    expect(
      h
        .logs()
        .map((l) => [
          l.body,
          l.level,
          l.severity_number,
          l.attributes["statoss.level"]?.value,
        ]),
    ).toEqual([
      ["Card declined", "error", 17, "payment-failed"],
      ["Slow", "warn", 13, "slow-query"],
      ["Missed", "trace", 2, "cache.miss"],
      ["Down", "fatal", 22, "page-me"],
      ["Read", "info", 9, "audit"],
      ["Built in", "error", 17, undefined],
      ["Not declared", "error", 17, "nope"],
      ["Bad name", "info", 9, undefined],
    ]);
  });

  it("takes own levels from the handle and from levels, levels winning", async () => {
    const { transport, logs } = recorder();
    const statoss = init({
      dsn: DSN,
      transport,
      integrations: NO_INTEGRATIONS,
      logs: true,
      schema,
      levels: { audit: "warning", "page-me": "debug" },
    });
    statoss.logger.log("payment-failed", "Card declined", { orderId: 7 });
    statoss.logger.log("audit", "Read");
    statoss.logger.log("page-me", "Down");
    statoss.logger.info(statoss.logger.fmt`Paid ${7}`);
    await flush();
    expect(
      logs().map((l) => [
        l.level,
        l.severity_number,
        l.attributes["statoss.level"]?.value,
      ]),
    ).toEqual([
      ["error", 17, "payment-failed"],
      ["warn", 13, "audit"],
      ["debug", 5, "page-me"],
      ["info", 9, undefined],
    ]);
    expect(logs()[0].attributes.orderId).toEqual({
      value: 7,
      type: "integer",
    });
  });

  it("sends nothing without logs: true, and errors as before", async () => {
    const h = start();
    logger.info("Not sent");
    captureMessage("Sent");
    await flush();
    expect(h.logs()).toEqual([]);
    expect(h.events()).toHaveLength(1);
  });

  it("sends nothing before init, after close, or with enabled: false", async () => {
    logger.info("Before init");
    const h = start({ logs: true, enabled: false });
    logger.info("Disabled");
    await flush();
    expect(h.requests).toHaveLength(0);

    const h2 = start({ logs: true });
    await close();
    logger.info("After close");
    expect(h2.requests).toHaveLength(0);
  });

  it("adds the release, environment and user, the line's own attributes winning", async () => {
    const h = start({
      logs: true,
      release: "web@1.4.0",
      environment: "staging",
      sendDefaultPii: true,
    });
    setUser({ id: 42, email: "ana@example.com", username: "ana" });
    logger.info("Signed in", { "sentry.environment": "preview" });
    withScope((scope) => {
      scope.setUser({ id: "7" });
      logger.info("In a scope");
    });
    await flush();
    const [first, second] = h.logs();
    expect(first.attributes).toMatchObject({
      "sentry.environment": { value: "preview", type: "string" },
      "sentry.release": { value: "web@1.4.0", type: "string" },
      "user.id": { value: 42, type: "integer" },
      "user.email": { value: "ana@example.com", type: "string" },
      "user.name": { value: "ana", type: "string" },
    });
    expect(second.attributes["user.id"]).toEqual({
      value: "7",
      type: "string",
    });
    expect(second.attributes["user.email"]).toBeUndefined();
  });

  it("leaves the user out without sendDefaultPii, and a template without values", async () => {
    const h = start({ logs: true });
    setUser({ id: 42, email: "ana@example.com" });
    logger.info(logger.fmt`No values`);
    await flush();
    const [line] = h.logs();
    expect(line.body).toBe("No values");
    // Node's host name, as events carry it in server_name.
    expect(Object.keys(line.attributes).sort()).toEqual(
      [...Object.keys(SDK_ATTRIBUTES), "server.address"].sort(),
    );
  });

  it("turns values JSON cannot hold into text, and objects into JSON bodies", async () => {
    const h = start({ logs: true });
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    logger.log("info", { event: "paid" } as unknown as string, {
      big: BigInt(5),
      huge: BigInt("123456789012345678901234567890"),
      nan: Number.NaN,
      loop,
      when: new Date(0),
      "": "no key",
    });
    await flush();
    const [line] = h.logs();
    expect(line.body).toBe('{"event":"paid"}');
    expect(line.attributes).toMatchObject({
      big: { value: 5, type: "integer" },
      huge: { value: "123456789012345678901234567890", type: "string" },
      nan: { value: "NaN", type: "string" },
      loop: { value: '{"self":"[Circular ~]"}', type: "string" },
      when: { value: '"1970-01-01T00:00:00.000Z"', type: "string" },
    });
    expect(line.attributes[""]).toBeUndefined();
  });

  it("lets beforeSendLog change a line or drop it, and counts the drops", async () => {
    const h = start({
      logs: true,
      beforeSendLog: (log) => {
        if (log.message.includes("secret")) return null;
        if (log.message === "boom") throw new Error("boom");
        return {
          ...log,
          message: log.message.toUpperCase(),
          level: "nonsense" as "info",
          severityNumber: 99,
          attributes: { ...log.attributes, region: "eu" },
        };
      },
    });
    logger.warn("kept");
    logger.info("a secret");
    logger.info("boom");
    await flush();
    expect(h.logs()).toHaveLength(1);
    expect(h.logs()[0]).toMatchObject({
      body: "KEPT",
      level: "info",
      severity_number: 9,
    });
    expect(h.logs()[0].attributes.region).toEqual({
      value: "eu",
      type: "string",
    });
    expect(h.reports()[0].discarded_events).toEqual([
      { reason: "before_send", category: "log_item", quantity: 1 },
      { reason: "internal_sdk_error", category: "log_item", quantity: 1 },
    ]);
  });
});

describe("batches", () => {
  it("sends 100 lines at once, and the rest on flush", async () => {
    const h = start({ logs: true });
    for (let i = 0; i < 150; i++) logger.info(`line ${i}`);
    await Promise.resolve();
    expect(h.logItems().map((i) => i.header.item_count)).toEqual([100]);
    await flush();
    expect(h.logItems().map((i) => i.header.item_count)).toEqual([100, 50]);
    expect(h.logs().map((l) => l.body)).toEqual(
      Array.from({ length: 150 }, (_, i) => `line ${i}`),
    );
  });

  it("sends a batch 5 seconds after its first line", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = start({ logs: true });
    logger.info("one");
    await vi.advanceTimersByTimeAsync(3_000);
    logger.info("two");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(h.requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.logItems().map((i) => i.items.map((l) => l.body))).toEqual([
      ["one", "two"],
    ]);
  });

  it("starts a new envelope before one would pass 800 KB", async () => {
    const h = start({ logs: true });
    // About 320 KB a line: 40 attributes of 8,000 characters.
    const wide = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`a${i}`, "x".repeat(8000)]),
    );
    logger.info("one", wide);
    logger.info("two", wide);
    logger.info("three", wide);
    await flush();
    expect(h.logItems().map((i) => i.header.item_count)).toEqual([2, 1]);
  });

  it("cuts a body at 64 KiB and an attribute's value at 8 KiB, as intake does", async () => {
    const h = start({ logs: true });
    logger.info("x".repeat(70_000), {
      long: "y".repeat(10_000),
      nested: { list: Array.from({ length: 50 }, () => "z".repeat(1000)) },
    });
    logger.info("short");
    await flush();
    const [cut, short] = h.logs();
    expect(cut.body).toBe(`${"x".repeat(64 * 1024 - 3)}...`);
    // The size before the cut, in bytes, as intake records it.
    expect(cut.attributes["statoss.truncated"]).toEqual({
      value: 70_000,
      type: "integer",
    });
    expect(String(cut.attributes.long.value)).toBe(`${"y".repeat(8189)}...`);
    expect(Buffer.byteLength(String(cut.attributes.nested.value))).toBe(8192);
    expect(short.attributes["statoss.truncated"]).toBeUndefined();
  });

  it("counts and cuts in UTF-8 bytes, never inside a character, as intake does", async () => {
    const samples = [
      "é".repeat(40_000),
      "日本".repeat(12_000),
      "a😀".repeat(20_000),
      `${"x".repeat(65_534)}😀😀`,
      "\ud800".repeat(30_000),
      "é".repeat(32_768),
    ];
    for (const sample of samples) {
      const attributes = {};
      const body = cutBody(sample, attributes);
      // Intake's own cut, byte for byte.
      expect(body).toBe(intakeCut(sample, 64 * 1024));
      expect(utf8Length(sample)).toBe(Buffer.byteLength(sample));
      const size = Buffer.byteLength(sample);
      expect(attributes).toEqual(
        size > 64 * 1024
          ? { "statoss.truncated": { value: size, type: "integer" } }
          : {},
      );
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(64 * 1024);
      // A pair is never split; a string of lone surrogates has none to keep.
      if (sample.isWellFormed()) expect(body.isWellFormed()).toBe(true);
      expect(cutBytes(sample, 8192)).toBe(intakeCut(sample, 8192));
    }
  });

  it("sends what waits on close, on a new init, and when Node runs out of work", async () => {
    const h = start({ logs: true });
    logger.info("closing");
    await close();
    expect(h.logs().map((l) => l.body)).toEqual(["closing"]);

    const h2 = start({ logs: true });
    logger.info("replaced");
    start({ logs: true });
    await Promise.resolve();
    expect(h2.logs().map((l) => l.body)).toEqual(["replaced"]);

    await reset();
    const before = process.listenerCount("beforeExit");
    const h3 = start({ logs: true });
    expect(process.listenerCount("beforeExit")).toBe(before + 1);
    logger.info("exiting");
    process.emit("beforeExit", 0);
    await Promise.resolve();
    expect(h3.logs().map((l) => l.body)).toEqual(["exiting"]);
    await close();
    expect(process.listenerCount("beforeExit")).toBe(before);
  });

  it("holds lines back while the server limits log_item, and counts them", async () => {
    let limited = true;
    const h = start({ logs: true }, () =>
      limited
        ? {
            status: 429,
            headers: { "x-sentry-rate-limits": "60:log_item:organization" },
          }
        : { status: 200 },
    );
    logger.info("first");
    await flush();
    limited = false;
    logger.info("second");
    logger.info("third");
    captureMessage("An error still goes");
    await flush();
    expect(h.logs().map((l) => l.body)).toEqual(["first"]);
    expect(h.events()).toHaveLength(1);
    expect(h.reports().flatMap((r) => r.discarded_events)).toEqual([
      { reason: "ratelimit_backoff", category: "log_item", quantity: 2 },
    ]);
  });

  it("keeps at most 10 envelopes of lines waiting, so errors still go", async () => {
    const waiting: (() => void)[] = [];
    const h = start(
      { logs: true },
      () =>
        new Promise((resolve) => {
          waiting.push(() => resolve({ status: 200 }));
        }),
    );
    for (let i = 0; i < (LOG_QUEUE_LIMIT + 1) * 100; i++) logger.info("x");
    captureMessage("An error");
    await new Promise((r) => setTimeout(r, 0));
    while (waiting.length) {
      waiting.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    await flush();
    expect(h.logItems()).toHaveLength(LOG_QUEUE_LIMIT);
    expect(h.events()).toHaveLength(1);
    expect(h.reports().flatMap((r) => r.discarded_events)).toContainEqual({
      reason: "queue_overflow",
      category: "log_item",
      quantity: 100,
    });
  });
});
