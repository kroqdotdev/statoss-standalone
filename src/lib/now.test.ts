import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDrizzle, getSqlite } from "@/db";
import {
  deploy,
  incident,
  issue,
  monitor,
  statusPage,
  user,
} from "@/db/schema";
import { markOf } from "./app-mark";
import { triggerAlert } from "./alert-records";
import { createApp } from "./apps";
import { insertCheck, setState } from "./checks";
import { groupNeeds, needRank, nowOf, type Need, type NowProject } from "./now";
import { createProject } from "./projects";
import { shellOf } from "./shell";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 9, 10, 18, 3);

function team(monitors: string[]) {
  const db = getDrizzle();
  db.insert(user)
    .values({ id: "t1", name: "Owner", email: "owner@example.test" })
    .run();
  db.insert(statusPage)
    .values({ id: "p1", userId: "t1", name: "Example", slug: "example" })
    .run();
  monitors.forEach((name, i) =>
    db
      .insert(monitor)
      .values({
        id: name,
        pageId: "p1",
        name,
        url: "https://example.com",
        position: i,
      })
      .run(),
  );
}

function check(monitorId: string, ts: number, ok: boolean) {
  insertCheck(getSqlite(), {
    monitorId,
    ts,
    ok: ok ? 1 : 0,
    statusCode: ok ? 200 : 503,
    latencyMs: ok ? 80 : null,
    error: ok ? null : "HTTP 503",
  });
}

/** Checks a minute apart from `from`, each ok or not as `pattern` says. */
function run(monitorId: string, from: number, pattern: string) {
  [...pattern].forEach((c, i) => check(monitorId, from + i * MIN, c === "."));
}

function up(id: string) {
  setState(getSqlite(), {
    monitorId: id,
    status: "up",
    consecutiveFails: 0,
    consecutiveSlow: 0,
    since: NOW - 20 * HOUR,
  });
}

/** The minute's caches are per team, and every test here is the same team. */
function forgetCaches() {
  const g = globalThis as {
    __statossDays?: Map<string, unknown>;
    __statossStrips?: Map<string, unknown>;
  };
  g.__statossDays?.clear();
  g.__statossStrips?.clear();
}

function now(at = NOW) {
  return nowOf("t1", shellOf("t1", at), at);
}

afterEach(() => vi.unstubAllEnvs());

describe("the last 24 hours on Now", () => {
  beforeEach(() => {
    getDrizzle().delete(user).run();
    forgetCaches();
  });

  it("tells an outage that has already recovered", () => {
    team(["API"]);
    up("API");
    // Down for three checks at 15:00, back at 15:03.
    const down = NOW - 3 * HOUR;
    run("API", down - 2 * MIN, "..");
    run("API", down, "xxx");
    run("API", down + 3 * MIN, "..");
    const events = now().events;
    expect(events.map((e) => e.text)).toEqual([
      "API came back",
      "API went down",
    ]);
    expect(events[0]).toMatchObject({
      at: down + 3 * MIN,
      tone: "up",
      detail: "after 3 min",
    });
    expect(events[1]).toMatchObject({ at: down, tone: "fail" });
  });

  it("leaves out a single failed check, and a run that is still going", () => {
    team(["API", "Web"]);
    up("API");
    up("Web");
    run("API", NOW - 5 * HOUR, "..x..");
    // Web is failing now; its row comes from its stored state, not a run.
    run("Web", NOW - 10 * MIN, "xxx");
    expect(now().events).toEqual([]);
  });

  it("tells only the end of an outage that began before the day", () => {
    team(["API"]);
    up("API");
    const start = NOW - 24 * HOUR - 20 * MIN;
    // Failing every five minutes from before the day to 90 minutes into it.
    for (let t = start; t < NOW - 22.5 * HOUR; t += 5 * MIN)
      check("API", t, false);
    check("API", NOW - 22.5 * HOUR, true);
    expect(now().events.map((e) => e.text)).toEqual(["API came back"]);
  });

  it("keeps the newest few outages of a monitor", () => {
    team(["API"]);
    up("API");
    for (let i = 0; i < 8; i++) run("API", NOW - (20 - i * 2) * HOUR, "xx.");
    const events = now().events;
    expect(events).toHaveLength(6);
    expect(events[0].at).toBeGreaterThan(events[5].at);
  });

  it("says nothing of a monitor the server's limit has paused", () => {
    vi.stubEnv("MAX_MONITORS_PER_PAGE", "10");
    team(Array.from({ length: 11 }, (_, i) => `M${i + 1}`));
    for (let i = 1; i <= 11; i++) up(`M${i}`);
    setState(getSqlite(), {
      monitorId: "M11",
      status: "down",
      consecutiveFails: 2,
      consecutiveSlow: 0,
      since: NOW - HOUR,
    });
    expect(now().events).toEqual([]);
  });
});

