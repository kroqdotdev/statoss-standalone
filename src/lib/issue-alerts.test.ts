import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  alert,
  alertSource,
  app,
  errorsSync,
  issue,
  issueActivity,
  issueAlertFire,
  statusPage,
  user,
  type App,
  type IssueAlertRule,
} from "@/db/schema";
import { createApp } from "./apps";
import type { ChClient, ChParams } from "./clickhouse";
import { applyTo } from "./intake";
import {
  alertOnVolume,
  appRules,
  mergedHashes,
  cleanRule,
  createRule,
  defaultRuleInput,
  DEFAULT_RULE_NAME,
  defaultRuleWithApp,
  ensureDefaultRule,
  filterSql,
  hasEventFilters,
  issueAlerts,
  pullAndAlert,
  removeRule,
  resolveIssueAlerts,
  RULES_PER_QUERY,
  ruleSummary,
  throttled,
  updateRule,
  type RuleInput,
} from "./issue-alerts";
import { projectOnCallPage } from "./on-call-page";
import { applyGroups, type GroupRow } from "./errors-sync";
import { mergeIssues, resolveIssueFromAlert } from "./issues";
import { pageSources, sourceByKey, sourceCount } from "./on-call";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";
import { addDestination } from "./alert-destinations";
import { RULE_PER_HOUR, sendSummaries } from "./alert-flood";
import type { AlertEvent } from "./alerts";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

// Nothing goes out: what the app sends is caught, with where it went.
const sentOut = vi.hoisted(() => ({
  calls: [] as Array<{ to: string[]; event: AlertEvent }>,
}));
vi.mock("./alerts", async (original) => ({
  ...(await original<typeof import("./alerts")>()),
  sendAlerts: (
    destinations: Array<{ id: string; kind: string }>,
    event: AlertEvent,
  ) => {
    sentOut.calls.push({ to: destinations.map((d) => d.id), event });
    return Promise.resolve(
      destinations.map((d) => ({
        destinationId: d.id,
        channel: d.kind,
        ok: true,
      })),
    );
  },
}));

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.UTC(2026, 9, 7, 12);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

let db: ReturnType<typeof testDb>["db"];
let sqlite: ReturnType<typeof testDb>["sqlite"];
let web: App;

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  sqlite = handle.sqlite;
  sentOut.calls = [];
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

function input(over: Partial<RuleInput> = {}): RuleInput {
  return { ...defaultRuleInput("p1"), name: "Checkout", ...over };
}

function rule(over: Partial<RuleInput> = {}, now = T) {
  const made = createRule(db, web, input(over), now);
  if ("error" in made) throw new Error(made.error);
  return made.view;
}

function freshApp(): App {
  return db.select().from(app).where(eq(app.id, web.id)).get()!;
}

/**
 * A stand-in ClickHouse: the pull's groups, and the counts the rules with
 * event filters read, each from its own list.
 */
function fakeCh(
  answers: {
    groups?: unknown[];
    counts?: unknown[];
    releases?: unknown[];
  } = {},
) {
  const queries: { sql: string; params?: ChParams }[] = [];
  const ch: ChClient = {
    async query<R>(sql: string, params?: ChParams) {
      queries.push({ sql, params });
      return (
        sql.includes("groupUniqArray")
          ? (answers.groups ?? [])
          : sql.includes("release != ''")
            ? (answers.releases ?? [])
            : (answers.counts ?? [])
      ) as R[];
    },
    async insert() {},
  };
  return { ch, queries };
}

/** A group as readGroups asks ClickHouse for it; `level` sets both levels. */
function group(over: Record<string, unknown> = {}) {
  const { level = "error", ...rest } = over;
  return {
    app_num: web.num,
    hash: "77",
    first: String(T - 1000),
    last: String(T - 500),
    rcv: String(T - 500),
    n: "2",
    title: "TypeError: x is undefined",
    culprit: "loadCart (cart.ts)",
    lvl: level,
    slevel: level,
    type: "error",
    platform: "node",
    envs: ["production"],
    rel: "web@1.0.0",
    ...rest,
  };
}

/** A pull at `at`, reading what came in since the last. */
async function pull(at: number, answers: Parameters<typeof fakeCh>[0] = {}) {
  const { ch, queries } = fakeCh(answers);
  const r = await pullAndAlert(ch, db, at);
  return { r, queries };
}

function alerts() {
  return db.select().from(alert).orderBy(alert.number).all();
}

function onlyIssue() {
  return db.select().from(issue).get()!;
}

