import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clickhouse, setClickHouseForTests, type ChClient } from "./clickhouse";
import { clickhouseNow, pullGroups } from "./errors-sync";
import { hashStats } from "./issues";
import {
  appOverviews,
  exploreEvents,
  findEvent,
  tagSummaries,
} from "./issue-events";
import { testDb } from "./test-db";

/**
 * The queries against a real ClickHouse, with intake/schema.sql
 * applied to an empty server. Skipped unless CLICKHOUSE_TEST_URL is set:
 *
 *   docker run -d --name ch-test -p 18123:8123 \
 *     --log-opt max-size=50m --log-opt max-file=3 \
 *     -e CLICKHOUSE_SKIP_USER_SETUP=1 clickhouse/clickhouse-server:26.8.37.168
 *   CLICKHOUSE_TEST_URL=http://localhost:18123 pnpm vitest run clickhouse.live
 */

const url = process.env.CLICKHOUSE_TEST_URL;

// A whole hour two days ago: the rows' TTL is their retention (30 days)
// from ts, so a fixed date would expire them as they are inserted once it
// is a month old.
const T = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 2 * 86_400_000;

/**
 * A DateTime64(3) as text. Since 26.8 a bare number in JSONEachRow is read
 * as seconds, not as milliseconds.
 */
function ms3(ms: number): string {
  return new Date(ms).toISOString().slice(0, 23).replace("T", " ");
}

/** An event row; ts and received are given as milliseconds. */
function row(n: number, hash: string, over: Record<string, unknown> = {}) {
  const r = {
    app_num: 7,
    event_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    group_hash: hash,
    ts: T - 60_000 * (10 - n),
    received: T - 30_000,
    level: "error",
    type: "error",
    platform: "node",
    environment: n % 2 === 0 ? "production" : "staging",
    release: "web@1.0.0",
    title: `Error ${hash}`,
    culprit: "main (index.ts)",
    message: "",
    exception_type: "Error",
    handled: 0,
    user_key: `id:${n % 3}`,
    tags: { browser: n % 2 === 0 ? "Firefox" : "Chrome", level: "error" },
    sdk_name: "sentry.javascript.node",
    sdk_version: "10.0.0",
    retention_days: 30,
    body: JSON.stringify({ n }),
    ...over,
  };
  return { ...r, ts: ms3(r.ts as number), received: ms3(r.received as number) };
}

describe.skipIf(!url)("ClickHouse queries", () => {
  let ch: ChClient;
  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    for (const statement of readFileSync("intake/schema.sql", "utf8")
      .replace(/--.*$/gm, "")
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s !== ""))
      await ch.query(statement);
    await ch.query("TRUNCATE TABLE errors.events");
    await ch.insert("errors.events", [
      ...[1, 2, 3, 4, 5].map((n) => row(n, "18446744073709551615")),
      row(6, "42"),
    ]);
  });

  it("counts, users and sparkline bars per hash, by environment", async () => {
    const all = await hashStats(
      ch,
      [7],
      ["18446744073709551615", "42"],
      null,
      T - 3_600_000,
      T,
    );
    expect(all.counts.get("7:18446744073709551615")).toEqual({
      events: 5,
      users: 3,
    });
    expect(all.spark.get("7:42")?.reduce((a, b) => a + b, 0)).toBe(1);
    const prod = await hashStats(
      ch,
      [7],
      ["18446744073709551615"],
      "production",
      T - 3_600_000,
      T,
    );
    expect(prod.counts.get("7:18446744073709551615")?.events).toBe(2);
  });

  it("finds the latest, the first and one event by id, with its neighbours", async () => {
    const hashes = ["18446744073709551615"];
    const latest = await findEvent(ch, 7, hashes, "latest");
    expect(JSON.parse(latest!.body)).toEqual({ n: 5 });
    expect(latest!.next).toBeNull();
    const first = await findEvent(ch, 7, hashes, "first");
    expect(JSON.parse(first!.body)).toEqual({ n: 1 });
    const third = await findEvent(
      ch,
      7,
      hashes,
      "00000000000040008000000000000003",
    );
    expect(JSON.parse(third!.body)).toEqual({ n: 3 });
    expect(third!.previous?.id).toBe("00000000000040008000000000000002");
    expect(third!.next?.id).toBe("00000000000040008000000000000004");
    // Another app's number finds nothing.
    expect(await findEvent(ch, 8, hashes, "latest")).toBeNull();
  });

  it("sums tag values, most common first", async () => {
    const tags = await tagSummaries(
      ch,
      7,
      ["18446744073709551615"],
      T - 3_600_000,
    );
    expect(tags.map((t) => t.key)).toEqual(["level", "browser"]);
    expect(tags[1]).toEqual({
      key: "browser",
      total: 5,
      values: [
        { value: "Chrome", count: 3 },
        { value: "Firefox", count: 2 },
      ],
    });
  });

  it("explores the latest events by environment, level and words", async () => {
    const base = { appNums: [7], from: T - 3_600_000, to: T };
    const all = await exploreEvents(ch, { ...base, env: null, text: "" });
    expect(all.map((r) => r.id.slice(-1))).toEqual([
      "6",
      "5",
      "4",
      "3",
      "2",
      "1",
    ]);
    const prod = await exploreEvents(ch, {
      ...base,
      env: "production",
      text: "",
    });
    expect(prod.map((r) => r.id.slice(-1))).toEqual(["6", "4", "2"]);
    // Backslashes, tabs and line breaks reach ClickHouse as typed.
    for (const text of ["C:\\Users", "a\tb", "x\ny", "trailing\\"])
      expect(await exploreEvents(ch, { ...base, env: null, text })).toEqual([]);
    const words = await exploreEvents(ch, {
      ...base,
      env: null,
      text: "error 42",
    });
    expect(words.map((r) => r.hash)).toEqual(["42"]);
  });

  it("sums each app's events, users and bars", async () => {
    const o = await appOverviews(ch, [7, 9], null, T - 3_600_000, T, 12);
    expect(o.get(7)).toMatchObject({ events: 6, users: 3 });
    expect(o.get(7)!.bars.reduce((a, b) => a + b, 0)).toBe(6);
    expect(o.get(9)).toMatchObject({ events: 0, users: 0 });
  });

  it("tells ClickHouse's own time", async () => {
    const before = Date.now();
    const at = await clickhouseNow(ch, before);
    expect(Math.abs(at - before)).toBeLessThan(5_000);
  });

  it("pulls the groups that arrived into issues", async () => {
    const { db } = testDb();
    const { createApp } = await import("./apps");
    // The app the events belong to must have number 7; make six first.
    for (let i = 0; i < 7; i++) createApp(db, "u1", { name: `A${i}` }, T);
    // The pull follows ClickHouse's own write time, which is now.
    const r = await pullGroups(ch, db, Date.now() + 20_000);
    expect(r.groups).toBe(2);
    expect(r.made).toBe(2);
  });
});

