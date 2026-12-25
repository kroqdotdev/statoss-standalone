import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  alert,
  alertSource,
  app,
  incident,
  logAlertRule,
  statusPage,
  user,
  type App,
} from "@/db/schema";
import { createApp } from "./apps";
import { ClickHouseError, type ChClient, type ChParams } from "./clickhouse";
import { applyTo, senderName } from "./intake";
import {
  appLogRule,
  appLogRules,
  checkLogRules,
  cleanLogRule,
  conditionHolds,
  conditionText,
  countSql,
  TOO_HEAVY,
  createLogRule,
  defaultLogRuleInput,
  dueRules,
  logRuleOfSource,
  logRuleSummary,
  logSearchUrl,
  rearmed,
  refusalText,
  searchRefusal,
  forgetHeavyStreaks,
  HEAVY_RETRY_MS,
  windowStart,
  MAX_LOG_RULES,
  removeAppLogRules,
  removeLogRule,
  RULES_PER_MINUTE,
  RULES_PER_STATEMENT,
  statements,
  stepRule,
  TS_SLACK_MS,
  updateLogRule,
  waitingForLines,
  type LogRuleInput,
  type LogRuleView,
  type RuleState,
} from "./log-alerts";
import { parseLogQuery } from "./log-query";
import { pageSources, sourceCount } from "./on-call";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.UTC(2026, 9, 8, 12);
const MIN = 60_000;

let db: ReturnType<typeof testDb>["db"];
let web: App;