describe("Needs you", () => {
  beforeEach(() => {
    getDrizzle().delete(user).run();
    forgetCaches();
  });

  it("lists a down monitor, and not one inside a maintenance window", () => {
    team(["API"]);
    setState(getSqlite(), {
      monitorId: "API",
      status: "down",
      consecutiveFails: 2,
      consecutiveSlow: 0,
      since: NOW - HOUR,
    });
    expect(now().needs.map((n) => n.kind)).toEqual(["monitor"]);
    getDrizzle()
      .insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "Work",
        status: "in_progress",
        startedAt: NOW - HOUR,
        endsAt: NOW + HOUR,
      })
      .run();
    expect(now().needs).toEqual([]);
  });
});

describe("the day's totals on Now", () => {
  beforeEach(() => {
    getDrizzle().delete(user).run();
    forgetCaches();
  });

  const pageTotal = (at: number) => now(at).pages[0].total;

  it("are kept a minute, and read again after it", () => {
    team(["API"]);
    up("API");
    run("API", NOW - 2 * HOUR, "...");
    expect(pageTotal(NOW)).toBe(3);
    check("API", NOW + 10 * 1000, true);
    expect(pageTotal(NOW + 30 * 1000)).toBe(3);
    expect(pageTotal(NOW + 61 * 1000)).toBe(4);
  });

  it("are read again at once when the monitors change", () => {
    team(["API"]);
    up("API");
    run("API", NOW - 2 * HOUR, "...");
    expect(pageTotal(NOW)).toBe(3);
    getDrizzle()
      .insert(monitor)
      .values({
        id: "Web",
        pageId: "p1",
        name: "Web",
        url: "https://example.com",
        position: 2,
      })
      .run();
    run("Web", NOW - 2 * HOUR, "..");
    expect(pageTotal(NOW + 5 * 1000)).toBe(5);
  });

  it("are read again at once when a monitor gets its first state", () => {
    team(["API", "Web"]);
    up("API");
    run("API", NOW - 2 * HOUR, "...");
    // Web has not been checked: no state, no checks.
    expect(pageTotal(NOW)).toBe(3);
    run("Web", NOW - HOUR, "..");
    up("Web");
    expect(pageTotal(NOW + 5 * 1000)).toBe(5);
  });

  it("are read again at once when a monitor that was down recovers", () => {
    team(["API"]);
    setState(getSqlite(), {
      monitorId: "API",
      status: "down",
      consecutiveFails: 2,
      consecutiveSlow: 0,
      since: NOW - HOUR,
    });
    run("API", NOW - HOUR, "xx");
    expect(now().events.map((e) => e.text)).toEqual(["API went down"]);
    check("API", NOW + 5 * 1000, true);
    up("API");
    expect(now(NOW + 10 * 1000).events.map((e) => e.text)).toEqual([
      "API came back",
      "API went down",
    ]);
  });
});

