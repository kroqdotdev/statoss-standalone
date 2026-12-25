import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  alert,
  appRelease,
  issue,
  issueActivity,
  statusPage,
  type App,
} from "@/db/schema";
import { createApp } from "./apps";
import type { ChClient } from "./clickhouse";
import { recordDeploy } from "./deploys";
import { applyGroups, type GroupRow } from "./errors-sync";
import { pullAndAlert } from "./issue-alerts";
import { changeIssues } from "./issues";
import {
  DEPLOY_LIST_RELEASES,
  DEPLOY_SPAN_MS,
  applyReleases,
  compareReleases,
  deployList,
  deployNamesRelease,
  deployOf,
  deployVersions,
  ensureRelease,
  groupDeploys,
  listReleases,
  marksSince,
  mergeDeploys,
  newestRelease,
  newestReleases,
  releaseDeploy,
  releaseIds,
  releaseIssues,
  releaseTime,
  releasesBetween,
  resolveForReleases,
} from "./releases";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.UTC(2026, 9, 8, 12);
const MIN = 60_000;

let db: ReturnType<typeof testDb>["db"];
let web: App;

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  db.update(statusPage)
    .set({ alertOwnerEmail: false })
    .where(eq(statusPage.id, "p1"))
    .run();
  const made = createApp(db, "u1", { name: "Web", pageId: "p1" }, T);
  if ("error" in made) throw new Error(made.error);
  web = made.app;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function group(over: Partial<GroupRow> = {}): GroupRow {
  return {
    app_num: web.num,
    hash: "77",
    first: T,
    last: T,
    received: T,
    count: 1,
    title: "TypeError: x is undefined",
    culprit: "loadCart (cart.ts)",
    level: "error",
    type: "error",
    platform: "node",
    environments: ["production"],
    release: "web@1.0.0",
    firstRelease: "web@1.0.0",
    ...over,
  };
}

/** The issue of hash 77, the first made. */
function onlyIssue() {
  return db.select().from(issue).orderBy(issue.num).get()!;
}

const rel = (release: string, first: number, count = 1) => ({
  app_num: web.num,
  release,
  first,
  last: first,
  count,
});

describe("applyReleases", () => {
  it("makes a release on its first event, and moves it on after", () => {
    expect(applyReleases(db, [rel("web@1.0.0", T, 3)], T)).toEqual([
      { appId: web.id, version: "web@1.0.0", firstSeen: T },
    ]);
    expect(applyReleases(db, [rel("web@1.0.0", T + MIN, 2)], T + MIN)).toEqual(
      [],
    );
    expect(db.select().from(appRelease).get()).toMatchObject({
      firstSeen: T,
      lastSeen: T + MIN,
      events: 5,
    });
  });

  it("counts a release sentry-cli made as new on its first event", () => {
    ensureRelease(db, web.id, "web@2.0.0", T);
    expect(applyReleases(db, [rel("web@2.0.0", T + MIN)], T + MIN)).toEqual([
      { appId: web.id, version: "web@2.0.0", firstSeen: T + MIN },
    ]);
  });
});

describe("resolve in the next release", () => {
  beforeEach(() => {
    applyGroups(db, [group()], T);
    applyReleases(db, [rel("web@1.0.0", T)], T);
    changeIssues(
      db,
      [onlyIssue()],
      { kind: "resolve-next", after: newestRelease(db, web.id) ?? "" },
      "u1",
      T + MIN,
    );
  });

  it("waits for a release first seen after the ask", () => {
    expect(onlyIssue()).toMatchObject({
      status: "unresolved",
      resolveAfter: "web@1.0.0",
      resolveAfterAt: T + MIN,
    });
    // The same release again, or one first seen before the ask, is not it.
    expect(
      resolveForReleases(
        db,
        [
          { appId: web.id, version: "web@1.0.0", firstSeen: T + 2 * MIN },
          { appId: web.id, version: "web@0.9.0", firstSeen: T },
        ],
        T + 2 * MIN,
      ),
    ).toEqual([]);
    expect(
      resolveForReleases(
        db,
        [{ appId: web.id, version: "web@1.1.0", firstSeen: T + 3 * MIN }],
        T + 3 * MIN,
      ),
    ).toEqual([{ issueId: onlyIssue().id, version: "web@1.1.0" }]);
    expect(onlyIssue()).toMatchObject({
      status: "resolved",
      resolvedInRelease: "web@1.1.0",
    });
    expect(
      db
        .select({ body: issueActivity.body })
        .from(issueActivity)
        .where(eq(issueActivity.kind, "resolved"))
        .all(),
    ).toEqual([{ body: "in release web@1.1.0" }]);
  });

  it("is not reopened by the old release's stragglers, only by a later one", () => {
    resolveForReleases(
      db,
      [{ appId: web.id, version: "web@1.1.0", firstSeen: T + 3 * MIN }],
      T + 3 * MIN,
    );
    applyGroups(
      db,
      [group({ received: T + 4 * MIN, last: T + 4 * MIN })],
      T + 4 * MIN,
    );
    expect(onlyIssue().status).toBe("resolved");
    applyGroups(
      db,
      [
        group({
          received: T + 5 * MIN,
          last: T + 5 * MIN,
          release: "web@1.1.0",
        }),
      ],
      T + 5 * MIN,
    );
    expect(onlyIssue()).toMatchObject({
      status: "unresolved",
      substatus: "regressed",
      resolveAfter: null,
      resolvedInRelease: null,
      lastRelease: "web@1.1.0",
    });
    const regressed = releaseIssues(
      db,
      db
        .select()
        .from(appRelease)
        .where(eq(appRelease.version, "web@1.0.0"))
        .get()!,
    );
    expect(regressed.made.map((i) => i.id)).toEqual([onlyIssue().id]);
  });

  it("stops waiting when a person resolves or reopens it", () => {
    changeIssues(db, [onlyIssue()], { kind: "resolve" }, "u1", T + 2 * MIN);
    expect(onlyIssue()).toMatchObject({
      status: "resolved",
      resolveAfter: null,
      resolveAfterAt: null,
    });
  });
});