describe.skipIf(!url)("Issue alert queries", () => {
  let ch: ChClient;
  let handle: ReturnType<typeof testDb>;

  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    process.env.BETTER_AUTH_SECRET ??=
      "a-test-secret-long-enough-for-better-auth";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    // The rules read the process's database.
    handle = testDb();
    (globalThis as { __statossDb?: unknown }).__statossDb = handle;
    const { ensureOwnTeam } = await import("./teams");
    ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
    // The page tells nobody while the tests run.
    const { statusPage } = await import("@/db/schema");
    handle.db.update(statusPage).set({ alertOwnerEmail: false }).run();
    const { createApp } = await import("./apps");
    // Apps 7 and 8 show on the page; the events above are app 7's.
    for (let i = 1; i <= 8; i++)
      createApp(
        handle.db,
        "u1",
        { name: `A${i}`, pageId: i >= 7 ? "p1" : null },
        T,
      );
  });

  async function rule(appNum: number, over: Record<string, unknown>) {
    const { app } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const { createRule, defaultRuleInput } = await import("./issue-alerts");
    const a = handle.db.select().from(app).where(eq(app.num, appNum)).get()!;
    const made = createRule(
      handle.db,
      a,
      { ...defaultRuleInput("p1"), ...over } as never,
      T,
    );
    if ("error" in made) throw new Error(made.error);
    return made.view;
  }

  async function alertsOf(sourceId: string) {
    const { alert } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    return handle.db
      .select()
      .from(alert)
      .where(eq(alert.sourceId, sourceId))
      .all()
      .map((a) => JSON.parse(a.details!).details as Record<string, string>);
  }

  it("reads the events rules with filters take, as the pull applies them", async () => {
    const { pullAndAlert } = await import("./issue-alerts");
    const firefox = await rule(7, {
      name: "Firefox in production",
      minLevel: "error",
      environments: ["production"],
      release: "web@1*",
      tags: [["browser", "Firefox"]],
    });
    const nowhere = await rule(7, {
      name: "Nowhere",
      environments: ["nowhere"],
    });
    const r = await pullAndAlert(ch, handle.db, Date.now() + 20_000);
    expect(r).toMatchObject({ groups: 2, made: 2, alerts: 2 });
    expect(await alertsOf(firefox.source.id)).toMatchObject([
      { trigger: "New issue", release: "web@1.0.0" },
      { trigger: "New issue", release: "web@1.0.0" },
    ]);
    expect(await alertsOf(nowhere.source.id)).toEqual([]);
  });

  it("counts events over minutes, and an hour against its week", async () => {
    const { alertOnVolume, pullAndAlert } = await import("./issue-alerts");
    const busy = await rule(7, {
      name: "Three in production",
      onNew: false,
      onRegressed: false,
      eventCount: 3,
      eventMinutes: 1440,
      environments: ["production"],
      throttle: "30",
    });
    const spikes = await rule(8, {
      name: "Spikes",
      onNew: false,
      onRegressed: false,
      onEscalating: true,
    });
    // App 8: sixty events in the last hour, ten in the week before.
    const at = (n: number, ago: number) =>
      row(n, "99", {
        app_num: 8,
        event_id: `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`,
        ts: T - ago,
        received: T - ago,
        environment: "production",
      });
    await ch.insert("errors.events", [
      ...Array.from({ length: 60 }, (_, i) => at(100 + i, 10 * 60_000)),
      ...Array.from({ length: 10 }, (_, i) => at(200 + i, 3 * 86_400_000)),
    ]);
    // The last pull read a little past now, so read again from the start.
    const { errorsSync } = await import("@/db/schema");
    handle.db.update(errorsSync).set({ receivedUpTo: 0 }).run();
    await pullAndAlert(ch, handle.db, Date.now() + 20_000);
    // App 7's two issues have 2 and 1 events in production: under three
    // each, three once merged, and a merged issue counts as one.
    const { issue: issueTable, app } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const { mergeIssues } = await import("./issues");
    const seven = handle.db.select().from(app).where(eq(app.num, 7)).get()!;
    mergeIssues(
      handle.db,
      handle.db
        .select()
        .from(issueTable)
        .where(eq(issueTable.appId, seven.id))
        .all(),
      "u1",
      Date.now(),
    );
    expect(await alertOnVolume(ch, handle.db, T)).toBe(2);
    expect(await alertsOf(busy.source.id)).toEqual([
      expect.objectContaining({ trigger: "Events", events: "3" }),
    ]);
    expect(await alertsOf(spikes.source.id)).toEqual([
      expect.objectContaining({ trigger: "Escalating", events: "60" }),
    ]);
  });

  it("folds a merged issue's hashes within their own app only", async () => {
    const { alertOnVolume, mergedHashes, pullAndAlert } =
      await import("./issue-alerts");
    // App 7's two hashes are merged (the test above): 2^64 - 1 counts as 42.
    expect(mergedHashes(handle.db, [7])).toMatchObject({
      apps: [7],
      from: [BigInt("18446744073709551615")],
      to: [BigInt(42)],
    });
    const two = await rule(8, {
      name: "Two in production",
      onNew: false,
      onRegressed: false,
      eventCount: 2,
      eventMinutes: 1440,
      environments: ["production"],
      release: "mine@1",
      throttle: "30",
    });
    // App 8 holds the same hashes, unmerged, one event each: two events
    // under one key only if its hashes were folded as app 7's are. And
    // hash 5, with two events of its own, is the control.
    const at = (n: number, hash: string) =>
      row(n, hash, {
        app_num: 8,
        event_id: `00000000-0000-4000-a000-${String(n).padStart(12, "0")}`,
        ts: T - 60_000,
        received: T - 60_000,
        environment: "production",
        release: "mine@1",
      });
    await ch.insert("errors.events", [
      at(300, "18446744073709551615"),
      at(301, "42"),
      at(302, "5"),
      at(303, "5"),
    ]);
    const { errorsSync } = await import("@/db/schema");
    handle.db.update(errorsSync).set({ receivedUpTo: 0 }).run();
    await pullAndAlert(ch, handle.db, Date.now() + 20_000);
    await alertOnVolume(ch, handle.db, T);
    const alerts = await alertsOf(two.source.id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ trigger: "Events", events: "2" });
    expect(alerts[0].issue).toMatch(/-/);
  });
});

