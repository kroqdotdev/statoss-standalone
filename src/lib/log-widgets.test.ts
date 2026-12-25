import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { user, type App } from "@/db/schema";
import { createApp } from "./apps";
import {
  GROUPED,
  type ChClient,
  type ChParams,
  type ChQueryOptions,
} from "./clickhouse";
import {
  addWidget,
  cleanWidget,
  createDashboard,
  widgetTitle,
  type WidgetInput,
} from "./dashboards";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";
import {
  EMPTY_QUERY,
  readWidgetQuery,
  runWidget,
  WidgetError,
} from "./widgets";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const T = Date.UTC(2026, 9, 8, 12);
let db: ReturnType<typeof testDb>["db"];
let web: App;

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  db.insert(user)
    .values({ id: "u2", name: "Other", email: "other@example.com" })
    .run();
  ensureOwnTeam(db, { id: "u2", name: "Other" });
  const made = createApp(db, "u1", { name: "Web" }, T);
  if ("error" in made) throw new Error(made.error);
  web = made.app;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function input(over: Partial<WidgetInput> = {}): WidgetInput {
  return {
    kind: "bar",
    title: "",
    width: "half",
    body: "",
    query: { measure: "logs", groupBy: "level", search: "service:api" },
    ...over,
  };
}

/** A stand-in ClickHouse that keeps what it was asked and answers `rows`. */
function fakeCh(rows: (sql: string) => unknown[] = () => []) {
  const asked: {
    sql: string;
    params: ChParams;
    options?: ChQueryOptions;
  }[] = [];
  const ch: ChClient = {
    async query<R>(
      sql: string,
      params: ChParams = {},
      options?: ChQueryOptions,
    ) {
      asked.push({ sql, params, options });
      return rows(sql) as R[];
    },
    async insert() {},
  };
  return { ch, asked };
}

describe("readWidgetQuery for log lines", () => {
  it("keeps a search and a log group, and drops what only events have", () => {
    expect(
      readWidgetQuery({
        measure: "logs",
        groupBy: "field",
        field: " http.status_code ",
        search: " level:error ",
        levels: ["error"],
        text: "boom",
      }),
    ).toEqual({
      ...EMPTY_QUERY,
      measure: "logs",
      groupBy: "field",
      field: "http.status_code",
      search: "level:error",
    });
    expect(
      readWidgetQuery({ measure: "logs", groupBy: "service", field: "x" }),
    ).toMatchObject({ groupBy: "service", field: null, search: "" });
    // Events carry Explore's search, checked as it is read.
    expect(readWidgetQuery({ search: " level:error -boom " }).search).toBe(
      "level:error -boom",
    );
    expect(() => readWidgetQuery({ search: "/(/" })).toThrow(
      "search: /(/ is not a regular expression.",
    );
  });

  it("refuses what log lines cannot be read by", () => {
    for (const [raw, message] of [
      [
        { measure: "logs", groupBy: "category" },
        "Log lines group by none, level, service, environment, field; field is an attribute's key.",
      ],
      [
        { measure: "logs", groupBy: "field" },
        "Grouping by an attribute needs its key in field.",
      ],
      [
        { measure: "logs", search: "/(/" },
        "search: /(/ is not a regular expression.",
      ],
      [{ measure: "logs", search: 7 }, "search is the Logs search, as text."],
      [{ groupBy: "service" }, "Only log lines group by service."],
    ] as const) {
      expect(() => readWidgetQuery(raw), String(message)).toThrow(WidgetError);
      expect(() => readWidgetQuery(raw)).toThrow(message);
    }
  });
});

describe("log widgets on dashboards", () => {
  it("takes log lines and log streams", () => {
    expect(cleanWidget(db, "u1", input())).toMatchObject({
      kind: "bar",
      query: { measure: "logs", groupBy: "level", search: "service:api" },
    });
    // A stream reads log lines whatever measure came with it.
    const stream = cleanWidget(
      db,
      "u1",
      input({
        kind: "stream",
        query: { measure: "events", groupBy: "release", search: "timeout" },
      }),
    );
    expect(stream).toMatchObject({
      kind: "stream",
      query: { measure: "logs", groupBy: "none", search: "timeout" },
    });
    expect(widgetTitle({ kind: "stream", title: "" }, EMPTY_QUERY)).toBe(
      "Log stream",
    );
    expect(
      widgetTitle(
        { kind: "bar", title: "" },
        { ...EMPTY_QUERY, measure: "logs", groupBy: "service" },
      ),
    ).toBe("Log lines by service");
  });
});