describe("newestRelease", () => {
  it("is null with no release", () => {
    expect(newestRelease(db, web.id)).toBeNull();
  });

  it("prefers the newest release an event has named over one only made", () => {
    applyReleases(
      db,
      [rel("web@1.0.0", T), rel("web@1.1.0", T + MIN)],
      T + MIN,
    );
    // sentry-cli made 2.0.0 later; no event has named it yet.
    ensureRelease(db, web.id, "web@2.0.0", T + 5 * MIN);
    expect(newestRelease(db, web.id)).toBe("web@1.1.0");
    // Once an event names it, it is the newest.
    applyReleases(db, [rel("web@2.0.0", T + 6 * MIN)], T + 6 * MIN);
    expect(newestRelease(db, web.id)).toBe("web@2.0.0");
  });

  it("falls back to the newest one made when none has been seen", () => {
    ensureRelease(db, web.id, "web@1.0.0", T);
    ensureRelease(db, web.id, "web@1.1.0", T + MIN);
    expect(newestRelease(db, web.id)).toBe("web@1.1.0");
  });

  it("lets a release made but not yet seen resolve the issue when it arrives", () => {
    applyGroups(db, [group()], T);
    applyReleases(db, [rel("web@1.0.0", T)], T);
    ensureRelease(db, web.id, "web@2.0.0", T + MIN);
    changeIssues(
      db,
      [onlyIssue()],
      { kind: "resolve-next", after: newestRelease(db, web.id) ?? "" },
      "u1",
      T + 2 * MIN,
    );
    // It waits for 2.0.0, not "after" 2.0.0, which would never arrive.
    expect(onlyIssue().resolveAfter).toBe("web@1.0.0");
    const fresh = applyReleases(
      db,
      [rel("web@2.0.0", T + 3 * MIN)],
      T + 3 * MIN,
    );
    expect(resolveForReleases(db, fresh, T + 3 * MIN)).toEqual([
      { issueId: onlyIssue().id, version: "web@2.0.0" },
    ]);
  });
});

describe("newestReleases", () => {
  it("agrees with newestRelease for each app, in one read", () => {
    const worker = createApp(db, "u1", { name: "Worker", pageId: "p1" }, T);
    if ("error" in worker) throw new Error(worker.error);
    const idle = createApp(db, "u1", { name: "Idle", pageId: "p1" }, T);
    if ("error" in idle) throw new Error(idle.error);
    applyReleases(
      db,
      [rel("web@1.0.0", T), rel("web@1.1.0", T + MIN)],
      T + MIN,
    );
    ensureRelease(db, web.id, "web@2.0.0", T + 5 * MIN);
    ensureRelease(db, worker.app.id, "w@1", T);
    ensureRelease(db, worker.app.id, "w@2", T + MIN);
    const ids = [web.id, worker.app.id, idle.app.id];
    const read = newestReleases(db, ids);
    expect(read.get(web.id)).toBe("web@1.1.0");
    expect(read.get(worker.app.id)).toBe("w@2");
    expect(read.has(idle.app.id)).toBe(false);
    for (const id of ids)
      expect(read.get(id) ?? null).toBe(newestRelease(db, id));
    expect(newestReleases(db, []).size).toBe(0);
  });
});