describe.skipIf(!url)("Schema queries", () => {
  let ch: ChClient;
  let handle: ReturnType<typeof testDb>;
  // The events above are app 7's; these are app 9's.
  const NUM = 9;
  const ME = {
    id: "u1",
    label: "owner@example.com",
    via: "dashboard" as const,
  };

  async function nine() {
    const { app } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    return handle.db.select().from(app).where(eq(app.num, NUM)).get()!;
  }

  async function issuesByTitle() {
    const { issue } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const a = await nine();
    return Object.fromEntries(
      handle.db
        .select()
        .from(issue)
        .where(eq(issue.appId, a.id))
        .all()
        .map((i) => [i.title, [i.level, i.category, i.priority]]),
    );
  }

  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    process.env.BETTER_AUTH_SECRET ??=
      "a-test-secret-long-enough-for-better-auth";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    handle = testDb();
    (globalThis as { __statossDb?: unknown }).__statossDb = handle;
    const { ensureOwnTeam } = await import("./teams");
    ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
    const { statusPage } = await import("@/db/schema");
    handle.db.update(statusPage).set({ alertOwnerEmail: false }).run();
    const { createApp } = await import("./apps");
    for (let i = 1; i <= NUM; i++)
      createApp(handle.db, "u1", { name: `S${i}` }, T);
    const { applyChanges, readChanges } = await import("./app-schema");
    applyChanges(
      handle.db,
      await nine(),
      readChanges([
        {
          op: "add_rule",
          rule: {
            subject: "logger",
            value: "payments",
            level: "payment-failed",
            category: "billing",
          },
        },
        {
          op: "add_rule",
          rule: {
            subject: "tag",
            tagKey: "route",
            match: "starts",
            value: "/api",
            category: "api",
          },
        },
      ]),
      ME,
      T,
    );
    const at = (n: number) => ({
      app_num: NUM,
      ts: T - 60_000 * n,
      received: T - 30_000,
    });
    await ch.insert("errors.events", [
      row(11, "901", {
        ...at(4),
        title: "Own level",
        level: "warning",
        tags: {
          "statoss.level": "slow-query",
          "statoss.category": "search",
          // An event's own tags win over the rules.
          logger: "payments",
        },
      }),
      row(12, "902", {
        ...at(3),
        title: "Logger rule",
        tags: { logger: "payments", route: "/checkout" },
      }),
      row(13, "903", {
        ...at(2),
        title: "Tag rule",
        tags: { logger: "web", route: "/api/cart" },
      }),
      row(14, "904", {
        ...at(1),
        title: "Plain",
        tags: { browser: "Firefox" },
      }),
    ]);
  });

  afterAll(async () => {
    await ch.query("DELETE FROM errors.events WHERE app_num = {n:UInt32}", {
      n: NUM,
    });
  });

  it("reads each issue's level and category through the rules, and notes what it saw", async () => {
    const { pullAndAlert } = await import("./issue-alerts");
    const { errorsSync } = await import("@/db/schema");
    handle.db.update(errorsSync).set({ receivedUpTo: 0 }).run();
    await pullAndAlert(ch, handle.db, Date.now() + 20_000);
    expect(await issuesByTitle()).toEqual({
      "Own level": ["slow-query", "search", "medium"],
      "Logger rule": ["payment-failed", "billing", "high"],
      "Tag rule": ["error", "api", "high"],
      Plain: ["error", "", "high"],
    });
    const { appSchema } = await import("./app-schema");
    const s = appSchema(handle.db, await nine());
    expect(s.levels.find((l) => l.key === "slow-query")).toMatchObject({
      severity: 14,
      kept: false,
    });
    expect(s.categories.map((c) => [c.key, c.kept]).sort()).toEqual([
      ["api", true],
      ["billing", true],
      ["search", false],
    ]);
    const fields = s.fields.map((f) => f.key);
    expect(fields).toEqual(
      expect.arrayContaining(["logger", "route", "browser"]),
    );
    expect(fields.some((k) => k.startsWith("statoss."))).toBe(false);
  });

  it("explores by an own level, a category and a field", async () => {
    const { rulesByNum } = await import("./schema-sync");
    const base = {
      appNums: [NUM],
      env: null,
      text: "",
      from: T - 3_600_000,
      to: T,
      rules: rulesByNum(handle.db, [NUM]),
    };
    const titles = async (over: Record<string, unknown>) =>
      (await exploreEvents(ch, { ...base, ...over })).map((r) => r.title);
    const mine = (values: string[]) => new Map([[NUM, values]]);
    expect(await titles({ levels: mine(["payment-failed"]) })).toEqual([
      "Logger rule",
    ]);
    expect(await titles({ categories: mine(["api", "search"]) })).toEqual([
      "Tag rule",
      "Own level",
    ]);
    expect(
      await titles({
        fields: [
          {
            value: "/checkout",
            keysByApp: new Map([[NUM, ["route", "path"]]]),
            rawKey: "route",
          },
        ],
      }),
    ).toEqual(["Logger rule"]);
    const all = await exploreEvents(ch, base);
    // Another app's own spelling of a level is not this app's.
    expect(
      await titles({ levels: new Map([[NUM + 1, ["payment-failed"]]]) }),
    ).toEqual([]);
    expect(all.find((r) => r.title === "Own level")).toMatchObject({
      level: "slow-query",
      category: "search",
    });
  });

  it("finds issues by a field's value", async () => {
    const { listIssues } = await import("./issues");
    const a = await nine();
    const list = (search: string) =>
      listIssues(handle.db, ch, {
        teamId: "u1",
        userId: "u1",
        appIds: [a.id],
        env: null,
        rangeMs: 30 * 24 * 3_600_000,
        tab: "unresolved",
        sort: "last",
        search,
        page: 0,
        now: Date.now(),
      }).then((l) => l.rows.map((r) => r.issue.title));
    expect(await list("route:/api/cart")).toEqual(["Tag rule"]);
    expect(await list("category:billing")).toEqual(["Logger rule"]);
    expect(await list("level:payment-failed")).toEqual(["Logger rule"]);
    // A key that is no field is a word.
    expect(await list("nofield:x")).toEqual([]);
  });

  it("reads an app's issues again when its rules change", async () => {
    const { applyChanges, readChanges } = await import("./app-schema");
    const { rereadChanged } = await import("./schema-sync");
    applyChanges(
      handle.db,
      await nine(),
      readChanges([
        {
          op: "add_rule",
          rule: {
            subject: "title",
            match: "is",
            value: "Plain",
            category: "misc",
            level: "debug",
          },
        },
      ]),
      ME,
      T,
    );
    expect((await nine()).rulesRead).toBeLessThan((await nine()).rulesVersion);
    await rereadChanged(ch, handle.db);
    expect((await issuesByTitle()).Plain).toEqual(["debug", "misc", "low"]);
    expect((await nine()).rulesRead).toBe((await nine()).rulesVersion);
  });
  it("runs widgets through each app's schema, grouped, filtered and over time", async () => {
    const { runWidget, readWidgetQuery } = await import("./widgets");
    const a = await nine();
    const ctx = { apps: [a], env: null, from: T - 3_600_000, to: T };
    const run = (q: Record<string, unknown>, want = {}) =>
      runWidget(ch, handle.db, ctx, readWidgetQuery(q), want);
    // The last test's rule reads "Plain" as debug in category misc.
    const byLevel = await run({ groupBy: "level" }, { series: 12, rows: true });
    expect(byLevel.total).toBe(4);
    expect(byLevel.rows.map((r) => [r.key, r.value]).sort()).toEqual([
      ["debug", 1],
      ["error", 1],
      ["payment-failed", 1],
      ["slow-query", 1],
    ]);
    // Series stack highest severity first and add up to the total.
    expect(byLevel.series.map((x) => x.key)).toEqual([
      "payment-failed",
      "error",
      "slow-query",
      "debug",
    ]);
    expect(
      byLevel.series.reduce(
        (n, x) => n + x.points.reduce((a, b) => a + b, 0),
        0,
      ),
    ).toBe(4);
    const byCategory = await run({ groupBy: "category" }, { rows: true });
    expect(byCategory.rows.map((r) => r.key).sort()).toEqual([
      "api",
      "billing",
      "misc",
      "search",
    ]);
    expect((await run({ categories: ["billing"] })).total).toBe(1);
    expect(
      (await run({ fields: [{ key: "route", value: "/api/cart" }] })).total,
    ).toBe(1);
    expect(
      (await run({ levels: ["payment-failed"], text: "logger" })).total,
    ).toBe(1);
    expect((await run({ measure: "users" })).total).toBe(3);
    const byRoute = await run(
      { groupBy: "field", field: "route" },
      { rows: true },
    );
    expect(byRoute.rows.map((r) => [r.label, r.value]).sort()).toEqual([
      ["(none)", 2],
      ["/api/cart", 1],
      ["/checkout", 1],
    ]);
    const byIssue = await run({ groupBy: "issue" }, { rows: true });
    expect(byIssue.rows).toHaveLength(4);
    expect(byIssue.rows[0]).toMatchObject({
      href: expect.stringMatching(/^\/app\/issues\//),
      shortId: expect.stringMatching(/^S9-\d+$/),
    });
  });

  it("keeps every event in the series past the group cap, and counts users the same everywhere", async () => {
    const { runWidget, readWidgetQuery } = await import("./widgets");
    const { app } = await import("@/db/schema");
    const { inArray } = await import("drizzle-orm");
    // Apps 5 and 6 have had no events: 600 releases in one, the same
    // three users in both.
    await ch.insert(
      "errors.events",
      Array.from({ length: 600 }, (_, i) =>
        row(100 + i, String(5000 + i), {
          app_num: 5,
          release: `r${i}`,
          user_key: `id:${i % 3}`,
          ts: T - 60_000 * (1 + (i % 50)),
        }),
      ).concat(
        [0, 1, 2].map((i) =>
          row(900 + i, "6000", {
            app_num: 6,
            user_key: `id:${i}`,
            ts: T - 60_000,
          }),
        ),
      ),
    );
    try {
      const apps = handle.db
        .select()
        .from(app)
        .where(inArray(app.num, [5, 6]))
        .all();
      const ctx = { apps, env: null, from: T - 3_600_000, to: T };
      const byRelease = await runWidget(
        ch,
        handle.db,
        { ...ctx, apps: apps.filter((a) => a.num === 5) },
        readWidgetQuery({ groupBy: "release" }),
        { series: 12, rows: true },
      );
      expect(byRelease.total).toBe(600);
      const drawn = byRelease.series.reduce(
        (n, x) => n + x.points.reduce((a, b) => a + b, 0),
        0,
      );
      expect(drawn).toBe(600);
      expect(
        byRelease.series.map((x) => x.total).reduce((a, b) => a + b, 0),
      ).toBe(600);
      expect(byRelease.series.at(-1)?.label).toBe("Other");
      const users = await runWidget(
        ch,
        handle.db,
        ctx,
        readWidgetQuery({ measure: "users", groupBy: "none" }),
        { series: 6, rows: true },
      );
      // Three users in each app, summed across apps everywhere.
      expect(users.total).toBe(6);
      expect(users.rows[0].value).toBe(6);
      expect(users.series[0].total).toBe(6);
    } finally {
      await ch.query("DELETE FROM errors.events WHERE app_num IN (5, 6)");
    }
  });
});

