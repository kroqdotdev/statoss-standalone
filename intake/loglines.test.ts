import { describe, expect, it } from "vitest";
import { readJsonLines } from "./drains.ts";
import {
  ATTRIBUTES_MAX,
  BODY_MAX,
  type Draft,
  KEY_MAX,
  Pairs,
  VALUE_MAX,
  chTime9,
  draft,
  filterSecrets,
  finishLine,
  levelOf,
  parseLogTime,
  randomLogId,
  rangeName,
  scrubText,
  severityOfLevelNumber,
  severityOfSyslog,
  severityOfWord,
  spanHex,
  traceHex,
} from "./loglines.ts";

const RECEIVED = Date.parse("2026-10-08T12:00:00Z");
const DAY = 86_400_000;

function finish(over: Partial<Draft>, retentionDays = 14) {
  const row = finishLine(draft("json", over), {
    received: RECEIVED,
    retentionDays,
  });
  if (row === "too_old") throw new Error("too old");
  return row;
}

describe("severity", () => {
  it("reads every severity word at its range's start", () => {
    const table: [string, number][] = [
      ["trace", 1],
      ["debug", 5],
      ["info", 9],
      ["notice", 9],
      ["warn", 13],
      ["warning", 13],
      ["WARNING", 13],
      ["err", 17],
      ["error", 17],
      ["crit", 21],
      ["critical", 21],
      ["CRITICAL", 21],
      ["panic", 21],
      ["emerg", 21],
      ["fatal", 21],
      // Other loggers' words.
      ["silly", 1],
      ["verbose", 5],
      ["http", 9],
      ["dpanic", 21],
      // OpenTelemetry's own names, within their range.
      ["WARN2", 14],
      ["ERROR4", 20],
      ["SEVERITY_NUMBER_FATAL3", 23],
      // pino's numbers as text.
      ["30", 9],
      ["nonsense", 0],
      ["", 0],
    ];
    for (const [word, n] of table)
      expect([word, severityOfWord(word)]).toEqual([word, n]);
  });

  it("reads pino's and bunyan's numbers, custom ones at the range below", () => {
    expect([10, 20, 30, 40, 50, 60, 35, 70].map(severityOfLevelNumber)).toEqual(
      [1, 5, 9, 13, 17, 21, 9, 21],
    );
  });

  it("reads syslog's severities, as GELF numbers and logplex priorities give them", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7].map(severityOfSyslog)).toEqual([
      21, 21, 21, 17, 13, 9, 9, 5,
    ]);
    expect(severityOfLevelNumber(3)).toBe(17);
    expect(severityOfLevelNumber(8)).toBe(0);
  });

  it("names the word to show for a number", () => {
    expect(levelOf(50)).toEqual({ number: 17, text: "error" });
    expect(levelOf("Warning")).toEqual({ number: 13, text: "Warning" });
    expect(levelOf(true)).toEqual({ number: 0, text: "" });
    expect([1, 4, 5, 9, 13, 17, 21, 24].map(rangeName)).toEqual([
      "trace",
      "trace",
      "debug",
      "info",
      "warn",
      "error",
      "fatal",
      "fatal",
    ]);
  });

  it("gives a line its number, its word, or info", () => {
    expect(finish({ severityNumber: 18 })).toMatchObject({
      severityNumber: 18,
      severityText: "error",
    });
    expect(finish({ severityText: "WARNING" })).toMatchObject({
      severityNumber: 13,
      severityText: "WARNING",
    });
    expect(finish({ severityText: "custom" })).toMatchObject({
      severityNumber: 9,
      severityText: "custom",
    });
    expect(finish({})).toMatchObject({
      severityNumber: 9,
      severityText: "info",
    });
    expect(finish({ severityNumber: 99 })).toMatchObject({ severityNumber: 9 });
  });

  it("shows an app's own level, statoss.level, as the word", () => {
    const row = finish({
      severityNumber: 17,
      severityText: "error",
      attributes: [["statoss.level", " Payment "]],
    });
    expect(row.severityNumber).toBe(17);
    expect(row.severityText).toBe("payment");
  });
});

