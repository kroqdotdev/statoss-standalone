import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  app,
  appRelease,
  deploy,
  issue,
  statusPage,
  user,
  type StatusPage,
} from "@/db/schema";
import { createApp } from "./apps";
import {
  AROUND_ISSUES,
  AROUND_LOG_SEARCH,
  alertWindow,
  aroundCounts,
  aroundFacts,
  deployNames,
  incidentWindow,
  keptFrom,
  lastDeploy,
  spanBefore,
  type AroundWindow,
} from "./around";
import { setClickHouseForTests, type ChClient } from "./clickhouse";
import { parseLogQuery } from "./log-query";
import { createProject } from "./projects";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 14, 12);

describe("an incident's window", () => {
  it("runs from 30 minutes before it started until it was resolved", () => {
    const startedAt = NOW - 3 * HOUR;
    expect(
      incidentWindow({ startedAt, resolvedAt: startedAt + 45 * MIN }, NOW),
    ).toEqual({ from: startedAt - 30 * MIN, to: startedAt + 45 * MIN });
  });

  it("runs until now while it is open", () => {
    const startedAt = NOW - 20 * MIN;
    expect(incidentWindow({ startedAt, resolvedAt: null }, NOW)).toEqual({
      from: startedAt - 30 * MIN,
      to: NOW,
    });
  });

  it("is never longer than 6 hours, counted from its start", () => {
    const startedAt = NOW - 48 * HOUR;
    const from = startedAt - 30 * MIN;
    const long = { from, to: from + 6 * HOUR };
    expect(incidentWindow({ startedAt, resolvedAt: null }, NOW)).toEqual(long);
    expect(
      incidentWindow({ startedAt, resolvedAt: startedAt + 20 * HOUR }, NOW),
    ).toEqual(long);
  });

  it("never reaches past now, and is nothing before it has started", () => {
    const startedAt = NOW - 10 * MIN;
    expect(incidentWindow({ startedAt, resolvedAt: NOW + HOUR }, NOW)?.to).toBe(
      NOW,
    );
    expect(
      incidentWindow({ startedAt: NOW + MIN, resolvedAt: null }, NOW),
    ).toBeNull();
    expect(
      incidentWindow({ startedAt: Number.NaN, resolvedAt: null }, NOW),
    ).toBeNull();
  });

  it("is nothing for one resolved before its window opens", () => {
    const startedAt = NOW - HOUR;
    expect(
      incidentWindow({ startedAt, resolvedAt: startedAt - 30 * MIN }, NOW),
    ).toBeNull();
  });
});

describe("an alert's window", () => {
  it("runs from 30 minutes before it opened until 30 minutes after", () => {
    const at = NOW - 5 * HOUR;
    expect(alertWindow(at, NOW)).toEqual({
      from: at - 30 * MIN,
      to: at + 30 * MIN,
    });
  });

  it("runs until now for one that just opened", () => {
    const at = NOW - 4 * MIN;
    expect(alertWindow(at, NOW)).toEqual({ from: at - 30 * MIN, to: NOW });
    expect(alertWindow(NOW, NOW)).toEqual({ from: NOW - 30 * MIN, to: NOW });
  });

  it("is nothing for one dated after now", () => {
    expect(alertWindow(NOW + 1, NOW)).toBeNull();
  });
});

