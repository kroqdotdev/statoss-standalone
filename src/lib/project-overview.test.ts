import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { getDrizzle, getSqlite } from "@/db";
import {
  app,
  appRelease,
  deploy,
  issue,
  monitor,
  statusPage,
  user,
} from "@/db/schema";
import { triggerAlert } from "./alert-records";
import { markOf } from "./app-mark";
import { createApp } from "./apps";
import { insertCheck, setState } from "./checks";
import { setClickHouseForTests, type ChClient } from "./clickhouse";
import type { NowEvent, NowProject } from "./now";
import {
  checkHours,
  errorDays,
  eventBars,
  logDays,
  monitorSentence,
  projectEvents,
  projectOverview,
  shareChange,
  type IssueLine,
  type MonitorWords,
} from "./project-overview";
import { createProject } from "./projects";
import { shellOf } from "./shell";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 9, 10, 18, 3);

describe("a project's monitors in a sentence", () => {
  const none: MonitorWords = {
    down: [],
    slow: [],
    waiting: [],
    maintenance: [],
    total: 0,
    paused: 0,
  };
  const say = (over: Partial<MonitorWords>) =>
    monitorSentence({ ...none, ...over });

  it("says nothing with no monitor", () => {
    expect(say({})).toBeNull();
  });

  it("says as Now does when everything is up", () => {
    expect(say({ total: 1 })).toBe("The monitor is up.");
    expect(say({ total: 8 })).toBe("All 8 monitors are up.");
  });

  it("says how many are paused by the server's limit", () => {
    expect(say({ total: 3, paused: 1 })).toBe(
      "All 3 monitors are up. 1 is paused by the server's monitor limit.",
    );
    expect(say({ down: ["API"], total: 3, paused: 2 })).toBe(
      "API is down. The other 2 are up. 2 are paused by the server's monitor limit.",
    );
  });

  it("names what is down and what is slow, and counts the rest", () => {
    expect(say({ down: ["Checkout"], slow: ["Dashboard"], total: 8 })).toBe(
      "Checkout is down. Dashboard is slow. The other 6 are up.",
    );
    expect(say({ down: ["Checkout", "API"], total: 3 })).toBe(
      "Checkout and API are down. The other monitor is up.",
    );
    expect(say({ slow: ["Dashboard"], total: 1 })).toBe("Dashboard is slow.");
  });

  it("counts the names past the first few", () => {
    expect(say({ down: ["A", "B", "C", "D"], total: 4 })).toBe(
      "A, B, C and D are down.",
    );
    expect(say({ down: ["A", "B", "C", "D", "E", "F"], total: 1206 })).toBe(
      "A, B, C and 3 more are down. The other 1,200 are up.",
    );
  });

  it("never counts a monitor that waits or is in a window as up", () => {
    expect(say({ waiting: ["API"], total: 1 })).toBe(
      "Waiting for a first check.",
    );
    expect(say({ waiting: ["API"], total: 3 })).toBe(
      "API is waiting for a first check. The other 2 are up.",
    );
    expect(say({ maintenance: ["API", "Web"], down: ["Shop"], total: 4 })).toBe(
      "Shop is down. API and Web are in maintenance. The other monitor is up.",
    );
  });

  it("says so when the server's limit leaves none checked", () => {
    expect(say({ paused: 2 })).toBe("Paused by the server's monitor limit.");
  });
});