describe("times", () => {
  it("tells seconds, milliseconds, microseconds and nanoseconds apart", () => {
    const ms = Date.parse("2026-10-08T11:59:00.123Z");
    expect(parseLogTime(ms / 1000)).toEqual({ ms, ns: 0 });
    expect(parseLogTime(ms)).toEqual({ ms, ns: 0 });
    expect(parseLogTime(ms * 1000 + 456)).toEqual({ ms, ns: 456000 });
    expect(parseLogTime(String(ms))).toEqual({ ms, ns: 0 });
    expect(parseLogTime(`${ms / 1000}`)).toEqual({ ms, ns: 0 });
    expect(parseLogTime("1791460740.123456789")).toEqual({
      ms: 1791460740123,
      ns: 456789,
    });
    expect(parseLogTime(`${ms}456`)).toEqual({ ms, ns: 456000 });
    expect(parseLogTime(`${ms}456789`)).toEqual({ ms, ns: 456789 });
  });

  it("reads ISO 8601 with nine digits, zones, a space, and Python's comma", () => {
    expect(parseLogTime("2026-10-08T11:59:00.123456789Z")).toEqual({
      ms: Date.parse("2026-10-08T11:59:00.123Z"),
      ns: 456789,
    });
    expect(parseLogTime("2026-10-08T13:59:00+02:00")).toEqual({
      ms: Date.parse("2026-10-08T11:59:00Z"),
      ns: 0,
    });
    expect(parseLogTime("2026-10-08T13:59:00+0200")).toEqual({
      ms: Date.parse("2026-10-08T11:59:00Z"),
      ns: 0,
    });
    expect(parseLogTime("2026-10-08 11:59:00,5")).toEqual({
      ms: Date.parse("2026-10-08T11:59:00.500Z"),
      ns: 0,
    });
    expect(parseLogTime("2026-10-08T11:59")).toEqual({
      ms: Date.parse("2026-10-08T11:59:00Z"),
      ns: 0,
    });
    expect(parseLogTime("Thu, 08 Oct 2026 11:59:00 GMT")).toEqual({
      ms: Date.parse("2026-10-08T11:59:00Z"),
      ns: 0,
    });
    for (const bad of [
      "",
      "soon",
      "12",
      -5,
      0,
      Number.NaN,
      null,
      {},
      "2026-13-45T99:99:99Z",
    ])
      expect(parseLogTime(bad)).toBeNull();
  });

  it("takes intake's clock for a line with no time or one more than a day ahead", () => {
    expect(finish({}).time).toEqual({ ms: RECEIVED, ns: 0 });
    expect(finish({ time: { ms: RECEIVED + DAY + 1, ns: 5 } }).time).toEqual({
      ms: RECEIVED,
      ns: 0,
    });
    expect(finish({ time: { ms: RECEIVED + DAY - 1, ns: 5 } }).time).toEqual({
      ms: RECEIVED + DAY - 1,
      ns: 5,
    });
  });

  it("does not keep a line older than the team keeps lines", () => {
    const at = (ms: number, days: number) =>
      finishLine(draft("json", { time: { ms, ns: 0 } }), {
        received: RECEIVED,
        retentionDays: days,
      });
    expect(at(RECEIVED - 3 * DAY - 1, 3)).toBe("too_old");
    expect(at(RECEIVED - 3 * DAY + 1, 3)).not.toBe("too_old");
    expect(at(RECEIVED - 20 * DAY, 30)).not.toBe("too_old");
  });

  it("writes DateTime64(9)", () => {
    expect(
      chTime9({ ms: Date.parse("2026-10-08T12:00:00.123Z"), ns: 4567 }),
    ).toBe("2026-10-08 12:00:00.123004567");
  });
});

