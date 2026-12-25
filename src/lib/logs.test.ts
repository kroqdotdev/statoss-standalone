import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app, issue, issueHash, schemaItem } from "@/db/schema";
import { ApiError } from "./api";
import {
  setClickHouseForTests,
  type ChClient,
  type ChParams,
  type ChQueryOptions,
} from "./clickhouse";
import {
  FACET_SAMPLE,
  LOGS_BAD_REGEX,
  LOGS_TOO_BROAD,
  LOGS_UNAVAILABLE,
  TAIL_SETTLE_MS,
  getLog,
  issueLogs,
  logContext,
  logFacets,
  logId,
  logPatterns,
  logVolume,
  logWindow,
  nanoIso,
  parseLogId,
  readLogSearch,
  searchLogs,
  tailLogs,
  traceIssues,
  volumeStep,
} from "./logs";
import { testDb } from "./test-db";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T = Date.UTC(2026, 9, 8, 12);
const MAX_ID = "18446744073709551615";
const NS = BigInt(1_000_000);

interface Asked {
  sql: string;
  params: ChParams;
  options?: ChQueryOptions;
}

let asked: Asked[];
let answers: Array<unknown[] | Error>;

const fake: ChClient = {
  async query<R>(sql: string, params: ChParams = {}, options?: ChQueryOptions) {
    asked.push({ sql, params, options });
    const next = answers.shift() ?? [];
    if (next instanceof Error) throw next;
    return next as R[];
  },
  async insert() {
    throw new Error("logs.ts never writes");
  },
};

let handle: ReturnType<typeof testDb>;
const web = { id: "aw", num: 7, slug: "web" };
const api = { id: "aa", num: 8, slug: "api" };

/** A line as ClickHouse answers it, `n` nanoseconds after T. */
function raw(n: number, over: Record<string, unknown> = {}) {
  return {
    app_num: 7,
    lid: String(n),
    tsn: (BigInt(T) * NS + BigInt(n)).toString(),
    sev: 9,
    stext: "",
    body: `line ${n}`,
    service: "api",
    environment: "production",
    release: "",
    source: "otlp",
    trace_id: "",
    span_id: "",
    attributes: {},
    ph: "42",
    ...over,
  };
}

const token = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const untoken = (value: string) =>
  JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;

async function refusal(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error("expected a refusal");
}

beforeEach(() => {
  asked = [];
  answers = [];
  setClickHouseForTests(fake);
  handle = testDb();
});

afterEach(() => {
  setClickHouseForTests(undefined);
  vi.restoreAllMocks();
});

describe("line ids and times", () => {
  it("writes and reads a line's id, and its time to the nanosecond", () => {
    expect(logId("1791460800123456789", "255")).toBe(
      "1791460800123456789-00000000000000ff",
    );
    expect(logId("1", MAX_ID)).toBe("1-ffffffffffffffff");
    expect(parseLogId("1791460800123456789-00000000000000FF")).toEqual({
      tsn: "1791460800123456789",
      id: "255",
    });
    expect(parseLogId("1-ffffffffffffffff")?.id).toBe(MAX_ID);
    for (const bad of [
      "",
      "nonsense",
      "1791460800123456789",
      "1-fff",
      "99999999999999999999-0000000000000001",
      "9223372036854775808-0000000000000001",
    ])
      expect(parseLogId(bad), bad).toBeNull();
    expect(nanoIso("1791460800123456789")).toBe(
      "2026-10-08T12:00:00.123456789Z",
    );
    expect(nanoIso("5")).toBe("1970-01-01T00:00:00.000000005Z");
  });
});