describe("cleanRule", () => {
  it("keeps a good rule, trimmed", () => {
    const r = cleanRule(
      input({
        name: "  Prod  ",
        environments: [" production ", "production", ""],
        release: " web@2* ",
        tags: [
          [" browser ", " Firefox "],
          ["", ""],
        ],
      }),
    );
    expect(r).toMatchObject({
      name: "Prod",
      environments: ["production"],
      release: "web@2*",
      tags: [["browser", "Firefox"]],
    });
  });

  it("refuses a rule that alerts on nothing, and values out of range", () => {
    const off = {
      onNew: false,
      onRegressed: false,
      onEscalating: false,
      eventCount: 0,
    };
    expect(cleanRule(input(off))).toEqual({
      error: "Pick at least one thing to alert on.",
    });
    expect(cleanRule(input({ ...off, eventCount: 10 }))).not.toHaveProperty(
      "error",
    );
    for (const bad of [
      { name: " " },
      { eventCount: -1 },
      { eventCount: 1.5 },
      { eventMinutes: 7 },
      { minLevel: "loud" },
      { release: "*" },
      { tags: [["", "x"]] as Array<[string, string]> },
      { environments: Array.from({ length: 11 }, (_, i) => `e${i}`) },
      { throttle: "5" as never },
      { categories: Array.from({ length: 21 }, (_, i) => `c${i}`) },
      { categories: ["x".repeat(65)] },
    ])
      expect(cleanRule(input(bad))).toHaveProperty("error");
  });

  it("keeps a rule's categories trimmed and once each", () => {
    expect(
      cleanRule(input({ categories: [" billing ", "billing", "", "ops"] })),
    ).toMatchObject({ categories: ["billing", "ops"] });
    expect(cleanRule(input({ categories: ["x".repeat(64)] }))).toMatchObject({
      categories: ["x".repeat(64)],
    });
  });
});

describe("rules and their sources", () => {
  it("keeps a rule's source apart from the page's sources with keys", () => {
    const view = rule();
    expect(view.source).toMatchObject({
      kind: "issues",
      pageId: "p1",
      name: "Checkout",
      keyHash: `issues:${view.source.id}`,
      repeatMinutes: 0,
      paging: "none",
    });
    expect(pageSources(db, "p1")).toEqual([]);
    expect(sourceCount(db, "u1")).toBe(0);
    // No key reaches it, whatever is sent.
    expect(sourceByKey(db, view.source.keyHash)).toBeNull();
    expect(freshApp().rulesSeeded).toBe(true);
  });

  it("only puts a rule on one of the team's pages", () => {
    expect(createRule(db, web, input({ pageId: "p2" }), T)).toEqual({
      error: "Pick one of the team's pages.",
    });
    const view = rule();
    expect(updateRule(db, web, view, input({ pageId: "p2" }))).toBe(
      "Pick one of the team's pages.",
    );
  });

  it("changes a rule and its source together", () => {
    const view = rule();
    expect(
      updateRule(
        db,
        web,
        view,
        input({
          name: "Prod only",
          environments: ["production"],
          throttle: "60",
          routing: { ...input().routing, repeatMinutes: 5 },
        }),
      ),
    ).toBeNull();
    const [after] = appRules(db, web.id);
    expect(after.source).toMatchObject({ name: "Prod only", repeatMinutes: 5 });
    expect(after.rule).toMatchObject({
      environments: '["production"]',
      throttle: "60",
    });
  });

  it("sums a rule up in one line", () => {
    const view = rule({
      onEscalating: true,
      eventCount: 100,
      eventMinutes: 5,
      minLevel: "error",
      environments: ["production"],
      tags: [["browser", "Firefox"]],
    });
    expect(ruleSummary(view.rule)).toBe(
      "New issues, regressions, escalations, 100 events in 5 minutes; high priority; error and up; production; browser=Firefox; once per release",
    );
  });
});