describe("runWidget over log lines", () => {
  const ctx = () => ({ apps: [web], env: null, from: T - 3_600_000, to: T });

  it("reads the volume table without a search, by level", async () => {
    const { ch, asked } = fakeCh((sql) =>
      sql.includes("GROUP BY g ORDER BY")
        ? [
            { g: "5", m: "3" },
            { g: "3", m: "7" },
          ]
        : sql.includes("AS sg")
          ? [
              { sg: "5", b: "0", m: "3" },
              { sg: "3", b: "1", m: "7" },
            ]
          : [{ m: "10" }],
    );
    const r = await runWidget(
      ch,
      db,
      ctx(),
      { ...EMPTY_QUERY, measure: "logs", groupBy: "level" },
      { series: 2, rows: true },
    );
    expect(asked.every((a) => a.sql.includes("FROM errors.logs_volume"))).toBe(
      true,
    );
    expect(asked[0].params).toMatchObject({ apps: [web.num], env: "" });
    expect(r.total).toBe(10);
    // The grouped statements may spill to disk; the total groups nothing.
    expect(
      asked.filter((a) => /GROUP BY (g|sg)/.test(a.sql)).map((a) => a.options),
    ).toEqual([GROUPED, GROUPED]);
    expect(r.rows.map((x) => [x.key, x.label, x.value])).toEqual([
      ["3", "Info", 7],
      ["5", "Error", 3],
    ]);
    // Highest severity first, as events' levels are.
    expect(r.series.map((s) => [s.label, s.points])).toEqual([
      ["Error", [3, 0]],
      ["Info", [0, 7]],
    ]);
  });

  it("reads the lines with a search, its terms bound as parameters", async () => {
    const { ch, asked } = fakeCh(() => [{ m: "2" }]);
    const r = await runWidget(
      ch,
      db,
      { ...ctx(), env: "production" },
      {
        ...EMPTY_QUERY,
        measure: "logs",
        groupBy: "field",
        field: "http.status_code",
        search: "timeout",
      },
      { rows: true },
    );
    expect(r.total).toBe(2);
    const rows = asked.find((a) => a.sql.includes("GROUP BY g"))!;
    expect(rows.sql).toContain("FROM errors.logs WHERE");
    expect(rows.sql).toContain("attributes[{wgk:String}] AS g");
    expect(rows.sql).toContain("lower(body) LIKE {wq0:String}");
    expect(rows.params).toMatchObject({
      wq0: "%timeout%",
      wgk: "http.status_code",
      env: "production",
      from: T - 3_600_000,
      to: T,
    });
  });

  it("reads a stream's newest lines with their ids", async () => {
    const { ch, asked } = fakeCh(() => [
      {
        app_num: web.num,
        tsn: "1791460800000000000",
        hid: "00000000000003eb",
        at: String(T),
        sev: 13,
        st: "",
        service: "api",
        environment: "production",
        body: "slow",
      },
    ]);
    const r = await runWidget(
      ch,
      db,
      ctx(),
      { ...EMPTY_QUERY, measure: "logs", search: "level:warn" },
      { lines: 50 },
    );
    expect(asked).toHaveLength(1);
    expect(asked[0].sql).toContain("ORDER BY ts DESC LIMIT {n:UInt32}");
    expect(asked[0].params.n).toBe(20);
    expect(r.lines).toEqual([
      {
        id: "1791460800000000000-00000000000003eb",
        appNum: web.num,
        at: T,
        severity: 13,
        level: "warning",
        like: "warning",
        service: "api",
        environment: "production",
        body: "slow",
      },
    ]);
  });

  it("adds a log widget to a dashboard", () => {
    const d = createDashboard(db, "u1", "u1", "Logs", T);
    if ("error" in d) throw new Error(d.error);
    const made = addWidget(db, "u1", d.dashboard.id, input(), T);
    expect("widget" in made && made.widget.kind).toBe("bar");
  });
});