beforeEach(() => {
  forgetHeavyStreaks();
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  // Nothing goes out while the tests run: the page tells nobody.
  db.update(statusPage)
    .set({ alertOwnerEmail: false })
    .where(eq(statusPage.id, "p1"))
    .run();
  db.insert(user)
    .values({ id: "u2", name: "Other", email: "other@example.com" })
    .run();
  db.insert(statusPage)
    .values({ id: "p2", userId: "u2", name: "Theirs", slug: "theirs" })
    .run();
  const made = createApp(db, "u1", { name: "Web", pageId: "p1" }, T);
  if ("error" in made) throw new Error(made.error);
  web = made.app;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function input(over: Partial<LogRuleInput> = {}): LogRuleInput {
  return {
    ...defaultLogRuleInput("p1", "level:error"),
    name: "Errors",
    ...over,
  };
}

function rule(over: Partial<LogRuleInput> = {}, a: App = web, now = T) {
  const made = createLogRule(db, a, input(over), now);
  if ("error" in made) throw new Error(made.error);
  return made.view;
}

/** A rule that has once found its condition false, as a running one has. */
function armed(view: LogRuleView, at = T - 60_000): LogRuleView {
  db.update(logAlertRule)
    .set({ armedAt: at })
    .where(eq(logAlertRule.id, view.rule.id))
    .run();
  return view;
}

function stored(id: string) {
  return db.select().from(logAlertRule).where(eq(logAlertRule.id, id)).get()!;
}

function alertsOf(sourceId: string) {
  return db.select().from(alert).where(eq(alert.sourceId, sourceId)).all();
}

/** Rules made straight in the table, past the per-app limit. */
function bulkRules(
  n: number,
  over: Partial<typeof logAlertRule.$inferInsert> = {},
) {
  for (let i = 0; i < n; i++) {
    db.insert(alertSource)
      .values({
        id: `s${i}`,
        pageId: "p1",
        name: `R${i}`,
        kind: "logs",
        keyHash: `logs:s${i}`,
        key: "",
        createdAt: T,
      })
      .run();
    db.insert(logAlertRule)
      .values({
        id: `r${i}`,
        appId: web.id,
        sourceId: `s${i}`,
        query: "",
        kind: "match",
        threshold: 1_000,
        windowMinutes: 5,
        createdAt: T + i,
        updatedAt: T,
        ...over,
      })
      .run();
  }
}

/** What ClickHouse answers to a regular expression RE2 cannot compile. */
const REFUSED = new ClickHouseError(
  "ClickHouse answered 400: Code: 427. DB::Exception: OptimizedRegularExpression: cannot compile re2: (?=a), error: invalid perl operator: (?=. Look at https://github.com/google/re2/wiki/Syntax for reference. (CANNOT_COMPILE_REGEXP) (version 26.3.44.2 (official build))",
  400,
);

/**
 * A stand-in ClickHouse: the counts of each statement in turn (a number
 * per rule, or an Error to fail it), and sample lines for the rest.
 */
function fakeCh(
  counts: Array<number[] | Error> = [],
  samples: Record<string, unknown>[] = [],
) {
  const asked: { sql: string; params: ChParams }[] = [];
  let next = 0;
  const ch: ChClient = {
    async query<R>(sql: string, params: ChParams = {}) {
      asked.push({ sql, params });
      if (sql.includes("countIf(")) {
        const answer = counts[next++] ?? [];
        if (answer instanceof Error) throw answer;
        return [
          Object.fromEntries(answer.map((n, i) => [`n${i}`, String(n)])),
        ] as R[];
      }
      return samples as R[];
    },
    async insert() {},
  };
  return { ch, asked };
}

describe("cleanLogRule", () => {
  it("keeps a good rule, trimmed, with its environments once each", () => {
    expect(
      cleanLogRule(
        input({
          name: "  Errors  ",
          query: "  level:error  ",
          environments: [" production", "production", "", "staging "],
        }),
      ),
    ).toMatchObject({
      name: "Errors",
      query: "level:error",
      environments: ["production", "staging"],
    });
    // An absent rule's threshold is one, whatever was sent.
    expect(cleanLogRule(input({ kind: "absent", threshold: 0 }))).toMatchObject(
      { threshold: 1 },
    );
    // An empty search is every line.
    expect(cleanLogRule(input({ query: "" }))).toMatchObject({ query: "" });
  });

  it("refuses what cannot be a rule", () => {
    const cases: Array<[Partial<LogRuleInput>, string]> = [
      [{ name: " " }, "Give the rule a name."],
      [{ name: "x".repeat(81) }, "Keep the name to 80 characters."],
      [{ query: "/(/" }, "/(/ is not a regular expression."],
      [{ kind: "most" as never }, "Pick what the rule watches for."],
      [{ threshold: 0 }, "Lines: a whole number from 1 to 100,000,000."],
      [{ threshold: 1.5 }, "Lines: a whole number from 1 to 100,000,000."],
      [{ windowMinutes: 0 }, "The window is 1 to 1,440 minutes."],
      [{ windowMinutes: 1441 }, "The window is 1 to 1,440 minutes."],
      [{ confirmMinutes: 61 }, "Holding is 0 to 60 minutes."],
      [{ recoverMinutes: -1 }, "Resolving is 0 to 60 minutes."],
      [
        { environments: Array.from({ length: 11 }, (_, i) => `e${i}`) },
        "Name up to 10 environments.",
      ],
      [
        { environments: ["e".repeat(65)] },
        "Keep each environment to 64 characters.",
      ],
    ];
    for (const [over, error] of cases)
      expect(cleanLogRule(input(over)), error).toEqual({ error });
  });
});

describe("rules and their sources", () => {
  it("keeps a rule's source apart from the page's sources with keys", () => {
    const view = rule();
    expect(view.source).toMatchObject({
      kind: "logs",
      keyHash: `logs:${view.source.id}`,
      key: "",
      name: "Errors",
      pageId: "p1",
    });
    expect(pageSources(db, "p1")).toEqual([]);
    expect(sourceCount(db, "u1")).toBe(0);
    expect(appLogRules(db, web.id).map((r) => r.rule.id)).toEqual([
      view.rule.id,
    ]);
    expect(logRuleOfSource(db, view.source.id)).toEqual({
      ruleId: view.rule.id,
      appId: web.id,
    });
  });

  it("only puts a rule on one of the team's pages, and holds twenty an app", () => {
    expect(createLogRule(db, web, input({ pageId: "p2" }), T)).toEqual({
      error: "Pick one of the team's pages.",
    });
    for (let i = 0; i < MAX_LOG_RULES; i++) rule({ name: `R${i}` });
    expect(createLogRule(db, web, input(), T)).toEqual({
      error: `An app holds ${MAX_LOG_RULES} log alert rules.`,
    });
  });

  it("changes a rule and its source together, and starts its condition over", () => {
    const view = rule();
    db.update(logAlertRule)
      .set({ holdingSince: T, clearSince: T })
      .where(eq(logAlertRule.id, view.rule.id))
      .run();
    expect(
      updateLogRule(
        db,
        web,
        view,
        input({ name: "Payments", query: "service:pay", windowMinutes: 15 }),
        T + MIN,
      ),
    ).toBeNull();
    const after = appLogRule(db, web.id, view.rule.id)!;
    expect(after.source.name).toBe("Payments");
    expect(after.rule).toMatchObject({
      query: "service:pay",
      windowMinutes: 15,
      holdingSince: null,
      clearSince: null,
      updatedAt: T + MIN,
    });
    expect(updateLogRule(db, web, after, input({ pageId: "p2" }), T)).toBe(
      "Pick one of the team's pages.",
    );
  });

  it("sums a rule up in one line", () => {
    const view = rule({
      kind: "match",
      threshold: 10,
      windowMinutes: 5,
      environments: ["production"],
      confirmMinutes: 2,
    });
    expect(logRuleSummary(stored(view.rule.id))).toBe(
      "At least 10 lines in 5 minutes; level:error; production; fires after 2 minutes",
    );
    expect(
      conditionText({ kind: "fewer", threshold: 1, windowMinutes: 60 }),
    ).toBe("Fewer than 1 line in an hour");
    expect(
      conditionText({ kind: "absent", threshold: 1, windowMinutes: 1440 }),
    ).toBe("No lines in a day");
  });

  it("links to the search in the Logs area", () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://statoss.test");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://statoss.test");
    const url = new URL(
      logSearchUrl("ap1", {
        query: 'level:error "timed out"',
        windowMinutes: 90,
        environments: JSON.stringify(["production"]),
      }),
    );
    expect(url.pathname).toBe("/app/logs");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: 'level:error "timed out"',
      apps: "ap1",
      env: "production",
      range: "24h",
    });
  });

  it("names its alerts' sender as a log alert rule", () => {
    const view = rule();
    expect(
      senderName(
        { source: view.source, page: { id: "p1", name: "x", userId: "u1" } },
        "log",
      ),
    ).toBe("Errors (log alert rule)");
  });
});

