import { describe, expect, it } from "vitest";
import { envelopeFixture, eventFixture } from "./fixtures/helpers.ts";
import { parseEnvelope } from "./envelope.ts";
import { finishLine } from "./loglines.ts";
import { normalizeEvent } from "./normalize.ts";
import { readSentryLogs } from "./sentrylogs.ts";

/**
 * What the Rust crate (sdk-rust, `statoss` 0.1.0 on `sentry` 0.49.3) sends,
 * as captured on 11 October 2026 from a small program with a schema, its
 * paths and names replaced and its stacks cut to ten frames: each reads as
 * the app's own level, category and fields, with the stack of the code that
 * captured it.
 */

const RECEIVED = Date.parse("2026-10-11T23:00:00Z");

function stored(name: string) {
  const n = normalizeEvent(eventFixture(name), {
    received: RECEIVED,
    clientIp: "",
  });
  if (!n) throw new Error("too large");
  return n.event;
}

function lines(name: string) {
  const item = parseEnvelope(envelopeFixture(name)).items.find(
    (i) => i.type === "log",
  );
  if (!item) throw new Error("no log item");
  const read = readSentryLogs(item.payload, 100)!;
  return read.lines.map((d) => {
    if (!d) throw new Error("no line");
    const row = finishLine(d, { received: RECEIVED, retentionDays: 14 });
    if (row === "too_old") throw new Error("too old");
    return row;
  });
}

describe("an error from the Rust crate", () => {
  it("reads as its own level, category and field, with the stack of the capture", () => {
    const e = stored("rust-exception");
    expect(e.level).toBe("error");
    expect(e.platform).toBe("native");
    expect(e.release).toBe("shop@1.4.0");
    expect(e.environment).toBe("production");
    expect(e.serverName).toBe("web-1");
    expect(e.tags).toMatchObject({
      "statoss.level": "payment-failed",
      "statoss.category": "billing",
      route: "/pay",
    });
    expect(e.title).toBe("Custom: card declined");
    expect(e.exceptions).toHaveLength(1);
    const frames = e.exceptions[0].frames;
    expect(frames).toHaveLength(10);
    // The app's frame is the top one, and the culprit.
    expect(frames.at(-1)).toMatchObject({
      function: "shop::pay_error",
      inApp: true,
    });
    expect(e.culprit).toBe("shop::pay_error (main.rs)");
  });

  it("gives the stack of a chain to the last error, the one that was captured", () => {
    const e = stored("rust-error-chain");
    expect(e.title).toBe("ChargeError: could not charge the card");
    expect(e.exceptions.map((x) => [x.type, x.value])).toEqual([
      ["Custom", "card declined"],
      ["ChargeError", "could not charge the card"],
    ]);
    expect(e.exceptions[0].frames).toHaveLength(0);
    expect(e.exceptions[1].frames.at(-1)).toMatchObject({
      function: "shop::pay_chain",
      inApp: true,
    });
    expect(e.tags).toMatchObject({
      "statoss.level": "payment-failed",
      "statoss.category": "billing",
      duration_ms: "2400",
    });
    expect(e.culprit).toBe("shop::pay_chain (main.rs)");
  });

  it("groups by the code that captured it, not by the crate's own frames", () => {
    const again = stored("rust-exception");
    const chain = stored("rust-error-chain");
    expect(again.grouping.rule).toBe("in_app_frames");
    expect(again.grouping.parts.join("\n")).not.toMatch(/statoss|sentry/);
    expect(chain.grouping.hash).not.toBe(again.grouping.hash);
  });

  it("reads a panic as a fatal, unhandled panic at the line that panicked", () => {
    const e = stored("rust-panic");
    expect(e.level).toBe("fatal");
    expect(e.title).toBe("panic: order 7 is lost");
    expect(e.exceptions).toHaveLength(1);
    expect(e.exceptions[0]).toMatchObject({
      type: "panic",
      value: "order 7 is lost",
      mechanism: { type: "panic", handled: false },
    });
    expect(e.tags).toMatchObject({ handled: "no", mechanism: "panic" });
    expect(e.exceptions[0].frames.at(-1)).toMatchObject({
      function: "shop::pay_panic",
      inApp: true,
    });
    expect(e.culprit).toBe("shop::pay_panic (main.rs)");
  });

  it("reads a tracing error with the level, category and tag its fields name", () => {
    const e = stored("rust-tracing-error");
    expect(e.title).toBe("Card declined");
    expect(e.logger).toBe("shop");
    expect(e.tags).toMatchObject({
      "statoss.level": "payment-failed",
      "statoss.category": "billing",
      route: "/pay",
    });
  });
});

describe("log lines from the Rust crate", () => {
  it("read as the six levels, the app's own levels as severity text, and typed attributes", () => {
    const rows = lines("rust-logs");
    expect(rows.map((r) => [r.severityNumber, r.severityText, r.body])).toEqual(
      [
        [9, "info", "Order paid"],
        [9, "info", "Cart held"],
        [3, "audit.read", "Order read"],
        [17, "payment-failed", "Card declined"],
        [1, "trace", "fine detail"],
        [21, "fatal", "giving up"],
      ],
    );
    expect(rows[0]).toMatchObject({
      source: "sentry",
      environment: "production",
      release: "shop@1.4.0",
    });
    expect(Object.fromEntries(rows[0].attributes)).toMatchObject({
      order_id: "7",
      amount: "12.5",
      paid: "true",
      "server.address": "web-1",
      "sentry.sdk.name": "sentry.rust",
    });
    expect(Object.fromEntries(rows[1].attributes)).toMatchObject({
      "sentry.message.template": "Cart %s held for %s minutes",
      "sentry.message.parameter.0": "c_9f2",
      "sentry.message.parameter.1": "3",
    });
    expect(Object.fromEntries(rows[2].attributes)).toMatchObject({
      "statoss.level": "audit.read",
    });
    // Every line has the trace id Sentry's Relay and intake need.
    const traces = new Set(rows.map((r) => r.traceId));
    expect(traces.size).toBe(1);
    expect([...traces][0]).toMatch(/^[0-9a-f]{32}$/);
  });

  it("carry the trace of their span, and the span's id", () => {
    const rows = lines("rust-tracing-logs");
    expect(rows.map((r) => [r.severityNumber, r.severityText])).toEqual([
      [9, "info"],
      [17, "payment-failed"],
    ]);
    expect(rows[0].traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(rows[1].traceId).toBe(rows[0].traceId);
    expect(Object.fromEntries(rows[0].attributes)).toMatchObject({
      order_id: "7",
      "sentry.trace.parent_span_id": expect.stringMatching(/^[0-9a-f]{16}$/),
    });
  });
});