describe("releaseIds", () => {
  it("finds the app's releases by version, and only that app's", () => {
    const made = createApp(db, "u1", { name: "Worker", pageId: "p1" }, T);
    if ("error" in made) throw new Error(made.error);
    const one = ensureRelease(db, web.id, "web@1.0.0", T);
    ensureRelease(db, made.app.id, "web@1.0.0", T);
    ensureRelease(db, made.app.id, "worker@2.0.0", T);
    const ids = releaseIds(db, web.id, [
      "web@1.0.0",
      "web@1.0.0",
      "worker@2.0.0",
      "never",
      null,
      "",
    ]);
    expect([...ids]).toEqual([["web@1.0.0", one.id]]);
  });

  it("asks nothing for no versions", () => {
    expect(releaseIds(db, web.id, [null, undefined, ""]).size).toBe(0);
  });
});

describe("listReleases", () => {
  it("counts what each release brought", () => {
    applyGroups(db, [group()], T);
    applyReleases(db, [rel("web@1.0.0", T)], T);
    db.update(issue)
      .set({ status: "resolved", resolvedAt: T + 1 })
      .run();
    applyGroups(
      db,
      [group({ received: T + MIN, last: T + MIN, release: "web@1.1.0" })],
      T + MIN,
    );
    applyReleases(db, [rel("web@1.1.0", T + MIN)], T + MIN);
    expect(
      listReleases(db, [web.id]).map((r) => [
        r.release.version,
        r.newIssues,
        r.regressions,
      ]),
    ).toEqual([
      ["web@1.1.0", 0, 1],
      ["web@1.0.0", 1, 0],
    ]);
    expect(listReleases(db, [])).toEqual([]);
  });
});

describe("deploy markers", () => {
  it("matches a release by version, with or without the app name and a v", () => {
    expect(deployNamesRelease("1.4.0", "web@1.4.0")).toBe(true);
    expect(deployNamesRelease("v1.4.0", "web@1.4.0")).toBe(true);
    expect(deployNamesRelease("web@1.4.0", "web@1.4.0")).toBe(true);
    expect(deployNamesRelease("1.4.1", "web@1.4.0")).toBe(false);
    const made = recordDeploy(db, "p1", { version: "v1.4.0" }, T);
    if ("error" in made) throw new Error(made.error);
    expect(releaseDeploy(db, web, "web@1.4.0")?.id).toBe(made.deploy.id);
    expect(releaseDeploy(db, { pageId: null }, "web@1.4.0")).toBeUndefined();
  });
});

describe("through the pull", () => {
  it("resolves waiting issues and their alerts when the next release reports in", async () => {
    const answers = { groups: [] as unknown[], releases: [] as unknown[] };
    const ch: ChClient = {
      async query<R>(sql: string) {
        return (
          sql.includes("groupUniqArray")
            ? answers.groups
            : sql.includes("release != ''")
              ? answers.releases
              : []
        ) as R[];
      },
      async insert() {},
    };
    const raw = (release: string, at: number) => ({
      app_num: web.num,
      hash: "77",
      first: String(at),
      last: String(at),
      rcv: String(at),
      n: "1",
      title: "TypeError: x is undefined",
      culprit: "loadCart (cart.ts)",
      lvl: "error",
      type: "error",
      platform: "node",
      envs: ["production"],
      rel: release,
      rel0: release,
    });
    answers.groups = [raw("web@1.0.0", T)];
    answers.releases = [
      {
        app_num: web.num,
        release: "web@1.0.0",
        f: String(T),
        l: String(T),
        n: "1",
      },
    ];
    await pullAndAlert(ch, db, T + MIN);
    // The default rule opened an alert for the new issue.
    expect(db.select().from(alert).all()).toHaveLength(1);
    changeIssues(
      db,
      [onlyIssue()],
      { kind: "resolve-next", after: "web@1.0.0" },
      "u1",
      T + 2 * MIN,
    );
    // 1.1.0 reports in through another issue; the waiting one is quiet.
    answers.groups = [{ ...raw("web@1.1.0", T + 3 * MIN), hash: "88" }];
    answers.releases = [
      {
        app_num: web.num,
        release: "web@1.1.0",
        f: String(T + 3 * MIN),
        l: String(T + 3 * MIN),
        n: "1",
      },
    ];
    await pullAndAlert(ch, db, T + 4 * MIN);
    expect(onlyIssue()).toMatchObject({
      status: "resolved",
      resolvedInRelease: "web@1.1.0",
    });
    expect(
      db.select().from(alert).where(eq(alert.dedupKey, onlyIssue().id)).get(),
    ).toMatchObject({ status: "resolved", resolvedBy: "Release web@1.1.0" });
  });

  it("leaves an issue waiting when its own events name the new release", async () => {
    applyGroups(db, [group()], T);
    applyReleases(db, [rel("web@1.0.0", T)], T);
    changeIssues(
      db,
      [onlyIssue()],
      { kind: "resolve-next", after: "web@1.0.0" },
      "u1",
      T + MIN,
    );
    // The pull applies the groups first: the issue's latest event is 1.1.0.
    applyGroups(
      db,
      [
        group({
          received: T + 2 * MIN,
          last: T + 2 * MIN,
          release: "web@1.1.0",
        }),
      ],
      T + 2 * MIN,
    );
    const fresh = applyReleases(
      db,
      [rel("web@1.1.0", T + 2 * MIN)],
      T + 2 * MIN,
    );
    expect(resolveForReleases(db, fresh, T + 2 * MIN)).toEqual([]);
    expect(onlyIssue().status).toBe("unresolved");
  });
});