describe("stepRule", () => {
  const quiet: RuleState = {
    holdingSince: null,
    clearSince: null,
    firing: false,
  };
  const at = (m: number) => T + m * MIN;

  /** Runs counts a minute apart; what fired and resolved, by minute. */
  function run(
    r: Parameters<typeof stepRule>[1],
    counts: number[],
  ): { fired: number[]; resolved: number[]; last: RuleState } {
    let s = quiet;
    const fired: number[] = [];
    const resolved: number[] = [];
    counts.forEach((n, m) => {
      const next = stepRule(s, r, n, at(m));
      if (next.fire) fired.push(m);
      if (next.resolve) resolved.push(m);
      s = {
        holdingSince: next.holdingSince,
        clearSince: next.clearSince,
        firing: next.firing,
      };
    });
    return { fired, resolved, last: s };
  }

  it("re-arms a rule whose alert someone resolved, to fire again a window after while it holds", () => {
    const r = {
      kind: "absent" as const,
      threshold: 1,
      confirmMinutes: 0,
      recoverMinutes: 5,
      windowMinutes: 10,
    };
    // Fired at minute 0; resolved by hand at minute 2, still no lines.
    let s = rearmed(r, at(2));
    expect(s).toEqual({
      holdingSince: at(12),
      clearSince: null,
      firing: false,
    });
    const fired: number[] = [];
    for (let m = 3; m <= 14; m++) {
      const next = stepRule(s, r, 0, at(m));
      if (next.fire) fired.push(m);
      s = {
        holdingSince: next.holdingSince,
        clearSince: next.clearSince,
        firing: next.firing,
      };
    }
    expect(fired).toEqual([12]);
    // Confirm minutes longer than the window count from the resolve.
    expect(
      rearmed({ windowMinutes: 5, confirmMinutes: 15 }, at(2)).holdingSince,
    ).toBe(at(2));
    // Lines back before then: nothing fires, and holding starts anew.
    const back = stepRule(rearmed(r, at(2)), r, 4, at(5));
    expect(back).toMatchObject({
      fire: false,
      firing: false,
      holdingSince: null,
    });
    expect(stepRule(back, r, 0, at(6))).toMatchObject({
      fire: true,
      holdingSince: at(6),
    });
  });

  it("reads each kind's condition", () => {
    expect(conditionHolds({ kind: "match", threshold: 3 }, 3)).toBe(true);
    expect(conditionHolds({ kind: "match", threshold: 3 }, 2)).toBe(false);
    expect(conditionHolds({ kind: "fewer", threshold: 3 }, 2)).toBe(true);
    expect(conditionHolds({ kind: "fewer", threshold: 3 }, 3)).toBe(false);
    expect(conditionHolds({ kind: "absent", threshold: 1 }, 0)).toBe(true);
    expect(conditionHolds({ kind: "absent", threshold: 1 }, 1)).toBe(false);
  });

  it("fires once the condition has held its minutes, and resolves once it has been false its minutes", () => {
    const r = {
      kind: "match" as const,
      threshold: 5,
      confirmMinutes: 2,
      recoverMinutes: 2,
    };
    // Holds from minute 0, fires at 2; false at 4 and 5, back at 6 (the
    // clear starts over), false from 7, resolved at 9.
    const { fired, resolved, last } = run(r, [9, 9, 9, 9, 0, 0, 9, 0, 0, 0, 0]);
    expect(fired).toEqual([2]);
    expect(resolved).toEqual([9]);
    expect(last).toEqual(quiet);
  });

  it("fires at once and resolves at once with no minutes either way", () => {
    const r = {
      kind: "match" as const,
      threshold: 1,
      confirmMinutes: 0,
      recoverMinutes: 0,
    };
    expect(run(r, [1, 1, 0, 1])).toMatchObject({
      fired: [0, 3],
      resolved: [2],
    });
  });

  it("does not fire for a condition that stops holding before its minutes", () => {
    const r = {
      kind: "absent" as const,
      threshold: 1,
      confirmMinutes: 3,
      recoverMinutes: 0,
    };
    expect(run(r, [0, 0, 0, 4, 0, 0, 0, 0])).toMatchObject({
      fired: [7],
      resolved: [],
    });
  });

  it("watches for too few lines", () => {
    const r = {
      kind: "fewer" as const,
      threshold: 10,
      confirmMinutes: 1,
      recoverMinutes: 1,
    };
    expect(run(r, [20, 3, 3, 12, 12])).toMatchObject({
      fired: [2],
      resolved: [4],
    });
  });
});

describe("countSql", () => {
  const q = (text: string) => {
    const parsed = parseLogQuery(text);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.query;
  };

  it("counts each rule with its own parameters over the widest window", () => {
    const { sql, params } = countSql(
      [
        {
          appNum: 7,
          query: q("level:error timeout"),
          environments: ["production"],
          windowMinutes: 5,
        },
        { appNum: 9, query: q(""), environments: [], windowMinutes: 60 },
      ],
      T,
    );
    expect(sql).toContain(
      "countIf(app_num = {r0a:UInt32} AND observed >= fromUnixTimestamp64Milli({r0s:Int64}) AND environment IN {r0e:Array(String)} AND ((severity_number BETWEEN {r0q0:UInt8} AND {r0q1:UInt8}) AND (lower(body) LIKE {r0q2:String}))) AS n0",
    );
    // A rule without a search counts every line of its app.
    expect(sql).toContain(
      "countIf(app_num = {r1a:UInt32} AND observed >= fromUnixTimestamp64Milli({r1s:Int64})) AS n1",
    );
    expect(sql).toContain("FROM errors.logs");
    expect(sql).toContain("app_num IN {apps:Array(UInt32)}");
    expect(params).toEqual({
      apps: [7, 9],
      since: T - 60 * MIN,
      to: T,
      tsFrom: T - 60 * MIN - TS_SLACK_MS,
      r0a: 7,
      r0s: T - 5 * MIN,
      r0e: ["production"],
      r0q0: 17,
      r0q1: 20,
      r0q2: "%timeout%",
      r1a: 9,
      r1s: T - 60 * MIN,
    });
  });

  it("puts at most fifty rules in a statement, fewer when their searches are long", () => {
    const short = Array.from({ length: 120 }, (_, i) => ({
      appNum: i,
      query: q("level:error"),
      environments: [],
      windowMinutes: 5,
    }));
    expect(statements(short).map((b) => b.length)).toEqual([
      RULES_PER_STATEMENT,
      RULES_PER_STATEMENT,
      20,
    ]);
    const long = Array.from({ length: 50 }, (_, i) => ({
      appNum: i,
      query: q(
        Array.from({ length: 30 }, (_, j) => `"${"x".repeat(58)}${j}"`).join(
          " ",
        ),
      ),
      environments: [],
      windowMinutes: 5,
    }));
    const batches = statements(long);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat()).toHaveLength(50);
  });
});