describe("Now, by project", () => {
  beforeEach(() => {
    const db = getDrizzle();
    db.delete(user).run();
    forgetCaches();
    db.insert(user)
      .values({ id: "t1", name: "Owner", email: "owner@example.test" })
      .run();
  });

  function project(name: string): string {
    const made = createProject(getDrizzle(), "t1", { name }, NOW);
    if ("error" in made) throw new Error(made.error);
    return made.project.id;
  }

  /** A page with one monitor, `<id>-m`, in a project or in none. */
  function page(id: string, projectId: string | null) {
    const db = getDrizzle();
    db.insert(statusPage)
      .values({ id, userId: "t1", name: id, slug: id, projectId })
      .run();
    db.insert(monitor)
      .values({
        id: `${id}-m`,
        pageId: id,
        name: `${id} API`,
        url: "https://example.com",
        position: 1,
      })
      .run();
  }

  function state(id: string, status: "up" | "slow" | "down") {
    setState(getSqlite(), {
      monitorId: id,
      status,
      consecutiveFails: status === "down" ? 2 : 0,
      consecutiveSlow: 0,
      since: NOW - HOUR,
    });
  }

  it("says whose each need is: its page's project, or its app's", () => {
    const shop = project("Shop");
    const docs = project("Docs");
    page("shop", shop);
    page("docs", docs);
    page("loose", null);
    state("shop-m", "down");
    state("docs-m", "slow");
    state("loose-m", "down");
    // An alert from a source, on the Docs page.
    triggerAlert(getDrizzle(), {
      pageId: "docs",
      sourceId: null,
      scope: "test",
      dedupKey: null,
      summary: "Queue is long",
      severity: "error",
      via: "pagerduty",
      by: "Test",
      now: NOW - 30 * MIN,
    });
    const made = createApp(
      getDrizzle(),
      "t1",
      { name: "Worker", projectId: shop },
      NOW,
    );
    if ("error" in made) throw new Error(made.error);
    getDrizzle()
      .insert(issue)
      .values({
        id: "is-1",
        appId: made.app.id,
        num: 1,
        title: "Boom",
        firstSeen: NOW - HOUR,
        lastSeen: NOW,
        createdAt: NOW - HOUR,
        substatusAt: NOW - HOUR,
      })
      .run();

    const whose = now().needs.map((n) => [
      n.kind === "monitor" ? n.monitorId : n.kind,
      n.project?.name ?? null,
    ]);
    expect(whose).toEqual([
      ["shop-m", "Shop"],
      ["loose-m", null],
      ["alert", "Docs"],
      ["docs-m", "Docs"],
      ["issue", "Shop"],
    ]);
    // The project comes with its id and its mark, for a heading.
    const first = now().needs[0].project;
    expect(first).toMatchObject({ id: shop, name: "Shop" });
    expect(first?.mark.letters).toBeTruthy();
  });

  it("says whose each line of the day is, and none for a turn on call", () => {
    const shop = project("Shop");
    const docs = project("Docs");
    page("shop", shop);
    page("docs", docs);
    state("shop-m", "down");
    state("docs-m", "up");
    getDrizzle()
      .insert(deploy)
      .values({ id: "d1", pageId: "docs", version: "v2", ts: NOW - 2 * HOUR })
      .run();
    expect(now().events.map((e) => [e.text, e.project?.name ?? null])).toEqual([
      ["shop API went down", "Shop"],
      ["v2 deployed", "Docs"],
    ]);
  });
});

describe("needs in blocks, one per project", () => {
  const mark = markOf("Any", "teal");
  const a: NowProject = { id: "a", name: "A", mark };
  const b: NowProject = { id: "b", name: "B", mark };
  const c: NowProject = { id: "c", name: "C", mark };

  const monitor = (
    id: string,
    status: "down" | "slow",
    project: NowProject | null,
  ) => ({ kind: "monitor", status, monitorId: id, project }) as Need;
  const alert = (id: string, status: string, project: NowProject | null) =>
    ({ kind: "alert", row: { id, status }, project }) as Need;
  const issue = (id: string, project: NowProject | null) =>
    ({ kind: "issue", id, project }) as Need;
  const key = (n: Need) =>
    n.kind === "monitor" ? n.monitorId : n.kind === "alert" ? n.row.id : n.id;
  const shape = (needs: Need[]) =>
    groupNeeds(needs).map((block) => [
      block.project?.id ?? null,
      block.needs.map(key),
    ]);

  it("ranks down, then an alert nobody took, then slow, then an issue", () => {
    expect(
      [
        monitor("m", "down", a),
        alert("x", "triggered", a),
        monitor("s", "slow", a),
        issue("i", a),
        alert("y", "acknowledged", a),
      ].map(needRank),
    ).toEqual([0, 1, 2, 3, 4]);
  });

  it("puts the block with the worst need first, each in the list's order", () => {
    // The list as Now orders it: down, alerts not taken, slow, issues.
    const needs = [
      monitor("b-down", "down", b),
      alert("c-alert", "triggered", c),
      alert("a-alert", "triggered", a),
      monitor("a-slow", "slow", a),
      monitor("b-slow", "slow", b),
      issue("c-issue", c),
      issue("a-issue", a),
    ];
    expect(shape(needs)).toEqual([
      ["b", ["b-down", "b-slow"]],
      ["c", ["c-alert", "c-issue"]],
      ["a", ["a-alert", "a-slow", "a-issue"]],
    ]);
  });

  it("orders the blocks by their worst need whatever order the list has", () => {
    const needs = [
      issue("a-issue", a),
      monitor("b-slow", "slow", b),
      monitor("c-down", "down", c),
      alert("b-alert", "triggered", b),
    ];
    expect(shape(needs)).toEqual([
      ["c", ["c-down"]],
      ["b", ["b-slow", "b-alert"]],
      ["a", ["a-issue"]],
    ]);
  });

  it("is one block for one project, and none for no needs", () => {
    expect(shape([issue("i", a), monitor("m", "slow", a)])).toEqual([
      ["a", ["i", "m"]],
    ]);
    expect(groupNeeds([])).toEqual([]);
  });

  it("keeps the needs of a page in no project together", () => {
    expect(
      shape([monitor("m", "down", null), issue("i", a), issue("j", null)]),
    ).toEqual([
      [null, ["m", "j"]],
      ["a", ["i"]],
    ]);
  });
});