describe("ensureDefaultRule", () => {
  it("makes the quiet rule once, for an app on a page with on-call", () => {
    const made = ensureDefaultRule(db, freshApp(), T)!;
    expect(made.rule).toMatchObject({
      onNew: true,
      onRegressed: true,
      onEscalating: false,
      eventCount: 0,
      minPriority: "high",
      throttle: "release",
    });
    expect(made.source.name).toBe(DEFAULT_RULE_NAME);
    removeRule(db, made, T);
    // Removed, it stays removed.
    expect(ensureDefaultRule(db, freshApp(), T)).toBeUndefined();
    expect(appRules(db, web.id)).toEqual([]);
  });

  it("makes it on the project's on-call for an app on no page", () => {
    const made = createApp(db, "u1", { name: "Pageless" }, T);
    if ("error" in made) throw new Error(made.error);
    const seeded = ensureDefaultRule(db, made.app, T)!;
    // Its project has no status page: the rule made its on-call page.
    expect(seeded.page).toMatchObject({
      internal: true,
      projectId: made.app.projectId,
      projectName: "Pageless",
    });
    expect(projectOnCallPage(db, made.app.projectId!)?.id).toBe(seeded.page.id);
  });

  it("is made with a new app only where that makes no page", () => {
    // On a page: made with it.
    expect(defaultRuleWithApp(db, freshApp(), T)).toBeDefined();
    // In a project with no on-call page yet: left to its first issue.
    const lone = createApp(db, "u1", { name: "Lone" }, T);
    if ("error" in lone) throw new Error(lone.error);
    expect(defaultRuleWithApp(db, lone.app, T)).toBeUndefined();
    expect(projectOnCallPage(db, lone.app.projectId!)).toBeUndefined();
    // Once the project has one, the next app's rule is made there with it.
    const first = ensureDefaultRule(db, lone.app, T)!;
    const next = createApp(
      db,
      "u1",
      { name: "Lone two", projectId: lone.app.projectId },
      T,
    );
    if ("error" in next) throw new Error(next.error);
    expect(defaultRuleWithApp(db, next.app, T)?.page.id).toBe(first.page.id);
  });

  it("makes none in no project and on no page", () => {
    const off = createApp(db, "u1", { name: "Pageless" }, T);
    if ("error" in off) throw new Error(off.error);
    // From before projects: nowhere to open alerts.
    db.update(app).set({ projectId: null }).where(eq(app.id, off.app.id)).run();
    expect(
      ensureDefaultRule(db, { ...off.app, projectId: null }, T),
    ).toBeUndefined();
  });
});

describe("pullAndAlert", () => {
  it("alerts once on a new issue through the default rule", async () => {
    const { r } = await pull(T + 60_000, { groups: [group()] });
    expect(r).toMatchObject({ made: 1, alerts: 1 });
    const it_ = onlyIssue();
    const [a] = alerts();
    const [view] = appRules(db, web.id);
    expect(a).toMatchObject({
      pageId: "p1",
      sourceId: view.source.id,
      scope: view.source.id,
      dedupKey: it_.id,
      via: "issue",
      severity: "error",
      summary: "WEB-1: TypeError: x is undefined",
      affected: "loadCart (cart.ts)",
      status: "triggered",
    });
    expect(JSON.parse(a.details!)).toMatchObject({
      details: { issue: "WEB-1", trigger: "New issue", release: "web@1.0.0" },
      links: [{ text: "Open WEB-1" }],
    });
    // More of the same issue counts onto nothing: it was new once.
    const again = await pull(T + 120_000, { groups: [group()] });
    expect(again.r).toMatchObject({ updated: 1, alerts: 0 });
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].count).toBe(1);
  });

  it("leaves low-priority issues to a rule that asks for them", async () => {
    await pull(T + 60_000, { groups: [group({ level: "info" })] });
    expect(alerts()).toEqual([]);
    // A rule made later takes issues made after it, not before.
    rule({ name: "Everything", minPriority: "low" }, T + 90_000);
    await pull(T + 120_000, { groups: [group({ level: "info" })] });
    expect(alerts()).toEqual([]);
    await pull(T + 180_000, {
      groups: [group({ hash: "78", level: "info", title: "Later" })],
    });
    expect(alerts().map((a) => a.summary)).toEqual(["WEB-2: Later"]);
  });

  it("resolves the issue with its alert, and alerts on a regression once per regression", async () => {
    await pull(T + 60_000, { groups: [group()] });
    const [a] = alerts();
    applyTo(
      db,
      a,
      "resolve",
      { by: "Ana in the dashboard", userId: "u1" },
      T + 61_000,
    );
    expect(onlyIssue()).toMatchObject({
      status: "resolved",
      resolvedAt: T + 61_000,
    });
    expect(
      db
        .select({ kind: issueActivity.kind, body: issueActivity.body })
        .from(issueActivity)
        .where(eq(issueActivity.kind, "resolved"))
        .all(),
    ).toEqual([
      { kind: "resolved", body: "with alert #1 (Ana in the dashboard)" },
    ]);
    // Back in the same release: once per release does not hold a regression.
    await pull(T + 120_000, {
      groups: [group({ rcv: String(T + 100_000) })],
    });
    expect(onlyIssue().substatus).toBe("regressed");
    expect(alerts().map((x) => [x.number, x.status])).toEqual([
      [1, "resolved"],
      [2, "triggered"],
    ]);
    expect(JSON.parse(alerts()[1].details!).details).toMatchObject({
      trigger: "Regressed",
      release: "web@1.0.0",
    });
    // More events of the same regression are not another.
    await pull(T + 150_000, {
      groups: [group({ rcv: String(T + 140_000) })],
    });
    expect(alerts()).toHaveLength(2);
    // Resolved again and back in a new release: a new alert.
    applyTo(
      db,
      alerts()[1],
      "resolve",
      { by: "Ana", userId: "u1" },
      T + 160_000,
    );
    await pull(T + 200_000, {
      groups: [group({ rcv: String(T + 180_000), rel: "web@1.1.0" })],
    });
    expect(alerts().map((x) => [x.number, x.status])).toEqual([
      [1, "resolved"],
      [2, "resolved"],
      [3, "triggered"],
    ]);
    expect(JSON.parse(alerts()[2].details!).details.trigger).toBe("Regressed");
  });

  it("holds a regression back by the time throttles, but not by the release one", async () => {
    const often = rule({ name: "Often", onNew: true, throttle: "30" });
    await pull(T + 60_000, { groups: [group()] });
    const mine = () => alerts().filter((x) => x.sourceId === often.source.id);
    applyTo(
      db,
      alerts()[0],
      "resolve",
      { by: "Ana", userId: "u1" },
      T + 61_000,
    );
    // Within the half hour: the rule that asks for 30 minutes stays quiet.
    await pull(T + 120_000, {
      groups: [group({ rcv: String(T + 100_000) })],
    });
    expect(onlyIssue().substatus).toBe("regressed");
    expect(mine()).toHaveLength(1);
  });

  it("resolves an issue's alerts when the issue is resolved, and leaves the issue be", async () => {
    await pull(T + 60_000, { groups: [group()] });
    const it_ = onlyIssue();
    db.update(issue)
      .set({ status: "resolved", resolvedAt: T + 70_000 })
      .run();
    expect(
      resolveIssueAlerts(
        db,
        [it_.id],
        { by: "Ana in Issues", userId: "u1" },
        T + 70_000,
      ),
    ).toBe(1);
    expect(alerts()[0]).toMatchObject({
      status: "resolved",
      resolvedBy: "Ana in Issues",
    });
    // The issue's own line is the person's, not a second from the alert.
    expect(
      db
        .select()
        .from(issueActivity)
        .where(eq(issueActivity.kind, "resolved"))
        .all(),
    ).toEqual([]);
  });

  it("reads the events for rules with filters before the pull moves on", async () => {
    // Made by someone, it is the app's only rule: no default follows.
    rule({ name: "Prod", environments: ["production"] });
    const first = await pull(T + 60_000, {
      groups: [group()],
      counts: [{ app_num: web.num, hash: "77", n0: "0", r0: "" }],
    });
    // The groups, the seen values, the filters, then the releases.
    expect(first.queries).toHaveLength(4);
    expect(first.queries[1].sql).toContain("ARRAY JOIN");
    expect(first.queries[2].sql).toContain(
      "environment IN {f0e:Array(String)}",
    );
    expect(first.queries[2].params).toMatchObject({ f0e: ["production"] });
    expect(alerts()).toEqual([]);
    // Seen in production later, while still new: it alerts then.
    await pull(T + 120_000, {
      groups: [group()],
      counts: [{ app_num: web.num, hash: "77", n0: "1", r0: "web@1.0.0" }],
    });
    expect(alerts()).toHaveLength(1);
  });

  it("lists an issue's alerts for its team only", async () => {
    await pull(T + 60_000, { groups: [group()] });
    const it_ = onlyIssue();
    expect(issueAlerts(db, "u1", it_.id)).toMatchObject([
      { number: 1, pageName: "Example", rule: DEFAULT_RULE_NAME },
    ]);
    expect(issueAlerts(db, "u2", it_.id)).toEqual([]);
  });
});