describe("checkLogRules", () => {
  it("opens one alert when a rule fires, with sample lines and the search, then resolves it", async () => {
    const view = rule({
      threshold: 3,
      windowMinutes: 5,
      confirmMinutes: 0,
      recoverMinutes: 1,
    });
    const sample = {
      at: String(T - 30_000),
      sev: 17,
      st: "error",
      service: "api",
      environment: "production",
      body: "GET /checkout 500",
    };
    const first = fakeCh([[4]], [sample]);
    expect(await checkLogRules(first.ch, db, T)).toEqual({
      checked: 1,
      fired: 1,
      resolved: 0,
      failed: 0,
      refused: 0,
    });
    // The count, then the samples: two statements.
    expect(first.asked).toHaveLength(2);
    expect(first.asked[1].sql).toContain("LIMIT {n:UInt32}");
    const [a] = alertsOf(view.source.id);
    expect(a).toMatchObject({
      via: "log",
      dedupKey: view.rule.id,
      scope: view.source.id,
      summary: "Errors: 4 lines in 5 minutes",
      severity: "error",
      affected: "Web",
      status: "triggered",
    });
    const details = JSON.parse(a.details!) as {
      description: string;
      details: Record<string, string>;
      links: { href: string; text: string }[];
    };
    expect(details.details).toMatchObject({
      app: "Web",
      search: "level:error",
      condition: "At least 3 lines in 5 minutes",
      lines: "4",
      "line 1": "2026-10-08 11:59:30 UTC ERROR api: GET /checkout 500",
    });
    expect(details.links[0].text).toBe("Open the search");
    expect(details.links[0].href).toContain("/app/logs?q=level%3Aerror");
    expect(stored(view.rule.id)).toMatchObject({
      firing: true,
      lastCount: 4,
      lastCheckedAt: T,
      lastFiredAt: T,
    });

    // Still over: quiet, one alert.
    await checkLogRules(fakeCh([[5]]).ch, db, T + MIN);
    expect(alertsOf(view.source.id)).toHaveLength(1);
    expect(alertsOf(view.source.id)[0].count).toBe(1);

    // Under for a minute: resolved.
    await checkLogRules(fakeCh([[0]]).ch, db, T + 2 * MIN);
    expect(alertsOf(view.source.id)[0].status).toBe("triggered");
    expect(await checkLogRules(fakeCh([[0]]).ch, db, T + 3 * MIN)).toEqual({
      checked: 1,
      fired: 0,
      resolved: 1,
      failed: 0,
      refused: 0,
    });
    expect(alertsOf(view.source.id)[0]).toMatchObject({
      status: "resolved",
      resolvedBy: "Errors (log alert rule)",
    });
    expect(stored(view.rule.id)).toMatchObject({
      firing: false,
      clearSince: null,
      holdingSince: null,
    });

    // Over again: a new alert.
    await checkLogRules(fakeCh([[9]]).ch, db, T + 4 * MIN);
    expect(alertsOf(view.source.id)).toHaveLength(2);
  });

  it("fires an absent rule without reading samples", async () => {
    const view = armed(rule({ kind: "absent", windowMinutes: 60, query: "" }));
    const { ch, asked } = fakeCh([[0]]);
    await checkLogRules(ch, db, T);
    expect(asked).toHaveLength(1);
    expect(alertsOf(view.source.id)[0]).toMatchObject({
      summary: "Errors: no lines in an hour",
    });
  });

  it("keeps a failed statement's rules as they were", async () => {
    const view = rule({ confirmMinutes: 5 });
    await checkLogRules(fakeCh([[20]]).ch, db, T);
    expect(stored(view.rule.id)).toMatchObject({
      holdingSince: T,
      lastCheckedAt: T,
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      await checkLogRules(fakeCh([new Error("down")]).ch, db, T + MIN),
    ).toEqual({ checked: 0, fired: 0, resolved: 0, failed: 1, refused: 0 });
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
    expect(stored(view.rule.id)).toMatchObject({
      holdingSince: T,
      lastCheckedAt: T,
      lastCount: 20,
    });
  });

  it("counts a refused statement's rules one at a time, and sets apart the one ClickHouse refuses on its own", async () => {
    const a = rule({ name: "A", threshold: 1 }, web, T - 3);
    const b = rule({ name: "B", query: "/x/", threshold: 1 }, web, T - 2);
    const c = rule({ name: "C", threshold: 1 }, web, T - 1);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { ch, asked } = fakeCh([REFUSED, [3], REFUSED, [5]]);
    expect(await checkLogRules(ch, db, T)).toEqual({
      checked: 2,
      fired: 2,
      resolved: 0,
      failed: 1,
      refused: 1,
    });
    errors.mockRestore();
    // The statement, then each rule alone (and the samples of two that fired).
    expect(asked.filter((x) => x.sql.includes("countIf(")).length).toBe(4);
    expect(alertsOf(a.source.id)).toHaveLength(1);
    expect(alertsOf(c.source.id)).toHaveLength(1);
    expect(alertsOf(b.source.id)).toEqual([]);
    expect(stored(b.rule.id)).toMatchObject({
      lastError: "cannot compile re2: (?=a), error: invalid perl operator: (?=",
      lastCheckedAt: T,
      firing: false,
    });
    expect(stored(a.rule.id).lastError).toBeNull();
    // Set apart: not counted again until it is edited.
    expect(dueRules(db).map((d) => d.live.rule.id)).toEqual([
      a.rule.id,
      c.rule.id,
    ]);
    const view = appLogRule(db, web.id, b.rule.id)!;
    expect(
      updateLogRule(db, web, view, input({ name: "B", query: "/y/" }), T + 1),
    ).toBeNull();
    expect(stored(b.rule.id).lastError).toBeNull();
    expect(dueRules(db).map((d) => d.live.rule.id)).toContain(b.rule.id);
  });

  it("skips only the rule ClickHouse is in trouble over, and ends the minute when it is out of reach", async () => {
    const a = rule({ name: "A" }, web, T - 2);
    const b = rule({ name: "B" }, web, T - 1);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const busy = new ClickHouseError("ClickHouse answered 503: busy", 503);
    // The statement and the first rule alone: busy. The next is counted.
    const passing = fakeCh([busy, busy, [9]]);
    expect(await checkLogRules(passing.ch, db, T)).toMatchObject({
      checked: 1,
      failed: 1,
      refused: 0,
    });
    expect(stored(a.rule.id)).toMatchObject({
      lastError: null,
      lastCheckedAt: null,
    });
    expect(stored(b.rule.id)).toMatchObject({
      lastError: null,
      lastCheckedAt: T,
      lastCount: 9,
    });
    // Out of reach: the minute ends at the first statement.
    bulkRules(RULES_PER_STATEMENT);
    const away = fakeCh([new TypeError("fetch failed")]);
    expect(await checkLogRules(away.ch, db, T + MIN)).toMatchObject({
      checked: 0,
      failed: 1,
      refused: 0,
    });
    expect(away.asked).toHaveLength(1);
    errors.mockRestore();
  });

  describe("a rule too heavy to count", () => {
    const heavy = (code: number) =>
      new ClickHouseError(`ClickHouse answered 500: Code: ${code}.`, 500);
    /**
     * One minute of two rules, A and B, as ClickHouse answers it: the
     * statement runs out of memory, then each alone, A out of time (or
     * counted) and B counted (or out of time).
     */
    const minute = (a: "heavy" | "fine", b: "heavy" | "fine" = "fine") =>
      [
        heavy(241),
        a === "heavy" ? heavy(159) : [1],
        b === "heavy" ? heavy(159) : [2],
      ] as Array<number[] | Error>;

    it("sets it apart after three minutes in a row while others count fine, and tries it again after an hour", async () => {
      const a = rule({ name: "A" }, web, T - 2);
      const b = rule({ name: "B" }, web, T - 1);
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const { ch, asked } = fakeCh([
        ...minute("heavy"),
        ...minute("heavy"),
        ...minute("heavy"),
      ]);
      // Twice heavy: counted again next minute, no error kept.
      for (const n of [0, 1]) {
        expect(await checkLogRules(ch, db, T + n * MIN)).toMatchObject({
          checked: 1,
          failed: 1,
          refused: 0,
        });
        expect(stored(a.rule.id)).toMatchObject({
          lastError: null,
          retryAt: null,
        });
        expect(
          dueRules(db, T + n * MIN + MIN).map((d) => d.live.rule.id),
        ).toContain(a.rule.id);
      }
      // The third in a row: set apart, and the text says it waits.
      const at = T + 2 * MIN;
      expect(await checkLogRules(ch, db, at)).toMatchObject({
        checked: 1,
        failed: 1,
        refused: 1,
      });
      errors.mockRestore();
      // The limits are the client's (clickhouse.test.ts), not the statement's.
      expect(asked[0].sql).not.toMatch(/\bSETTINGS\b/);
      expect(TOO_HEAVY).toContain("tried again after an hour");
      expect(stored(a.rule.id)).toMatchObject({
        lastError: TOO_HEAVY,
        retryAt: at + HEAVY_RETRY_MS,
        lastCheckedAt: at,
      });
      expect(stored(b.rule.id)).toMatchObject({
        lastError: null,
        lastCount: 2,
      });
      expect(dueRules(db, at + MIN).map((d) => d.live.rule.id)).toEqual([
        b.rule.id,
      ]);
      expect(
        dueRules(db, at + HEAVY_RETRY_MS - 1).map((d) => d.live.rule.id),
      ).toEqual([b.rule.id]);
      // An hour on it is counted again, and once counted it is as any rule.
      const later = at + HEAVY_RETRY_MS;
      expect(dueRules(db, later).map((d) => d.live.rule.id)).toEqual([
        a.rule.id,
        b.rule.id,
      ]);
      const again = fakeCh([[1, 2]]);
      expect(await checkLogRules(again.ch, db, later)).toMatchObject({
        checked: 2,
        failed: 0,
      });
      expect(stored(a.rule.id)).toMatchObject({
        lastError: null,
        retryAt: null,
        lastCount: 1,
        lastWindowEnd: later,
      });
    });

    it("does not count a minute nothing was counted fine, and starts again after a count that works", async () => {
      const a = rule({ name: "A" }, web, T - 2);
      rule({ name: "B" }, web, T - 1);
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      // Slow all round for five minutes: nobody is set apart.
      const slow = fakeCh(
        Array.from({ length: 5 }, () => minute("heavy", "heavy")).flat(),
      );
      for (let n = 0; n < 5; n++)
        expect(await checkLogRules(slow.ch, db, T + n * MIN)).toMatchObject({
          checked: 0,
          refused: 0,
        });
      expect(stored(a.rule.id).lastError).toBeNull();
      // Two minutes only A is heavy, then A counts, then two heavy again:
      // never three in a row.
      const mixed = fakeCh(
        [
          minute("heavy"),
          minute("heavy"),
          minute("fine"),
          minute("heavy"),
          minute("heavy"),
        ].flat(),
      );
      for (let n = 5; n < 10; n++)
        expect(await checkLogRules(mixed.ch, db, T + n * MIN)).toMatchObject({
          refused: 0,
        });
      errors.mockRestore();
      expect(stored(a.rule.id)).toMatchObject({ lastError: null });
      expect(dueRules(db, T + 10 * MIN).map((d) => d.live.rule.id)).toContain(
        a.rule.id,
      );
    });

    it("starts the count again when the rule is edited", async () => {
      const a = rule({ name: "A" }, web, T - 2);
      rule({ name: "B" }, web, T - 1);
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const first = fakeCh([...minute("heavy"), ...minute("heavy")]);
      for (const n of [0, 1]) await checkLogRules(first.ch, db, T + n * MIN);
      const view = appLogRule(db, web.id, a.rule.id)!;
      expect(
        updateLogRule(
          db,
          web,
          view,
          input({ name: "A", query: "level:warn" }),
          T + 2 * MIN,
        ),
      ).toBeNull();
      const second = fakeCh([...minute("heavy"), ...minute("heavy")]);
      for (const n of [3, 4]) await checkLogRules(second.ch, db, T + n * MIN);
      errors.mockRestore();
      // Two before the edit and two after are not three in a row.
      expect(stored(a.rule.id).lastError).toBeNull();
    });
  });

  it("keeps a new absent rule quiet until its app's first line, then fires on silence", async () => {
    const view = rule({ kind: "absent", windowMinutes: 5, query: "" });
    expect(stored(view.rule.id).armedAt).toBeNull();
    // No line ever: waiting, nothing held, nothing fired.
    for (const n of [0, 1, 2])
      await checkLogRules(fakeCh([[0]]).ch, db, T + n * MIN);
    expect(alertsOf(view.source.id)).toHaveLength(0);
    expect(stored(view.rule.id)).toMatchObject({
      armedAt: null,
      holdingSince: null,
      firing: false,
      lastCount: 0,
    });
    // The first line arms it.
    await checkLogRules(fakeCh([[4]]).ch, db, T + 3 * MIN);
    expect(stored(view.rule.id).armedAt).toBe(T + 3 * MIN);
    // Silence from then on fires.
    await checkLogRules(fakeCh([[0]]).ch, db, T + 4 * MIN);
    expect(alertsOf(view.source.id)).toHaveLength(1);
  });

  it("keeps a new fewer rule quiet until a window reaches its threshold", async () => {
    const view = rule({ kind: "fewer", threshold: 10, windowMinutes: 5 });
    await checkLogRules(fakeCh([[3]]).ch, db, T);
    expect(alertsOf(view.source.id)).toHaveLength(0);
    expect(stored(view.rule.id).armedAt).toBeNull();
    await checkLogRules(fakeCh([[12]]).ch, db, T + MIN);
    expect(stored(view.rule.id).armedAt).toBe(T + MIN);
    await checkLogRules(fakeCh([[3]]).ch, db, T + 2 * MIN);
    expect(alertsOf(view.source.id)).toHaveLength(1);
  });

  it("fires a new match rule at once: it has nothing to wait for", async () => {
    const view = rule({ kind: "match", threshold: 1, windowMinutes: 5 });
    await checkLogRules(fakeCh([[2]]).ch, db, T);
    expect(stored(view.rule.id).firing).toBe(true);
  });

  it("starts the wait again when the condition is edited, not when the name is", async () => {
    const view = armed(rule({ kind: "absent", windowMinutes: 5, query: "" }));
    expect(
      updateLogRule(
        db,
        web,
        view,
        input({ kind: "absent", windowMinutes: 5, query: "", name: "Quiet" }),
        T,
      ),
    ).toBeNull();
    expect(stored(view.rule.id).armedAt).toBe(T - MIN);
    const renamed = appLogRule(db, web.id, view.rule.id)!;
    expect(
      updateLogRule(
        db,
        web,
        renamed,
        input({
          kind: "absent",
          windowMinutes: 5,
          query: "level:error",
          name: "Quiet",
        }),
        T + MIN,
      ),
    ).toBeNull();
    expect(stored(view.rule.id).armedAt).toBeNull();
  });

  it("stays armed through a new window, threshold or environment order, so an edit during an outage still pages", async () => {
    const view = armed(
      rule({
        kind: "absent",
        windowMinutes: 5,
        confirmMinutes: 3,
        query: "",
        environments: ["production", "staging"],
      }),
    );
    // Down, inside its confirm minutes.
    await checkLogRules(fakeCh([[0]]).ch, db, T);
    expect(
      updateLogRule(
        db,
        web,
        appLogRule(db, web.id, view.rule.id)!,
        input({
          kind: "absent",
          windowMinutes: 10,
          confirmMinutes: 3,
          query: "",
          environments: ["staging", "production"],
        }),
        T + MIN,
      ),
    ).toBeNull();
    expect(stored(view.rule.id).armedAt).toBe(T - MIN);
    for (const n of [2, 3, 4, 5, 6])
      await checkLogRules(fakeCh([[0]]).ch, db, T + n * MIN);
    expect(alertsOf(view.source.id)).toHaveLength(1);
  });

  it("says a rule edited while firing is not waiting", async () => {
    const view = armed(rule({ kind: "absent", windowMinutes: 5, query: "" }));
    await checkLogRules(fakeCh([[0]]).ch, db, T);
    expect(stored(view.rule.id).firing).toBe(true);
    updateLogRule(
      db,
      web,
      appLogRule(db, web.id, view.rule.id)!,
      input({ kind: "absent", windowMinutes: 5, query: "level:error" }),
      T + MIN,
    );
    const now = stored(view.rule.id);
    expect(now.armedAt).toBeNull();
    expect(waitingForLines(now)).toBe(false);
  });

  it("re-arms a rule whose alert someone resolved, and pages again a window later while it holds", async () => {
    const view = armed(
      rule({
        kind: "absent",
        query: "",
        windowMinutes: 10,
        confirmMinutes: 0,
        recoverMinutes: 5,
      }),
    );
    await checkLogRules(fakeCh([[0]]).ch, db, T);
    const [first] = alertsOf(view.source.id);
    applyTo(db, first, "resolve", { by: "Ana" }, T + 2 * MIN);
    // Still no lines: quiet, re-armed from the resolve.
    await checkLogRules(fakeCh([[0]]).ch, db, T + 3 * MIN);
    expect(alertsOf(view.source.id)).toHaveLength(1);
    expect(stored(view.rule.id)).toMatchObject({
      firing: false,
      holdingSince: T + 12 * MIN,
    });
    await checkLogRules(fakeCh([[0]]).ch, db, T + 11 * MIN);
    expect(alertsOf(view.source.id)).toHaveLength(1);
    expect(
      await checkLogRules(fakeCh([[0]]).ch, db, T + 12 * MIN),
    ).toMatchObject({ fired: 1 });
    const after = alertsOf(view.source.id);
    expect(after).toHaveLength(2);
    expect(after.filter((x) => x.status === "triggered")).toHaveLength(1);
  });

  it("holds the alert while the whole page is in maintenance", async () => {
    db.insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "Database upgrade",
        status: "scheduled",
        startedAt: T - 10 * MIN,
        endsAt: T + 60 * MIN,
        createdAt: new Date(T - 20 * MIN),
      })
      .run();
    const view = rule({ confirmMinutes: 0 });
    await checkLogRules(fakeCh([[50]]).ch, db, T);
    expect(alertsOf(view.source.id)[0].heldByMaintenance).toBe("w1");
  });

  it("skips rules that are off, and every rule while on-call is off", async () => {
    const off = rule({ name: "Off", enabled: false });
    expect(dueRules(db)).toEqual([]);
    const { ch, asked } = fakeCh();
    expect(await checkLogRules(ch, db, T)).toMatchObject({ checked: 0 });
    expect(asked).toEqual([]);
    expect(stored(off.rule.id).lastCheckedAt).toBeNull();

    const on = rule({ name: "On" });
    expect(dueRules(db).map((d) => d.live.rule.id)).toEqual([on.rule.id]);
    vi.stubEnv("MAX_ALERT_SOURCES", "0");
    expect(dueRules(db)).toEqual([]);
  });

  it("leaves a rule changed while ClickHouse answered for the next minute", async () => {
    const view = rule({ confirmMinutes: 0 });
    const ch: ChClient = {
      async query<R>() {
        updateLogRule(db, web, view, input({ threshold: 100 }), T + 1);
        return [{ n0: "50" }] as R[];
      },
      async insert() {},
    };
    expect(await checkLogRules(ch, db, T)).toMatchObject({
      checked: 0,
      fired: 0,
    });
    expect(alertsOf(view.source.id)).toEqual([]);
    expect(stored(view.rule.id).lastCheckedAt).toBeNull();
  });

  it("checks at most 500 rules a minute, those checked longest ago first", async () => {
    // Rules made straight in the table, past the per-app limit.
    for (let i = 0; i < RULES_PER_MINUTE + 1; i++) {
      db.insert(alertSource)
        .values({
          id: `s${i}`,
          pageId: "p1",
          name: `R${i}`,
          kind: "logs",
          keyHash: `logs:s${i}`,
          key: "",
          createdAt: T,
        })
        .run();
      db.insert(logAlertRule)
        .values({
          id: `r${i}`,
          appId: web.id,
          sourceId: `s${i}`,
          query: "",
          kind: "match",
          threshold: 1_000,
          windowMinutes: 5,
          // r0 was checked most recently; the rest never.
          lastCheckedAt: i === 0 ? T - MIN : null,
          createdAt: T + i,
          updatedAt: T,
        })
        .run();
    }
    const due = dueRules(db);
    expect(due).toHaveLength(RULES_PER_MINUTE);
    expect(due.some((d) => d.live.rule.id === "r0")).toBe(false);
    const counts = Array.from({ length: 10 }, () =>
      Array<number>(RULES_PER_STATEMENT).fill(0),
    );
    const { ch, asked } = fakeCh(counts);
    expect(await checkLogRules(ch, db, T)).toMatchObject({
      checked: RULES_PER_MINUTE,
    });
    expect(asked).toHaveLength(RULES_PER_MINUTE / RULES_PER_STATEMENT);
    // Next minute r0 goes first.
    expect(dueRules(db)[0].live.rule.id).toBe("r0");
  });
});