describe("release order", () => {
  it("reads semver with the app's prefix, else falls back to first seen", () => {
    expect(
      compareReleases(
        { version: "web@1.10.0", firstSeen: 1 },
        { version: "web@1.9.0", firstSeen: 2 },
      ),
    ).toBeGreaterThan(0);
    expect(
      compareReleases(
        { version: "web@1.0.0-rc.1", firstSeen: 5 },
        { version: "web@1.0.0", firstSeen: 1 },
      ),
    ).toBeLessThan(0);
    // Not both semver, or other prefixes: by first seen, null when unseen.
    expect(
      compareReleases(
        { version: "abc123", firstSeen: 5 },
        { version: "def456", firstSeen: 1 },
      ),
    ).toBeGreaterThan(0);
    expect(
      compareReleases(
        { version: "abc", firstSeen: null },
        { version: "def", firstSeen: 1 },
      ),
    ).toBeNull();
  });

  it("does not resolve with an older client's version, and older stragglers do not reopen", () => {
    applyGroups(
      db,
      [group({ release: "web@2.0.0", firstRelease: "web@2.0.0" })],
      T,
    );
    applyReleases(db, [rel("web@2.0.0", T)], T);
    changeIssues(
      db,
      [onlyIssue()],
      { kind: "resolve-next", after: "web@2.0.0" },
      "u1",
      T + MIN,
    );
    // An old client shows up for the first time: 1.9.0 is not the fix.
    expect(
      resolveForReleases(
        db,
        applyReleases(db, [rel("web@1.9.0", T + 2 * MIN)], T + 2 * MIN),
        T + 2 * MIN,
      ),
    ).toEqual([]);
    expect(
      resolveForReleases(
        db,
        applyReleases(db, [rel("web@2.1.0", T + 3 * MIN)], T + 3 * MIN),
        T + 3 * MIN,
      ),
    ).toHaveLength(1);
    // Events from 1.9.0 and 2.0.0 together are stragglers; 2.1.0 is not.
    applyGroups(
      db,
      [
        group({
          received: T + 4 * MIN,
          last: T + 4 * MIN,
          release: "web@1.9.0",
          releases: ["web@1.9.0", "web@2.0.0"],
        }),
      ],
      T + 4 * MIN,
    );
    expect(onlyIssue().status).toBe("resolved");
    applyGroups(
      db,
      [
        group({
          received: T + 5 * MIN,
          last: T + 5 * MIN,
          release: "web@1.9.0",
          releases: ["web@1.9.0", "web@2.1.0"],
        }),
      ],
      T + 5 * MIN,
    );
    expect(onlyIssue().substatus).toBe("regressed");
  });
});