describe("resolveIssueFromAlert", () => {
  it("leaves another team's issue alone", async () => {
    await pull(T + 60_000, { groups: [group()] });
    const it_ = onlyIssue();
    // An alert on someone else's page that names this issue.
    const theirs = { ...alerts()[0], pageId: "p2" };
    expect(resolveIssueFromAlert(db, theirs, { by: "x" }, T)).toBe(false);
    expect(
      resolveIssueFromAlert(
        db,
        { ...alerts()[0], via: "pagerduty" },
        { by: "x" },
        T,
      ),
    ).toBe(false);
    expect(onlyIssue().status).toBe("unresolved");
    expect(it_.status).toBe("unresolved");
  });
});

describe("removeRule", () => {
  it("resolves its open alerts and keeps their issues open", async () => {
    await pull(T + 60_000, { groups: [group()] });
    const [view] = appRules(db, web.id);
    expect(removeRule(db, view, T + 90_000)).toBe(1);
    expect(alerts()[0]).toMatchObject({
      status: "resolved",
      resolvedBy: "The rule was removed",
    });
    expect(onlyIssue().status).toBe("unresolved");
    expect(
      db
        .select()
        .from(alertSource)
        .where(eq(alertSource.id, view.source.id))
        .get(),
    ).toBeUndefined();
    expect(db.select().from(issueAlertFire).all()).toEqual([]);
  });
});

