import { beforeEach, describe, expect, it } from "vitest";
import { issue, issueHash, type App } from "@/db/schema";
import { createApp } from "./apps";
import {
  GROUPED,
  type ChClient,
  type ChParams,
  type ChQueryOptions,
} from "./clickhouse";
import {
  cachedAppEvents,
  readEvents,
  SECTION_ISSUES,
  type AppEvents,
} from "./app-dashboard-events";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";
import { widgetCache } from "./ttl-cache";
import {
  EMPTY_QUERY,
  runAppLevels,
  runCategoryIssues,
  runWidget,
} from "./widgets";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const T = Date.UTC(2026, 9, 8, 12);
const HOUR = 3_600_000;
let db: ReturnType<typeof testDb>["db"];
let web: App;
let shop: App;

interface Asked {
  sql: string;
  params: ChParams;
  options?: ChQueryOptions;
}

function fake(answer: (a: Asked) => unknown[]) {
  const asked: Asked[] = [];
  const ch: ChClient = {
    async query<R>(sql: string, params?: ChParams, options?: ChQueryOptions) {
      const a = { sql, params: params ?? {}, options };
      asked.push(a);
      return answer(a) as R[];
    },
    async insert() {},
  };
  return { ch, asked };
}

/** An issue of an app with the hashes it holds. */
function makeIssue(
  app: App,
  num: number,
  title: string,
  hashes: string[],
  level = "error",
) {
  const id = `${app.slug}-i${num}`;
  db.insert(issue)
    .values({
      id,
      appId: app.id,
      num,
      title,
      level,
      firstSeen: T - HOUR,
      lastSeen: T,
      createdAt: T,
    })
    .run();
  for (const groupHash of hashes)
    db.insert(issueHash)
      .values({ appId: app.id, groupHash, issueId: id })
      .run();
  return id;
}

beforeEach(() => {
  widgetCache.clear();
  db = testDb().db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  const a = createApp(db, "u1", { name: "Web" }, T);
  const b = createApp(db, "u1", { name: "Shop" }, T + 1);
  if ("error" in a) throw new Error(a.error);
  if ("error" in b) throw new Error(b.error);
  web = a.app;
  shop = b.app;
});

const ctx = (apps: App[]) => ({
  apps,
  env: null,
  from: T - 24 * HOUR,
  to: T,
});