describe("groupDeploys", () => {
  type Row = {
    id: string;
    at: number;
    appId: string;
    projectId: string | null;
  };
  const row = (
    id: string,
    minutes: number,
    appId: string,
    projectId: string | null = "p1",
  ): Row => ({ id, at: T - minutes * MIN, appId, projectId });
  const grouped = (rows: Row[]) =>
    groupDeploys(rows, (r) => r).map((g) => g.map((r) => r.id));

  it("makes one deploy of a project's apps released together", () => {
    expect(
      grouped([
        row("web-2", 0, "web"),
        row("api-2", 1, "api"),
        row("worker-2", 3, "worker"),
        row("mail-2", 9, "mail"),
      ]),
    ).toEqual([["web-2", "api-2", "worker-2", "mail-2"]]);
  });

  it("starts a deploy for an app already in the one above", () => {
    expect(
      grouped([
        row("web-3", 0, "web"),
        row("api-3", 1, "api"),
        row("web-2", 4, "web"),
        row("api-2", 5, "api"),
      ]),
    ).toEqual([
      ["web-3", "api-3"],
      ["web-2", "api-2"],
    ]);
  });

  it("measures the 10 minutes from the deploy's newest row", () => {
    expect(
      grouped([
        row("web", 0, "web"),
        row("api", 6, "api"),
        row("worker", 10, "worker"),
        row("mail", 11, "mail"),
      ]),
    ).toEqual([["web", "api", "worker"], ["mail"]]);
    expect(DEPLOY_SPAN_MS).toBe(10 * MIN);
  });

  it("keeps projects apart, also when their rows lie between each other", () => {
    expect(
      grouped([
        row("shop-web", 0, "shop-web", "p1"),
        row("blog-web", 1, "blog-web", "p2"),
        row("shop-api", 2, "shop-api", "p1"),
        row("blog-api", 3, "blog-api", "p2"),
      ]),
    ).toEqual([
      ["shop-web", "shop-api"],
      ["blog-web", "blog-api"],
    ]);
  });

  it("leaves an app without a project alone, and takes no rows as none", () => {
    expect(
      grouped([
        row("a", 0, "a", null),
        row("b", 1, "b", null),
        row("a-older", 2, "a", null),
      ]),
    ).toEqual([["a"], ["b"], ["a-older"]]);
    expect(grouped([])).toEqual([]);
  });

  it("groups what listReleases gives, by each release's time", () => {
    // On the same page as Web, so in its project.
    const api = createApp(db, "u1", { name: "Api", pageId: "p1" }, T);
    if ("error" in api) throw new Error(api.error);
    expect(api.app.projectId).toBe(web.projectId);
    const apps = [web, api.app];
    applyReleases(
      db,
      [
        { app_num: web.num, release: "web@2.0.0", first: T, last: T, count: 3 },
        {
          app_num: apps[1].num,
          release: "api@2.0.0",
          first: T + 2 * MIN,
          last: T + 2 * MIN,
          count: 1,
        },
        {
          app_num: web.num,
          release: "web@1.0.0",
          first: T - 60 * MIN,
          last: T - 60 * MIN,
          count: 1,
        },
      ],
      T + 3 * MIN,
    );
    const groups = groupDeploys(
      listReleases(
        db,
        apps.map((a) => a.id),
      ),
      (r) => ({
        at: releaseTime(r.release),
        appId: r.app.id,
        projectId: r.app.projectId,
      }),
    );
    expect(groups.map((g) => g.map((r) => r.release.version))).toEqual([
      ["api@2.0.0", "web@2.0.0"],
      ["web@1.0.0"],
    ]);
  });
});