describe("ids", () => {
  it("reads trace and span ids as lower-case hex from hex, UUIDs, base64 and bytes", () => {
    const hex = "5b8efff798038103d269b633813fc60c";
    expect(traceHex(hex.toUpperCase())).toBe(hex);
    expect(traceHex("5b8efff7-9803-8103-d269-b633813fc60c")).toBe(hex);
    expect(traceHex(Buffer.from(hex, "hex").toString("base64"))).toBe(hex);
    expect(traceHex(Buffer.from(hex, "hex"))).toBe(hex);
    expect(traceHex("0".repeat(32))).toBe("");
    expect(traceHex("xyz")).toBe("");
    expect(traceHex(Buffer.alloc(8, 1))).toBe("");
    expect(spanHex("B0E6F15B45C36B12")).toBe("b0e6f15b45c36b12");
    expect(spanHex(hex)).toBe("");
  });

  it("makes random UInt64 ids", () => {
    const ids = new Set(Array.from({ length: 10_000 }, randomLogId));
    expect(ids.size).toBe(10_000);
    for (const id of [...ids].slice(0, 50)) {
      expect(id).toMatch(/^\d{1,20}$/);
      expect(BigInt(id) < BigInt(2) ** BigInt(64)).toBe(true);
    }
  });
});

describe("attributes", () => {
  it("flattens one level of objects with dots; lists and deeper objects stay JSON", () => {
    const row = finish({
      attributes: [
        [
          "http",
          { status_code: 500, method: "GET", headers: { accept: "*/*" } },
        ],
        ["tags", ["a", "b"]],
        ["n", 1.5],
        ["ok", false],
        ["big", BigInt("18446744073709551615")],
        ["none", null],
        ["", "no key"],
        ["kv", new Pairs([["x", 1]])],
      ],
    });
    expect(row.attributes).toEqual([
      ["http.status_code", "500"],
      ["http.method", "GET"],
      ["http.headers", '{"accept":"*/*"}'],
      ["tags", '["a","b"]'],
      ["n", "1.5"],
      ["ok", "false"],
      ["big", "18446744073709551615"],
      ["kv.x", "1"],
    ]);
  });

  it("flattens deeper when a source says so (Fly's fly.app.name)", () => {
    const row = finish({
      attributes: [["fly", { app: { name: "shop", instance: "e2865" } }]],
      depth: 2,
    });
    expect(row.attributes).toEqual([
      ["fly.app.name", "shop"],
      ["fly.app.instance", "e2865"],
    ]);
  });

  it("picks the columns out of the attributes, in their order", () => {
    const row = finish({
      attributes: [
        ["env", "dev"],
        ["deployment.environment", "staging"],
        ["service", { name: "api", version: "2.1.0" }],
        ["release", "r9"],
        ["traceId", "5B8EFFF798038103D269B633813FC60C"],
        ["trace.id", "5b8efff798038103d269b633813fc60c"],
        ["span_id", "not hex"],
        ["span.id", "b0e6f15b45c36b12"],
        ["other", "kept"],
      ],
    });
    expect(row).toMatchObject({
      service: "api",
      environment: "staging",
      release: "2.1.0",
      traceId: "5b8efff798038103d269b633813fc60c",
      spanId: "b0e6f15b45c36b12",
    });
    // Picked keys go, with their copies; the rest stay.
    expect(row.attributes).toEqual([
      ["env", "dev"],
      ["release", "r9"],
      ["span_id", "not hex"],
      ["other", "kept"],
    ]);
  });

  it("leaves the attributes alone when the line set the columns itself", () => {
    const row = finish({
      service: "own",
      attributes: [["service.name", "attr"]],
    });
    expect(row.service).toBe("own");
    expect(row.attributes).toEqual([["service.name", "attr"]]);
  });

  it("filters secrets as error events do, in keys and in URLs", () => {
    const row = finish({
      body: "GET /reset?token=abc123&page=2 and card 4111 1111 1111 1111",
      attributes: [
        ["password", "hunter2"],
        ["http.request.header.authorization", "Bearer x"],
        ["session_id", "s1"],
        ["url", "https://shop.example/cb?code=1&api_key=k"],
        ["path", "/login?next=/a"],
        ["note", "card 4111-1111-1111-1111"],
      ],
    });
    expect(row.body).toBe(
      "GET /reset?token=[Filtered]&page=2 and card [Filtered]",
    );
    expect(Object.fromEntries(row.attributes)).toEqual({
      password: "[Filtered]",
      "http.request.header.authorization": "[Filtered]",
      session_id: "[Filtered]",
      url: "https://shop.example/cb?code=1&api_key=[Filtered]",
      path: "/login?next=/a",
      note: "card [Filtered]",
    });
    expect(scrubText("no query here")).toBe("no query here");
  });

  it("keeps 128 attributes, keys of 128 characters and values of 8 KiB", () => {
    const attrs: [string, unknown][] = Array.from(
      { length: ATTRIBUTES_MAX + 10 },
      (_, i) => [`k${i}`, "v"],
    );
    attrs.unshift(["x".repeat(KEY_MAX + 20), "y".repeat(VALUE_MAX + 100)]);
    const row = finish({ attributes: attrs });
    expect(row.attributes).toHaveLength(ATTRIBUTES_MAX + 1);
    const [key, value] = row.attributes[0];
    expect(key).toHaveLength(KEY_MAX);
    expect(Buffer.byteLength(value)).toBeLessThanOrEqual(VALUE_MAX);
    expect(value.endsWith("...")).toBe(true);
    expect(row.attributes.at(-1)).toEqual(["statoss.dropped_attributes", "11"]);
  });

  it("reads at most 1,024 keys of a line", () => {
    const wide = Object.fromEntries(
      Array.from({ length: 5000 }, (_, i) => [`k${i}`, i]),
    );
    const row = finish({ attributes: [["w", wide]] });
    expect(row.attributes.at(-1)).toEqual([
      "statoss.dropped_attributes",
      String(5000 - ATTRIBUTES_MAX),
    ]);
  });
});