describe("the day's errors from the apps' charts", () => {
  /** A chart of `points`, in bars of `hours`. */
  const chart = (hours: number, ...series: number[][]) => ({
    levels: {
      from: 0,
      to: 0,
      bucketMs: hours * HOUR,
      total: 0,
      groups: series.length,
      rows: [],
      series: series.map((points, i) => ({
        key: String(i),
        label: String(i),
        color: null,
        points,
        total: 0,
      })),
    },
  });

  it("adds the last day's bars, and the day's before them", () => {
    // Six-hour bars: four to a day. Two levels, bar for bar.
    const web = chart(
      6,
      [9, 9, 1, 1, 1, 1, 2, 2, 2, 2],
      [9, 9, 0, 0, 0, 5, 0, 0, 0, 1],
    );
    expect(errorDays([web])).toEqual({ day: 9, before: 9 });
  });

  it("adds every app, each by its own bars", () => {
    const web = chart(6, [1, 1, 1, 1, 2, 2, 2, 2]);
    const api = chart(12, [7, 10, 20, 30, 40]);
    expect(errorDays([web, api])).toEqual({ day: 78, before: 34 });
  });

  it("is nothing for no app, and for a chart shorter than two days", () => {
    expect(errorDays([])).toEqual({ day: 0, before: 0 });
    expect(errorDays([chart(6, [1, 2, 3, 4, 5])])).toEqual({
      day: 14,
      before: 1,
    });
  });

  it("adds the apps' bars into one line, oldest first", () => {
    const web = chart(6, [1, 0, 2, 0], [0, 3, 0, 0]);
    const api = chart(6, [5, 0, 0, 4]);
    expect(eventBars([web, api])).toEqual([6, 3, 2, 4]);
    // A shorter chart counts toward the newest bars.
    expect(eventBars([web, chart(6, [10, 20])])).toEqual([1, 3, 12, 20]);
    expect(eventBars([])).toEqual([]);
  });
});

describe("how the checks figure moved", () => {
  it("says the change in points, as the figures read", () => {
    const than = "the day before";
    expect(
      shareChange({ up: 996, total: 1000 }, { up: 1000, total: 1000 }, than),
    ).toEqual({ dir: "down", text: "0.4 points lower than the day before" });
    expect(
      shareChange({ up: 99, total: 100 }, { up: 98, total: 100 }, than),
    ).toEqual({ dir: "up", text: "1 point higher than the day before" });
    expect(
      shareChange({ up: 50, total: 50 }, { up: 7, total: 7 }, than),
    ).toEqual({ dir: "same", text: "The same as the day before" });
    // A share shown as 99.99% against 100% is a change, as the reader sees it.
    expect(
      shareChange({ up: 99_999, total: 100_000 }, { up: 3, total: 3 }, than),
    ).toEqual({ dir: "down", text: "0.01 points lower than the day before" });
  });

  it("has nothing to compare without checks on either day", () => {
    expect(
      shareChange({ up: 5, total: 5 }, { up: 0, total: 0 }, "the day before"),
    ).toBeNull();
    expect(
      shareChange({ up: 0, total: 0 }, { up: 5, total: 5 }, "the day before"),
    ).toBeNull();
  });

  it("adds the day before and draws the last 24 hours from the hours", () => {
    const now = Date.UTC(2026, 9, 10, 18, 3);
    const hour = Date.UTC(2026, 9, 10, 18);
    const rows = [
      // The day before: 24 whole hours ending where the day's hour starts.
      { ts: hour - 48 * HOUR, up: 9, total: 10 },
      { ts: hour - 25 * HOUR, up: 10, total: 10 },
      // The hour the day starts in is neither.
      { ts: hour - 24 * HOUR, up: 0, total: 50 },
      // The last 24 hours: three with checks, the rest carried.
      { ts: hour - 20 * HOUR, up: 4, total: 4 },
      { ts: hour - 10 * HOUR, up: 1, total: 4 },
      { ts: hour, up: 3, total: 4 },
    ];
    const { before, spark } = checkHours(rows, now);
    expect(before).toEqual({ up: 19, total: 20 });
    // From the first hour with checks, 20 hours ago, to this one.
    expect(spark).toHaveLength(21);
    expect(spark[0]).toBe(100);
    expect(spark[9]).toBe(100);
    expect(spark[10]).toBe(25);
    expect(spark[19]).toBe(25);
    expect(spark[20]).toBe(75);
    expect(checkHours([], now)).toEqual({
      before: { up: 0, total: 0 },
      spark: [],
    });
  });
});

describe("the log lines figure", () => {
  it("adds the newest 24 hours and the 24 before them", () => {
    const read = logDays([
      { h: "0", n: "5" },
      { h: "23", n: "6" },
      { h: "24", n: "7" },
      { h: "47", n: "8" },
      // Outside the two days: left out.
      { h: "48", n: "100" },
      { h: "-1", n: "100" },
    ]);
    expect(read.day).toBe(15);
    expect(read.before).toBe(11);
    expect(read.hours).toHaveLength(24);
    expect(read.hours[0]).toBe(7);
    expect(read.hours[23]).toBe(8);
  });
});

