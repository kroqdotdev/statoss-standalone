import { describe, expect, it } from "vitest";
import { EnvelopeError, MAX_ITEMS, parseEnvelope } from "./envelope.ts";
import { envelopeFixture } from "./fixtures/helpers.ts";

const env = (text: string) => parseEnvelope(Buffer.from(text));
const payloads = (text: string) =>
  env(text).items.map((i) => i.payload.toString("utf8"));

describe("parseEnvelope", () => {
  it("reads a header alone, with or without a newline", () => {
    expect(env('{"event_id":"abc"}')).toEqual({
      header: { event_id: "abc" },
      items: [],
      more: false,
    });
    expect(env("{}\n").items).toEqual([]);
  });

  it("reads 100 items at most and says there were more", () => {
    const text = `{}\n${'{"type":"x"}\n{}\n'.repeat(101)}`;
    const parsed = env(text);
    expect(parsed.items).toHaveLength(MAX_ITEMS);
    expect(parsed.more).toBe(true);
    const exactly = env(`{}\n${'{"type":"x"}\n{}\n'.repeat(100)}\n\n`);
    expect(exactly.items).toHaveLength(100);
    expect(exactly.more).toBe(false);
  });

  it("refuses header lines past their caps", () => {
    const pad = (n: number) => `{"p":"${"x".repeat(n)}"}`;
    expect(() => env(`${pad(70 * 1024)}\n`)).toThrow(
      /envelope header too long/,
    );
    expect(() => env(`{}\n${pad(20 * 1024)}\n{}`)).toThrow(
      /item header too long/,
    );
  });

  it("reads items with a length, whatever their payload holds", () => {
    const parsed = env(
      '{}\n{"type":"attachment","length":6}\nab\ncd\n\n{"type":"event","length":2}\n{}\n',
    );
    expect(parsed.items.map((i) => i.type)).toEqual(["attachment", "event"]);
    expect(parsed.items[0].payload.toString()).toBe("ab\ncd\n");
    expect(parsed.items[1].payload.toString()).toBe("{}");
  });

  it("reads items without a length up to the end of the line", () => {
    expect(
      payloads('{}\n{"type":"event"}\n{"a":1}\n{"type":"session"}\n{"b":2}'),
    ).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("takes a last item with a length and no newline after it", () => {
    expect(payloads('{}\n{"type":"event","length":2}\n{}')).toEqual(["{}"]);
  });

  it("takes a last item header with no payload at all", () => {
    const parsed = env('{}\n{"type":"client_report"}');
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].payload.length).toBe(0);
  });

  it("takes an empty payload without a length", () => {
    expect(payloads('{}\n{"type":"event"}\n\n{"type":"x"}\n{}')).toEqual([
      "",
      "{}",
    ]);
  });

  it("lets through empty lines at the end and between items", () => {
    expect(
      payloads(
        '{}\n{"type":"event","length":2}\n{}\n\n\n\n{"type":"x"}\n1\n\n\n',
      ),
    ).toEqual(["{}", "1"]);
  });

  it("reads CRLF line ends", () => {
    const parsed = env('{"dsn":"x"}\r\n{"type":"event"}\r\n{"a":1}\r\n');
    expect(parsed.header).toEqual({ dsn: "x" });
    expect(parsed.items[0].payload.toString()).toBe('{"a":1}');
  });

  it("counts a length in bytes, not characters", () => {
    const payload = '{"m":"æøå"}';
    const parsed = env(
      `{}\n{"type":"event","length":${Buffer.byteLength(payload)}}\n${payload}\n`,
    );
    expect(JSON.parse(parsed.items[0].payload.toString())).toEqual({
      m: "æøå",
    });
  });

  it("keeps an item without a type, with an empty type", () => {
    expect(env('{}\n{"length":1}\nx').items[0].type).toBe("");
  });

  it("refuses what is not an envelope", () => {
    expect(() => env("")).toThrow(EnvelopeError);
    expect(() => env("not json\n")).toThrow(EnvelopeError);
    expect(() => env("[1]\n")).toThrow(EnvelopeError);
    expect(() => env('{}\n{"type":"event","length":10}\n{}')).toThrow(
      /longer than the envelope/,
    );
    expect(() => env('{}\n{"type":"event","length":1}\n{}')).toThrow(
      /no newline/,
    );
    expect(() => env('{}\n{"type":"event","length":-1}\n')).toThrow(
      /invalid item length/,
    );
    expect(() => env('{}\n{"type":"event","length":"2"}\n{}')).toThrow(
      /invalid item length/,
    );
    expect(() => env("{}\nnot json\n")).toThrow(/invalid item header/);
  });

  it("reads what the real SDKs sent", () => {
    const node = parseEnvelope(envelopeFixture("node-exception"));
    expect(node.header.event_id).toBe("0d22d0ba16ec49f089722002f540b431");
    expect(node.items.map((i) => i.type)).toEqual(["event"]);

    // Python gives every item a length and ends each with a newline.
    const python = parseEnvelope(envelopeFixture("python-logging"));
    expect(python.items).toHaveLength(1);
    expect(python.items[0].header.length).toBe(python.items[0].payload.length);
    expect(JSON.parse(python.items[0].payload.toString()).logger).toBe(
      "billing.jobs",
    );

    const report = parseEnvelope(envelopeFixture("node-client-report"));
    expect(report.items[0].type).toBe("client_report");
  });
});