describe("runCategoryIssues", () => {
  it("reads every category's largest issues in one statement, merged hashes as one issue", async () => {
    const one = makeIssue(web, 1, "Card declined", ["100", "103"]);
    const two = makeIssue(web, 2, "Timeout", ["101"]);
    const three = makeIssue(web, 3, "Not found", ["102"]);
    const { ch, asked } = fake(() => [
      { app_num: web.num, c: "billing", g: "100", m: "9" },
      { app_num: web.num, c: "billing", g: "103", m: "4" },
      { app_num: web.num, c: "billing", g: "101", m: "3" },
      { app_num: web.num, c: "api", g: "102", m: "5" },
      { app_num: web.num, c: "api", g: "101", m: "1" },
      // A hash with no issue yet, and a category not asked for, are left out.
      { app_num: web.num, c: "api", g: "999", m: "50" },
      { app_num: web.num, c: "other", g: "100", m: "50" },
    ]);
    const out = await runCategoryIssues(
      ch,
      db,
      ctx([web]),
      EMPTY_QUERY,
      ["billing", "api", "empty"],
      5,
    );
    expect(asked).toHaveLength(1);
    expect(asked[0].sql).toContain("GROUP BY app_num, c, g");
    expect(asked[0].sql).toContain("LIMIT {per:UInt32} BY app_num, c");
    expect(asked[0].params.per).toBe(50);
    expect(asked[0].options).toBe(GROUPED);
    expect(out.get("billing")?.map((r) => [r.key, r.value])).toEqual([
      [one, 13],
      [two, 3],
    ]);
    expect(out.get("api")?.map((r) => [r.key, r.value])).toEqual([
      [three, 5],
      [two, 1],
    ]);
    expect(out.get("api")?.[0]).toMatchObject({
      label: "Not found",
      shortId: `${web.slug.toUpperCase()}-3`,
      href: `/app/issues/${three}`,
    });
    expect(out.get("empty")).toEqual([]);
  });

  it("keeps each category to the number asked, and asks for nothing without categories", async () => {
    const ids = [1, 2, 3].map((n) =>
      makeIssue(web, n, `Issue ${n}`, [String(n)]),
    );
    const { ch, asked } = fake(() =>
      [1, 2, 3].map((n) => ({
        app_num: web.num,
        c: "billing",
        g: String(n),
        m: String(10 - n),
      })),
    );
    const two = await runCategoryIssues(
      ch,
      db,
      ctx([web]),
      EMPTY_QUERY,
      ["billing"],
      2,
    );
    expect(two.get("billing")?.map((r) => r.key)).toEqual(ids.slice(0, 2));
    asked.length = 0;
    expect(
      (await runCategoryIssues(ch, db, ctx([web]), EMPTY_QUERY, [], 5)).size,
    ).toBe(0);
    expect(
      (
        await runCategoryIssues(ch, db, ctx([]), EMPTY_QUERY, ["billing"], 5)
      ).get("billing"),
    ).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("limits the events to the categories and binds the other filters as a widget does", async () => {
    const { ch, asked } = fake(() => []);
    await runCategoryIssues(
      ch,
      db,
      ctx([web]),
      {
        ...EMPTY_QUERY,
        fields: [{ key: "route", value: "/x'" }],
        text: "boom",
      },
      ["billing"],
      5,
    );
    expect(asked[0].sql).toContain("has({wcv0:Array(String)}, cat)");
    expect(asked[0].params).toMatchObject({
      wcv0: ["billing"],
      text: "boom",
      wfv0: "/x'",
    });
    expect(asked[0].sql).not.toContain("/x'");
  });
});

describe("runAppLevels", () => {
  const answers = (a: Asked): unknown[] => {
    if (a.sql.includes("count() AS n"))
      return [
        { app_num: web.num, n: "10", u: "4" },
        { app_num: shop.num, n: "5", u: "2" },
      ];
    if (a.sql.includes(" AS sg"))
      return [
        { app_num: web.num, sg: "error", b: "0", m: "8" },
        { app_num: web.num, sg: "warning", b: "1", m: "2" },
        { app_num: shop.num, sg: "error", b: "1", m: "5" },
      ];
    return [
      { app_num: web.num, g: "error", m: "8" },
      { app_num: web.num, g: "warning", m: "2" },
      { app_num: shop.num, g: "error", m: "5" },
    ];
  };

  it("reads every app's totals, levels and bars in three statements, however many apps", async () => {
    const { ch, asked } = fake(answers);
    const out = await runAppLevels(ch, db, ctx([web, shop]), 24);
    expect(asked).toHaveLength(3);
    for (const a of asked) {
      expect(a.options).toBe(GROUPED);
      expect(a.sql).toContain("GROUP BY app_num");
      expect(a.params.apps).toEqual([web.num, shop.num]);
    }
    const w = out.get(web.id)!;
    expect(w.users).toBe(4);
    expect(w.levels.total).toBe(10);
    expect(w.levels.rows.map((r) => [r.key, r.value])).toEqual([
      ["error", 8],
      ["warning", 2],
    ]);
    // Highest severity first, in 24 bars of an hour.
    expect(w.levels.series.map((s) => s.key)).toEqual(["error", "warning"]);
    expect(w.levels.series[0].points).toHaveLength(24);
    expect(w.levels.series[0].points.slice(0, 2)).toEqual([8, 0]);
    expect(w.levels.series[1].points.slice(0, 2)).toEqual([0, 2]);
    expect(w.levels.bucketMs).toBe(HOUR);
    const s = out.get(shop.id)!;
    expect([s.users, s.levels.total]).toEqual([2, 5]);
    // Another app's levels do not leak into this one.
    expect(s.levels.series.map((x) => x.key)).toEqual(["error"]);
    expect(s.levels.series[0].points[1]).toBe(5);
  });

  it("gives each app the numbers one widget for it alone gives", async () => {
    // Rows for the apps a statement names, as ClickHouse would give them.
    const { ch } = fake((a) => {
      const apps = a.params.apps as number[];
      const mine = (answers(a) as { app_num: number; m?: string }[]).filter(
        (r) => apps.includes(r.app_num),
      );
      if (a.sql.includes("sum(m) AS m"))
        return [
          {
            m: String(
              (
                answers({ ...a, sql: "rows" }) as {
                  app_num: number;
                  m: string;
                }[]
              )
                .filter((r) => apps.includes(r.app_num))
                .reduce((n, r) => n + Number(r.m), 0),
            ),
          },
        ];
      return mine;
    });
    const together = await runAppLevels(ch, db, ctx([web, shop]), 24);
    for (const a of [web, shop]) {
      const alone = await runWidget(
        ch,
        db,
        ctx([a]),
        { ...EMPTY_QUERY, groupBy: "level" },
        { series: 24 },
      );
      const mine = together.get(a.id)!.levels;
      expect(mine.rows).toEqual(alone.rows);
      expect(mine.series).toEqual(alone.series);
      expect(mine.groups).toBe(alone.groups);
    }
  });

  it("asks for nothing without apps, and gives an app with no events empty numbers", async () => {
    const { ch, asked } = fake(() => []);
    expect((await runAppLevels(ch, db, ctx([]), 24)).size).toBe(0);
    expect(asked).toEqual([]);
    const out = await runAppLevels(ch, db, ctx([web, shop]), 24);
    expect(out.get(web.id)).toMatchObject({
      users: 0,
      levels: { total: 0, rows: [], series: [] },
    });
  });
});

describe("an app's dashboard", () => {
  const categoryRows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      app_num: web.num,
      g: `cat${i}`,
      m: String(100 - i),
    }));

  it("reads in ten statements, with eight category sections and the issues of all in one", async () => {
    makeIssue(web, 1, "Card declined", ["100"]);
    const { ch, asked } = fake((a) => {
      if (a.sql.includes("sum(m) AS m")) return [{ m: "50" }];
      if (a.sql.includes(" AS sg")) return [];
      if (a.sql.includes("cat AS c"))
        return [{ app_num: web.num, c: "cat0", g: "100", m: "9" }];
      return categoryRows(9);
    });
    const events = await readEvents(
      ch,
      db,
      ctx([web]),
      EMPTY_QUERY,
      24,
      Array.from({ length: 9 }, (_, i) => `cat${i}`),
    );
    // levels (total, groups, bars), users, categories (total, groups, bars),
    // top issues (total, groups), and the sections' issues once.
    expect(asked).toHaveLength(10);
    expect(asked.filter((a) => a.sql.includes("cat AS c"))).toHaveLength(1);
    expect(events.sections).toHaveLength(8);
    expect(events.more).toBe(1);
    expect(events.sections[0].issues).toMatchObject([
      { label: "Card declined", value: 9 },
    ]);
    expect(events.sections[1].issues).toEqual([]);
    expect(SECTION_ISSUES).toBe(5);
    expect(events.users).toBe(50);
  });

  it("asks for no sections without categories", async () => {
    const { ch, asked } = fake((a) =>
      a.sql.includes("sum(m) AS m") ? [{ m: "1" }] : [],
    );
    const events = await readEvents(ch, db, ctx([web]), EMPTY_QUERY, 24, []);
    expect(asked).toHaveLength(6);
    expect(events.sections).toEqual([]);
  });

  it("is read once a minute for the same app, range, environment and filter", async () => {
    const loaded = (n: number): AppEvents => ({
      events: {
        levels: {
          from: 0,
          to: 0,
          bucketMs: 1,
          series: [],
          total: n,
          rows: [],
          groups: 0,
        },
        users: 0,
        sections: [],
        more: 0,
        top: [],
      },
      win: { from: 0, to: n, buckets: 1 },
      now: n,
    });
    const key = {
      appId: "a1",
      range: "14d",
      env: null,
      category: "",
      field: "",
      value: "",
    };
    let reads = 0;
    const read = (n: number) => async () => {
      reads++;
      return loaded(n);
    };
    const first = await cachedAppEvents(key, 0, read(1));
    // A minute less a moment later: the same reading, and its window.
    const again = await cachedAppEvents(key, 59_999, read(2));
    expect(again).toBe(first);
    expect(reads).toBe(1);
    // Another environment, filter, range or app reads for itself.
    for (const other of [
      { ...key, env: "production" },
      { ...key, category: "billing" },
      { ...key, field: "route", value: "/x" },
      { ...key, range: "7d" },
      { ...key, appId: "a2" },
    ])
      await cachedAppEvents(other, 1000, read(3));
    expect(reads).toBe(6);
    // After a minute it is read again.
    expect((await cachedAppEvents(key, 60_000, read(4))).now).toBe(4);
    expect(reads).toBe(7);
  });
});

describe("runWidget's grouped statements", () => {
  it("may spill to disk, whatever they group by", async () => {
    for (const groupBy of ["field", "release", "issue", "level"] as const) {
      const { ch, asked } = fake((a) =>
        a.sql.includes("sum(m) AS m")
          ? [{ m: "3" }]
          : a.sql.includes(" AS sg")
            ? [{ app_num: web.num, sg: "x", b: "0", m: "3" }]
            : [{ app_num: web.num, g: "x", m: "3" }],
      );
      await runWidget(
        ch,
        db,
        ctx([web]),
        {
          ...EMPTY_QUERY,
          groupBy,
          field: groupBy === "field" ? "route" : null,
        },
        { series: 12, rows: true },
      );
      // The total, the groups and the bars: each carries the setting.
      expect(asked, groupBy).toHaveLength(3);
      for (const a of asked) expect(a.options, groupBy).toBe(GROUPED);
      // And the groups keep their limit.
      expect(asked[1].sql, groupBy).toContain("LIMIT {lim:UInt32}");
    }
  });
});