describe.skipIf(!url)("The API's event queries", () => {
  // An app number no other test here sends events for.
  const NUM = 41;
  let ch: ChClient;
  let handle: ReturnType<typeof testDb>;
  const id = (n: number) =>
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const hex = (n: number) => id(n).replace(/-/g, "");

  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    process.env.BETTER_AUTH_SECRET ??=
      "a-test-secret-long-enough-for-better-auth";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    handle = testDb();
    (globalThis as { __statossDb?: unknown }).__statossDb = handle;
    const { ensureOwnTeam } = await import("./teams");
    ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
    const { app, issue, issueHash } = await import("@/db/schema");
    handle.db
      .insert(app)
      .values({
        id: "ap41",
        teamId: "u1",
        num: NUM,
        name: "API",
        slug: "api",
        createdAt: T,
      })
      .run();
    handle.db
      .insert(issue)
      .values({
        id: "is41",
        appId: "ap41",
        num: 1,
        title: "Error 777",
        firstSeen: T - 3_600_000,
        lastSeen: T,
        createdAt: T,
      })
      .run();
    handle.db
      .insert(issueHash)
      .values({ appId: "ap41", groupHash: "777", issueId: "is41" })
      .run();
    await ch.query(`DELETE FROM errors.events WHERE app_num = ${NUM}`);
    // Events 2 and 3 at the same moment: the id decides their order.
    await ch.insert("errors.events", [
      row(1, "777", { app_num: NUM, event_id: id(101), ts: T - 120_000 }),
      row(2, "777", { app_num: NUM, event_id: id(102), ts: T - 60_000 }),
      row(3, "777", { app_num: NUM, event_id: id(103), ts: T - 60_000 }),
      row(4, "778", { app_num: NUM, event_id: id(104), ts: T - 30_000 }),
    ]);
  });

  afterAll(async () => {
    await ch.query(`DELETE FROM errors.events WHERE app_num = ${NUM}`);
  });

  it("pages an issue's events and Explore's by time then id, and reads one event whole", async () => {
    const { getEvent, listIssueEvents, searchEvents } =
      await import("./api-issues");
    const caller = {
      key: { id: "k41", userId: "u1", pageId: null, createdBy: "u1" },
      userId: "u1",
      write: false,
    } as never;
    const now = T + 1_000;
    const pages = async (
      read: (cursor: unknown) => Promise<{
        events: Array<{ id: string }>;
        cursor: string | null;
      }>,
    ) => {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await read(cursor);
        seen.push(...page.events.map((e) => e.id));
        cursor = page.cursor;
      } while (cursor !== null);
      return seen;
    };
    expect(
      await pages((cursor) =>
        listIssueEvents(handle.db, caller, "API-1", { limit: 1, cursor }, now),
      ),
    ).toEqual([hex(103), hex(102), hex(101)]);
    expect(
      await pages((cursor) =>
        searchEvents(
          handle.db,
          caller,
          { appId: "api", range: "24h", limit: 2, cursor },
          now,
        ),
      ),
    ).toEqual([hex(104), hex(103), hex(102), hex(101)]);
    const one = await getEvent(handle.db, caller, hex(102), {});
    expect(one).toMatchObject({
      id: hex(102),
      app: { id: "ap41" },
      issue: { id: "is41", shortId: "API-1" },
      event: { n: 2 },
    });
    const other = await getEvent(handle.db, caller, id(104), { app: "api" });
    expect(other.issue).toBeNull();
  });
});

describe.skipIf(!url)("Log search (step 18)", () => {
  let ch: ChClient;
  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    for (const statement of readFileSync("intake/schema.sql", "utf8")
      .replace(/--.*$/gm, "")
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s !== ""))
      await ch.query(statement);
    // Only this block's app: other files' live tests write lines too.
    await ch.query("DELETE FROM errors.logs WHERE app_num = 9");
    await ch.query("DELETE FROM errors.logs_volume WHERE app_num = 9");
    // A day ago, so the table's TTL (14 days) keeps the lines whenever the
    // tests run.
    const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 19);
    const line = (n: number, over: Record<string, unknown>) => ({
      app_num: 9,
      id: String(n),
      ts: `${day.replace("T", " ")}.123456789`,
      severity_number: 9,
      severity_text: "",
      body: "",
      service: "api",
      environment: "production",
      release: "1.0.0",
      source: "json",
      trace_id: "",
      span_id: "",
      attributes: {},
      bytes: 10,
      retention_days: 14,
      ...over,
    });
    await ch.insert("errors.logs", [
      line(1, {
        body: "GET /api/users 500 Timeout after 30s",
        severity_number: 17,
        attributes: { "http.status_code": "500", "user.id": "7" },
      }),
      line(2, {
        body: "healthz ok",
        attributes: { "http.status_code": "200" },
      }),
      line(3, {
        body: "50%_off coupon applied",
        severity_number: 13,
        service: "shop",
      }),
      line(4, {
        body: "payment declined for order 4821",
        severity_number: 18,
        severity_text: "payment-failed",
        service: "shop",
        attributes: { "user.name": "Ada Lovelace" },
      }),
    ]);
  });

  it("finds the same lines the search box describes", async () => {
    const { logWhere, parseLogQuery } = await import("./log-query");
    const cases: Array<[string, number]> = [
      ["timeout", 1],
      ["-healthz", 3],
      ["service:api", 2],
      ["http.status_code:>=500", 1],
      ["has:user.id", 1],
      ["-has:user.id", 3],
      ["level:error", 2],
      ["level:>=warn", 3],
      ['"50%_off"', 1],
      ["50%", 1],
      ["/time(d)? ?out/i", 1],
      ["/(?i)TIMEOUT/", 1],
      ['user.name:"Ada Lovelace"', 1],
      ["level:payment-failed", 1],
      ["healthz OR coupon", 2],
      ["service:sh*", 2],
      ["http.status_code:/^5/", 1],
      ["env:production", 4],
    ];
    for (const [q, want] of cases) {
      const parsed = parseLogQuery(q);
      if (!parsed.ok) throw new Error(`${q}: ${parsed.error}`);
      const w = logWhere(parsed.query);
      const rows = await ch.query<{ c: string }>(
        `SELECT count() AS c FROM errors.logs WHERE app_num = 9 AND ${w.sql}`,
        w.params,
      );
      expect(Number(rows[0].c), q).toBe(want);
    }
  });

  it("masks what varies into a pattern, and sums volume as lines arrive", async () => {
    const rows = await ch.query<{ pattern: string; lines: string }>(
      `SELECT pattern, count() AS lines FROM errors.logs
       WHERE app_num = 9 AND body LIKE 'payment%' GROUP BY pattern`,
    );
    expect(rows).toEqual([
      { pattern: "payment declined for order <*>", lines: "1" },
    ]);
    const volume = await ch.query<{ r: number; lines: string }>(
      `SELECT severity_range AS r, sum(lines) AS lines FROM errors.logs_volume
       WHERE app_num = 9 GROUP BY r ORDER BY r`,
    );
    expect(volume.map((v) => [v.r, Number(v.lines)])).toEqual([
      [3, 1],
      [4, 1],
      [5, 2],
    ]);
  });
});

/*
 * src/lib/logs.ts against the real tables. Here rather than in a file of
 * its own: other blocks above empty errors.events and errors.logs, and
 * blocks of one file run one after another.
 */
