import { describe, expect, it } from "vitest";
import { parseDsn } from "../src/dsn.js";
import {
  clientReportEnvelope,
  eventEnvelope,
  itemCategory,
  serializeEnvelope,
} from "../src/envelope.js";
import { SDK_VERSION } from "../src/version.js";
import { DSN, KEY } from "./helpers.js";
import pkg from "../package.json" with { type: "json" };

const dsn = parseDsn(DSN).dsn!;

describe("envelopes", () => {
  it("puts an event behind Sentry's envelope header and an event item header", () => {
    const envelope = eventEnvelope(
      { event_id: "a".repeat(32), timestamp: 1, level: "error", message: "hi" },
      dsn,
    );
    const [header, items] = envelope;
    expect(Object.keys(header)).toEqual(["event_id", "sent_at", "dsn", "sdk"]);
    expect(header.event_id).toBe("a".repeat(32));
    expect(header.sent_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(header.dsn).toBe(`https://${KEY}@ingest.example.com/42`);
    expect(header.sdk).toEqual({
      name: "statoss.javascript",
      version: SDK_VERSION,
    });
    expect(items).toHaveLength(1);
    expect(itemCategory(items[0])).toBe("error");

    const body = serializeEnvelope(envelope);
    const lines = body.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe('{"type":"event"}');
    expect(lines[2]).toBe(
      `{"event_id":"${"a".repeat(32)}","timestamp":1,"level":"error","message":"hi"}`,
    );
    expect(body.endsWith("\n")).toBe(false);
  });

  it("builds client reports as Sentry does", () => {
    const envelope = clientReportEnvelope(
      [{ reason: "queue_overflow", category: "error", quantity: 3 }],
      dsn,
      1759827600.5,
    );
    expect(Object.keys(envelope[0])).toEqual(["sent_at", "dsn", "sdk"]);
    expect(itemCategory(envelope[1][0])).toBe("internal");
    expect(serializeEnvelope(envelope).split("\n").slice(1)).toEqual([
      '{"type":"client_report"}',
      '{"timestamp":1759827600.5,"discarded_events":[{"reason":"queue_overflow","category":"error","quantity":3}]}',
    ]);
  });

  it("still serialises a payload that JSON.stringify cannot", () => {
    const loop: Record<string, unknown> = { n: BigInt(1) };
    loop.self = loop;
    const body = serializeEnvelope(
      eventEnvelope({ event_id: "b".repeat(32), extra: { loop } }, dsn),
    );
    expect(JSON.parse(body.split("\n")[2]).extra.loop).toEqual({
      n: "[BigInt: 1]",
      self: "[Circular ~]",
    });
  });

  it("keeps the SDK version equal to package.json", () => {
    expect(SDK_VERSION).toBe(pkg.version);
  });
});