describe("the last deploy before it", () => {
  const at = NOW - HOUR;

  it("is the newest at or before the moment", () => {
    expect(
      lastDeploy(
        [
          { at: at - 3 * HOUR, version: "api@2.3.0" },
          { at: at - 12 * MIN, version: "api@2.3.1" },
          { at, version: "api@2.3.2" },
          { at: at + 1, version: "api@2.3.3" },
        ],
        at - 1,
      ),
    ).toEqual({ at: at - 12 * MIN, versions: ["api@2.3.1"] });
    expect(lastDeploy([{ at, version: "api@2.3.2" }], at)).toEqual({
      at,
      versions: ["api@2.3.2"],
    });
  });

  it("is nothing with none in the 6 hours before", () => {
    expect(lastDeploy([], at)).toBeNull();
    expect(
      lastDeploy([{ at: at - 6 * HOUR - 1, version: "old" }], at),
    ).toBeNull();
    expect(lastDeploy([{ at: at - 6 * HOUR, version: "edge" }], at)).toEqual({
      at: at - 6 * HOUR,
      versions: ["edge"],
    });
    expect(lastDeploy([{ at: at + MIN, version: "after" }], at)).toBeNull();
  });

  it("names every app's release of one deploy, the newest first", () => {
    expect(
      lastDeploy(
        [
          { at: at - 20 * MIN, version: "web@1.4.0" },
          { at: at - 12 * MIN, version: "api@2.3.1" },
          { at: at - 22 * MIN, version: "worker@0.9.0" },
          // More than 10 minutes before the newest: an earlier deploy.
          { at: at - 23 * MIN, version: "web@1.3.9" },
        ],
        at,
      ),
    ).toEqual({
      at: at - 12 * MIN,
      versions: ["api@2.3.1", "web@1.4.0", "worker@0.9.0"],
    });
  });

  it("ends at an app's earlier release, which was a deploy before", () => {
    expect(
      lastDeploy(
        [
          { at: at - 2 * MIN, version: "web@1.4.1", appId: "web" },
          { at: at - 3 * MIN, version: "api@2.3.1", appId: "api" },
          { at: at - 6 * MIN, version: "web@1.4.0", appId: "web" },
          { at: at - 7 * MIN, version: "worker@0.9.0", appId: "worker" },
        ],
        at,
      ),
    ).toEqual({ at: at - 2 * MIN, versions: ["web@1.4.1", "api@2.3.1"] });
  });

  it("says a marker and the release it names once, by the longer name", () => {
    expect(
      lastDeploy(
        [
          { at: at - 12 * MIN, version: "v2.3.1" },
          { at: at - 13 * MIN, version: "api@2.3.1" },
          { at: at - 13 * MIN, version: "web@2.3.1" },
          { at: at - 14 * MIN, version: "api@2.3.1" },
        ],
        at,
      ),
    ).toEqual({ at: at - 12 * MIN, versions: ["api@2.3.1", "web@2.3.1"] });
  });

  it("counts the versions past the first few", () => {
    expect(deployNames(["api@2.3.1"])).toBe("api@2.3.1");
    expect(deployNames(["a", "b", "c", "d"])).toBe("a, b, c, d");
    expect(deployNames(["a", "b", "c", "d", "e", "f"])).toBe(
      "a, b, c and 3 more",
    );
  });
});

describe("the log lines' search", () => {
  it("reads as error and above in the Logs search", () => {
    const read = parseLogQuery(AROUND_LOG_SEARCH);
    expect(read.ok && read.query.clauses).toEqual([
      [{ kind: "level", from: 17, to: 24, not: false }],
    ]);
  });
});

