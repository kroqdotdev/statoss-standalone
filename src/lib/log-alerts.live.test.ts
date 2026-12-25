import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { alert, logAlertRule, statusPage, type App } from "@/db/schema";
import { clickhouse, setClickHouseForTests, type ChClient } from "./clickhouse";
import { testDb } from "./test-db";

/**
 * Log alerts, log widgets and logs usage against a real ClickHouse, with
 * intake/schema.sql applied to an empty server. Skipped unless
 * CLICKHOUSE_TEST_URL is set (see src/lib/clickhouse.live.test.ts):
 *
 *   CLICKHOUSE_TEST_URL=http://localhost:18123 pnpm vitest run log-alerts.live
 *
 * It writes lines for apps 1, 2 and 3 only, which the other live tests leave
 * alone, and times them around now, since a rule's window follows when
 * ClickHouse wrote a line.
 */

const url = process.env.CLICKHOUSE_TEST_URL;

const MIN = 60_000;

function chTime(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").replace("Z", "");
}

describe.skipIf(!url)("Log alerts, widgets and usage (step 18)", () => {
  let ch: ChClient;
  let handle: ReturnType<typeof testDb>;
  let one: App;
  let two: App;
  /** Now, a little ahead, so lines written in beforeAll are inside every window. */
  let now: number;

  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = url;
    process.env.CLICKHOUSE_USER = "default";
    process.env.BETTER_AUTH_SECRET ??=
      "a-test-secret-long-enough-for-better-auth";
    setClickHouseForTests(undefined);
    ch = clickhouse()!;
    for (const statement of readFileSync("intake/schema.sql", "utf8")
      .replace(/--.*$/gm, "")
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s !== ""))
      await ch.query(statement);
    for (const table of ["logs", "logs_volume", "outcomes"])
      await ch.query(
        `ALTER TABLE errors.${table} DELETE WHERE app_num IN (1, 2, 3) SETTINGS mutations_sync = 1`,
      );

    // The rules read the process's database.
    handle = testDb();
    (globalThis as { __statossDb?: unknown }).__statossDb = handle;
    const { ensureOwnTeam } = await import("./teams");
    ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
    handle.db.update(statusPage).set({ alertOwnerEmail: false }).run();
    const { createApp } = await import("./apps");
    const made = [1, 2].map((i) => {
      const r = createApp(
        handle.db,
        "u1",
        { name: `Logs ${i}`, pageId: "p1" },
        Date.now(),
      );
      if ("error" in r) throw new Error(r.error);
      return r.app;
    });
    [one, two] = made;
    expect([one.num, two.num]).toEqual([1, 2]);

    const start = Date.now();
    const line = (
      n: number,
      over: Record<string, unknown> & { at?: number },
    ) => {
      const { at = start - 60_000, ...rest } = over;
      return {
        app_num: 1,
        id: String(1000 + n),
        ts: chTime(at),
        severity_number: 9,
        severity_text: "",
        body: `line ${n}`,
        service: "api",
        environment: "production",
        release: "1.0.0",
        source: "json",
        trace_id: "",
        span_id: "",
        attributes: {},
        bytes: 100,
        retention_days: 14,
        ...rest,
      };
    };
    await ch.insert("errors.logs", [
      line(1, {
        severity_number: 17,
        body: "GET /checkout 500 timeout",
        attributes: { "http.status_code": "500" },
      }),
      line(2, {
        severity_number: 17,
        body: "GET /cart 502 timeout",
        attributes: { "http.status_code": "502" },
        at: start - 30_000,
      }),
      line(3, {
        severity_number: 18,
        service: "worker",
        body: "job failed",
        environment: "staging",
        attributes: { "http.status_code": "500" },
        at: start - 20_000,
      }),
      line(4, {
        body: "healthz ok",
        attributes: { "http.status_code": "200" },
      }),
      line(5, { body: "healthz ok", service: "worker" }),
      // Written two hours ago: outside a short window, inside a long one.
      line(6, {
        severity_number: 17,
        body: "old timeout",
        at: start - 125 * MIN,
        observed: chTime(start - 120 * MIN),
      }),
      // App 3: a line between two checks' windows (see the windows test).
      line(8, {
        app_num: 3,
        body: "between windows",
        at: start - 90_000,
        observed: chTime(start - 90_000),
      }),
      // App 2: one warning.
      line(7, {
        app_num: 2,
        severity_number: 13,
        body: "slow query",
        at: start - 50_000,
      }),
    ]);
    now = Date.now() + 5_000;
  });

  async function counted(
    rules: Array<{
      appNum: number;
      search: string;
      environments?: string[];
      windowMinutes?: number;
    }>,
  ): Promise<number[]> {
    const { countSql } = await import("./log-alerts");
    const { parseLogQuery } = await import("./log-query");
    const { sql, params } = countSql(
      rules.map((r) => {
        const parsed = parseLogQuery(r.search);
        if (!parsed.ok) throw new Error(parsed.error);
        return {
          appNum: r.appNum,
          query: parsed.query,
          environments: r.environments ?? [],
          windowMinutes: r.windowMinutes ?? 10,
        };
      }),
      now,
    );
    const rows = await ch.query<Record<string, string>>(sql, params);
    expect(rows).toHaveLength(1);
    return rules.map((_, i) => Number(rows[0][`n${i}`]));
  }

  it("counts a line between two windows once the next starts where the last ended", async () => {
    const { countSql } = await import("./log-alerts");
    const { parseLogQuery } = await import("./log-query");
    const parsed = parseLogQuery("");
    if (!parsed.ok) throw new Error(parsed.error);
    const base = {
      appNum: 3,
      query: parsed.query,
      environments: [],
      windowMinutes: 1,
    };
    const count = async (prevEnd?: number) => {
      const { sql, params } = countSql([{ ...base, prevEnd }], now);
      const rows = await ch.query<Record<string, string>>(sql, params);
      return Number(rows[0].n0);
    };
    // The line was written 95 seconds ago: a window back (60 s) misses it,
    // one that starts where the last ended (100 s ago) has it, and a last
    // end more than two windows back is forgotten.
    expect(await count()).toBe(0);
    expect(await count(now - 100_000)).toBe(1);
    expect(await count(now - 3 * MIN)).toBe(0);
  });

  it("counts many rules' searches in one statement, each over its own app, window and environments", async () => {
    expect(
      await counted([
        { appNum: 1, search: "level:error" },
        { appNum: 1, search: "level:error", environments: ["production"] },
        { appNum: 1, search: "timeout" },
        { appNum: 1, search: "timeout", windowMinutes: 180 },
        { appNum: 1, search: "http.status_code:>=500 -service:worker" },
        { appNum: 1, search: "" },
        { appNum: 2, search: "" },
        { appNum: 2, search: "level:error" },
        { appNum: 1, search: '"no such line"' },
        { appNum: 1, search: "healthz OR /fail(ed)?/" },
      ]),
    ).toEqual([3, 2, 2, 3, 2, 5, 1, 0, 0, 3]);
  });

  it("fires match, fewer and absent rules from the counts, with sample lines", async () => {
    const { checkLogRules, createLogRule, defaultLogRuleInput } =
      await import("./log-alerts");
    const make = (a: App, over: Record<string, unknown>) => {
      const r = createLogRule(
        handle.db,
        a,
        { ...defaultLogRuleInput("p1"), ...over } as never,
        now,
      );
      if ("error" in r) throw new Error(r.error);
      return r.view;
    };
    const match = make(one, {
      name: "Timeouts",
      query: "timeout",
      kind: "match",
      threshold: 2,
      windowMinutes: 10,
    });
    const quiet = make(one, {
      name: "Many timeouts",
      query: "timeout",
      kind: "match",
      threshold: 3,
      windowMinutes: 10,
    });
    const fewer = make(two, {
      name: "Too quiet",
      query: "",
      kind: "fewer",
      threshold: 5,
      windowMinutes: 10,
    });
    const absent = make(two, {
      name: "No errors heartbeat",
      query: "level:error",
      kind: "absent",
      windowMinutes: 10,
    });
    // Running rules: fewer and absent have seen their lines before.
    for (const v of [fewer, absent])
      handle.db
        .update(logAlertRule)
        .set({ armedAt: now - 60_000 })
        .where(eq(logAlertRule.id, v.rule.id))
        .run();
    const result = await checkLogRules(ch, handle.db, now);
    expect(result).toEqual({
      checked: 4,
      fired: 3,
      resolved: 0,
      failed: 0,
      refused: 0,
    });
    const alertsOf = (sourceId: string) =>
      handle.db
        .select()
        .from(alert)
        .where(eq(alert.sourceId, sourceId))
        .all()
        .map((a) => ({
          summary: a.summary,
          details: JSON.parse(a.details!).details as Record<string, string>,
        }));
    const [m] = alertsOf(match.source.id);
    expect(m.summary).toBe("Timeouts: 2 lines in 10 minutes");
    expect(m.details.lines).toBe("2");
    // The newest first.
    expect(m.details["line 1"]).toMatch(
      / UTC ERROR api: GET \/cart 502 timeout$/,
    );
    expect(m.details["line 1"]).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC/);
    expect(m.details["line 2"]).toMatch(/GET \/checkout 500 timeout$/);
    expect(m.details["line 3"]).toBeUndefined();
    expect(alertsOf(quiet.source.id)).toEqual([]);
    expect(alertsOf(fewer.source.id)[0]).toMatchObject({
      summary: "Too quiet: 1 line in 10 minutes, fewer than 5",
      details: { lines: "1" },
    });
    expect(alertsOf(fewer.source.id)[0].details["line 1"]).toMatch(
      /slow query$/,
    );
    expect(alertsOf(absent.source.id)[0].summary).toBe(
      "No errors heartbeat: no lines in 10 minutes",
    );
  });

  it("reads log lines into widgets: by level, service, attribute and environment, over time, and as a stream", async () => {
    const { EMPTY_QUERY, runWidget } = await import("./widgets");
    const ctx = { apps: [one, two], env: null, from: now - 30 * MIN, to: now };
    const q = { ...EMPTY_QUERY, measure: "logs" as const };
    const db = handle.db;

    // By level with a search: the lines themselves.
    const levels = await runWidget(
      ch,
      db,
      ctx,
      { ...q, groupBy: "level", search: "-healthz" },
      { rows: true, series: 6 },
    );
    expect(levels.total).toBe(4);
    expect(levels.rows.map((r) => [r.label, r.value])).toEqual([
      ["Error", 3],
      ["Warning", 1],
    ]);
    expect(levels.series.map((s) => [s.label, s.total])).toEqual([
      ["Error", 3],
      ["Warning", 1],
    ]);
    expect(levels.series[0].points.reduce((a, b) => a + b, 0)).toBe(3);

    // By level without one: the volume table, the same numbers.
    const volume = await runWidget(
      ch,
      db,
      ctx,
      { ...q, groupBy: "level" },
      { rows: true },
    );
    expect(volume.total).toBe(6);
    expect(volume.rows.map((r) => [r.label, r.value])).toEqual([
      ["Error", 3],
      ["Info", 2],
      ["Warning", 1],
    ]);

    const services = await runWidget(
      ch,
      db,
      { ...ctx, env: "production" },
      { ...q, groupBy: "service" },
      { rows: true },
    );
    expect(services.rows.map((r) => [r.key, r.value])).toEqual([
      ["api", 4],
      ["worker", 1],
    ]);

    const statuses = await runWidget(
      ch,
      db,
      ctx,
      {
        ...q,
        groupBy: "field",
        field: "http.status_code",
        search: "level:error",
      },
      { rows: true },
    );
    expect(statuses.rows.map((r) => [r.label, r.value])).toEqual([
      ["500", 2],
      ["502", 1],
    ]);

    const number = await runWidget(ch, db, ctx, { ...q, search: "timeout" });
    expect(number.total).toBe(2);

    const stream = await runWidget(
      ch,
      db,
      ctx,
      { ...q, search: "level:>=warn" },
      { lines: 20 },
    );
    expect(stream.lines!.map((l) => l.body)).toEqual([
      "job failed",
      "GET /cart 502 timeout",
      "slow query",
      "GET /checkout 500 timeout",
    ]);
    expect(stream.lines![0]).toMatchObject({
      appNum: 1,
      like: "error",
      level: "error",
      service: "worker",
      environment: "staging",
    });
    expect(stream.lines![0].id).toMatch(/^\d{19}-0{13}3eb$/);
  });

  it("refuses a search RE2 cannot compile when it is saved, and when counted sets apart only that rule", async () => {
    const {
      checkLogRules,
      createLogRule,
      defaultLogRuleInput,
      dueRules,
      searchRefusal,
    } = await import("./log-alerts");

    // JavaScript reads \Z as a Z; RE2 has no \Z.
    const bad = "/timeout\\Z/";
    expect(await searchRefusal(ch, bad)).toBe(
      "Logs cannot run this search: cannot compile re2: timeout\\Z, error: invalid escape sequence: \\Z.",
    );
    expect(await searchRefusal(ch, "a:/x{2,1}/")).toBeNull(); // does not read
    expect(
      await searchRefusal(
        ch,
        'level:error /time(d)?out/ http.status_code:/^5/ "GET /cart"',
      ),
    ).toBeNull();
    const make = (a: App, over: Record<string, unknown>) => {
      const r = createLogRule(
        handle.db,
        a,
        { ...defaultLogRuleInput("p1"), threshold: 1, ...over } as never,
        now,
      );
      if ("error" in r) throw new Error(r.error);
      return r.view;
    };
    // Saved without the probe, as when ClickHouse could not be asked.
    const refused = make(one, { name: "Bad", query: bad });
    const errors = make(one, { name: "Any error", query: "level:error" });
    const warnings = make(two, { name: "Any warning", query: "level:warn" });
    const at = now + MIN;
    const result = await checkLogRules(ch, handle.db, at);
    expect(result).toMatchObject({ failed: 1, refused: 1, fired: 2 });
    const alerts = (sourceId: string) =>
      handle.db.select().from(alert).where(eq(alert.sourceId, sourceId)).all();
    expect(alerts(errors.source.id)).toHaveLength(1);
    expect(alerts(warnings.source.id)).toHaveLength(1);
    expect(alerts(refused.source.id)).toEqual([]);
    const stored = handle.db
      .select()
      .from(logAlertRule)
      .where(eq(logAlertRule.id, refused.rule.id))
      .get()!;
    expect(stored.lastError).toBe(
      "cannot compile re2: timeout\\Z, error: invalid escape sequence: \\Z",
    );
    expect(dueRules(handle.db).map((d) => d.live.rule.id)).not.toContain(
      refused.rule.id,
    );
  });

  it("sums today's stored bytes by arrival, and the last 30 days by app", async () => {
    const { todayBytes, usageByApp, startOfUtcDay } =
      await import("@/app/app/account/logs/usage");
    const today = startOfUtcDay(now);
    const minute = (ms: number) =>
      chTime(Math.floor(ms / MIN) * MIN).slice(0, 19);
    const row = (over: Record<string, unknown>) => ({
      app_num: 1,
      minute: minute(now - MIN),
      category: "log_byte",
      outcome: "accepted",
      reason: "",
      quantity: 1000,
      ...over,
    });
    await ch.insert("errors.outcomes", [
      row({}),
      row({ app_num: 2, quantity: 500 }),
      row({ minute: minute(today - MIN), quantity: 7 }),
      row({ category: "log_item", quantity: 3 }),
      row({ outcome: "rate_limited", reason: "daily_cap", quantity: 9 }),
    ]);
    expect(await todayBytes(ch, [1, 2], now)).toBe(1500);
    expect(await todayBytes(ch, [2], now)).toBe(500);
    expect(await todayBytes(ch, [], now)).toBe(0);
    expect(await usageByApp(ch, [1, 2], now)).toEqual([
      { appNum: 1, lines: 6, bytes: 600 },
      { appNum: 2, lines: 1, bytes: 100 },
    ]);
  });
});