describe.skipIf(!url)("The logs data layer (step 18)", () => {
  // App numbers no other test here sends lines or events for.
  const WEB = 61;
  const API = 62;
  const OTHER = 63;
  const TAIL = 64;
  const MANY = 65;
  const CTX = 66;
  const NUMS = [WEB, API, OTHER, TAIL, MANY, CTX];
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  // A whole hour a little in the past: ranges ending there hold every line.
  const T = Math.floor(Date.now() / HOUR) * HOUR - HOUR;
  const TRACE = "aaaa0000aaaa0000aaaa0000aaaa0000";
  const web = { id: "lw", num: WEB, slug: "web" };
  const api = { id: "la", num: API, slug: "api" };
  const other = { id: "lo", num: OTHER, slug: "other" };
  const tail = { id: "lt", num: TAIL, slug: "tail" };
  const many = { id: "lm", num: MANY, slug: "many" };
  const ctx = { id: "lc", num: CTX, slug: "ctx" };
  let ch: ChClient;
  let handle: ReturnType<typeof testDb>;
  let logs: typeof import("./logs");
  let chNow = 0;

  /** A time as ClickHouse reads a DateTime64(9): the ms, then six more digits. */
  function chTime(ms: number, ns = 0): string {
    const d = new Date(ms).toISOString();
    return `${d.slice(0, 10)} ${d.slice(11, 23)}${String(ns).padStart(6, "0")}`;
  }

  function line(
    num: number,
    id: number,
    ms: number,
    over: Record<string, unknown> = {},
  ) {
    return {
      app_num: num,
      id: String(id),
      ts: chTime(ms, 123_456),
      severity_number: 9,
      severity_text: "",
      body: `line ${id}`,
      service: "api",
      environment: "production",
      release: "1.0.0",
      source: "json",
      trace_id: "",
      span_id: "",
      attributes: {},
      bytes: 10,
      retention_days: 30,
      ...over,
    };
  }

  /** The public id of a seeded line. */
  const idOf = (ms: number, id: number) =>
    `${BigInt(ms) * BigInt(1_000_000) + BigInt(123_456)}-${id.toString(16).padStart(16, "0")}`;

  const W1 = T - 10 * MIN;
  const TIE = T - 20 * MIN;
  const A1 = T - 30 * MIN;
  const W5 = T - 3 * HOUR;
  const A2 = T - 5 * HOUR;
  const W6 = T - 2 * DAY;
  const W7 = T - 10 * DAY;

  /** Every web and api line, newest first, as a search finds them. */
  const NEWEST = [
    idOf(W1, 101),
    idOf(TIE, 104),
    idOf(TIE, 103),
    idOf(TIE, 102),
    idOf(A1, 201),
    idOf(W5, 105),
    idOf(A2, 202),
    idOf(W6, 106),
    idOf(W7, 107),
  ];

  const clean = async () => {
    for (const table of ["errors.logs", "errors.logs_volume", "errors.events"])
      await ch.query(
        `DELETE FROM ${table} WHERE app_num IN {nums:Array(UInt32)}`,
        { nums: NUMS },
      );
  };

  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    for (const statement of readFileSync("intake/schema.sql", "utf8")
      .replace(/--.*$/gm, "")
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s !== ""))
      await ch.query(statement);
    await clean();
    logs = await import("./logs");
    handle = testDb();
    const { ensureOwnTeam } = await import("./teams");
    ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
    const { app, issue, issueHash, schemaItem } = await import("@/db/schema");
    for (const a of [web, api, other, tail, many, ctx])
      handle.db
        .insert(app)
        .values({ ...a, teamId: "u1", name: a.slug, createdAt: T })
        .run();
    handle.db
      .insert(schemaItem)
      .values({
        id: "si-pay",
        appId: web.id,
        kind: "level",
        key: "payment-failed",
        label: "Payment failed",
        severity: 18,
        kept: true,
        createdAt: T,
        updatedAt: T,
      })
      .run();
    for (const [id, num, hash] of [
      ["lis1", 1, "777"],
      ["lis2", 2, "780"],
    ] as const) {
      handle.db
        .insert(issue)
        .values({
          id,
          appId: web.id,
          num,
          title: `Error ${hash}`,
          firstSeen: T - DAY,
          lastSeen: T,
          createdAt: T,
        })
        .run();
      handle.db
        .insert(issueHash)
        .values({ appId: web.id, groupHash: hash, issueId: id })
        .run();
    }
    const event = (
      n: number,
      num: number,
      hash: string,
      ms: number,
      over: Record<string, unknown> = {},
    ) =>
      row(n, hash, {
        app_num: num,
        event_id: `00000000-0000-4000-8000-${String(6100 + n).padStart(12, "0")}`,
        ts: ms,
        received: ms,
        environment: "production",
        trace_id: "",
        ...over,
      });
    await ch.insert("errors.events", [
      event(1, WEB, "777", W1 - MIN, { trace_id: TRACE }),
      event(2, API, "778", W1, { trace_id: TRACE }),
      event(3, WEB, "779", W1, {
        trace_id: "bbbb0000bbbb0000bbbb0000bbbb0000",
      }),
      event(4, WEB, "780", W5 + MIN),
    ]);
    await ch.insert("errors.logs", [
      line(WEB, 101, W1, {
        body: "GET /api/users 500 timeout after 30s",
        severity_number: 17,
        trace_id: TRACE,
        attributes: { "http.status_code": "500", "http.route": "/api/users" },
      }),
      // Three lines at one nanosecond: their ids order them.
      line(WEB, 103, TIE, { body: "tick" }),
      line(WEB, 102, TIE, { body: "tick" }),
      line(WEB, 104, TIE, { body: "tick" }),
      line(WEB, 105, W5, {
        body: "payment declined for order 4821",
        severity_number: 18,
        severity_text: "payment-failed",
        service: "worker",
        attributes: { "user.id": "7", blob: "x".repeat(600) },
      }),
      line(WEB, 106, W6, {
        body: "payment declined for order 99",
        severity_number: 18,
        severity_text: "payment-failed",
        service: "worker",
      }),
      line(WEB, 107, W7, {
        body: "WARN disk 91% full",
        severity_number: 13,
        severity_text: "WARN",
        service: "worker",
        environment: "staging",
      }),
      line(API, 201, A1, {
        body: "user 7 logged in",
        severity_text: "info",
        trace_id: TRACE,
        attributes: { "http.status_code": "200" },
      }),
      line(API, 202, A2, { body: "user 8 logged in", severity_number: 5 }),
      line(OTHER, 301, T - 15 * MIN, { body: "another team's timeout" }),
      // Sixty lines a second apart, every tenth of another service.
      ...Array.from({ length: 60 }, (_, i) =>
        line(CTX, 1000 + i, T - 2 * HOUR + i * 1000, {
          service: i % 10 === 5 ? "elsewhere" : "ctx",
        }),
      ),
    ]);
    await ch.query(
      `INSERT INTO errors.logs (app_num, id, ts, severity_number, severity_text,
         body, service, environment, release, source, trace_id, span_id,
         attributes, bytes, retention_days)
       SELECT {app:UInt32}, number + 1,
         fromUnixTimestamp64Milli({t:Int64}) - toIntervalMillisecond(number),
         9, '', concat('bulk ', toString(number)), 'bulk', 'production', '',
         'json', '', '', map('k', toString(number % 3)), 10, 30
       FROM numbers(100001)`,
      { app: MANY, t: T - MIN },
    );
    const [clock] = await ch.query<{ now: string }>(
      "SELECT toUnixTimestamp64Milli(now64(3)) AS now",
    );
    chNow = Number(clock.now);
  });

  afterAll(async () => {
    await clean();
  });

  const range = { from: T - 14 * DAY, to: T, now: T };

  it("searches newest first and pages by time then id, ties and all", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Awaited<ReturnType<typeof logs.searchLogs>> =
        await logs.searchLogs(handle.db, {
          apps: [web, api],
          ...range,
          limit: 2,
          cursor,
        });
      seen.push(...page.logs.map((l) => l.id));
      cursor = page.cursor;
      pages++;
    } while (cursor !== null);
    expect(seen).toEqual(NEWEST);
    expect(pages).toBe(5);
    const all = await logs.searchLogs(handle.db, {
      apps: [web, api],
      ...range,
    });
    expect(all.logs.map((l) => l.id)).toEqual(NEWEST);
    expect(all.cursor).toBeNull();
    // Another app's lines are never read.
    expect(all.logs.some((l) => l.body.includes("another team"))).toBe(false);
  });

  it("answers the resource the CLI and the SDK docs build on", async () => {
    const { logs: found } = await logs.searchLogs(handle.db, {
      apps: [web, api],
      ...range,
    });
    const byId = new Map(found.map((l) => [l.id, l]));
    expect(byId.get(idOf(W1, 101))).toEqual({
      id: idOf(W1, 101),
      appId: "lw",
      appSlug: "web",
      time: `${new Date(W1).toISOString().slice(0, 23)}123456Z`,
      severity: 17,
      level: "error",
      levelLabel: "Error",
      body: "GET /api/users 500 timeout after 30s",
      service: "api",
      environment: "production",
      release: "1.0.0",
      source: "json",
      traceId: TRACE,
      spanId: "",
      attributes: { "http.status_code": "500", "http.route": "/api/users" },
      pattern: expect.stringMatching(/^\d+$/),
    });
    expect(byId.get(idOf(W5, 105))).toMatchObject({
      level: "payment-failed",
      levelLabel: "Payment failed",
    });
    expect(byId.get(idOf(W7, 107))).toMatchObject({
      level: "WARN",
      levelLabel: "Warning",
    });
    expect(byId.get(idOf(A2, 202))).toMatchObject({
      level: "debug",
      levelLabel: "Debug",
      appSlug: "api",
    });
  });

  it("finds what the search box and the filter bar ask", async () => {
    const ids = async (q: string, over: Record<string, unknown> = {}) =>
      (
        await logs.searchLogs(handle.db, {
          apps: [web, api],
          ...range,
          query: logs.readLogSearch(q),
          ...over,
        })
      ).logs.map((l) => l.id);
    expect(await ids("service:worker level:error")).toEqual([
      idOf(W5, 105),
      idOf(W6, 106),
    ]);
    expect(await ids("", { environment: "staging" })).toEqual([idOf(W7, 107)]);
    expect(await ids("timeout OR logged")).toEqual([
      idOf(W1, 101),
      idOf(A1, 201),
      idOf(A2, 202),
    ]);
    expect(await ids("level:payment-failed")).toHaveLength(2);
    // The last hour only: the range bounds what is read.
    expect(await ids("", { from: T - HOUR, to: T })).toEqual(
      NEWEST.slice(0, 5),
    );
    // An attribute named as Object's members do is an attribute.
    expect(await ids("constructor:x")).toEqual([]);
    expect(await ids("-has:constructor")).toHaveLength(NEWEST.length);
    // JavaScript reads \Z, RE2 does not: a 400 that says so, not a 503.
    const { ApiError } = await import("./api");
    const refused = await ids("/line\\Z/").catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ApiError);
    expect([
      (refused as InstanceType<typeof ApiError>).status,
      (refused as Error).message,
    ]).toEqual([400, logs.LOGS_BAD_REGEX]);
  });

  it("holds every query to 1 GB of memory, past which it is too broad", async () => {
    // The client sends it with every read (READ_SETTINGS), so none of the
    // statements here names it.
    const [r] = await ch.query<{ m: string }>(
      `SELECT getSetting('max_memory_usage') AS m`,
    );
    expect(Number(r.m)).toBe(logs.QUERY_MEMORY);
    expect(Number(r.m)).toBe(1_000_000_000);
    // A query that needs more than that is stopped (code 241), which
    // read() answers as too broad.
    const err = await ch
      .query(`SELECT groupArray(toString(number)) FROM numbers(200000000)`)
      .catch((e: unknown) => String(e));
    expect(err).toMatch(/Code: 241/);
  });

  it("tails lines as ClickHouse wrote them, none missed or shown twice", async () => {
    const at = (ms: number) => chTime(ms).slice(0, 23);
    // Three lines written at one millisecond, one five minutes later.
    await ch.insert("errors.logs", [
      line(TAIL, 3, T, { observed: at(chNow - 10 * MIN) }),
      line(TAIL, 1, T, { observed: at(chNow - 10 * MIN) }),
      line(TAIL, 2, T, { observed: at(chNow - 10 * MIN) }),
      line(TAIL, 9, T, { observed: at(chNow - 5 * MIN) }),
    ]);
    const first = await logs.tailLogs(handle.db, { apps: [tail], limit: 2 });
    expect(first.logs.map((l) => l.body)).toEqual(["line 3", "line 9"]);
    // Nothing new: the same token back.
    const quiet = await logs.tailLogs(handle.db, {
      apps: [tail],
      after: first.after,
    });
    expect(quiet).toEqual({ logs: [], after: first.after });
    // Five more at one millisecond, one not yet settled, one just settled.
    await ch.insert("errors.logs", [
      ...[22, 20, 24, 21, 23].map((id) =>
        line(TAIL, id, T, {
          observed: at(chNow - logs.TAIL_SETTLE_MS - 1_000),
        }),
      ),
      line(TAIL, 40, T, { observed: at(chNow + 10 * MIN) }),
      line(TAIL, 30, T, { observed: at(chNow - logs.TAIL_SETTLE_MS - 500) }),
    ]);
    const shown: string[] = [];
    let after = first.after;
    let calls = 0;
    for (;;) {
      const next = await logs.tailLogs(handle.db, {
        apps: [tail],
        after,
        limit: 2,
      });
      calls++;
      if (next.logs.length === 0) {
        expect(next.after).toBe(after);
        break;
      }
      shown.push(...next.logs.map((l) => l.body));
      after = next.after;
    }
    expect(shown).toEqual([
      "line 20",
      "line 21",
      "line 22",
      "line 23",
      "line 24",
      "line 30",
    ]);
    expect(calls).toBe(4);
    // A tail with a search follows only the lines that match.
    const some = await logs.tailLogs(handle.db, {
      apps: [tail],
      after: first.after,
      query: logs.readLogSearch('"line 2"'),
    });
    expect(some.logs.map((l) => l.body)).toEqual([
      "line 20",
      "line 21",
      "line 22",
      "line 23",
      "line 24",
    ]);
  });

  it("counts volume from the per-minute sums and from the lines alike", async () => {
    const both = { apps: [web, api], ...range };
    const sums = await logs.logVolume(both);
    const read = await logs.logVolume({
      ...both,
      query: logs.readLogSearch("-zzzz"),
    });
    expect(sums.source).toBe("volume");
    expect(read.source).toBe("lines");
    expect(sums.interval).toBe(10_800);
    expect(read).toEqual({ ...sums, source: "lines" });
    expect(sums.total).toBe(9);
    expect(sums.levels).toEqual({
      fatal: 0,
      error: 3,
      warning: 1,
      info: 4,
      debug: 1,
      trace: 0,
    });
    expect(sums.buckets.length).toBeGreaterThanOrEqual(112);
    expect(sums.buckets.reduce((n, b) => n + b.total, 0)).toBe(9);
    const errors = await logs.logVolume({
      ...both,
      query: logs.readLogSearch("level:error"),
    });
    expect(errors.total).toBe(3);
    const hour = await logs.logVolume({ ...both, from: T - HOUR, to: T });
    expect([hour.interval, hour.source, hour.total]).toEqual([60, "volume", 5]);
    expect(hour.buckets).toHaveLength(60);
    const quarter = await logs.logVolume({
      ...both,
      from: T - 25 * MIN,
      to: T - 10 * MIN,
    });
    expect([quarter.interval, quarter.source, quarter.total]).toEqual([
      10,
      "lines",
      3,
    ]);
    expect(quarter.buckets).toHaveLength(90);
    const bulk = await logs.logVolume({ apps: [many], ...range });
    expect(bulk.total).toBe(100_001);
  });

  it("counts facets over the newest lines, and says when it sampled", async () => {
    const facets = await logs.logFacets({ apps: [web, api], ...range });
    expect(facets).toEqual({
      lines: 9,
      sampled: false,
      levels: [
        { level: "error", label: "Error", count: 3 },
        { level: "warning", label: "Warning", count: 1 },
        { level: "info", label: "Info", count: 4 },
        { level: "debug", label: "Debug", count: 1 },
      ],
      apps: [
        { appId: "lw", appSlug: "web", count: 7 },
        { appId: "la", appSlug: "api", count: 2 },
      ],
      services: [
        { value: "api", count: 6 },
        { value: "worker", count: 3 },
      ],
      environments: [
        { value: "production", count: 8 },
        { value: "staging", count: 1 },
      ],
      attributes: [
        {
          key: "http.status_code",
          count: 2,
          values: [
            { value: "200", count: 1 },
            { value: "500", count: 1 },
          ],
        },
        { key: "blob", count: 1, values: [] },
        {
          key: "http.route",
          count: 1,
          values: [{ value: "/api/users", count: 1 }],
        },
        { key: "user.id", count: 1, values: [{ value: "7", count: 1 }] },
      ],
    });
    // 100,001 lines in three minutes: the newest minutes holding 100,000
    // are all of them.
    const bulk = await logs.logFacets({ apps: [many], ...range });
    expect([bulk.lines, bulk.sampled]).toEqual([100_001, false]);
    expect(bulk.attributes).toEqual([
      {
        key: "k",
        count: 100_001,
        values: [
          { value: "0", count: 33_334 },
          { value: "1", count: 33_334 },
          { value: "2", count: 33_333 },
        ],
      },
    ]);
    // Older lines in the range are left out, and it says so; with a
    // search, it is the newest FACET_SAMPLE lines that match.
    const old = T - DAY;
    await ch.insert(
      "errors.logs",
      [1, 2].map((n) =>
        line(MANY, 900_000 + n, old, {
          body: "older",
          attributes: { k: "old" },
        }),
      ),
    );
    try {
      const sampled = await logs.logFacets({ apps: [many], ...range });
      expect([sampled.lines, sampled.sampled]).toEqual([100_001, true]);
      expect(sampled.attributes[0].values.map((v) => v.value)).not.toContain(
        "old",
      );
      const searched = await logs.logFacets({
        apps: [many],
        ...range,
        query: logs.readLogSearch("-zzzz"),
      });
      // 100,003 lines match; the newest 100,000 are read (more only by
      // the lines that share the last one's millisecond).
      expect(searched.sampled).toBe(true);
      expect(searched.lines).toBeGreaterThanOrEqual(100_000);
      expect(searched.lines).toBeLessThan(100_003);
      expect(searched.attributes[0].values.map((v) => v.value)).not.toContain(
        "old",
      );
      // A search the older lines alone match reads all of them.
      const few = await logs.logFacets({
        apps: [many],
        ...range,
        query: logs.readLogSearch("older"),
      });
      expect([few.lines, few.sampled]).toEqual([2, false]);
      expect(few.attributes[0].values).toContainEqual({
        value: "old",
        count: 2,
      });
    } finally {
      await ch.query(
        "DELETE FROM errors.logs WHERE app_num = {app:UInt32} AND id > 900000",
        { app: MANY },
      );
      await ch.query(
        `DELETE FROM errors.logs_volume WHERE app_num = {app:UInt32}
           AND minute = toStartOfMinute(fromUnixTimestamp64Milli({at:Int64}))`,
        { app: MANY, at: old },
      );
    }
  });

  it("groups lines into patterns with their newest line and level mix", async () => {
    const { patterns } = await logs.logPatterns({
      apps: [web, api],
      ...range,
    });
    expect(patterns.map((p) => p.count)).toEqual([3, 2, 2, 1, 1]);
    expect(patterns[0]).toMatchObject({
      text: "tick",
      sample: "tick",
      count: 3,
    });
    const payment = patterns.find(
      (p) => p.text === "payment declined for order <*>",
    )!;
    expect(payment).toMatchObject({
      sample: "payment declined for order 4821",
      sampleId: idOf(W5, 105),
      sampleAppId: "lw",
      count: 2,
      firstSeen: new Date(W6).toISOString(),
      levels: { error: 2, info: 0 },
    });
    expect(payment.lastSeen).toBe(
      `${new Date(W5).toISOString().slice(0, 23)}123456Z`,
    );
    const users = patterns.find((p) => p.text === "user <*> logged in")!;
    expect(users).toMatchObject({
      sample: "user 7 logged in",
      sampleAppId: "la",
      levels: { info: 1, debug: 1 },
    });
    // A pattern's hash finds its lines.
    const found = await logs.searchLogs(handle.db, {
      apps: [web, api],
      ...range,
      query: logs.readLogSearch(`pattern:${payment.hash}`),
    });
    expect(found.logs.map((l) => l.id)).toEqual([idOf(W5, 105), idOf(W6, 106)]);
    const one = await logs.logPatterns({
      apps: [web, api],
      ...range,
      limit: 1,
    });
    expect(one.patterns).toHaveLength(1);
    const bulk = await logs.logPatterns({ apps: [many], ...range });
    expect(bulk.patterns.map((p) => [p.text, p.count])).toEqual([
      ["bulk <*>", 100_001],
    ]);
  });

  it("reads one line by id within its app, with the lines around it", async () => {
    const one = await logs.getLog(handle.db, web, idOf(W5, 105));
    expect(one).toMatchObject({ body: "payment declined for order 4821" });
    expect(await logs.getLog(handle.db, api, idOf(W5, 105))).toBeNull();
    expect(await logs.getLog(handle.db, web, "nonsense")).toBeNull();
    // The middle of three lines at one nanosecond.
    const tie = await logs.getLog(handle.db, web, idOf(TIE, 103));
    const around = await logs.logContext(handle.db, web, tie!);
    expect(around.before.map((l) => l.id)).toEqual([idOf(TIE, 102)]);
    expect(around.after.map((l) => l.id)).toEqual([
      idOf(TIE, 104),
      idOf(W1, 101),
    ]);
    // 25 either side, of its service only, oldest first.
    const mid = await logs.getLog(
      handle.db,
      ctx,
      idOf(T - 2 * HOUR + 30_000, 1030),
    );
    const near = await logs.logContext(handle.db, ctx, mid!);
    const nums = (list: { body: string }[]) =>
      list.map((l) => Number(l.body.slice(5)) - 1000);
    expect(nums(near.before)).toEqual(
      Array.from({ length: 30 }, (_, i) => i)
        .filter((i) => i % 10 !== 5)
        .slice(-25),
    );
    expect(nums(near.after)).toEqual(
      Array.from({ length: 29 }, (_, i) => i + 31)
        .filter((i) => i % 10 !== 5)
        .slice(0, 25),
    );
  });

  it("links a line to its trace's issues, and an issue to its logs", async () => {
    const issues = await logs.traceIssues(
      handle.db,
      [web, api],
      TRACE.toUpperCase(),
      W1,
    );
    expect(issues.map((i) => [i.issue.id, i.app.slug])).toEqual([
      ["lis1", "web"],
    ]);
    expect(await logs.traceIssues(handle.db, [web], "", W1)).toEqual([]);
    expect(
      await logs.traceIssues(handle.db, [web], TRACE, W1 - 3 * DAY),
    ).toEqual([]);
    const traced = await logs.issueLogs(handle.db, web, ["777"], {
      apps: [web, api],
    });
    expect(traced.by).toBe("trace");
    expect(traced.event?.traceId).toBe(TRACE);
    expect(traced.logs.map((l) => l.id)).toEqual([
      idOf(A1, 201),
      idOf(W1, 101),
    ]);
    const own = await logs.issueLogs(handle.db, web, ["777"]);
    expect(own.logs.map((l) => l.id)).toEqual([idOf(W1, 101)]);
    const before = await logs.issueLogs(handle.db, web, ["780"]);
    expect(before.by).toBe("before");
    expect(before.logs.map((l) => l.id)).toEqual([idOf(W5, 105)]);
    const asked = await logs.issueLogs(handle.db, web, ["777", "780"], {
      eventId: "00000000-0000-4000-8000-000000006104",
    });
    expect(asked.event?.id).toBe("00000000000040008000000000006104");
    expect(asked.by).toBe("before");
    expect(await logs.issueLogs(handle.db, web, [])).toEqual({
      event: null,
      by: null,
      logs: [],
    });
  });
});

