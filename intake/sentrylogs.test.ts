import { describe, expect, it } from "vitest";
import { envelopeFixture } from "./fixtures/helpers.ts";
import { parseEnvelope } from "./envelope.ts";
import { type Draft, finishLine } from "./loglines.ts";
import { readOtelLog, readSentryLogs } from "./sentrylogs.ts";

const RECEIVED = Date.parse("2026-10-08T22:00:00Z");

function finish(d: Draft | null) {
  if (!d) throw new Error("no line");
  const row = finishLine(d, { received: RECEIVED, retentionDays: 14 });
  if (row === "too_old") throw new Error("too old");
  return row;
}

function logItem(name: string) {
  const env = parseEnvelope(envelopeFixture(name));
  const item = env.items.find((i) => i.type === "log");
  if (!item) throw new Error("no log item");
  return item;
}

describe("Sentry's log items, from @sentry/node 11.5.0 and sentry-sdk 2.71.0", () => {
  it("reads the Node SDK's six levels, attributes and template", () => {
    const item = logItem("node-logs");
    expect(item.header).toMatchObject({
      item_count: 6,
      content_type: "application/vnd.sentry.items.log+json",
    });
    const read = readSentryLogs(item.payload, 100)!;
    expect(read.total).toBe(6);
    const rows = read.lines.map(finish);
    expect(rows.map((r) => [r.severityNumber, r.severityText])).toEqual([
      [9, "info"],
      [13, "warn"],
      [17, "payment"],
      [5, "debug"],
      [1, "trace"],
      [21, "fatal"],
    ]);
    expect(rows[0]).toMatchObject({
      source: "sentry",
      body: "Order placed",
      environment: "production",
      release: "checkout@1.4.2",
      traceId: "5a30c2291ca84e2c94278ce4f73d910c",
      time: { ms: 1791495852649, ns: 226000 },
    });
    expect(Object.fromEntries(rows[0].attributes)).toMatchObject({
      orderId: "1042",
      amount: "12.5",
      paid: "true",
      "server.address": "web-1",
      "sentry.sdk.name": "sentry.javascript.node",
    });
    expect(Object.fromEntries(rows[1].attributes)).toMatchObject({
      "sentry.message.template": "Cart %s held for %s minutes",
      "sentry.message.parameter.0": "c_9f2",
      "sentry.message.parameter.1": "3",
    });
    expect(Object.fromEntries(rows[2].attributes)).toMatchObject({
      "statoss.level": "payment",
      password: "[Filtered]",
    });
    expect(Object.fromEntries(rows[5].attributes).hosts).toBe(
      '["db-1","db-2"]',
    );
  });

  it("reads the Python SDK's level from its sentry.severity_number attribute", () => {
    const read = readSentryLogs(logItem("python-logs").payload, 100)!;
    const rows = read.lines.map(finish);
    expect(rows.map((r) => r.severityNumber)).toEqual([9, 13, 17, 13]);
    for (const r of rows) {
      const keys = r.attributes.map(([k]) => k);
      expect(keys).not.toContain("sentry.severity_number");
      expect(keys).not.toContain("sentry.severity_text");
    }
    expect(
      Object.fromEntries(rows[1].attributes)["sentry.message.parameter.token"],
    ).toBe("[Filtered]");
    expect(Object.fromEntries(rows[3].attributes)["logger.name"]).toBe(
      "billing.jobs",
    );
  });

  it("leaves out sentry.timestamp.sequence, the SDK's ordering counter", () => {
    const payload = Buffer.from(
      JSON.stringify({
        items: [
          {
            body: "a",
            level: "info",
            attributes: {
              "sentry.timestamp.sequence": { value: 12, type: "integer" },
              "sentry.sdk.name": { value: "sentry.javascript.node" },
              kept: { value: "yes", type: "string" },
            },
          },
        ],
      }),
    );
    const [line] = readSentryLogs(payload, 10)!.lines;
    const keys = finish(line).attributes.map(([k]) => k);
    expect(keys).toEqual(["sentry.sdk.name", "kept"]);
  });

  it("takes the first `max` lines and marks lines that are not objects", () => {
    const payload = Buffer.from(
      JSON.stringify({
        items: [{ body: "a", level: "info" }, 7, { body: "b" }],
      }),
    );
    const read = readSentryLogs(payload, 2)!;
    expect(read.total).toBe(3);
    expect(read.lines).toHaveLength(2);
    expect(read.lines[1]).toBeNull();
  });

  it("refuses a payload that is not a log item", () => {
    expect(readSentryLogs(Buffer.from("nope"), 10)).toBeNull();
    expect(readSentryLogs(Buffer.from('{"items":{}}'), 10)).toBeNull();
  });

  it("reads the older otel_log item", () => {
    // develop.sentry.dev/sdk/telemetry/logs, the otel_log example.
    const d = readOtelLog(
      Buffer.from(
        JSON.stringify({
          severity_text: "info",
          body: { string_value: "User John has logged in!" },
          attributes: [
            {
              key: "sentry.message.template",
              value: { string_value: "User %s has logged in!" },
            },
            {
              key: "sentry.message.parameters.0",
              value: { string_value: "John" },
            },
          ],
          time_unix_nano: "1791495850694000000",
          trace_id: "edec519707974fc8bfccb5a017e17394",
          severity_number: 9,
        }),
      ),
    );
    const row = finish(d);
    expect(row).toMatchObject({
      source: "sentry",
      body: "User John has logged in!",
      severityNumber: 9,
      severityText: "info",
      traceId: "edec519707974fc8bfccb5a017e17394",
      time: { ms: 1791495850694, ns: 0 },
    });
    expect(readOtelLog(Buffer.from("[1]"))).toBeNull();
  });
});
