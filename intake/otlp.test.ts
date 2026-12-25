import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { any, kv, pb, request } from "./fixtures/proto.ts";
import { finishLine } from "./loglines.ts";
import {
  ANY_DEPTH,
  KEYS_MAX,
  OtlpError,
  exportResponse,
  otlpEncoding,
  readOtlpJson,
  readOtlpProto,
  statusBody,
} from "./otlp.ts";
import { ProtoError, ProtoReader, ProtoWriter } from "./protobuf.ts";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const RECEIVED = Date.parse("2026-10-08T21:50:00Z");
const finish = (d: Parameters<typeof finishLine>[0]) => {
  const row = finishLine(d, { received: RECEIVED, retentionDays: 14 });
  if (row === "too_old") throw new Error("too old");
  return row;
};

describe("OTLP from @opentelemetry/exporter-logs-otlp-proto and -http 0.223.0", () => {
  // The same three records, sent by the protobuf and the JSON exporter.
  const proto = readOtlpProto(fixture("otlp-proto.body"), 5000);
  const json = readOtlpJson(fixture("otlp-json.body"), 5000);

  it("reads every record of both", () => {
    expect(proto.total).toBe(3);
    expect(json.total).toBe(3);
    expect(proto.lines).toHaveLength(3);
  });

  it("makes the same lines of both encodings", () => {
    const strip = (r: ReturnType<typeof finish>) => ({ ...r, time: null });
    // The exporters stamped their own times on the last two.
    expect(proto.lines.map(finish).map(strip)).toEqual(
      json.lines.map(finish).map(strip),
    );
    expect(finish(proto.lines[0]).time).toEqual(finish(json.lines[0]).time);
  });

  it("reads the columns from the record and the resource", () => {
    const [placed, declined, slow] = proto.lines.map(finish);
    expect(placed).toMatchObject({
      time: { ms: Date.parse("2026-10-08T12:00:00.123Z"), ns: 0 },
      severityNumber: 9,
      severityText: "INFO",
      body: "Order placed",
      service: "checkout",
      environment: "production",
      release: "1.4.2",
      source: "otlp",
      traceId: "5b8efff798038103d269b633813fc60c",
      spanId: "b0e6f15b45c36b12",
    });
    // Resource attributes first, then the scope's, then the record's.
    expect(placed.attributes).toEqual([
      ["host.name", "web-1"],
      ["otel.scope.name", "checkout.orders"],
      ["otel.scope.version", "2.0.1"],
      ["order.id", "1042"],
      ["amount", "12.5"],
      ["paid", "true"],
      ["http.route", "/orders"],
    ]);
    // A body that is not text is kept as JSON; nested lists and maps too.
    expect(declined.body).toBe(
      '{"message":"Payment declined","code":"card_declined"}',
    );
    expect(Object.fromEntries(declined.attributes)).toMatchObject({
      tags: '["a","b"]',
      "nested.level1": '{"level2":"deep"}',
      api_key: "[Filtered]",
    });
    expect(declined.traceId).toBe("");
    // WARN2 with no text: the range's word.
    expect(slow.severityNumber).toBe(14);
    expect(slow.severityText).toBe("warn");
    expect(Object.fromEntries(slow.attributes).bytes).toBe("AQID");
  });
});