describe.skipIf(!url)("The logs API over real lines (step 18)", () => {
  // App numbers no other test here sends lines for.
  const NUMS = [67, 68];
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const T = Math.floor(Date.now() / HOUR) * HOUR - HOUR;
  let ch: ChClient;
  let secret = "";
  const ns = (ms: number, extra: number) =>
    (BigInt(ms) * BigInt(1_000_000) + BigInt(extra)).toString();
  const chTime = (ms: number, extra = 0) => {
    const d = new Date(ms).toISOString();
    return `${d.slice(0, 10)} ${d.slice(11, 23)}${String(extra).padStart(6, "0")}`;
  };
  const line = (num: number, id: number, ms: number, over = {}) => ({
    app_num: num,
    id: String(id),
    ts: chTime(ms, 7),
    severity_number: 9,
    severity_text: "",
    body: `line ${id}`,
    service: "api",
    environment: "production",
    release: "",
    source: "otlp",
    trace_id: "",
    span_id: "",
    attributes: { route: "/pay" },
    bytes: 10,
    retention_days: 30,
    // Written minutes ago, in id order: settled, and in the tail's hour.
    observed: chTime(Date.now() - 10 * MIN + id * 1_000).slice(0, 23),
    ...over,
  });
  const idOf = (ms: number, id: number) =>
    `${ns(ms, 7)}-${id.toString(16).padStart(16, "0")}`;

  async function get(
    path: string,
    route: (request: Request, ctx: never) => Promise<Response>,
    params: Record<string, string> = {},
  ) {
    const res = await route(
      new Request(`https://statoss.test/api/v1/${path}`, {
        headers: { authorization: `Bearer ${secret}` },
      }),
      { params: Promise.resolve(params) } as never,
    );
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
    };
  }

  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    process.env.BETTER_AUTH_SECRET ??=
      "a-test-secret-long-enough-for-better-auth";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    const handle = testDb();
    (globalThis as { __statossDb?: unknown }).__statossDb = handle;
    const { ensureOwnTeam } = await import("./teams");
    ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
    const { app } = await import("@/db/schema");
    for (const [id, num, slug] of [
      ["ar67", 67, "pay"],
      ["ar68", 68, "jobs"],
    ] as const)
      handle.db
        .insert(app)
        .values({ id, teamId: "u1", num, name: slug, slug, createdAt: T })
        .run();
    const { createApiKey } = await import("./api-keys");
    const made = createApiKey(
      handle.db,
      {
        userId: "u1",
        name: "CLI",
        access: "write",
        pageId: null,
        createdBy: "u1",
      },
      T,
    );
    if ("error" in made) throw new Error(made.error);
    secret = made.secret;
    await ch.query(
      "DELETE FROM errors.logs WHERE app_num IN {nums:Array(UInt32)}",
      { nums: NUMS },
    );
    await ch.query(
      "DELETE FROM errors.logs_volume WHERE app_num IN {nums:Array(UInt32)}",
      { nums: NUMS },
    );
    await ch.insert("errors.logs", [
      line(67, 1, T - 5 * MIN, {
        body: "POST /pay 502 upstream timed out",
        severity_number: 17,
      }),
      line(67, 2, T - 4 * MIN),
      line(67, 3, T - 3 * MIN, { service: "worker" }),
      line(68, 4, T - 2 * MIN, { body: "job 4 done" }),
    ]);
  });

  afterAll(async () => {
    await ch.query(
      "DELETE FROM errors.logs WHERE app_num IN {nums:Array(UInt32)}",
      { nums: NUMS },
    );
    await ch.query(
      "DELETE FROM errors.logs_volume WHERE app_num IN {nums:Array(UInt32)}",
      { nums: NUMS },
    );
  });

  it("searches, tails and reads lines through the routes", async () => {
    const routes = {
      logs: (await import("@/app/api/v1/logs/route")).GET,
      tail: (await import("@/app/api/v1/logs/tail/route")).GET,
      line: (await import("@/app/api/v1/logs/[logId]/route")).GET,
      volume: (await import("@/app/api/v1/logs/volume/route")).GET,
      facets: (await import("@/app/api/v1/logs/facets/route")).GET,
      patterns: (await import("@/app/api/v1/logs/patterns/route")).GET,
    };
    const span = `from=${T - HOUR}&to=${T}`;
    const bodies = (b: Record<string, unknown>) =>
      (b.logs as Array<{ body: string }>).map((l) => l.body);
    const all = await get(`logs?${span}&limit=3`, routes.logs);
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(bodies(all.body)).toEqual(["job 4 done", "line 3", "line 2"]);
    const rest = await get(
      `logs?${span}&limit=3&cursor=${String(all.body.cursor)}`,
      routes.logs,
    );
    expect(bodies(rest.body)).toEqual(["POST /pay 502 upstream timed out"]);
    expect(rest.body.cursor).toBeNull();
    const searched = await get(
      `logs?${span}&apps=pay&q=${encodeURIComponent("level:error timed")}`,
      routes.logs,
    );
    expect(bodies(searched.body)).toEqual(["POST /pay 502 upstream timed out"]);
    const tail = await get("logs/tail?app=pay&limit=2", routes.tail);
    expect(bodies(tail.body)).toEqual(["line 2", "line 3"]);
    const after = await get(
      `logs/tail?app=pay&after=${String(tail.body.after)}`,
      routes.tail,
    );
    expect(after.body.logs).toEqual([]);
    const one = await get(`logs/${idOf(T - 4 * MIN, 2)}?app=pay`, routes.line, {
      logId: idOf(T - 4 * MIN, 2),
    });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body).toMatchObject({
      body: "line 2",
      appSlug: "pay",
      issues: [],
      context: {
        before: [{ body: "POST /pay 502 upstream timed out" }],
        after: [],
      },
    });
    const volume = await get(`logs/volume?${span}`, routes.volume);
    expect(volume.body).toMatchObject({
      source: "volume",
      interval: 60,
      total: 4,
      levels: { error: 1, info: 3 },
    });
    const facets = await get(`logs/facets?${span}&apps=pay`, routes.facets);
    expect(facets.body).toMatchObject({
      lines: 3,
      services: [
        { value: "api", count: 2 },
        { value: "worker", count: 1 },
      ],
      attributes: [{ key: "route", values: [{ value: "/pay", count: 3 }] }],
    });
    const patterns = await get(`logs/patterns?${span}`, routes.patterns);
    expect(
      (patterns.body.patterns as Array<{ text: string; count: number }>).map(
        (p) => [p.text, p.count],
      ),
    ).toEqual(
      expect.arrayContaining([
        ["line <*>", 2],
        ["job <*> done", 1],
      ]),
    );
  });
});