describe("throttled", () => {
  const fires = [{ release: "web@1", firedAt: T - 2 * DAY }];

  it("holds an issue once per release, and once a day without one", () => {
    expect(throttled("release", fires, "web@1", T)).toBe(true);
    expect(throttled("release", fires, "web@2", T)).toBe(false);
    expect(
      throttled("release", [{ release: "", firedAt: T - 60 * MIN }], "", T),
    ).toBe(true);
    expect(
      throttled("release", [{ release: "", firedAt: T - DAY - 1 }], "", T),
    ).toBe(false);
  });

  it("holds an issue for the minutes given, whatever the release", () => {
    expect(
      throttled("30", [{ release: "a", firedAt: T - 29 * MIN }], "b", T),
    ).toBe(true);
    expect(
      throttled("30", [{ release: "a", firedAt: T - 31 * MIN }], "b", T),
    ).toBe(false);
  });
});

describe("filterSql", () => {
  it("names its values as parameters, and leaves the level to the issue", () => {
    const r = {
      minLevel: "warning",
      environments: '["production"]',
      release: "web@2*",
      tags: '[["browser","Firefox"]]',
    } as IssueAlertRule;
    const f = filterSql(r, 7, "f0");
    expect(f.sql).toBe(
      "app_num = {f0a:UInt32} AND environment IN {f0e:Array(String)} AND startsWith(release, {f0r:String}) AND tags[{f0k0:String}] = {f0v0:String}",
    );
    expect(f.params).toEqual({
      f0a: 7,
      f0e: ["production"],
      f0r: "web@2",
      f0k0: "browser",
      f0v0: "Firefox",
    });
  });
});

describe("alertOnVolume", () => {
  it("alerts when an issue passes its count, then holds it for the throttle", async () => {
    await pull(T + 60_000, { groups: [group({ level: "warning" })] });
    rule({
      name: "Busy",
      onNew: false,
      onRegressed: false,
      eventCount: 100,
      eventMinutes: 5,
      minPriority: "low",
      throttle: "30",
    });
    const counts = [
      { app_num: web.num, hash: "77", n0: "150", r0: "web@1.0.0" },
    ];
    const { ch, queries } = fakeCh({ counts });
    expect(await alertOnVolume(ch, db, T + 120_000)).toBe(1);
    expect(queries[0].sql).toContain("HAVING n0 >= {k0:UInt64}");
    expect(queries[0].params).toMatchObject({
      k0: 100,
      s0: T + 120_000 - 5 * MIN,
    });
    const [a] = alerts();
    expect(JSON.parse(a.details!).details).toMatchObject({
      trigger: "Events",
      events: "150",
    });
    expect(JSON.parse(a.details!).description).toBe("150 events in 5 minutes.");
    // Within the 30 minutes nothing more.
    expect(await alertOnVolume(fakeCh({ counts }).ch, db, T + 20 * MIN)).toBe(
      0,
    );
  });

  it("calls an issue escalating only when it is a day old", async () => {
    await pull(T + 60_000, { groups: [group()] });
    rule({
      name: "Spikes",
      onNew: false,
      onRegressed: false,
      onEscalating: true,
    });
    const counts = [
      { app_num: web.num, hash: "77", h0: "500", w0: "100", r0: "" },
    ];
    // An hour after it was first seen it is new, not escalating.
    expect(await alertOnVolume(fakeCh({ counts }).ch, db, T + 60 * MIN)).toBe(
      0,
    );
    expect(await alertOnVolume(fakeCh({ counts }).ch, db, T + 2 * DAY)).toBe(1);
    // The default rule told of it as new; this one as escalating.
    expect(alerts().map((a) => JSON.parse(a.details!).details.trigger)).toEqual(
      ["New issue", "Escalating"],
    );
  });

  it("does not call a steady issue escalating", async () => {
    await pull(T + 60_000, { groups: [group()] });
    rule({
      name: "Spikes",
      onNew: false,
      onRegressed: false,
      onEscalating: true,
    });
    // 500 in the hour against 10,000 in the week is under ten times.
    const counts = [
      { app_num: web.num, hash: "77", h0: "500", w0: "10000", r0: "" },
    ];
    expect(await alertOnVolume(fakeCh({ counts }).ch, db, T + 2 * DAY)).toBe(0);
  });
});