describe("guards", () => {
  it("bounds the time to 31 days, from before to", () => {
    expect(logWindow({ range: "1h" }, T)).toEqual({ from: T - HOUR, to: T });
    expect(logWindow({}, T)).toEqual({ from: T - DAY, to: T });
    expect(logWindow({ to: T - HOUR }, T)).toEqual({
      from: T - HOUR - DAY,
      to: T - HOUR,
    });
    expect(logWindow({ from: T - 31 * DAY, to: T }, T).from).toBe(T - 31 * DAY);
    for (const w of [
      { from: T - 31 * DAY - 1, to: T },
      { from: T, to: T },
      { from: T + 1, to: T },
      { from: 1.5, to: T },
      { range: "90d" as never },
    ]) {
      let status = 0;
      try {
        logWindow(w, T);
      } catch (err) {
        status = (err as ApiError).status;
      }
      expect(status, JSON.stringify(w)).toBe(400);
    }
  });

  it("refuses more than 50 apps, a limit out of range and a cursor it did not give", async () => {
    const apps = Array.from({ length: 51 }, (_, i) => ({
      id: `a${i}`,
      num: i + 1,
      slug: `a${i}`,
    }));
    expect(
      (await refusal(searchLogs(handle.db, { apps, now: T }))).message,
    ).toBe("Search at most 50 apps at once.");
    // The same app twice counts once.
    answers = [[]];
    await searchLogs(handle.db, { apps: [web, web], range: "1h", now: T });
    expect(asked[0].params.apps).toEqual([7]);
    for (const limit of [0, 101, 1.5])
      expect(
        (await refusal(searchLogs(handle.db, { apps: [web], limit, now: T })))
          .status,
      ).toBe(400);
    for (const cursor of [
      "not base64 json",
      token({ t: "x", i: "1" }),
      token({ t: "1", i: "-1" }),
      token({ t: "9223372036854775808", i: "1" }),
      token({ t: "1", i: "18446744073709551616" }),
      "x".repeat(201),
    ])
      expect(
        (await refusal(searchLogs(handle.db, { apps: [web], cursor, now: T })))
          .message,
      ).toBe("That cursor does not read: pass the one a list gave, as it was.");
    expect(
      (
        await refusal(
          searchLogs(handle.db, {
            apps: [web],
            environment: "e".repeat(65),
            now: T,
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await refusal(Promise.resolve().then(() => readLogSearch("/(/"))))
        .status,
    ).toBe(400);
  });

  it("reads nothing for no apps", async () => {
    expect(await searchLogs(handle.db, { apps: [], now: T })).toEqual({
      logs: [],
      cursor: null,
    });
    expect((await logFacets({ apps: [], now: T })).lines).toBe(0);
    expect(await logPatterns({ apps: [], now: T })).toEqual({ patterns: [] });
    const volume = await logVolume({ apps: [], range: "1h", now: T });
    expect([volume.total, volume.buckets.length]).toEqual([0, 60]);
    expect(asked).toEqual([]);
  });

  it("says logs are not available when ClickHouse is missing or fails, and too broad when it stops a query", async () => {
    setClickHouseForTests(null);
    const missing = await refusal(
      searchLogs(handle.db, { apps: [web], now: T }),
    );
    expect([missing.status, missing.code, missing.message]).toEqual([
      503,
      "unavailable",
      LOGS_UNAVAILABLE,
    ]);
    setClickHouseForTests(fake);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    answers = [
      new Error("ClickHouse answered 500: Code: 210. Connection refused"),
    ];
    const failed = await refusal(logFacets({ apps: [web], now: T }));
    expect([failed.status, failed.message]).toEqual([503, LOGS_UNAVAILABLE]);
    expect(quiet).toHaveBeenCalled();
    // A regular expression RE2 does not compile: a 400 that says so.
    answers = [
      new Error(
        "ClickHouse answered 400: Code: 427. DB::Exception: cannot compile re2",
      ),
    ];
    const regex = await refusal(
      searchLogs(handle.db, { apps: [web], range: "1h", now: T }),
    );
    expect([regex.status, regex.code, regex.message]).toEqual([
      400,
      "bad_request",
      LOGS_BAD_REGEX,
    ]);
    for (const code of [158, 159, 160, 241, 396]) {
      answers = [
        new Error(`ClickHouse answered 408: Code: ${code}. DB::Exception: x`),
      ];
      const broad = await refusal(logPatterns({ apps: [web], now: T }));
      expect([broad.status, broad.code, broad.message]).toEqual([
        422,
        "too_broad",
        LOGS_TOO_BROAD,
      ]);
    }
  });

  it("leaves every query's time and memory limits to the client", async () => {
    answers = [[{ now: String(T) }], []];
    await tailLogs(handle.db, { apps: [web] });
    await getLog(handle.db, web, logId("1", "1"));
    await logVolume({ apps: [web], now: T });
    expect(asked.length).toBe(4);
    // The client sends READ_SETTINGS with every read (clickhouse.test.ts);
    // none of these raises or repeats them.
    for (const a of asked) {
      expect(a.sql).not.toMatch(/\bSETTINGS\b/);
      expect(a.options).toBeUndefined();
    }
  });
});

describe("searchLogs", () => {
  it("reads the newest hour first, then a day, a week and the rest, until a page is full", async () => {
    answers = [[raw(9)], [raw(8), raw(7)]];
    const page = await searchLogs(handle.db, {
      apps: [web, api],
      environment: "production",
      query: readLogSearch("timeout"),
      from: T - 14 * DAY,
      to: T + HOUR,
      limit: 2,
    });
    expect(asked).toHaveLength(2);
    expect(asked[0].sql).toContain("FROM errors.logs");
    expect(asked[0].sql).toContain("app_num IN {apps:Array(UInt32)}");
    expect(asked[0].sql).toContain("(lower(body) LIKE {lq0:String})");
    expect(asked[0].sql).toContain(
      "ts >= fromUnixTimestamp64Milli({from:Int64})",
    );
    expect(asked[0].sql).toContain("ORDER BY ts DESC, id DESC");
    expect(asked[0].sql).not.toContain("cid");
    expect(asked[0].params).toEqual({
      lq0: "%timeout%",
      apps: [7, 8],
      env: "production",
      from: T,
      to: T + HOUR,
      lim: 3,
    });
    expect(asked[1].params).toMatchObject({
      from: T + HOUR - DAY,
      to: T,
      lim: 2,
    });
    expect(page.logs.map((l) => l.body)).toEqual(["line 9", "line 8"]);
    expect(untoken(page.cursor!)).toEqual({ t: raw(8).tsn, i: "8" });

    // The next page goes on below the line the cursor names.
    asked = [];
    answers = [[raw(7)]];
    const next = await searchLogs(handle.db, {
      apps: [web, api],
      from: T - 14 * DAY,
      to: T + HOUR,
      limit: 2,
      cursor: page.cursor,
    });
    expect(asked[0].sql).toContain(
      "AND (ts < fromUnixTimestamp64Nano({cts:Int64}) OR id < {cid:UInt64})",
    );
    expect(asked[0].params).toMatchObject({
      cts: raw(8).tsn,
      cid: "8",
      from: T + 1 - HOUR,
      to: T + 1,
    });
    // Four windows read, the last down to from; no more pages.
    expect(asked.map((a) => a.params.from)).toEqual([
      T + 1 - HOUR,
      T + 1 - DAY,
      T + 1 - 7 * DAY,
      T - 14 * DAY,
    ]);
    expect(next.logs.map((l) => l.body)).toEqual(["line 7"]);
    expect(next.cursor).toBeNull();
  });

  it("reads a short range in one query, and a cursor below the range in none", async () => {
    answers = [[]];
    await searchLogs(handle.db, { apps: [web], range: "1h", now: T });
    expect(asked.map((a) => [a.params.from, a.params.to])).toEqual([
      [T - HOUR, T],
    ]);
    asked = [];
    await searchLogs(handle.db, {
      apps: [web],
      range: "1h",
      now: T,
      cursor: token({ t: (BigInt(T - 2 * HOUR) * NS).toString(), i: "1" }),
    });
    expect(asked).toEqual([]);
  });

  it("answers each line as the resource, its level labelled through its app's schema", async () => {
    // An app id of its own: schema lookups are kept per app id.
    const shop = { id: "as", num: 9, slug: "shop" };
    handle.db
      .insert(app)
      .values({ ...shop, teamId: "u1", name: "Shop", createdAt: T })
      .run();
    handle.db
      .insert(schemaItem)
      .values({
        id: "s1",
        appId: shop.id,
        kind: "level",
        key: "payment-failed",
        label: "Payment failed",
        severity: 18,
        kept: true,
        createdAt: T,
        updatedAt: T,
      })
      .run();
    answers = [
      [
        raw(6, {
          app_num: 9,
          sev: 18,
          stext: "payment-failed",
          attributes: { "http.status_code": "500" },
          trace_id: "abc",
          span_id: "def",
          release: "web@1",
          ph: "18446744073709551615",
        }),
        raw(5, { app_num: 9, sev: 13 }),
        raw(4, { app_num: 9, sev: 13, stext: "WARN" }),
        raw(3, { sev: 3, app_num: 8 }),
        raw(2, { app_num: 9, sev: 21, stext: "error" }),
        // An app not asked for is never answered.
        raw(1, { app_num: 99 }),
      ],
    ];
    const { logs } = await searchLogs(handle.db, {
      apps: [shop, api],
      range: "1h",
      now: T,
    });
    expect(logs[0]).toEqual({
      id: `${raw(6).tsn}-0000000000000006`,
      appId: "as",
      appSlug: "shop",
      time: "2026-10-08T12:00:00.000000006Z",
      severity: 18,
      level: "payment-failed",
      levelLabel: "Payment failed",
      body: "line 6",
      service: "api",
      environment: "production",
      release: "web@1",
      source: "otlp",
      traceId: "abc",
      spanId: "def",
      attributes: { "http.status_code": "500" },
      pattern: "18446744073709551615",
    });
    expect(
      logs.slice(1).map((l) => [l.appSlug, l.level, l.levelLabel]),
    ).toEqual([
      ["shop", "warning", "Warning"],
      ["shop", "WARN", "Warning"],
      ["api", "trace", "Trace"],
      ["shop", "error", "Error"],
    ]);
  });
});

describe("tailLogs", () => {
  it("starts from ClickHouse's clock with the newest lines, oldest first", async () => {
    const now = 1_000_000_000;
    answers = [
      [{ now: String(now) }],
      [
        { ...raw(9), om: String(now - 5_000) },
        { ...raw(3), om: String(now - 9_000) },
      ],
    ];
    const first = await tailLogs(handle.db, {
      apps: [web],
      query: readLogSearch("level:error"),
    });
    expect(asked[0].sql).toContain("now64(3)");
    expect(asked[1].sql).toContain("ORDER BY observed DESC, id DESC");
    expect(asked[1].params).toMatchObject({
      upto: now - TAIL_SETTLE_MS,
      since: now - TAIL_SETTLE_MS - HOUR,
      lim: 50,
      lq0: 17,
      lq1: 20,
    });
    expect(first.logs.map((l) => l.body)).toEqual(["line 3", "line 9"]);
    expect(untoken(first.after)).toEqual({ o: now - 5_000, i: "9" });

    // With no lines yet, it starts at the settled edge of the clock.
    asked = [];
    answers = [[{ now: String(now) }], []];
    const empty = await tailLogs(handle.db, { apps: [web] });
    expect(empty.logs).toEqual([]);
    expect(untoken(empty.after)).toEqual({
      o: now - TAIL_SETTLE_MS,
      i: MAX_ID,
    });
  });

  it("goes on after the token in write order, at most 500, and keeps the token when nothing is new", async () => {
    const after = token({ o: 5_000, i: "7" });
    answers = [
      [
        { ...raw(8), om: "5000" },
        { ...raw(2), om: "5004" },
      ],
    ];
    const next = await tailLogs(handle.db, { apps: [web], after });
    expect(asked[0].sql).toContain(
      "AND (observed > fromUnixTimestamp64Milli({o:Int64}) OR id > {oid:UInt64})",
    );
    expect(asked[0].sql).toContain(
      "observed <= now64(3) - toIntervalMillisecond({settle:UInt32})",
    );
    expect(asked[0].sql).toContain("ORDER BY observed ASC, id ASC");
    expect(asked[0].params).toMatchObject({
      o: 5_000,
      oid: "7",
      settle: TAIL_SETTLE_MS,
      lim: 500,
    });
    expect(next.logs.map((l) => l.body)).toEqual(["line 8", "line 2"]);
    expect(untoken(next.after)).toEqual({ o: 5004, i: "2" });
    answers = [[]];
    expect(await tailLogs(handle.db, { apps: [web], after })).toEqual({
      logs: [],
      after,
    });
    for (const bad of [
      token({ o: -1, i: "1" }),
      token({ o: 1.5, i: "1" }),
      token({ o: 1, i: "x" }),
      "garbage",
    ])
      expect(
        (await refusal(tailLogs(handle.db, { apps: [web], after: bad })))
          .message,
      ).toBe(
        "That tail token does not read: pass the one a tail gave, as it was.",
      );
    expect(
      (await refusal(tailLogs(handle.db, { apps: [web], after, limit: 501 })))
        .status,
    ).toBe(400);
  });
});

describe("logVolume", () => {
  it("sizes buckets to the range: 60 to 120 of them, whole minutes from an hour", () => {
    const cases: Array<[number, number]> = [
      [MIN, 1],
      [5 * MIN, 3],
      [15 * MIN, 10],
      [HOUR, 60],
      [90 * MIN, 60],
      [4 * HOUR, 120],
      [DAY, 900],
      [7 * DAY, 7200],
      [14 * DAY, 10800],
      [30 * DAY, 21600],
      [31 * DAY, 43200],
    ];
    for (const [span, step] of cases) {
      expect(volumeStep(span), `${span}`).toBe(step);
      const buckets = Math.ceil(span / (step * 1000));
      if (span >= HOUR) {
        expect(buckets).toBeGreaterThanOrEqual(60);
        expect(buckets).toBeLessThanOrEqual(120);
      }
    }
  });

  it("reads the per-minute sums without a search, every bucket there", async () => {
    const stepMs = 900_000;
    const lo = Math.floor((T - DAY + 1) / stepMs) * stepMs;
    answers = [
      [
        { b: String(lo / stepMs + 2), r: 5, n: "4" },
        { b: String(lo / stepMs + 2), r: 3, n: "1" },
        { b: String(lo / stepMs + 95), r: 6, n: "2" },
        // Past the buckets: dropped.
        { b: String(lo / stepMs + 500), r: 6, n: "9" },
      ],
    ];
    const v = await logVolume({
      apps: [web],
      environment: "staging",
      from: T - DAY + 1,
      to: T,
    });
    expect(asked[0].sql).toContain("FROM errors.logs_volume");
    expect(asked[0].params).toEqual({
      apps: [7],
      env: "staging",
      from: lo,
      to: T,
      step: stepMs,
    });
    expect(v).toMatchObject({
      interval: 900,
      source: "volume",
      total: 7,
      levels: { error: 4, info: 1, fatal: 2 },
      from: new Date(lo).toISOString(),
      to: new Date(T).toISOString(),
    });
    expect(v.buckets).toHaveLength(96);
    expect(v.buckets[2]).toEqual({
      time: new Date(lo + 2 * stepMs).toISOString(),
      total: 5,
      levels: { fatal: 0, error: 4, warning: 0, info: 1, debug: 0, trace: 0 },
    });
    expect(v.buckets[0].total).toBe(0);
  });

  it("reads the lines with a search, or for buckets under a minute", async () => {
    answers = [[], []];
    const searched = await logVolume({
      apps: [web],
      query: readLogSearch("timeout"),
      range: "24h",
      now: T,
    });
    const short = await logVolume({ apps: [web], range: "15m", now: T });
    expect(asked[0].sql).toContain("FROM errors.logs\n");
    expect(asked[0].sql).toContain("(lower(body) LIKE {lq0:String})");
    expect(searched.source).toBe("lines");
    expect([short.source, short.interval, short.buckets.length]).toEqual([
      "lines",
      10,
      90,
    ]);
    expect(asked[1].sql).not.toContain("logs_volume");
  });
});

describe("logFacets", () => {
  const top = (...pairs: Array<[string, number]>) =>
    pairs.map(([item, count]) => ({ item, count: String(count), error: "0" }));
  const columns = (lines: number, over: Record<string, unknown> = {}) => ({
    lines: String(lines),
    l1: "0",
    l2: "0",
    l3: "1",
    l4: "0",
    l5: "0",
    l6: String(lines - 1),
    // App 7 is `web`; 99 is an app the query did not name, and is left out.
    apps: top(["7", lines - 1], ["99", 1]),
    services: top(["", lines]),
    environments: top(["production", lines]),
    ...over,
  });

  it("streams the newest lines once each: levels, services and environments, the commonest keys, then their values", async () => {
    answers = [
      // Fewer than FACET_SAMPLE lines in the range: all of it.
      [],
      [columns(5)],
      [{ top: top(["http.status_code", 4], ["blob", 1]) }],
      [
        { k: "http.status_code", n: "4", top: top(["200", 1], ["500", 3]) },
        { k: "blob", n: "1", top: top(["\u0000", 1]) },
      ],
    ];
    const f = await logFacets({ apps: [web], range: "1h", now: T });
    expect(asked.map((a) => a.params.from)).toEqual([
      T - HOUR,
      T - HOUR,
      T - HOUR,
      T - HOUR,
    ]);
    expect(asked[0].sql).toContain("FROM errors.logs_volume");
    expect(asked[0].params).toMatchObject({ apps: [7], sample: FACET_SAMPLE });
    expect(asked[1].sql).toContain(
      "approx_top_k(20, 60)(toString(service)) AS services",
    );
    // Every app a query may name fits the state, so its counts are exact.
    expect(asked[1].sql).toContain(
      "approx_top_k(50, 150)(toString(app_num)) AS apps",
    );
    expect(asked[2].sql).toMatch(/ARRAY JOIN mapKeys\(attributes\) AS k$/);
    expect(asked[3].sql).toContain(
      "ARRAY JOIN mapKeys(attributes) AS k, mapValues(attributes) AS v",
    );
    expect(asked[3].params).toMatchObject({
      keys: ["http.status_code", "blob"],
      vmax: 100,
      most: 20,
    });
    // Nothing sorts or holds the lines themselves.
    for (const a of asked) {
      expect(a.sql).not.toContain("ORDER BY ts");
      expect(a.sql).not.toContain("{sample:UInt32}");
    }
    expect(f).toEqual({
      lines: 5,
      sampled: false,
      levels: [
        { level: "fatal", label: "Fatal", count: 4 },
        { level: "info", label: "Info", count: 1 },
      ],
      apps: [{ appId: "aw", appSlug: "web", count: 4 }],
      services: [{ value: "", count: 5 }],
      environments: [{ value: "production", count: 5 }],
      attributes: [
        {
          key: "http.status_code",
          count: 4,
          values: [
            { value: "500", count: 3 },
            { value: "200", count: 1 },
          ],
        },
        { key: "blob", count: 1, values: [] },
      ],
    });
  });

  it("counts over the newest minutes holding FACET_SAMPLE lines without a search, and says it sampled", async () => {
    answers = [
      [{ start: String(T - 10 * MIN), acc: "100500", total: "250000" }],
      [columns(100_500)],
      [{ top: [] }],
    ];
    const f = await logFacets({ apps: [web], range: "1h", now: T });
    expect(asked.slice(1).map((a) => a.params.from)).toEqual([
      T - 10 * MIN,
      T - 10 * MIN,
    ]);
    expect(asked).toHaveLength(3);
    expect([f.lines, f.sampled, f.attributes]).toEqual([100_500, true, []]);
    // The newest minutes hold every line of the range: not sampled.
    asked = [];
    answers = [
      [{ start: String(T - 10 * MIN), acc: "100500", total: "100500" }],
      [columns(100_500)],
      [{ top: [] }],
    ];
    expect(
      (await logFacets({ apps: [web], range: "1h", now: T })).sampled,
    ).toBe(false);
  });

  it("reads the whole range with a search that fewer than FACET_SAMPLE lines match, and nothing more for no lines", async () => {
    // The 100,000th newest match does not exist, nor a 100,001st.
    answers = [[], [columns(0, { l3: "0", l6: "0" })], [{ top: [] }]];
    const f = await logFacets({
      apps: [web],
      range: "24h",
      now: T,
      query: readLogSearch("timeout"),
    });
    expect(asked).toHaveLength(3);
    expect(asked[0].sql).not.toContain("logs_volume");
    expect(asked[0].sql).toContain("ORDER BY ts DESC");
    expect(asked[0].sql).toContain("OFFSET {skip:UInt64}");
    expect(asked[0].params).toMatchObject({
      from: T - DAY,
      lq0: "%timeout%",
      skip: FACET_SAMPLE - 1,
    });
    // The facets read the range and the search, from its start.
    expect(asked[1].params).toMatchObject({ from: T - DAY, lq0: "%timeout%" });
    expect(f).toEqual({
      lines: 0,
      sampled: false,
      levels: [],
      apps: [],
      services: [],
      environments: [],
      attributes: [],
    });
  });
});

describe("logFacets with a search", () => {
  const columns = {
    lines: "100001",
    l1: "0",
    l2: "0",
    l3: "0",
    l4: "100001",
    l5: "0",
    l6: "0",
    services: [],
    environments: [],
  };

  it("reads the attributes of the newest FACET_SAMPLE matching lines only, and says it sampled", async () => {
    answers = [
      // The FACET_SAMPLE-th newest match and the one before it.
      [{ start: String(T - 20 * MIN) }, { start: String(T - 21 * MIN) }],
      [columns],
      [{ top: [] }],
    ];
    const f = await logFacets({
      apps: [web],
      range: "24h",
      now: T,
      query: readLogSearch("timeout"),
    });
    expect(asked).toHaveLength(3);
    // The window is found from the lines' times alone, then every facet
    // query starts there instead of at the range's start.
    expect(asked[0].sql).not.toContain("attributes");
    expect(asked[0].sql).toContain("LIMIT 2 OFFSET {skip:UInt64}");
    expect(asked.slice(1).map((a) => a.params.from)).toEqual([
      T - 20 * MIN,
      T - 20 * MIN,
    ]);
    for (const a of asked.slice(1))
      expect(a.params).toMatchObject({ to: T, lq0: "%timeout%" });
    expect([f.lines, f.sampled]).toEqual([100_001, true]);
  });

  it("is not sampled when exactly FACET_SAMPLE lines match", async () => {
    answers = [
      [{ start: String(T - 20 * MIN) }],
      [{ ...columns, lines: "100000" }],
      [{ top: [] }],
    ];
    const f = await logFacets({
      apps: [web],
      range: "24h",
      now: T,
      query: readLogSearch("timeout"),
    });
    expect(asked.slice(1).map((a) => a.params.from)).toEqual([
      T - DAY,
      T - DAY,
    ]);
    expect(f.sampled).toBe(false);
  });

  it("never starts before the range", async () => {
    answers = [
      [{ start: String(T - 3 * DAY) }, { start: String(T - 4 * DAY) }],
      [columns],
      [{ top: [] }],
    ];
    await logFacets({
      apps: [web],
      range: "24h",
      now: T,
      query: readLogSearch("timeout"),
    });
    expect(asked.slice(1).map((a) => a.params.from)).toEqual([
      T - DAY,
      T - DAY,
    ]);
  });
});

describe("logPatterns", () => {
  it("counts patterns, then reads each one's newest line by its place in the key", async () => {
    const count = (ph: string, n: number, app: number, id: string) => ({
      ph,
      n: String(n),
      first_ms: String(T - HOUR),
      last_ns: raw(Number(id)).tsn,
      last_app: app,
      last_id: id,
      l1: "0",
      l2: "0",
      l3: String(n - 1),
      l4: "0",
      l5: "1",
      l6: "0",
    });
    answers = [
      [count("11", 5, 7, "4"), count("12", 2, 8, "9")],
      [
        {
          app_num: 8,
          lid: "9",
          tsn: raw(9).tsn,
          body: "user 9 in",
          pattern: "user <*> in",
        },
        {
          app_num: 7,
          lid: "4",
          tsn: raw(4).tsn,
          body: "tick 4",
          pattern: "tick <*>",
        },
      ],
    ];
    const { patterns } = await logPatterns({
      apps: [web, api],
      range: "24h",
      now: T,
    });
    expect(asked[0].sql).toContain("GROUP BY pattern_hash");
    expect(asked[0].sql).toContain("ORDER BY n DESC, ph");
    expect(asked[0].params.lim).toBe(50);
    expect(asked[1].sql).toContain(
      "(app_num = {a0:UInt32} AND ts = fromUnixTimestamp64Nano({t0:Int64}) AND id = {i0:UInt64})\n        OR (app_num = {a1:UInt32}",
    );
    expect(asked[1].params).toEqual({
      a0: 7,
      t0: raw(4).tsn,
      i0: "4",
      a1: 8,
      t1: raw(9).tsn,
      i1: "9",
      lim: 2,
    });
    expect(patterns).toEqual([
      {
        hash: "11",
        text: "tick <*>",
        sample: "tick 4",
        sampleId: logId(raw(4).tsn, "4"),
        sampleAppId: "aw",
        count: 5,
        firstSeen: new Date(T - HOUR).toISOString(),
        lastSeen: "2026-10-08T12:00:00.000000004Z",
        levels: { fatal: 0, error: 1, warning: 0, info: 4, debug: 0, trace: 0 },
      },
      expect.objectContaining({
        hash: "12",
        sample: "user 9 in",
        sampleAppId: "aa",
      }),
    ]);
    asked = [];
    answers = [[]];
    expect(await logPatterns({ apps: [web], now: T, limit: 1 })).toEqual({
      patterns: [],
    });
    expect(asked).toHaveLength(1);
    expect(
      (await refusal(logPatterns({ apps: [web], now: T, limit: 51 }))).status,
    ).toBe(400);
  });
});

describe("getLog and logContext", () => {
  it("reads one line by its place in the key, and none for an id that does not read", async () => {
    expect(await getLog(handle.db, web, "nonsense")).toBeNull();
    expect(asked).toEqual([]);
    answers = [[raw(5)]];
    const one = await getLog(handle.db, web, logId(raw(5).tsn, "5"));
    expect(asked[0].sql).toContain(
      "ts = fromUnixTimestamp64Nano({tsn:Int64})\n       AND id = {id:UInt64}",
    );
    expect(asked[0].params).toEqual({ app: 7, tsn: raw(5).tsn, id: "5" });
    expect(one?.body).toBe("line 5");
    answers = [[]];
    expect(await getLog(handle.db, web, logId(raw(5).tsn, "5"))).toBeNull();
  });

  it("reads 25 lines either side from the app and service, oldest first", async () => {
    answers = [
      [raw(4), raw(3)],
      [raw(6), raw(7)],
    ];
    const around = await logContext(handle.db, web, {
      id: logId(raw(5).tsn, "5"),
      service: "api",
    });
    expect(asked[0].sql).toContain("service = {svc:String}");
    expect(asked[0].sql).toContain("ORDER BY ts DESC, id DESC");
    expect(asked[1].sql).toContain("ORDER BY ts ASC, id ASC");
    expect(asked[0].params).toEqual({
      app: 7,
      svc: "api",
      tsn: raw(5).tsn,
      id: "5",
      span: DAY,
      lim: 25,
    });
    expect(around.before.map((l) => l.body)).toEqual(["line 3", "line 4"]);
    expect(around.after.map((l) => l.body)).toEqual(["line 6", "line 7"]);
  });
});

describe("logs and issues", () => {
  beforeEach(() => {
    for (const a of [web, api])
      handle.db
        .insert(app)
        .values({ ...a, teamId: "u1", name: a.slug, createdAt: T })
        .run();
    handle.db
      .insert(issue)
      .values({
        id: "i1",
        appId: web.id,
        num: 1,
        title: "Error",
        firstSeen: T,
        lastSeen: T,
        createdAt: T,
      })
      .run();
    for (const hash of ["10", "11"])
      handle.db
        .insert(issueHash)
        .values({ appId: web.id, groupHash: hash, issueId: "i1" })
        .run();
  });

  it("finds the issues of a line's trace among the apps, once each", async () => {
    expect(await traceIssues(handle.db, [web], "not hex", T)).toEqual([]);
    expect(await traceIssues(handle.db, [web], "", T)).toEqual([]);
    expect(asked).toEqual([]);
    answers = [
      [
        { app_num: 7, hash: "11", last: String(T) },
        { app_num: 8, hash: "11", last: String(T) },
        { app_num: 7, hash: "10", last: String(T - 1) },
        { app_num: 7, hash: "12", last: String(T - 2) },
      ],
    ];
    const found = await traceIssues(handle.db, [web, api], "ABC123", T);
    expect(asked[0].sql).toContain("FROM errors.events");
    expect(asked[0].params).toEqual({
      apps: [7, 8],
      trace: "abc123",
      from: T - DAY,
      to: T + DAY,
    });
    expect(found.map((f) => [f.issue.id, f.app.slug])).toEqual([["i1", "web"]]);
  });

  it("shows an issue's trace, else its app's lines in the five minutes before its event", async () => {
    const event = (trace: string) => ({
      eid: "00000000-0000-4000-8000-000000000001",
      at: String(T),
      trace_id: trace,
      environment: "production",
    });
    answers = [[event("abc")], [raw(2), raw(1)]];
    const traced = await issueLogs(handle.db, web, ["10"], {
      apps: [web, api],
    });
    expect(asked[0].sql).toContain("group_hash IN {hashes:Array(UInt64)}");
    expect(asked[0].sql).not.toContain("event_id = toUUID");
    expect(asked[1].params).toMatchObject({
      apps: [7, 8],
      trace: "abc",
      from: T - DAY,
      to: T + DAY,
      lim: 100,
    });
    expect(traced).toEqual({
      event: {
        id: "00000000000040008000000000000001",
        time: new Date(T).toISOString(),
        traceId: "abc",
        environment: "production",
      },
      by: "trace",
      logs: [
        expect.objectContaining({ body: "line 1" }),
        expect.objectContaining({ body: "line 2" }),
      ],
    });

    // A trace with no lines, then the lines before it.
    asked = [];
    answers = [[event("abc")], [], [raw(3)]];
    const before = await issueLogs(handle.db, web, ["10"], {
      eventId: "00000000000040008000000000000001",
    });
    expect(asked[0].sql).toContain("event_id = toUUID({eid:String})");
    expect(asked[0].params.eid).toBe("00000000-0000-4000-8000-000000000001");
    expect(asked[2].params).toMatchObject({
      app: 7,
      env: "production",
      from: T - 5 * MIN,
      to: T + 1,
    });
    expect(before.by).toBe("before");
    expect(before.logs.map((l) => l.body)).toEqual(["line 3"]);

    asked = [];
    expect(
      await issueLogs(handle.db, web, ["10"], { eventId: "not an id" }),
    ).toEqual({ event: null, by: null, logs: [] });
    answers = [[]];
    expect((await issueLogs(handle.db, web, ["10"])).event).toBeNull();
    expect(asked).toHaveLength(1);
  });
});

describe("the search", () => {
  it("reads the search box or says what does not read", () => {
    expect(readLogSearch("a b").clauses).toHaveLength(2);
    let message = "";
    try {
      readLogSearch("level:>=loud");
    } catch (err) {
      message = (err as ApiError).message;
    }
    expect(message).toBe(
      "level:>= takes trace, debug, info, warn, error or fatal.",
    );
  });
});