describe("mergeDeploys", () => {
  /** A release row as merging reads it, `minutes` before T. */
  const rel = (
    version: string,
    minutes: number,
    appId: string,
    projectId: string | null = "shop",
  ) => ({
    release: { version, firstSeen: T - minutes * MIN, createdAt: T },
    app: { id: appId, projectId },
  });
  /** A deploy marker, `minutes` before T. */
  const mark = (
    version: string,
    minutes: number,
    pageId = "public",
    projectId: string | null = "shop",
  ) => ({ version, ts: T - minutes * MIN, pageId, projectId });
  /** Each deploy as its minutes before T, its releases and its markers. */
  const told = (
    rows: ReturnType<typeof rel>[],
    marks: ReturnType<typeof mark>[],
  ) =>
    mergeDeploys(rows, marks).map((d) => [
      (T - d.at) / MIN,
      d.releases.map((r) => r.release.version),
      d.markers.map((m) => `${m.version} on ${m.pageId}`),
    ]);

  it("joins a marker to the deploy whose release it names, however far apart", () => {
    expect(
      told(
        [rel("web@1.4.0", 0, "web"), rel("api@2.3.1", 3, "api")],
        [mark("v1.4.0", 600)],
      ),
    ).toEqual([[600, ["web@1.4.0", "api@2.3.1"], ["v1.4.0 on public"]]]);
  });

  it("leaves a rollback as a deploy of its own, after the deploy it names", () => {
    const DAY = 24 * 60;
    // 1.0.0 shipped and was marked, 1.1.0 followed, then 1.0.0 went out again.
    expect(
      told(
        [rel("api@1.1.0", DAY, "api"), rel("api@1.0.0", 2 * DAY, "api")],
        [mark("1.0.0", 0), mark("1.0.0", 2 * DAY)],
      ),
    ).toEqual([
      [0, [], ["1.0.0 on public"]],
      [DAY, ["api@1.1.0"], []],
      [2 * DAY, ["api@1.0.0"], ["1.0.0 on public"]],
    ]);
  });

  it("keeps a page's earliest marker of a version, and lists each later one alone", () => {
    expect(
      told(
        [rel("api@1.0.0", 300, "api")],
        [
          mark("1.0.0", 100),
          mark("v1.0.0", 200),
          mark("api@1.0.0", 305),
          // Another page's first marker of it belongs to the deploy too.
          mark("1.0.0", 302, "internal"),
          mark("1.0.0", 150, "internal"),
        ],
      ),
    ).toEqual([
      [100, [], ["1.0.0 on public"]],
      [150, [], ["1.0.0 on internal"]],
      [200, [], ["v1.0.0 on public"]],
      [302, ["api@1.0.0"], ["1.0.0 on internal", "api@1.0.0 on public"]],
    ]);
    // Marked again within 10 minutes of the release: still that deploy.
    expect(
      told(
        [rel("api@1.0.0", 300, "api")],
        [mark("1.0.0", 295), mark("1.0.0", 305)],
      ),
    ).toEqual([[295, ["api@1.0.0"], ["1.0.0 on public", "1.0.0 on public"]]]);
  });

  it("joins a marker within 10 minutes of the deploy's newest release, before or after", () => {
    expect(
      told(
        [rel("web@2", 20, "web"), rel("api@7", 25, "api")],
        [mark("build 81", 30), mark("build 81", 10, "internal")],
      ),
    ).toEqual([
      [10, ["web@2", "api@7"], ["build 81 on internal", "build 81 on public"]],
    ]);
    // A minute further either way and it is a deploy of its own.
    expect(told([rel("web@2", 20, "web")], [mark("build 81", 31)])).toEqual([
      [20, ["web@2"], []],
      [31, [], ["build 81 on public"]],
    ]);
    expect(told([rel("web@2", 20, "web")], [mark("build 81", 9)])).toEqual([
      [9, [], ["build 81 on public"]],
      [20, ["web@2"], []],
    ]);
  });

  it("makes a deploy of markers that belong to no release, one a page within 10 minutes", () => {
    expect(
      told(
        [],
        [
          mark("v1.8.2", 0),
          mark("v1.8.2", 1, "internal"),
          mark("v1.8.2", 2, "partners"),
          // The same page again starts the deploy before.
          mark("v1.8.1", 5),
          mark("v1.8.0", 400),
        ],
      ),
    ).toEqual([
      [0, [], ["v1.8.2 on public", "v1.8.2 on internal", "v1.8.2 on partners"]],
      [5, [], ["v1.8.1 on public"]],
      [400, [], ["v1.8.0 on public"]],
    ]);
  });

  it("keeps projects apart, and leaves a page or an app without one alone", () => {
    expect(
      told(
        [
          rel("web@1.4.0", 0, "shop-web", "shop"),
          rel("web@1.4.0", 1, "blog-web", "blog"),
          rel("cli@1.4.0", 2, "cli", null),
        ],
        [
          // Names all three, in time of all three: only its project's takes it.
          mark("1.4.0", 1, "blog-page", "blog"),
          mark("1.4.0", 2, "loose-page", null),
          mark("1.4.0", 2, "other-loose-page", null),
        ],
      ),
    ).toEqual([
      [0, ["web@1.4.0"], []],
      [1, ["web@1.4.0"], ["1.4.0 on blog-page"]],
      [2, ["cli@1.4.0"], []],
      [2, [], ["1.4.0 on loose-page"]],
      [2, [], ["1.4.0 on other-loose-page"]],
    ]);
  });

  it("takes a name over the time, and the nearest of several", () => {
    const rows = [
      rel("web@3.0.0", 0, "web"),
      rel("web@2.0.0", 60, "web"),
      rel("api@2.0.0", 200, "api"),
    ];
    // Within 10 minutes of web@3.0.0, but it names the 2.0.0 releases:
    // the nearer of those two deploys has it.
    expect(told(rows, [mark("2.0.0", 5)])).toEqual([
      [0, ["web@3.0.0"], []],
      [5, ["web@2.0.0"], ["2.0.0 on public"]],
      [200, ["api@2.0.0"], []],
    ]);
    expect(told(rows, [mark("2.0.0", 190)])).toEqual([
      [0, ["web@3.0.0"], []],
      [60, ["web@2.0.0"], []],
      [190, ["api@2.0.0"], ["2.0.0 on public"]],
    ]);
  });

  it("lists newest first, a deploy at its latest marker, else its newest release", () => {
    const deploys = mergeDeploys(
      [
        rel("web@5", 30, "web"),
        rel("api@5", 33, "api"),
        rel("web@4", 100, "web"),
      ],
      [
        mark("hotfix", 50),
        mark("web@4", 120),
        mark("web@4", 90, "internal"),
        mark("old", 500),
      ],
    );
    expect(deploys.map((d) => (T - d.at) / MIN)).toEqual([30, 50, 90, 500]);
    expect(deploys.map((d) => d.projectId)).toEqual([
      "shop",
      "shop",
      "shop",
      "shop",
    ]);
    // Markers newest first inside a deploy, releases as they came.
    expect(deploys[2].markers.map((m) => m.pageId)).toEqual([
      "internal",
      "public",
    ]);
    expect(deploys[0].releases.map((r) => r.release.version)).toEqual([
      "web@5",
      "api@5",
    ]);
    expect(mergeDeploys([], [])).toEqual([]);
  });

  it("names a deploy by its releases, then the markers that say something else", () => {
    expect(
      deployVersions({
        releases: [rel("web@1.4.0", 0, "web"), rel("api@2.3.1", 1, "api")],
        markers: [
          { version: "v1.4.0" },
          { version: "build 81" },
          { version: "build 81" },
        ],
      }),
    ).toEqual(["web@1.4.0", "api@2.3.1", "build 81"]);
    expect(
      deployVersions({
        releases: [],
        markers: [{ version: "v1.8.2" }, { version: "1.8.2" }],
      }),
    ).toEqual(["v1.8.2"]);
  });

  it("reads markers back to 10 minutes before the oldest release of a full list", () => {
    const rows = [rel("web@3", 0, "web"), rel("web@2", 60, "web")];
    // Every release is listed: every marker may be.
    expect(marksSince(rows, 3)).toBeNull();
    expect(marksSince([], 0)).toBeNull();
    // The list is cut at its limit: nothing older than its last row.
    expect(marksSince(rows, 2)).toBe(T - 60 * MIN - DEPLOY_SPAN_MS);
  });
});