describe("readOtlpProto", () => {
  const NS = BigInt("1791460800123456789");
  const record = (...extra: Buffer[]) => [
    pb.fixed64(1, NS),
    pb.uint(2, 17),
    pb.string(3, "ERROR"),
    pb.msg(5, any.str("boom")),
    ...extra,
  ];

  it("keeps nanoseconds, signed integers and every value type", () => {
    const { lines } = readOtlpProto(
      request(
        [kv("service.name", any.str("api"))],
        [
          record(
            pb.msg(6, kv("neg", any.int(-5))),
            pb.msg(6, kv("big", any.int(BigInt("9007199254740993")))),
            pb.msg(6, kv("d", any.double(0.25))),
            pb.msg(6, kv("b", any.bool(false))),
            pb.msg(6, kv("raw", any.bytes(Buffer.from([255, 0])))),
            pb.msg(6, kv("list", any.array(any.int(1), any.str("x")))),
            pb.msg(6, kv("http", any.kvlist(kv("status_code", any.int(503))))),
            pb.msg(
              6,
              kv("__proto__", any.kvlist(kv("polluted", any.str("no")))),
            ),
            pb.string(12, "checkout.failed"),
            pb.fixed32(8, 1),
          ),
        ],
      ),
      10,
    );
    const row = finish(lines[0]);
    expect(row.time).toEqual({ ms: 1791460800123, ns: 456789 });
    expect(Object.fromEntries(row.attributes)).toEqual({
      neg: "-5",
      big: "9007199254740993",
      d: "0.25",
      b: "false",
      raw: "/wA=",
      list: '[1,"x"]',
      "http.status_code": "503",
      "__proto__.polluted": "no",
      "event.name": "checkout.failed",
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("takes the observed time when the record has none, and none when neither", () => {
    const { lines } = readOtlpProto(
      request([], [[pb.fixed64(11, NS)], [pb.msg(5, any.str("x"))]]),
      10,
    );
    expect(lines[0].time).toEqual({ ms: 1791460800123, ns: 456789 });
    expect(lines[1].time).toBeNull();
  });

  it("reads a resource that comes after its scopes", () => {
    const body = pb.msg(
      1,
      pb.msg(2, pb.msg(2, pb.msg(5, any.str("x")))),
      pb.msg(1, pb.msg(1, kv("service.name", any.str("late")))),
    );
    expect(finish(readOtlpProto(body, 10).lines[0]).service).toBe("late");
  });

  it("counts records past the limit without reading them", () => {
    const records = Array.from({ length: 7 }, () => record());
    const batch = readOtlpProto(request([], records), 5);
    expect(batch.total).toBe(7);
    expect(batch.lines).toHaveLength(5);
  });

  it("skips fields it does not know", () => {
    const { lines } = readOtlpProto(
      Buffer.concat([
        pb.uint(9, 1),
        request([], [record(pb.uint(99, 7), pb.fixed32(98, 3))]),
      ]),
      10,
    );
    expect(finish(lines[0]).body).toBe("boom");
  });

  it("keeps KEYS_MAX attributes of a list", () => {
    const attrs = Array.from({ length: KEYS_MAX + 50 }, (_, i) =>
      pb.msg(6, kv(`k${i}`, any.int(i))),
    );
    const d = readOtlpProto(request([], [record(...attrs)]), 10).lines[0];
    expect(d.attributes).toHaveLength(KEYS_MAX);
  });

  it("reads values nested past ANY_DEPTH as [too deep]", () => {
    let value = any.str("bottom");
    for (let i = 0; i < ANY_DEPTH + 5; i++) value = any.array(value);
    const d = readOtlpProto(
      request([], [record(pb.msg(6, kv("deep", value)))]),
      10,
    ).lines[0];
    expect(JSON.stringify(d.attributes)).toContain("[too deep]");
  });

  it("refuses bytes that are not a request", () => {
    for (const bad of [
      Buffer.from([0x0a, 0x10, 0x01]), // a length past the end
      Buffer.from([0x0a]), // a tag with nothing after it
      Buffer.from([0x0b, 0x00]), // field 1 as a group
      Buffer.from([0x00, 0x01]), // field 0
      Buffer.from([
        0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      ]), // a varint too long
      Buffer.from('{"resourceLogs":[]}'),
      request([], [[pb.uint(1, 5)]]), // time as a varint, not fixed64
      request([], [[pb.uint(3, 5)]]), // severity_text as a varint
    ])
      expect(() => readOtlpProto(bad, 10)).toThrow(OtlpError);
  });

  it("takes an empty request as no lines", () => {
    expect(readOtlpProto(Buffer.alloc(0), 10)).toEqual({ total: 0, lines: [] });
  });
});

describe("readOtlpJson", () => {
  it("reads snake_case names, numbers as numbers and enum names", () => {
    const body = JSON.stringify({
      resource_logs: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { string_value: "api" } },
            ],
          },
          scope_logs: [
            {
              log_records: [
                {
                  time_unix_nano: 1791460800123456789,
                  severity_number: "SEVERITY_NUMBER_WARN3",
                  body: { string_value: "slow" },
                  attributes: [
                    { key: "n", value: { int_value: 7 } },
                    { key: "bad" },
                    { value: { string_value: "no key" } },
                  ],
                  trace_id: "5B8EFFF798038103D269B633813FC60C",
                },
              ],
            },
          ],
        },
      ],
    });
    const row = finish(readOtlpJson(Buffer.from(body), 10).lines[0]);
    expect(row).toMatchObject({
      service: "api",
      severityNumber: 15,
      body: "slow",
      traceId: "5b8efff798038103d269b633813fc60c",
    });
    expect(row.attributes).toEqual([["n", "7"]]);
  });

  it("reads base64 ids, as a proto3 JSON writer would send them", () => {
    const body = JSON.stringify({
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: [
                {
                  traceId: Buffer.from(
                    "5b8efff798038103d269b633813fc60c",
                    "hex",
                  ).toString("base64"),
                  spanId: Buffer.from("b0e6f15b45c36b12", "hex").toString(
                    "base64",
                  ),
                },
              ],
            },
          ],
        },
      ],
    });
    const row = finish(readOtlpJson(Buffer.from(body), 10).lines[0]);
    expect(row.traceId).toBe("5b8efff798038103d269b633813fc60c");
    expect(row.spanId).toBe("b0e6f15b45c36b12");
  });

  it("counts records past the limit", () => {
    const logRecords = Array.from({ length: 9 }, () => ({
      body: { stringValue: "x" },
    }));
    const batch = readOtlpJson(
      Buffer.from(
        JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords }] }] }),
      ),
      4,
    );
    expect(batch).toMatchObject({ total: 9 });
    expect(batch.lines).toHaveLength(4);
  });

  it("refuses what is not a request", () => {
    for (const bad of [
      "{",
      "[]",
      '{"resourceLogs":{}}',
      '{"resourceLogs":[1]}',
      '{"resourceLogs":[{"scopeLogs":[{"logRecords":[2]}]}]}',
    ])
      expect(() => readOtlpJson(Buffer.from(bad), 10)).toThrow(OtlpError);
  });
});