describe("windows that tile", () => {
  it("starts where the previous window ended when that was within two windows", () => {
    const one = { windowMinutes: 1, prevEnd: T };
    // Checks 60 to 65 seconds apart: the next window starts at the last end.
    expect(windowStart(one, T + 60_000)).toBe(T);
    expect(windowStart(one, T + 65_000)).toBe(T);
    expect(windowStart(one, T + 119_000)).toBe(T);
    // Longer ago than two windows, never counted, or from the future: a window back.
    expect(windowStart(one, T + 121_000)).toBe(T + 61_000);
    expect(windowStart({ windowMinutes: 1 }, T)).toBe(T - MIN);
    expect(windowStart({ windowMinutes: 1, prevEnd: null }, T)).toBe(T - MIN);
    expect(windowStart({ windowMinutes: 1, prevEnd: T + 5 }, T)).toBe(T - MIN);
    // A longer window overlaps the last one already.
    expect(windowStart({ windowMinutes: 5, prevEnd: T }, T + 65_000)).toBe(
      T + 65_000 - 5 * MIN,
    );
  });

  it("reads each rule's statement from its own start", () => {
    const parsed = parseLogQuery("level:error");
    if (!parsed.ok) throw new Error("search");
    const base = { appNum: 7, query: parsed.query, environments: [] };
    const { params } = countSql(
      [
        { ...base, windowMinutes: 1, prevEnd: T },
        { ...base, windowMinutes: 5 },
      ],
      T + 65_000,
    );
    expect(params.r0s).toBe(T);
    expect(params.r1s).toBe(T + 65_000 - 5 * MIN);
    expect(params.since).toBe(T + 65_000 - 5 * MIN);
    expect(params.to).toBe(T + 65_000);
  });

  it("counts consecutive checks of a one-minute rule with no gap, by ClickHouse's clock", async () => {
    const view = rule({ windowMinutes: 1, threshold: 1_000 });
    const { ch, asked } = fakeCh([[1], [1], [1]]);
    // The box's clock is 3 s behind the errors box's.
    await checkLogRules(ch, db, T, T + 3_000);
    expect(asked[0].params.to).toBe(T + 3_000);
    expect(stored(view.rule.id)).toMatchObject({
      lastCheckedAt: T,
      lastWindowEnd: T + 3_000,
    });
    // 65 seconds later the window starts where the last one ended.
    await checkLogRules(ch, db, T + 65_000, T + 68_000);
    expect(asked[1].params.r0s).toBe(T + 3_000);
    expect(asked[1].params.to).toBe(T + 68_000);
    // After a pause of more than two windows it starts a window back.
    await checkLogRules(ch, db, T + 10 * MIN, T + 10 * MIN + 3_000);
    expect(asked[2].params.r0s).toBe(T + 10 * MIN + 3_000 - MIN);
    expect(stored(view.rule.id).lastWindowEnd).toBe(T + 10 * MIN + 3_000);
  });
});