describe("around a moment on a page", () => {
  let db: ReturnType<typeof testDb>["db"];
  let page: StatusPage;
  let shop = "";
  const moment = NOW - 2 * HOUR;
  const window: AroundWindow = { from: moment - 30 * MIN, to: moment + HOUR };
  // Events kept 30 days and log lines 14, as a server can be set.
  const has = { errors: true, logs: true, eventDays: 30, logDays: 14 };

  beforeEach(() => {
    // testDb makes team u1 with the page p1.
    db = testDb().db;
    db.insert(user)
      .values({ id: "u2", name: "Other", email: "other@example.com" })
      .run();
    issues = 0;
    shop = project("u1", "Shop");
    db.update(statusPage)
      .set({ projectId: shop })
      .where(eq(statusPage.id, "p1"))
      .run();
    page = db.select().from(statusPage).where(eq(statusPage.id, "p1")).get()!;
  });

  afterEach(() => {
    setClickHouseForTests(undefined);
    vi.restoreAllMocks();
  });

  function project(teamId: string, name: string): string {
    const made = createProject(db, teamId, { name }, NOW);
    if ("error" in made) throw new Error(made.error);
    return made.project.id;
  }

  function appIn(teamId: string, projectId: string, name: string, sent = true) {
    const made = createApp(db, teamId, { name, projectId }, NOW);
    if ("error" in made) throw new Error(made.error);
    if (sent)
      db.update(app)
        .set({ firstEventAt: NOW - 24 * HOUR })
        .where(eq(app.id, made.app.id))
        .run();
    return made.app;
  }

  let issues = 0;
  function issueOn(
    appId: string,
    firstSeen: number,
    over: Partial<typeof issue.$inferInsert> = {},
  ) {
    issues += 1;
    db.insert(issue)
      .values({
        id: `i${issues}`,
        appId,
        num: issues,
        title: `Boom ${issues}`,
        firstSeen,
        lastSeen: firstSeen,
        createdAt: firstSeen,
        ...over,
      })
      .run();
    return `i${issues}`;
  }

  const facts = (w: AroundWindow | null = window, p = page) =>
    aroundFacts(db, "u1", p, moment, w, NOW, has);

  it("shows nothing for a project with no app", () => {
    expect(facts()).toBeNull();
    // An app of another project of the team does not make it one.
    appIn("u1", project("u1", "Docs"), "Docs site");
    expect(facts()).toBeNull();
  });

  it("shows nothing for a team without errors, or with no window", () => {
    appIn("u1", shop, "Web");
    expect(
      aroundFacts(db, "u1", page, moment, window, NOW, {
        ...has,
        errors: false,
      }),
    ).toBeNull();
    expect(facts(null)).toBeNull();
    expect(facts()).not.toBeNull();
  });

  it("reads only within the session's team", () => {
    appIn("u1", shop, "Web");
    const theirs = project("u2", "Theirs");
    appIn("u2", theirs, "Their app");
    // Another team's page, and a page pointing at another team's project.
    expect(aroundFacts(db, "u2", page, moment, window, NOW, has)).toBeNull();
    expect(facts(window, { ...page, projectId: theirs })).toBeNull();
    expect(facts(window, { ...page, projectId: null })).toBeNull();
  });

  it("takes the project from the page, and links to its screens", () => {
    const web = appIn("u1", shop, "Web");
    const f = facts()!;
    expect(f.project.id).toBe(shop);
    expect(f.apps.map((a) => a.id)).toEqual([web.id]);
    expect(f.href).toEqual({
      releases: `/app/projects/${shop}/releases`,
      events: `/app/projects/${shop}/explore?from=${window.from}&to=${window.to}&env=`,
      logs: `/app/projects/${shop}/logs?from=${window.from}&to=${window.to}&env=&q=level%3A%3E%3Derror`,
    });
    expect(f.logs).toBe(true);
    expect(
      aroundFacts(db, "u1", page, moment, window, NOW, { ...has, logs: false })
        ?.logs,
    ).toBe(false);
  });

  it("lists the issues first seen in the window, the loudest first", () => {
    const web = appIn("u1", shop, "Web");
    const api = appIn("u1", shop, "API");
    const other = appIn("u1", project("u1", "Docs"), "Docs site");
    issueOn(web.id, window.from - 1);
    issueOn(web.id, window.to);
    issueOn(other.id, moment);
    const quiet = issueOn(web.id, window.from, { timesSeen: 2 });
    const loud = issueOn(api.id, moment + MIN, {
      timesSeen: 900,
      level: "warning",
    });
    const f = facts()!;
    expect(f.issues.map((i) => i.id)).toEqual([loud, quiet]);
    expect(f.issuesTotal).toBe(2);
    expect(f.issues[0]).toMatchObject({
      shortId: `${api.slug.toUpperCase()}-5`,
      title: "Boom 5",
      firstSeen: moment + MIN,
      level: { like: "warning" },
      app: { id: api.id, name: "API" },
    });
    // The app's mark is on its project's hue.
    expect(f.issues[0].app.mark).toEqual({
      letters: "AP",
      hue: f.project.hue,
    });
  });

  it("lists five at most and counts the rest", () => {
    const web = appIn("u1", shop, "Web");
    for (let n = 1; n <= AROUND_ISSUES + 3; n++)
      issueOn(web.id, moment + n, { timesSeen: n });
    const f = facts()!;
    expect(f.issues).toHaveLength(AROUND_ISSUES);
    expect(f.issues.map((i) => i.title)).toEqual([
      "Boom 8",
      "Boom 7",
      "Boom 6",
      "Boom 5",
      "Boom 4",
    ]);
    expect(f.issuesTotal).toBe(AROUND_ISSUES + 3);
  });

  it("finds the last deploy among the project's markers and releases", () => {
    const web = appIn("u1", shop, "Web");
    const other = appIn("u1", project("u1", "Docs"), "Docs site");
    db.insert(statusPage)
      .values({ id: "p9", userId: "u1", name: "Elsewhere", slug: "elsewhere" })
      .run();
    const marker = (id: string, pageId: string, ts: number, version: string) =>
      db.insert(deploy).values({ id, pageId, ts, version }).run();
    const release = (
      id: string,
      appId: string,
      version: string,
      firstSeen: number | null,
      createdAt: number,
    ) =>
      db
        .insert(appRelease)
        .values({ id, appId, version, firstSeen, createdAt })
        .run();
    marker("d1", "p1", moment - 3 * HOUR, "v1.3.0");
    // Not the project's: another page's marker, another project's release.
    marker("d2", "p9", moment - MIN, "elsewhere");
    release("r0", other.id, "docs@9", moment - MIN, moment - MIN);
    expect(facts()?.deploy).toEqual({
      at: moment - 3 * HOUR,
      versions: ["v1.3.0"],
    });

    // A release first seen 12 minutes before, and the marker that names it.
    release("r1", web.id, "web@1.4.0", moment - 12 * MIN, moment - 11 * MIN);
    marker("d3", "p1", moment - 14 * MIN, "1.4.0");
    expect(facts()?.deploy).toEqual({
      at: moment - 12 * MIN,
      versions: ["web@1.4.0"],
    });

    // Made by the build before it, first seen only after: it counts from
    // its first event, as the Releases list and the charts date it.
    release("r2", web.id, "web@1.4.1", moment + 5 * MIN, moment - 2 * MIN);
    // Made after and never seen: not before it either.
    release("r3", web.id, "web@1.4.2", null, moment + MIN);
    expect(facts()?.deploy).toEqual({
      at: moment - 12 * MIN,
      versions: ["web@1.4.0"],
    });
    // Made before it and not seen yet: it counts from when it was made.
    release("r4", web.id, "web@1.4.3", null, moment - MIN);
    expect(facts()?.deploy).toEqual({
      at: moment - MIN,
      versions: ["web@1.4.3"],
    });
  });

  it("has no deploy with none in the 6 hours before", () => {
    const web = appIn("u1", shop, "Web");
    db.insert(appRelease)
      .values({
        id: "r1",
        appId: web.id,
        version: "web@1.0.0",
        firstSeen: moment - 7 * HOUR,
        createdAt: moment - 7 * HOUR,
      })
      .run();
    expect(facts()?.deploy).toBeNull();
  });

  /** ClickHouse answering both counts, and keeping what it was asked. */
  function answering(asked: Array<Record<string, unknown>>): ChClient {
    return {
      insert: async () => {},
      query: async <T>(sql: string, params: Record<string, unknown> = {}) => {
        asked.push({ ...params, logs: sql.includes("errors.logs_volume") });
        if (sql.includes("errors.logs_volume")) {
          const b = String(Number(params.from) / Number(params.step));
          // Fatal, error and warning lines: the first two count.
          return [
            { b, r: 6, n: "2" },
            { b, r: 5, n: "12" },
            { b, r: 4, n: "40" },
          ] as T[];
        }
        return [{ n: "214", b: "12" }] as T[];
      },
    };
  }

  it("counts the events in the window against the span as long before it, and the error lines", async () => {
    const web = appIn("u1", shop, "Web");
    appIn("u1", shop, "Worker", false);
    const asked: Array<Record<string, unknown>> = [];
    setClickHouseForTests(answering(asked));
    expect(await aroundCounts(facts()!, NOW)).toEqual({
      events: { window: 214, before: 12 },
      errorLines: 14,
    });
    const events = asked.find((a) => !a.logs)!;
    // Only the app that ever sent an event is asked about.
    expect(events).toMatchObject({
      apps: [web.num],
      // The window is 1 h 30 min long: so is what it is held against.
      back: window.from - 90 * MIN,
      from: window.from,
      to: window.to,
    });
    expect(spanBefore(window)).toEqual({
      from: window.from - 90 * MIN,
      to: window.from,
    });
    expect((asked.find((a) => a.logs)!.apps as number[]).length).toBe(2);
  });

  it("leaves out a count from before what the team keeps", async () => {
    appIn("u1", shop, "Web");
    const asked: Array<Record<string, unknown>> = [];
    setClickHouseForTests(answering(asked));
    const kept = (eventDays: number, logDays: number) =>
      aroundFacts(db, "u1", page, moment, window, NOW, {
        ...has,
        eventDays,
        logDays,
      })!;
    // The window opened 2 h 30 min ago. Kept a day: every line shows.
    expect(kept(1, 1)).toMatchObject({
      events: true,
      eventsBefore: true,
      logs: true,
    });
    // Nothing is kept from then: neither line, and ClickHouse is not asked.
    const gone = kept(0, 0);
    expect(gone).toMatchObject({
      events: false,
      eventsBefore: false,
      logs: false,
    });
    expect(await aroundCounts(gone, NOW)).toEqual({
      events: undefined,
      errorLines: undefined,
    });
    expect(asked).toEqual([]);
    // The deploy and the issues are SQLite's: they still show.
    const web = gone.apps[0];
    issueOn(web.id, moment);
    db.insert(deploy)
      .values({ id: "d1", pageId: "p1", ts: moment - MIN, version: "v2" })
      .run();
    expect(kept(0, 0).deploy).toEqual({ at: moment - MIN, versions: ["v2"] });
    expect(kept(0, 0).issues).toHaveLength(1);
    // Each by its own retention: the events are gone, the log lines kept.
    const old: AroundWindow = {
      from: NOW - 10 * DAY,
      to: NOW - 10 * DAY + HOUR,
    };
    const partly = aroundFacts(db, "u1", page, old.from, old, NOW, {
      ...has,
      eventDays: 7,
    })!;
    expect(partly).toMatchObject({ events: false, logs: true });
    expect(await aroundCounts(partly, NOW)).toEqual({
      events: undefined,
      errorLines: 14,
    });
    expect(asked.every((a) => a.logs)).toBe(true);
  });

  it("says no count for the span before where that is no longer kept", async () => {
    const web = appIn("u1", shop, "Web");
    const asked: Array<Record<string, unknown>> = [];
    setClickHouseForTests(answering(asked));
    // Kept 7 days; the window opened an hour inside that, and is 2 hours long.
    const edge: AroundWindow = {
      from: NOW - 7 * DAY + HOUR,
      to: NOW - 7 * DAY + 3 * HOUR,
    };
    const f = aroundFacts(db, "u1", page, edge.from, edge, NOW, {
      ...has,
      eventDays: 7,
      logs: false,
    })!;
    expect(f).toMatchObject({ events: true, eventsBefore: false });
    expect((await aroundCounts(f, NOW)).events).toEqual({
      window: 214,
      before: null,
    });
    // Only the window is read.
    expect(asked).toMatchObject([
      { apps: [web.num], back: edge.from, from: edge.from, to: edge.to },
    ]);
    expect(keptFrom(NOW - 7 * DAY, 7, NOW)).toBe(true);
    expect(keptFrom(NOW - 7 * DAY - 1, 7, NOW)).toBe(false);
  });

  it("leaves the log lines out for a team without logs", async () => {
    appIn("u1", shop, "Web");
    const asked: Array<Record<string, unknown>> = [];
    setClickHouseForTests(answering(asked));
    const f = aroundFacts(db, "u1", page, moment, window, NOW, {
      ...has,
      logs: false,
    })!;
    expect(await aroundCounts(f, NOW)).toEqual({
      events: { window: 214, before: 12 },
      errorLines: undefined,
    });
    expect(asked.some((a) => a.logs)).toBe(false);
  });

  it("reads nothing for apps that never sent an event", async () => {
    appIn("u1", shop, "Web", false);
    const asked: Array<Record<string, unknown>> = [];
    setClickHouseForTests(answering(asked));
    const f = aroundFacts(db, "u1", page, moment, window, NOW, {
      ...has,
      logs: false,
    })!;
    expect((await aroundCounts(f, NOW)).events).toEqual({
      window: 0,
      before: 0,
    });
    expect(asked).toEqual([]);
  });

  it("keeps the deploy and the issues when ClickHouse is away", async () => {
    const web = appIn("u1", shop, "Web");
    issueOn(web.id, moment);
    db.insert(deploy)
      .values({ id: "d1", pageId: "p1", ts: moment - MIN, version: "v2" })
      .run();
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Absent, then not answering.
    for (const ch of [
      null,
      {
        insert: async () => {},
        query: async () => {
          throw new Error("connect ECONNREFUSED");
        },
      } satisfies ChClient,
    ]) {
      setClickHouseForTests(ch);
      const f = facts()!;
      expect(f.deploy).toEqual({ at: moment - MIN, versions: ["v2"] });
      expect(f.issues).toHaveLength(1);
      expect(await aroundCounts(f, NOW)).toEqual({
        events: null,
        errorLines: null,
      });
    }
  });
});