describe("answers", () => {
  it("reads the encoding from Content-Type", () => {
    expect(otlpEncoding("application/x-protobuf")).toBe("proto");
    expect(otlpEncoding("application/protobuf")).toBe("proto");
    expect(otlpEncoding("application/json; charset=utf-8")).toBe("json");
    expect(otlpEncoding("text/plain")).toBeNull();
    expect(otlpEncoding(undefined)).toBeNull();
  });

  it("writes an empty response, and partial_success when lines were dropped", () => {
    expect(exportResponse("proto", 0, "")).toHaveLength(0);
    expect(exportResponse("json", 0, "").toString()).toBe("{}");
    const r = new ProtoReader(exportResponse("proto", 3, "3 unreadable"));
    expect(r.tag()).toEqual({ field: 1, wire: 2 });
    const partial = r.message();
    expect(partial.tag()).toEqual({ field: 1, wire: 0 });
    expect(partial.varint()).toBe(3);
    expect(partial.tag()).toEqual({ field: 2, wire: 2 });
    expect(partial.string()).toBe("3 unreadable");
    expect(
      JSON.parse(exportResponse("json", 3, "3 unreadable").toString()),
    ).toEqual({
      partialSuccess: { rejectedLogRecords: "3", errorMessage: "3 unreadable" },
    });
  });

  it("writes a Status for a failure", () => {
    expect(
      JSON.parse(statusBody("json", 429, "rate limited").toString()),
    ).toEqual({
      code: 8,
      message: "rate limited",
    });
    const r = new ProtoReader(statusBody("proto", 400, "invalid protobuf"));
    expect(r.tag()).toEqual({ field: 1, wire: 0 });
    expect(r.varint()).toBe(3);
    expect(r.tag()).toEqual({ field: 2, wire: 2 });
    expect(r.string()).toBe("invalid protobuf");
  });
});

describe("ProtoReader", () => {
  it("reads varints up to 64 bits and signed int64", () => {
    const r = new ProtoReader(
      Buffer.from([
        0x96, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
      ]),
    );
    expect(r.varint()).toBe(150);
    expect(r.int64()).toBe(BigInt(-1));
    expect(r.done).toBe(true);
  });

  it("refuses lengths past the end, fixed values cut short and groups", () => {
    expect(() => new ProtoReader(Buffer.from([0x05, 0x01])).bytes()).toThrow(
      ProtoError,
    );
    expect(() => new ProtoReader(Buffer.from([0x01, 0x02])).fixed64()).toThrow(
      ProtoError,
    );
    expect(() => new ProtoReader(Buffer.from([0x01])).fixed32()).toThrow(
      ProtoError,
    );
    expect(() => new ProtoReader(Buffer.from([])).skip(3)).toThrow(ProtoError);
    // A reader over part of a buffer stops at its end.
    const inner = new ProtoReader(Buffer.from([0x02, 0x08, 0x01, 0x08]), 0, 3);
    expect(inner.message().varint()).toBe(8);
    expect(inner.done).toBe(true);
  });

  it("writes what it reads", () => {
    const b = new ProtoWriter().uint(1, 300).string(2, "é").uint(3, 0).finish();
    const r = new ProtoReader(b);
    expect(r.tag()).toEqual({ field: 1, wire: 0 });
    expect(r.varint()).toBe(300);
    expect(r.tag()).toEqual({ field: 2, wire: 2 });
    expect(r.string()).toBe("é");
    expect(r.done).toBe(true);
  });
});