describe("searchRefusal", () => {
  it("has ClickHouse parse the search over no lines and compile each regular expression", async () => {
    const { ch, asked } = fakeCh();
    expect(
      await searchRefusal(ch, "level:error /time(d)?out/ http.path:/^\\/api/"),
    ).toBeNull();
    expect(asked).toHaveLength(2);
    expect(asked[0].sql).toContain("WHERE app_num = {pnone:UInt32} AND (");
    expect(asked[0].params).toMatchObject({ pnone: 0, pq0: 17, pq1: 20 });
    expect(asked[1].sql).toBe(
      "SELECT match('', {px0:String}) AS m0, match('', {px1:String}) AS m1",
    );
    expect(asked[1].params).toEqual({ px0: "time(d)?out", px1: "^\\/api" });
    // No regular expression: one probe.
    const plain = fakeCh();
    await searchRefusal(plain.ch, "timeout");
    expect(plain.asked).toHaveLength(1);
  });

  it("says what ClickHouse refused, and lets the rule be saved when it cannot be asked", async () => {
    const refusing: ChClient = {
      async query() {
        throw REFUSED;
      },
      async insert() {},
    };
    expect(await searchRefusal(refusing, "/a\\Z/")).toBe(
      "Logs cannot run this search: cannot compile re2: (?=a), error: invalid perl operator: (?=.",
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const away: ChClient = {
      async query() {
        throw new TypeError("fetch failed");
      },
      async insert() {},
    };
    expect(await searchRefusal(away, "/a\\Z/")).toBeNull();
    const busy: ChClient = {
      async query() {
        throw new ClickHouseError("ClickHouse answered 503: busy", 503);
      },
      async insert() {},
    };
    expect(await searchRefusal(busy, "/a\\Z/")).toBeNull();
    errors.mockRestore();
    expect(await searchRefusal(null, "/a\\Z/")).toBeNull();
    // A search that does not read is cleanLogRule's to refuse.
    const { ch, asked } = fakeCh();
    expect(await searchRefusal(ch, "/(/")).toBeNull();
    expect(asked).toEqual([]);
  });

  it("keeps what ClickHouse said short", () => {
    expect(
      refusalText(
        new ClickHouseError(
          "ClickHouse answered 400: Code: 62. DB::Exception: Syntax error: failed at position 48 (Object): Object() { [native code] } = 'x'\n. Expected one of: token sequence",
          400,
        ),
      ),
    ).toBe(
      "Syntax error: failed at position 48 (Object): Object() { [native code] } = 'x'",
    );
    expect(refusalText(REFUSED)).toBe(
      "cannot compile re2: (?=a), error: invalid perl operator: (?=",
    );
  });
});

describe("removing rules", () => {
  it("resolves a rule's open alert, and its source goes with it", async () => {
    const view = rule({ confirmMinutes: 0 });
    await checkLogRules(fakeCh([[50]], []).ch, db, T);
    expect(removeLogRule(db, view, T + MIN)).toBe(1);
    expect(alertsOf(view.source.id)).toEqual([]);
    const [a] = db.select().from(alert).all();
    expect(a).toMatchObject({
      status: "resolved",
      resolvedBy: "The rule was removed",
      sourceId: null,
    });
    expect(appLogRules(db, web.id)).toEqual([]);
    expect(
      db
        .select()
        .from(alertSource)
        .where(eq(alertSource.id, view.source.id))
        .get(),
    ).toBeUndefined();
  });

  it("resolves the alert of a rule turned off", async () => {
    const view = rule({ confirmMinutes: 0 });
    await checkLogRules(fakeCh([[50]], []).ch, db, T);
    const firing = appLogRule(db, web.id, view.rule.id)!;
    expect(
      updateLogRule(db, web, firing, input({ enabled: false }), T + MIN),
    ).toBeNull();
    expect(alertsOf(view.source.id)[0]).toMatchObject({
      status: "resolved",
      resolvedBy: "The rule was turned off",
    });
    expect(stored(view.rule.id).firing).toBe(false);
  });

  it("removes an app's rules before the app goes", () => {
    rule({ name: "A" });
    rule({ name: "B" });
    removeAppLogRules(db, web.id, T);
    expect(appLogRules(db, web.id)).toEqual([]);
    expect(
      db.select().from(alertSource).where(eq(alertSource.kind, "logs")).all(),
    ).toEqual([]);
    expect(db.select().from(app).where(eq(app.id, web.id)).get()).toBeTruthy();
  });
});