describe("which events are a project's", () => {
  const mark = markOf("Shop", "teal");
  const shop: NowProject = { id: "shop", name: "Shop", mark };
  const docs: NowProject = { id: "docs", name: "Docs", mark };
  const since = NOW - DAY;
  const line = (
    text: string,
    at: number,
    project: NowProject | null,
  ): NowEvent => ({ at, tone: "none", text, project });
  const fresh: IssueLine = {
    id: "i1",
    shortId: "WEB-1",
    title: "Boom",
    firstSeen: NOW - 2 * HOUR,
    substatus: "new",
    substatusAt: NOW - 2 * HOUR,
    high: true,
  };

  it("keeps its own, and leaves out another's and the team's", () => {
    const events = [
      line("v2 deployed", NOW - HOUR, shop),
      line("Docs API went down", NOW - 2 * HOUR, docs),
      line("Ana went on call", NOW - 3 * HOUR, null),
      line("Alert #4 opened", NOW - 4 * HOUR, shop),
    ];
    expect(projectEvents(events, [], shop, since).map((e) => e.text)).toEqual([
      "v2 deployed",
      "Alert #4 opened",
    ]);
  });

  it("tells an issue that is new, and one that came back, in their place", () => {
    const back: IssueLine = {
      ...fresh,
      id: "i2",
      shortId: "WEB-2",
      title: "Again",
      firstSeen: NOW - 9 * DAY,
      substatus: "regressed",
      substatusAt: NOW - 30 * MIN,
      high: false,
    };
    const out = projectEvents(
      [line("v2 deployed", NOW - HOUR, shop)],
      [fresh, back],
      shop,
      since,
    );
    expect(out.map((e) => e.text)).toEqual([
      "Issue WEB-2 came back",
      "v2 deployed",
      "Issue WEB-1 is new",
    ]);
    expect(out[0]).toMatchObject({
      at: NOW - 30 * MIN,
      tone: "none",
      detail: "Again",
      href: "/app/issues/i2",
      project: shop,
    });
    expect(out[2]).toMatchObject({ at: NOW - 2 * HOUR, tone: "fail" });
  });

  it("tells both of an issue first seen and come back in the day", () => {
    const both = { ...fresh, substatus: "regressed", substatusAt: NOW - HOUR };
    expect(projectEvents([], [both], shop, since).map((e) => e.text)).toEqual([
      "Issue WEB-1 came back",
      "Issue WEB-1 is new",
    ]);
  });

  it("leaves out what is older than the day, and keeps the newest", () => {
    const old = { ...fresh, firstSeen: since - 1, substatusAt: since - 1 };
    expect(projectEvents([], [old], shop, since)).toEqual([]);
    const many = Array.from({ length: 20 }, (_, i) =>
      line(`e${i}`, NOW - i * MIN, shop),
    );
    const kept = projectEvents(many, [], shop, since, 5);
    expect(kept.map((e) => e.text)).toEqual(["e0", "e1", "e2", "e3", "e4"]);
  });
});