describe("a scope's deploys", () => {
  /** A second project with its own status page and app. */
  function blog() {
    const made = createApp(db, "u1", { name: "Blog" }, T);
    if ("error" in made) throw new Error(made.error);
    db.insert(statusPage)
      .values({
        id: "p-blog",
        userId: "u1",
        name: "Blog status",
        slug: "blog-status",
        projectId: made.app.projectId,
      })
      .run();
    return made.app;
  }
  const marked = (
    pageId: string,
    version: string,
    ts: number,
    more: { url?: string; note?: string } = {},
  ) => {
    const made = recordDeploy(db, pageId, { version, ts, ...more }, T);
    if ("error" in made) throw new Error(made.error);
    return made.deploy;
  };
  const told = (deploys: ReturnType<typeof deployList>) =>
    deploys.map((d) => [
      d.releases.map((r) => r.release.version),
      d.markers.map((m) => `${m.version} on ${m.pageName}`),
    ]);

  it("lists a project's releases and markers as deploys, and every project's without one", () => {
    const other = blog();
    applyReleases(
      db,
      [
        rel("web@1.4.0", T - 30 * MIN),
        {
          app_num: other.num,
          release: "blog@9",
          first: T - 20 * MIN,
          last: T - 20 * MIN,
          count: 1,
        },
      ],
      T,
    );
    marked("p1", "v1.4.0", T - 90 * MIN, {
      url: "https://example.com/releases/1.4.0",
      note: "Cart rewrite",
    });
    marked("p1", "v1.3.9", T - 300 * MIN);
    // More than 10 minutes from blog@9, which it does not name.
    marked("p-blog", "nightly", T - 5 * MIN);
    const mine = deployList(db, "u1", web.projectId, [web.id]);
    expect(told(mine)).toEqual([
      [["web@1.4.0"], ["v1.4.0 on Example"]],
      [[], ["v1.3.9 on Example"]],
    ]);
    expect(mine[0].markers[0]).toMatchObject({
      pageId: "p1",
      projectId: web.projectId,
      url: "https://example.com/releases/1.4.0",
      note: "Cart rewrite",
    });
    expect(mine[0].projectId).toBe(web.projectId);
    // Every project: each deploy with its own project.
    const every = deployList(db, "u1", null, [web.id, other.id]);
    expect(told(every)).toEqual([
      [[], ["nightly on Blog status"]],
      [["blog@9"], []],
      [["web@1.4.0"], ["v1.4.0 on Example"]],
      [[], ["v1.3.9 on Example"]],
    ]);
    expect(every.map((d) => d.projectId)).toEqual([
      other.projectId,
      other.projectId,
      web.projectId,
      web.projectId,
    ]);
    // Narrowed to some apps: no deploy that is markers alone.
    expect(told(deployList(db, "u1", web.projectId, [web.id], false))).toEqual([
      [["web@1.4.0"], ["v1.4.0 on Example"]],
    ]);
    // Another team sees none of it.
    expect(deployList(db, "u2", null, [])).toEqual([]);
  });

  it("shows the newest 100 releases, and no marker from before them", () => {
    applyReleases(
      db,
      Array.from({ length: DEPLOY_LIST_RELEASES + 5 }, (_, i) =>
        rel(`web@1.0.${i}`, T - i * 60 * MIN),
      ),
      T,
    );
    const oldest = T - (DEPLOY_LIST_RELEASES - 1) * 60 * MIN;
    marked("p1", "inside", oldest - 5 * MIN);
    marked("p1", "before", oldest - 30 * MIN);
    const deploys = deployList(db, "u1", web.projectId, [web.id]);
    expect(deploys.flatMap((d) => d.releases)).toHaveLength(
      DEPLOY_LIST_RELEASES,
    );
    expect(deploys.flatMap((d) => d.markers.map((m) => m.version))).toEqual([
      "inside",
    ]);
    expect(deploys[deploys.length - 1].releases[0].release.version).toBe(
      `web@1.0.${DEPLOY_LIST_RELEASES - 1}`,
    );
  });

  it("reads a scope's releases in a span of time, either way round", () => {
    const other = blog();
    applyReleases(
      db,
      [
        rel("web@1", T - 60 * MIN),
        rel("web@2", T - 30 * MIN),
        rel("web@3", T),
        {
          app_num: other.num,
          release: "blog@9",
          first: T - 40 * MIN,
          last: T - 40 * MIN,
          count: 1,
        },
      ],
      T,
    );
    const versions = (rows: ReturnType<typeof releasesBetween>) =>
      rows.map((r) => r.release.version);
    expect(
      versions(
        releasesBetween(db, "u1", null, {
          from: T - 60 * MIN,
          to: T,
          limit: 10,
        }),
      ),
    ).toEqual(["web@2", "blog@9", "web@1"]);
    expect(
      versions(
        releasesBetween(db, "u1", web.projectId, {
          from: T - 60 * MIN,
          limit: 2,
          oldestFirst: true,
        }),
      ),
    ).toEqual(["web@1", "web@2"]);
    expect(releasesBetween(db, "u2", null, { limit: 10 })).toEqual([]);
  });

  it("finds the deploy a release was part of: the other apps' releases and the marker", () => {
    const api = createApp(db, "u1", { name: "Api", pageId: "p1" }, T);
    if ("error" in api) throw new Error(api.error);
    const at = T - 5 * 60 * MIN;
    applyReleases(
      db,
      [
        rel("web@2.0.0", at),
        {
          app_num: api.app.num,
          release: "api@2.0.0",
          first: at + 3 * MIN,
          last: at + 3 * MIN,
          count: 1,
        },
        // The next deploy, 8 minutes on: web again, so a deploy of its own.
        rel("web@2.0.1", at + 8 * MIN),
        rel("web@1.9.0", at - 60 * MIN),
      ],
      T,
    );
    const m = marked("p1", "2.0.0", at - 2 * MIN);
    const release = (version: string) =>
      listReleases(db, [web.id, api.app.id]).find(
        (r) => r.release.version === version,
      )!;
    const of = (version: string) => {
      const r = release(version);
      const d = deployOf(db, "u1", r.release, r.app);
      return [
        d.releases.map((x) => x.release.version),
        d.markers.map((x) => x.id),
      ];
    };
    // As the list groups them, from the top of the run of releases.
    expect(
      deployList(db, "u1", web.projectId, [web.id, api.app.id]).map((d) =>
        d.releases.map((r) => r.release.version),
      ),
    ).toEqual([["web@2.0.1", "api@2.0.0"], ["web@2.0.0"], ["web@1.9.0"]]);
    expect(of("web@2.0.1")).toEqual([["web@2.0.1", "api@2.0.0"], []]);
    expect(of("api@2.0.0")).toEqual([["web@2.0.1", "api@2.0.0"], []]);
    expect(of("web@2.0.0")).toEqual([["web@2.0.0"], [m.id]]);
    expect(of("web@1.9.0")).toEqual([["web@1.9.0"], []]);
    // An app without a project: its release alone.
    const loose = release("web@2.0.0");
    expect(
      deployOf(db, "u1", loose.release, { ...loose.app, projectId: null }),
    ).toMatchObject({
      releases: [{ release: { version: "web@2.0.0" } }],
      markers: [],
    });
  });
});