describe("scrubText", () => {
  it("filters query values in URLs and paths wherever they sit in the text", () => {
    expect(
      scrubText(
        'GET (/reset?token=a&page=2) "https://x.example/cb?code=1&api_key=k" =/p?auth=z',
      ),
    ).toBe(
      'GET (/reset?token=[Filtered]&page=2) "https://x.example/cb?code=1&api_key=[Filtered]" =/p?auth=[Filtered]',
    );
    // A query inside a fragment (hash routers), and after another query.
    expect(scrubText("https://app.example/#/reset?token=abc")).toBe(
      "https://app.example/#/reset?token=[Filtered]",
    );
    expect(scrubText("/a?x=1#/b?token=2")).toBe("/a?x=1#/b?token=[Filtered]");
    expect(scrubText("?next=http://x.example/y?token=1")).toBe(
      "?next=http://x.example/y?token=[Filtered]",
    );
    // Not a path: a slash inside a word.
    expect(scrubText("a/b?token=1")).toBe("a/b?token=1");
  });

  it("takes linear time on text built to make every slash a candidate", () => {
    const shapes = [
      "/a".repeat(32 * 1024) + "?x=1",
      // Each "/" opens a candidate that finds no "?" before the space.
      "(/a".repeat(21_846) + " ?x=1",
      "=/a".repeat(21_846) + " ?x=1",
      "x/".repeat(32 * 1024) + "?x=1",
      "://".repeat(21_846) + "?x=1",
      "http://".repeat(9362) + "?x=1",
    ];
    for (const text of shapes) {
      expect(text.length).toBeGreaterThanOrEqual(64 * 1024);
      const started = performance.now();
      scrubText(text);
      expect(performance.now() - started).toBeLessThan(50);
    }
  });
});