describe("after the review", () => {
  it("resolves the issue's alerts from its other rules with the one resolved", async () => {
    rule({ name: "First" });
    rule({ name: "Second" });
    // Two rules, two alerts.
    await pull(T + 60_000, { groups: [group()] });
    expect(alerts().map((a) => a.status)).toEqual(["triggered", "triggered"]);
    applyTo(db, alerts()[0], "resolve", { by: "Ana in Slack" }, T + 61_000);
    expect(alerts().map((a) => [a.status, a.resolvedBy])).toEqual([
      ["resolved", "Ana in Slack"],
      ["resolved", "Ana in Slack"],
    ]);
    expect(onlyIssue().status).toBe("resolved");
  });

  it("does not alert on a regression from before the rule was made", async () => {
    await pull(T + 60_000, { groups: [group()] });
    applyTo(db, alerts()[0], "resolve", { by: "Ana" }, T + 61_000);
    // Back, and the default rule alerts on it.
    await pull(T + 120_000, { groups: [group({ rcv: String(T + 100_000) })] });
    expect(onlyIssue().substatus).toBe("regressed");
    expect(alerts()).toHaveLength(2);
    const late = rule(
      { name: "Late", onNew: false, throttle: "30" },
      T + 150_000,
    );
    await pull(T + 180_000, { groups: [group({ rcv: String(T + 170_000) })] });
    expect(alerts()).toHaveLength(2);
    expect(alerts().filter((x) => x.sourceId === late.source.id)).toEqual([]);
  });

  it("keeps pulling when the rule filters cannot be read", async () => {
    rule({ name: "Prod", environments: ["production"] });
    const queries: string[] = [];
    const ch: ChClient = {
      async query<R>(sql: string) {
        queries.push(sql);
        if (sql.includes("groupUniqArray")) return [group()] as R[];
        throw new Error("Max query size exceeded");
      },
      async insert() {},
    };
    const r = await pullAndAlert(ch, db, T + 60_000);
    expect(r).toMatchObject({ made: 1, alerts: 0 });
    // The groups, the seen values, the filters and the releases; the
    // last three failed.
    expect(queries).toHaveLength(4);
    // The cursor moved, so the next pull reads on from here.
    expect(db.select().from(errorsSync).get()?.receivedUpTo).toBe(
      T + 60_000 - 15_000,
    );
  });

  it("reads the filters of many rules in batches", async () => {
    const more = ["Api", "Jobs"].map((name) => {
      const made = createApp(db, "u1", { name, pageId: "p1" }, T);
      if ("error" in made) throw new Error(made.error);
      return made.app;
    });
    for (const a of [web, ...more])
      for (let i = 0; i < 14; i++) {
        const made = createRule(
          db,
          a,
          input({ name: `R${i}`, environments: ["production"] }),
          T,
        );
        if ("error" in made) throw new Error(made.error);
      }
    const { queries } = await pull(T + 60_000, {
      groups: [web, ...more].map((a) => group({ app_num: a.num })),
    });
    // 42 rules: the groups, the seen values, two batches, the releases.
    expect(42).toBeGreaterThan(RULES_PER_QUERY);
    expect(queries.map((q) => q.sql.includes("countIf"))).toEqual([
      false,
      false,
      true,
      true,
      false,
    ]);
  });

  it("fires nothing for a rule removed while ClickHouse answered", async () => {
    await pull(T + 60_000, { groups: [group()] });
    const view = rule({
      name: "Busy",
      onNew: false,
      onRegressed: false,
      eventCount: 1,
      eventMinutes: 5,
      throttle: "30",
    });
    const ch: ChClient = {
      async query<R>() {
        removeRule(db, view, T + 90_000);
        return [{ app_num: web.num, hash: "77", n0: "5", r0: "" }] as R[];
      },
      async insert() {},
    };
    expect(await alertOnVolume(ch, db, T + 120_000)).toBe(0);
    // Only the default rule's alert for the new issue.
    expect(alerts()).toHaveLength(1);
  });
});

describe("categories through the app's schema", () => {
  it("alerts only on issues in a category the rule names, a merged spelling counting as its target", async () => {
    const { applyChanges, readChanges } = await import("./app-schema");
    applyChanges(
      db,
      freshApp(),
      readChanges([
        { op: "set", kind: "category", key: "billing", label: "Billing" },
        { op: "set", kind: "category", key: "biling" },
        { op: "merge", kind: "category", key: "biling", into: "billing" },
        // Another category whose label is the rule's key: not the same.
        { op: "set", kind: "category", key: "payments", label: "billing" },
      ]),
      { id: "u1", label: "owner@example.com", via: "dashboard" },
      T,
    );
    const view = rule({
      name: "Billing",
      minPriority: "low",
      categories: ["billing"],
    });
    expect(appRules(db, web.id)[0].rule.categories).toBe('["billing"]');
    expect(ruleSummary(view.rule)).toBe(
      "New issues, regressions; category billing; once per release",
    );
    // Judged on the issue, like the level: no events are counted for it.
    expect(hasEventFilters(view.rule)).toBe(false);
    const { queries } = await pull(T + 60_000, {
      groups: [
        group({ hash: "1", cat: "billing", title: "A" }),
        group({ hash: "2", cat: "biling", title: "B" }),
        group({ hash: "3", cat: "ops", title: "C" }),
        group({ hash: "4", title: "D" }),
        group({ hash: "5", cat: "payments", title: "E" }),
      ],
    });
    expect(queries.some((q) => q.sql.includes("countIf"))).toBe(false);
    expect(alerts().map((a) => a.summary.split(": ")[1])).toEqual(["A", "B"]);
  });

  it("names the categories in its summary", () => {
    const view = rule({ categories: ["billing", "ops"] });
    expect(ruleSummary(view.rule)).toBe(
      "New issues, regressions; high priority; categories billing, ops; once per release",
    );
  });

  it("holds an issue of another category back from a count too", async () => {
    const view = rule({
      name: "Ops",
      onNew: false,
      onRegressed: false,
      eventCount: 1,
      eventMinutes: 5,
      minPriority: "low",
      categories: ["ops"],
    });
    await pull(T + 60_000, {
      groups: [
        group({ hash: "1", cat: "billing", title: "A" }),
        group({ hash: "2", cat: "ops", title: "B" }),
      ],
    });
    const ch: ChClient = {
      async query<R>() {
        return [
          { app_num: web.num, hash: "1", n0: "5", r0: "" },
          { app_num: web.num, hash: "2", n0: "5", r0: "" },
        ] as R[];
      },
      async insert() {},
    };
    expect(await alertOnVolume(ch, db, T + 120_000)).toBe(1);
    expect(
      alerts()
        .filter((a) => a.sourceId === view.source.id)
        .map((a) => a.summary.split(": ")[1]),
    ).toEqual(["B"]);
  });
});