/*
 * The Logs area's reads (step 18): paging older from a listed line, live
 * tail from the page's token, "Only this" and "Hide this" on a pattern, an
 * open line's neighbours, and which apps have never sent a line.
 */
describe.skipIf(!url)("The Logs area (step 18)", () => {
  // App numbers no other test here sends lines for.
  const WEB = { id: "aw", num: 81, slug: "web" };
  const API = { id: "aa", num: 82, slug: "api" };
  const QUIET = { id: "aq", num: 83, slug: "quiet" };
  const NUMS = [WEB.num, API.num, QUIET.num];
  const now = Date.now();
  const base = now - 10 * 60_000;
  let ch: ChClient;
  let handle: ReturnType<typeof testDb>;
  let logs: typeof import("./logs");
  let id = 1;

  /** ClickHouse's DateTime64(9) as text, in UTC. */
  function chTime(ms: number, ns: number): string {
    const iso = new Date(ms).toISOString();
    return `${iso.slice(0, 10)} ${iso.slice(11, 23)}${String(ns).padStart(6, "0")}`;
  }

  function line(app: number, ms: number, over: Record<string, unknown> = {}) {
    const n = id++;
    return {
      app_num: app,
      id: String(n),
      ts: chTime(ms, n),
      severity_number: 9,
      severity_text: "info",
      body: `request ${n} took ${n * 10} ms`,
      service: "api",
      environment: "production",
      release: "1.0.0",
      source: "otlp",
      trace_id: "",
      span_id: "",
      attributes: { "http.status_code": "200", route: "/checkout" },
      bytes: 40,
      retention_days: 14,
      ...over,
    };
  }

  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    for (const statement of readFileSync("intake/schema.sql", "utf8")
      .replace(/--.*$/gm, "")
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s !== ""))
      await ch.query(statement);
    for (const table of ["errors.logs", "errors.logs_volume"])
      await ch.query(
        `DELETE FROM ${table} WHERE app_num IN {nums:Array(UInt32)}`,
        { nums: NUMS },
      );
    handle = testDb();
    logs = await import("./logs");
    await ch.insert("errors.logs", [
      ...Array.from({ length: 12 }, (_, i) => line(WEB.num, base + i * 1000)),
      line(WEB.num, base + 20_000, {
        severity_number: 17,
        severity_text: "error",
        body: "payment failed for order 77",
        service: "checkout",
        attributes: { "http.status_code": "502" },
      }),
      line(API.num, base + 30_000, {
        severity_number: 13,
        severity_text: "warn",
        body: "slow query 3",
        environment: "staging",
      }),
    ]);
  });

  it("knows which apps have never sent a line", async () => {
    const { appsWithLogs } = await import("./logs-area");
    const seen = await appsWithLogs([WEB, API, QUIET]);
    expect(seen && [...seen].sort()).toEqual([WEB.num, API.num]);
  });

  it("pages older from the last listed line without repeating one", async () => {
    const scope = {
      apps: [WEB],
      query: logs.readLogSearch("level:info"),
      from: now - 3_600_000,
      to: now,
    };
    const first = await logs.searchLogs(handle.db, { ...scope, limit: 5 });
    expect(first.logs.map((l) => l.body.split(" ")[1])).toEqual([
      "12",
      "11",
      "10",
      "9",
      "8",
    ]);
    const next = await logs.searchLogs(handle.db, {
      ...scope,
      limit: 5,
      cursor: logs.cursorBefore(first.logs[4].id),
    });
    expect(next.logs.map((l) => l.body.split(" ")[1])).toEqual([
      "7",
      "6",
      "5",
      "4",
      "3",
    ]);
    expect(next.cursor).not.toBeNull();
    expect(logs.cursorBefore("not a line")).toBeNull();
  });

  it("shows only a pattern's lines, or leaves them out", async () => {
    const scope = { apps: [WEB, API], from: now - 3_600_000, to: now, now };
    const { patterns } = await logs.logPatterns(scope);
    expect(patterns[0]).toMatchObject({
      text: "request <*> took <*> ms",
      count: 12,
    });
    const only = await logs.searchLogs(handle.db, {
      ...scope,
      query: logs.readLogSearch(`pattern:${patterns[0].hash}`),
      limit: 100,
    });
    expect(only.logs).toHaveLength(12);
    const hidden = await logs.searchLogs(handle.db, {
      ...scope,
      query: logs.readLogSearch(`-pattern:${patterns[0].hash}`),
      limit: 100,
    });
    expect(hidden.logs.map((l) => l.body)).toEqual([
      "slow query 3",
      "payment failed for order 77",
    ]);
  });

  it("opens a line with the lines either side of it in its service", async () => {
    const page = await logs.searchLogs(handle.db, {
      apps: [WEB],
      query: logs.readLogSearch('"request 6 "'),
      from: now - 3_600_000,
      to: now,
    });
    const opened = await logs.getLog(handle.db, WEB, page.logs[0].id);
    expect(opened?.attributes).toEqual({
      "http.status_code": "200",
      route: "/checkout",
    });
    const around = await logs.logContext(handle.db, WEB, opened!);
    expect(around.before.map((l) => l.body.split(" ")[1])).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    expect(around.after.map((l) => l.body.split(" ")[1]).slice(0, 2)).toEqual([
      "7",
      "8",
    ]);
    // The checkout service's line is not its neighbour.
    expect(around.after.every((l) => l.service === "api")).toBe(true);
  });

  // Last: the lines it writes fall in the other tests' range.
  it("tails from the page's token: only lines written after it", async () => {
    const scope = { apps: [WEB, API], query: logs.readLogSearch("") };
    // The lines above settle first, as a page's would have.
    await new Promise((r) => setTimeout(r, logs.TAIL_SETTLE_MS + 100));
    // The page asks for one line: it wants only the token.
    const start = await logs.tailLogs(handle.db, { ...scope, limit: 1 });
    expect(start.logs).toHaveLength(1);
    await ch.insert("errors.logs", [
      line(WEB.num, Date.now(), { body: "fresh one" }),
      line(API.num, Date.now(), { body: "fresh two" }),
    ]);
    // A line shows once ClickHouse has held it for the settle time.
    await new Promise((r) => setTimeout(r, logs.TAIL_SETTLE_MS + 300));
    const next = await logs.tailLogs(handle.db, {
      ...scope,
      after: start.after,
    });
    expect(next.logs.map((l) => l.body).sort()).toEqual([
      "fresh one",
      "fresh two",
    ]);
    const again = await logs.tailLogs(handle.db, {
      ...scope,
      after: next.after,
    });
    expect(again.logs).toEqual([]);
  }, 15_000);
});