describe("secrets in nested values", () => {
  it("filters a pino-http request's authorization past the flatten depth", () => {
    const { lines } = readJsonLines(
      Buffer.from(
        JSON.stringify({
          level: 30,
          msg: "request completed",
          req: {
            id: 1,
            method: "GET",
            headers: {
              authorization: "Bearer abc123",
              cookie: "sid=1",
              accept: "*/*",
            },
          },
          res: { statusCode: 200, headers: { "set-cookie": ["a=b"] } },
        }),
      ),
      10,
    );
    const row = finish(lines[0] as Draft);
    const attrs = Object.fromEntries(row.attributes);
    expect(JSON.parse(attrs["req.headers"])).toEqual({
      authorization: "[Filtered]",
      cookie: "[Filtered]",
      accept: "*/*",
    });
    expect(JSON.parse(attrs["res.headers"])).toEqual({
      "set-cookie": "[Filtered]",
    });
    expect(JSON.stringify(row)).not.toContain("abc123");
    expect(JSON.stringify(row)).not.toContain("sid=1");
  });

  it("filters inside lists, and a key named __proto__ stays a key", () => {
    const value = JSON.parse(
      '{"calls":[{"url":"/x","password":"hunter2"},{"__proto__":{"token":"t"},"n":1}]}',
    );
    const row = finish({ attributes: [["req", { deep: value }]] });
    const json = Object.fromEntries(row.attributes)["req.deep"];
    expect(JSON.parse(json)).toEqual({
      calls: [
        { url: "/x", password: "[Filtered]" },
        { ["__proto__"]: { token: "[Filtered]" }, n: 1 },
      ],
    });
    expect(json).not.toContain("hunter2");
  });

  it("filters an OTLP kvlist body (Pairs) and a JSON object body", () => {
    const kvlist = new Pairs([
      ["user", "ada"],
      ["password", "hunter2"],
      [
        "nested",
        new Pairs([
          ["api_key", "k1"],
          ["ok", 1],
        ]),
      ],
    ]);
    const row = finish({ body: kvlist });
    expect(JSON.parse(row.body)).toEqual({
      user: "ada",
      password: "[Filtered]",
      nested: { api_key: "[Filtered]", ok: 1 },
    });
    const obj = finish({ body: { login: { password: "hunter2", user: "a" } } });
    expect(JSON.parse(obj.body)).toEqual({
      login: { password: "[Filtered]", user: "a" },
    });
    expect(row.body + obj.body).not.toContain("hunter2");
  });

  it("leaves bytes and big integers as jsonOf writes them, and cuts absurd nesting", () => {
    expect(
      filterSecrets({ b: new Uint8Array([1, 2]), n: BigInt(7), k: null }),
    ).toEqual({ b: new Uint8Array([1, 2]), n: BigInt(7), k: null });
    let deep: unknown = "x";
    for (let i = 0; i < 100_000; i++) deep = [deep];
    const row = finish({ attributes: [["d", { x: deep }]] });
    expect(Object.fromEntries(row.attributes)["d.x"]).toContain("[Truncated]");
  });
});

describe("body and size", () => {
  it("keeps a body that is not text as JSON", () => {
    expect(finish({ body: { a: 1 } }).body).toBe('{"a":1}');
    expect(finish({ body: 42 }).body).toBe("42");
    expect(finish({ body: null }).body).toBe("");
  });

  it("cuts a body past 64 KiB and says how long it was", () => {
    const row = finish({ body: "é".repeat(BODY_MAX) });
    expect(Buffer.byteLength(row.body)).toBeLessThanOrEqual(BODY_MAX);
    expect(row.body.endsWith("...")).toBe(true);
    expect(Object.fromEntries(row.attributes)["statoss.truncated"]).toBe(
      String(2 * BODY_MAX),
    );
    expect(finish({ body: "a".repeat(BODY_MAX) }).attributes).toEqual([]);
  });

  it("counts the body and the attribute keys and values, as stored, in UTF-8", () => {
    const row = finish({
      body: "héllo",
      attributes: [
        ["k", "vä"],
        ["password", "x"],
      ],
    });
    expect(row.bytes).toBe(6 + 1 + 3 + 8 + 10);
  });
});