describe("levels through the app's schema", () => {
  it("lets a rule's level threshold read the app's own ranking, as the alert does", async () => {
    const { applyChanges, readChanges } = await import("./app-schema");
    applyChanges(
      db,
      freshApp(),
      readChanges([
        { op: "set", kind: "level", key: "signup-failed", like: "info" },
        { op: "set", kind: "level", key: "card-declined", like: "fatal" },
      ]),
      { id: "u1", label: "owner@example.com", via: "dashboard" },
      T,
    );
    rule({ name: "Loud", minLevel: "error", minPriority: "low" });
    // Sent as Sentry errors, ranked by the app as info and fatal.
    await pull(T + 60_000, {
      groups: [
        group({
          hash: "1",
          level: "signup-failed",
          slevel: "error",
          title: "A",
        }),
        group({
          hash: "2",
          level: "card-declined",
          slevel: "info",
          title: "B",
        }),
      ],
    });
    const fired = alerts();
    expect(fired.map((a) => [a.summary.split(": ")[1], a.severity])).toEqual([
      ["B", "critical"],
    ]);
  });
});

describe("mergedHashes", () => {
  function row(a: App, hash: string): GroupRow {
    return {
      app_num: a.num,
      hash,
      first: T,
      last: T,
      received: T,
      count: 1,
      title: `Error ${hash}`,
      culprit: "",
      level: "error",
      type: "error",
      platform: "node",
      environments: [],
      release: "",
      firstRelease: "",
    };
  }

  function merge(a: App, hashes: string[]) {
    const ids = db
      .select()
      .from(issue)
      .where(eq(issue.appId, a.id))
      .all()
      .filter((i) => hashes.includes(i.title.replace("Error ", "")));
    expect(mergeIssues(db, ids, "u1", T)).toBeNull();
  }

  it("names every merged hash with its app, since two apps can hold the same hash", () => {
    const made = createApp(db, "u1", { name: "Api", pageId: "p1" }, T);
    if ("error" in made) throw new Error(made.error);
    const api = made.app;
    const quietMade = createApp(db, "u1", { name: "Quiet", pageId: "p1" }, T);
    if ("error" in quietMade) throw new Error(quietMade.error);
    const quiet = quietMade.app;
    // The same three hashes in each app; each merges a different pair.
    for (const a of [web, api, quiet])
      applyGroups(db, [row(a, "1"), row(a, "2"), row(a, "3")], T);
    merge(web, ["1", "2"]);
    merge(api, ["2", "3"]);
    const pairs = (apps: number[]) => {
      const m = mergedHashes(db, apps);
      expect(m.apps).toHaveLength(m.from.length);
      expect(m.to).toHaveLength(m.from.length);
      return m.apps.map((a, i) => `${a}:${m.from[i]}>${m.to[i]}`).sort();
    };
    expect(pairs([web.num, api.num, quiet.num])).toEqual(
      [`${web.num}:2>1`, `${api.num}:3>2`].sort(),
    );
    expect(pairs([web.num])).toEqual([`${web.num}:2>1`]);
    expect(pairs([quiet.num])).toEqual([]);
  });

  it("keeps the count of hashes an issue holds, and reads merged issues through its own index", () => {
    applyGroups(db, [row(web, "1"), row(web, "2"), row(web, "3")], T);
    const counts = () =>
      db
        .select({ title: issue.title, n: issue.hashCount })
        .from(issue)
        .orderBy(issue.num)
        .all();
    expect(counts().map((c) => c.n)).toEqual([1, 1, 1]);
    merge(web, ["1", "2"]);
    expect(counts()).toEqual([
      { title: "Error 1", n: 2 },
      { title: "Error 3", n: 1 },
    ]);
    merge(web, ["1", "3"]);
    expect(counts()).toEqual([{ title: "Error 1", n: 3 }]);
    const plan = sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT app.num, issue_hash.group_hash, issue_hash.issue_id FROM issue
         INNER JOIN app ON app.id = issue.app_id
         INNER JOIN issue_hash ON issue_hash.issue_id = issue.id
         WHERE app.num IN (1, 2) AND "issue"."hash_count" > 1`,
      )
      .all() as { detail: string }[];
    const text = plan.map((p) => p.detail).join("\n");
    expect(text).toContain("issue_merged_idx");
    expect(text).not.toMatch(/SCAN issue_hash\b/);
  });
});

describe("a noisy first pull", () => {
  /** 200 distinct high-priority groups in one pull. */
  const noisy = (n = 200) =>
    Array.from({ length: n }, (_, i) =>
      group({ hash: String(1000 + i), title: `Error ${i}` }),
    );

  async function settle() {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  /** Sends the summaries due, catching them with where each went. */
  async function summaries(at: number) {
    const out: Array<{ to: string[]; event: AlertEvent }> = [];
    const n = await sendSummaries(db, at, {
      send: async (to, event) => {
        out.push({ to: to.map((d) => d.id), event });
        return to.map((d) => ({
          destinationId: d.id,
          channel: d.kind,
          ok: true,
        }));
      },
      fetch: vi.fn() as unknown as typeof fetch,
    });
    return { n, out };
  }

  it("pages the default rule's first 20 one by one and holds the rest for a summary", async () => {
    // The page tells its owner by email, as a new app's page does.
    db.update(statusPage)
      .set({ alertOwnerEmail: true })
      .where(eq(statusPage.id, "p1"))
      .run();
    const { r } = await pull(T + 60_000, { groups: noisy() });
    await settle();
    expect(r).toMatchObject({ made: 200, alerts: 200 });
    const rows = alerts();
    const [view] = appRules(db, web.id);
    // The rule's alerts are on its source, errors, high priority.
    expect(rows).toHaveLength(200);
    expect(
      rows.every(
        (a) => a.sourceId === view.source.id && a.severity === "error",
      ),
    ).toBe(true);
    expect(rows.filter((a) => !a.held)).toHaveLength(RULE_PER_HOUR);
    expect(rows.filter((a) => a.held)).toHaveLength(200 - RULE_PER_HOUR);
    // Twenty were told, one by one, to the page's address.
    const one = sentOut.calls.filter((c) => c.event.kind === "alert-triggered");
    expect(one).toHaveLength(RULE_PER_HOUR);
    // Held ones were not told, and are still open and listed.
    const held = rows.filter((a) => a.held);
    expect(held.every((a) => a.status === "triggered")).toBe(true);
    expect(held.every((a) => a.notifiedAt === null)).toBe(true);

    // One summary for the rule, to the same place, listing all the rest.
    const first = await summaries(T + 60_000);
    expect(first.n).toBe(1);
    expect(first.out[0].event.kind).toBe("alert-summary");
    expect(first.out[0].event.digest).toMatchObject({
      count: 200 - RULE_PER_HOUR,
      rule: DEFAULT_RULE_NAME,
    });
    expect(first.out[0].to).toEqual(one[0].to);
    // Nothing more until the next 15 minutes.
    expect((await summaries(T + 2 * 60_000)).n).toBe(0);
  });

  it("sends a rule's summary where that rule's alerts go", async () => {
    const hook = addDestination(
      db,
      "u1",
      { kind: "webhook", target: "https://hooks.example.com/errors" },
      T,
    ).row;
    rule({
      name: "Loud",
      routing: {
        ownRouting: true,
        repeatMinutes: 0,
        groupMinutes: 0,
        destinationIds: [hook.id],
        memberIds: [],
      },
    });
    await pull(T + 60_000, { groups: noisy(60) });
    await settle();
    expect(alerts()).toHaveLength(60);
    expect(alerts().filter((a) => a.held)).toHaveLength(60 - RULE_PER_HOUR);
    expect(sentOut.calls.map((c) => c.to)).toEqual(
      Array.from({ length: RULE_PER_HOUR }, () => [hook.id]),
    );
    const later = await summaries(T + 60_000);
    expect(later.out.map((s) => s.to)).toEqual([[hook.id]]);
    expect(later.out[0].event.digest).toMatchObject({
      count: 60 - RULE_PER_HOUR,
      rule: "Loud",
    });
  });

  it("holds nothing back from a quiet app", async () => {
    await pull(T + 60_000, { groups: noisy(RULE_PER_HOUR) });
    expect(alerts().filter((a) => a.held)).toEqual([]);
  });
});