describe("a project's overview", () => {
  let shop = "";
  let docs = "";

  beforeEach(() => {
    const db = getDrizzle();
    db.delete(user).run();
    const g = globalThis as {
      __statossDays?: Map<string, unknown>;
      __statossStrips?: Map<string, unknown>;
    };
    g.__statossDays?.clear();
    g.__statossStrips?.clear();
    db.insert(user)
      .values({ id: "t1", name: "Owner", email: "owner@example.test" })
      .run();
    shop = project("Shop");
    docs = project("Docs");
  });

  afterEach(() => {
    setClickHouseForTests(undefined);
    vi.restoreAllMocks();
  });

  function project(name: string): string {
    const made = createProject(getDrizzle(), "t1", { name }, NOW);
    if ("error" in made) throw new Error(made.error);
    return made.project.id;
  }

  function page(id: string, projectId: string, monitors: string[]) {
    const db = getDrizzle();
    db.insert(statusPage)
      .values({ id, userId: "t1", name: id, slug: id, projectId })
      .run();
    monitors.forEach((name, i) =>
      db
        .insert(monitor)
        .values({
          id: name,
          pageId: id,
          name,
          url: "https://example.com",
          position: i,
        })
        .run(),
    );
  }

  function state(id: string, status: "up" | "slow" | "down") {
    setState(getSqlite(), {
      monitorId: id,
      status,
      consecutiveFails: status === "down" ? 2 : 0,
      consecutiveSlow: 0,
      since: NOW - 2 * DAY,
    });
  }

  /** Checks a minute apart from two hours ago, each ok or not as `pattern` says. */
  function checks(monitorId: string, pattern: string) {
    [...pattern].forEach((c, i) =>
      insertCheck(getSqlite(), {
        monitorId,
        ts: NOW - 2 * HOUR + i * MIN,
        ok: c === "." ? 1 : 0,
        statusCode: c === "." ? 200 : 503,
        latencyMs: c === "." ? 80 : null,
        error: c === "." ? null : "HTTP 503",
      }),
    );
  }

  function appIn(projectId: string, name: string, sent = true) {
    const made = createApp(getDrizzle(), "t1", { name, projectId }, NOW);
    if ("error" in made) throw new Error(made.error);
    if (sent)
      getDrizzle()
        .update(app)
        .set({ firstEventAt: NOW - 5 * DAY, lastEventAt: NOW - HOUR })
        .where(eq(app.id, made.app.id))
        .run();
    return { ...made.app, firstEventAt: sent ? NOW - 5 * DAY : null };
  }

  function issueOn(appId: string, over: Partial<typeof issue.$inferInsert>) {
    getDrizzle()
      .insert(issue)
      .values({
        id: `is-${over.num}`,
        appId,
        num: 1,
        title: "Boom",
        firstSeen: NOW - HOUR,
        lastSeen: NOW,
        createdAt: NOW - HOUR,
        substatusAt: NOW - HOUR,
        ...over,
      })
      .run();
  }

  async function overview(projectId: string) {
    const shell = shellOf("t1", NOW);
    const held = shell.projects.find((p) => p.id === projectId)!;
    return projectOverview("t1", held, shell);
  }

  /**
   * ClickHouse answering the page's reads: the events of each app as 3 in
   * the bar that ends a day ago and 4 in the newest, from 2 users, and 12
   * log lines in the last hour and 4 the day before.
   */
  function answering(): ChClient {
    return {
      insert: async () => {},
      query: async <T>(sql: string, params: Record<string, unknown> = {}) => {
        const nums = (params.apps as number[] | undefined) ?? [];
        if (sql.includes("errors.logs_volume"))
          return [
            { h: "10", n: "4" },
            { h: "47", n: "12" },
          ] as T[];
        if (sql.includes(" AS sg"))
          return nums.flatMap((n) => [
            { app_num: n, sg: "error", b: "51", m: "3" },
            { app_num: n, sg: "error", b: "55", m: "4" },
          ]) as T[];
        if (sql.includes(" AS g"))
          return nums.map((n) => ({ app_num: n, g: "error", m: "7" })) as T[];
        return nums.map((n) => ({ app_num: n, n: "7", u: "2" })) as T[];
      },
    };
  }

  it("says how its own monitors are and what share of checks passed", async () => {
    page("shop-page", shop, ["Checkout", "Cart", "Search"]);
    page("shop-admin", shop, ["Admin"]);
    page("docs-page", docs, ["Docs"]);
    state("Checkout", "down");
    state("Cart", "up");
    state("Search", "up");
    state("Admin", "up");
    state("Docs", "slow");
    checks("Checkout", "..xx");
    checks("Cart", "....");
    checks("Admin", "..");
    checks("Docs", "xxxx");

    const o = await overview(shop);
    expect(o.sentence).toBe("Checkout is down. The other 3 are up.");
    expect(o.checks).toEqual({ up: 8, total: 10 });
    expect(o.pageChecks.get("shop-page")).toEqual({ up: 6, total: 8 });
    expect(o.pageChecks.get("shop-admin")).toEqual({ up: 2, total: 2 });
    expect(o.pageChecks.has("docs-page")).toBe(false);
    expect((await overview(docs)).sentence).toBe("Docs is slow.");
  });

  it("reads the checks hour by hour, for the figure's change and line", async () => {
    page("shop-page", shop, ["Checkout"]);
    page("docs-page", docs, ["Docs"]);
    state("Checkout", "up");
    state("Docs", "up");
    checks("Checkout", "...x");
    const at = (monitorId: string, ts: number, ok: 0 | 1) =>
      insertCheck(getSqlite(), {
        monitorId,
        ts,
        ok,
        statusCode: ok ? 200 : 503,
        latencyMs: ok ? 80 : null,
        error: ok ? null : "HTTP 503",
      });
    // The day before: one pass in two. Another project's check is not counted.
    at("Checkout", NOW - 30 * HOUR, 1);
    at("Checkout", NOW - 30 * HOUR + MIN, 0);
    at("Docs", NOW - 30 * HOUR, 1);

    const o = await overview(shop);
    expect(o.checks).toEqual({ up: 3, total: 4 });
    expect(o.checksBefore).toEqual({ up: 1, total: 2 });
    // Checks two hours ago: three hours of line, this one included.
    expect(o.checkSpark).toEqual([75, 75, 75]);
  });

  it("has no sentence, no checks and no figures of apps with nothing in it", async () => {
    const o = await overview(shop);
    expect(o).toMatchObject({
      sentence: null,
      checks: { up: 0, total: 0 },
      checksBefore: { up: 0, total: 0 },
      checkSpark: [],
      apps: [],
      errors: undefined,
      logLines: undefined,
      events: [],
    });
  });

  it("reads its apps' events, users, issues and newest release together", async () => {
    setClickHouseForTests(answering());
    const web = appIn(shop, "Web");
    const quiet = appIn(shop, "Worker", false);
    appIn(docs, "Docs site");
    issueOn(web.id, { num: 1 });
    issueOn(web.id, { num: 2 });
    issueOn(web.id, { num: 3, status: "resolved" });
    getDrizzle()
      .insert(appRelease)
      .values([
        {
          id: "r1",
          appId: web.id,
          version: "1.4.1",
          firstSeen: NOW - 3 * DAY,
          createdAt: NOW - 3 * DAY,
        },
        {
          id: "r2",
          appId: web.id,
          version: "1.4.2",
          firstSeen: NOW - DAY,
          createdAt: NOW - DAY,
        },
      ])
      .run();

    const o = await overview(shop);
    expect(o.apps.map((a) => a.app.name)).toEqual(["Web", "Worker"]);
    expect(o.apps[0]).toMatchObject({ open: 2, release: "1.4.2" });
    expect(o.apps[0].read).toMatchObject({ users: 2, levels: { total: 7 } });
    // An app that never sent an event is not asked about.
    expect(o.apps[1]).toMatchObject({ open: 0, release: null, read: null });
    expect(o.apps[1].app.id).toBe(quiet.id);
    // Two weeks in six-hour bars: the newest four are the last day.
    expect(o.chart.to - o.chart.from).toBe(14 * DAY);
    expect(o.errors).toEqual({ day: 4, before: 3 });
    // The same bars as one line: the two weeks, oldest first.
    expect(o.eventBars).toHaveLength(56);
    expect(o.eventBars?.slice(-5)).toEqual([3, 0, 0, 0, 4]);
  });

  it("counts the log lines of a project's apps", async () => {
    setClickHouseForTests(answering());
    appIn(shop, "Web");
    const lines = (await overview(shop)).logLines;
    expect(lines).toMatchObject({ day: 12, before: 4 });
    expect(lines?.hours).toHaveLength(24);
    expect(lines?.hours.at(-1)).toBe(12);
    // A project with no app has no figure, without asking.
    expect((await overview(docs)).logLines).toBeUndefined();
  });

  it("stands without ClickHouse: what it holds is not known", async () => {
    setClickHouseForTests(null);
    page("shop-page", shop, ["Checkout"]);
    state("Checkout", "up");
    const web = appIn(shop, "Web");
    issueOn(web.id, { num: 1 });
    const o = await overview(shop);
    expect(o.errors).toBeNull();
    expect(o.eventBars).toBeNull();
    expect(o.logLines).toBeNull();
    expect(o.apps[0]).toMatchObject({ read: null, open: 1 });
    expect(o.sentence).toBe("The monitor is up.");
  });

  it("stands when ClickHouse does not answer", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    setClickHouseForTests({
      insert: async () => {},
      query: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    appIn(shop, "Web");
    const o = await overview(shop);
    expect(o.errors).toBeNull();
    expect(o.logLines).toBeNull();
    expect(said).toHaveBeenCalled();
  });

  it("knows no errors of apps that never sent one, without asking", async () => {
    setClickHouseForTests(null);
    appIn(shop, "Web", false);
    const o = await overview(shop);
    expect(o.errors).toEqual({ day: 0, before: 0 });
    expect(o.eventBars).toEqual([]);
  });

  it("tells its own day: its pages' events and its apps' issues", async () => {
    page("shop-page", shop, ["Checkout"]);
    page("docs-page", docs, ["Docs"]);
    state("Checkout", "up");
    state("Docs", "up");
    const db = getDrizzle();
    db.insert(deploy)
      .values([
        { id: "d1", pageId: "shop-page", version: "v7", ts: NOW - 3 * HOUR },
        { id: "d2", pageId: "docs-page", version: "v2", ts: NOW - 2 * HOUR },
      ])
      .run();
    const web = appIn(shop, "Web");
    const site = appIn(docs, "Docs site");
    issueOn(web.id, { num: 4, firstSeen: NOW - HOUR });
    issueOn(web.id, { num: 5, firstSeen: NOW - HOUR, priority: "low" });
    issueOn(site.id, { num: 6, firstSeen: NOW - HOUR });
    setClickHouseForTests(null);

    const o = await overview(shop);
    expect(o.events.map((e) => [e.text, e.project?.name])).toEqual([
      ["Issue WEB-4 is new", "Shop"],
      ["v7 deployed", "Shop"],
    ]);
  });

  it("lists an open alert as a need, but not one a down monitor already tells", async () => {
    page("shop-page", shop, ["Checkout", "Cart"]);
    state("Checkout", "up");
    state("Cart", "up");
    const send = (summary: string, monitorId: string | null, at: number) =>
      triggerAlert(getDrizzle(), {
        pageId: "shop-page",
        sourceId: null,
        scope: summary,
        dedupKey: null,
        summary,
        severity: "error",
        via: "pagerduty",
        by: "Test",
        now: at,
        ...(monitorId ? { monitorId } : {}),
      });
    send("Queue is long", null, NOW - 30 * MIN);
    // The project's only need is this alert.
    const o = await overview(shop);
    expect(o.alerts.map((a) => a.summary)).toEqual(["Queue is long"]);
    expect(o.alerts[0].pageId).toBe("shop-page");
    expect((await overview(docs)).alerts).toEqual([]);
    // An outage's own alert is told by its monitor's row.
    state("Checkout", "down");
    send("Checkout is down", "Checkout", NOW - 20 * MIN);
    expect((await overview(shop)).alerts.map((a) => a.summary)).toEqual([
      "Queue is long",
    ]);
  });

  it("cuts the timeline at 30 lines and says so", async () => {
    page("shop-page", shop, ["Checkout"]);
    state("Checkout", "up");
    const db = getDrizzle();
    const deploys = (n: number) =>
      db
        .insert(deploy)
        .values(
          Array.from({ length: n }, (_, i) => ({
            id: `d${i}`,
            pageId: "shop-page",
            version: `v${i}`,
            ts: NOW - (i + 1) * MIN,
          })),
        )
        .run();
    deploys(5);
    const web = appIn(shop, "Web");
    for (let i = 0; i < 30; i++)
      issueOn(web.id, { num: i + 1, firstSeen: NOW - (i + 10) * MIN });
    setClickHouseForTests(null);
    const o = await overview(shop);
    expect(o.events).toHaveLength(30);
    expect(o.eventsCut).toBe(true);
    db.delete(issue).run();
    const few = await overview(shop);
    expect(few.events).toHaveLength(5);
    expect(few.eventsCut).toBe(false);
  });
});
