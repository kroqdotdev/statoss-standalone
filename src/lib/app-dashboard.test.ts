import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  app as appTable,
  appRelease,
  artifactBundle,
  statusPage,
} from "@/db/schema";
import {
  MARKERS_MAX,
  appHomePath,
  chartWindow,
  deployMarkers,
  markersOf,
  searchQuery,
  setupProgress,
} from "./app-dashboard";
import { eventFilter, readAppView } from "./app-dashboard-events";
import { appSchema, type AppSchema } from "./app-schema";
import { createApp } from "./apps";
import type { ChClient } from "./clickhouse";
import { recordDeploy } from "./deploys";
import { RANGES, rangeMs } from "./filters";
import { deployList } from "./releases";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";
import { EMPTY_QUERY, runWidget } from "./widgets";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

// Thursday 8 Oct 2026, 12:20 UTC.
const T = Date.UTC(2026, 9, 8, 12, 20);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let handle: ReturnType<typeof testDb>;

beforeEach(() => {
  handle = testDb();
});

describe("chartWindow", () => {
  it("covers each range up to now, never past it", () => {
    for (const range of RANGES) {
      const w = chartWindow(range, T);
      expect(w.to - w.from, range).toBe(rangeMs(range));
      expect(w.to).toBe(T);
    }
    expect(chartWindow("24h", T)).toEqual({
      from: T - 24 * 3_600_000,
      to: T,
      buckets: 48,
    });
  });
});

describe("deploy markers on a chart", () => {
  /** A deploy as merging gives it, `minutes` before T. */
  const deploy = (
    minutes: number,
    releases: string[],
    marks: string[] = [],
  ) => ({
    at: T - minutes * MIN,
    projectId: "shop",
    releases: releases.map((version) => ({
      release: { version, firstSeen: T - minutes * MIN, createdAt: T },
      app: { id: version, projectId: "shop" },
    })),
    markers: marks.map((version) => ({
      version,
      ts: T - minutes * MIN,
      pageId: "public",
      projectId: "shop",
    })),
  });

  it("marks each deploy once, named by its versions, oldest first", () => {
    expect(
      markersOf([
        deploy(5, ["web@2.0.0", "api@2.0.0"], ["v2.0.0"]),
        deploy(90, [], ["v1.8.2", "1.8.2"]),
        deploy(40, ["web@1.9.9"], ["build 81"]),
      ]),
    ).toEqual([
      { at: T - 90 * MIN, label: "v1.8.2" },
      { at: T - 40 * MIN, label: "web@1.9.9, build 81" },
      { at: T - 5 * MIN, label: "web@2.0.0, api@2.0.0" },
    ]);
    expect(markersOf([])).toEqual([]);
  });

  it("keeps the newest twenty", () => {
    const many = Array.from({ length: MARKERS_MAX + 5 }, (_, i) =>
      deploy(i, [`web@1.0.${i}`]),
    );
    const marked = markersOf(many);
    expect(marked).toHaveLength(MARKERS_MAX);
    expect(marked[0].label).toBe(`web@1.0.${MARKERS_MAX - 1}`);
    expect(marked[MARKERS_MAX - 1].label).toBe("web@1.0.0");
    expect(markersOf(many, 2).map((m) => m.label)).toEqual([
      "web@1.0.1",
      "web@1.0.0",
    ]);
  });

  /** Two projects: Shop with page p1 and two apps, Blog with a page and an app. */
  function twoProjects() {
    const { db } = handle;
    ensureOwnTeam(db, { id: "u1", name: "Owner" });
    const app = (input: { name: string; pageId?: string }) => {
      const made = createApp(db, "u1", input, T);
      if ("error" in made) throw new Error(made.error);
      return made.app;
    };
    const web = app({ name: "Web", pageId: "p1" });
    const api = app({ name: "Api", pageId: "p1" });
    const blog = app({ name: "Blog" });
    db.insert(statusPage)
      .values({
        id: "p-blog",
        userId: "u1",
        name: "Blog status",
        slug: "blog-status",
        projectId: blog.projectId,
      })
      .run();
    const release = (a: { id: string }, version: string, at: number) =>
      db
        .insert(appRelease)
        .values({
          id: `${a.id}-${version}`,
          appId: a.id,
          version,
          firstSeen: at,
          createdAt: at,
        })
        .run();
    const mark = (pageId: string, version: string, ts: number) => {
      const made = recordDeploy(db, pageId, { version, ts }, T);
      if ("error" in made) throw new Error(made.error);
    };
    return { db, web, api, blog, release, mark };
  }

  it("gives a project's deploys in the window, and every project's without one", () => {
    const { db, web, api, blog, release, mark } = twoProjects();
    // One deploy of Shop: two apps and the marker that names them.
    release(web, "web@2.0.0", T - 2 * HOUR);
    release(api, "api@2.0.0", T - 2 * HOUR + 3 * MIN);
    mark("p1", "2.0.0", T - 2 * HOUR - MIN);
    // A marker of Shop's with no release, and Blog's own deploy.
    mark("p1", "v1.8.2", T - 5 * HOUR);
    release(blog, "blog@9", T - HOUR);
    // Before the window.
    release(web, "web@1.0.0", T - 3 * DAY);
    mark("p1", "v1.0.0", T - 3 * DAY);
    const shop = deployMarkers(db, "u1", web.projectId, T - DAY, T);
    expect(shop).toEqual([
      { at: T - 5 * HOUR, label: "v1.8.2" },
      { at: T - 2 * HOUR - MIN, label: "api@2.0.0, web@2.0.0" },
    ]);
    expect(deployMarkers(db, "u1", blog.projectId, T - DAY, T)).toEqual([
      { at: T - HOUR, label: "blog@9" },
    ]);
    expect(deployMarkers(db, "u1", null, T - DAY, T)).toEqual([
      ...shop,
      { at: T - HOUR, label: "blog@9" },
    ]);
    // The window's end is not in it; another team has none.
    expect(deployMarkers(db, "u1", null, T - DAY, T - HOUR)).toEqual(shop);
    expect(deployMarkers(db, "u2", null, T - DAY, T)).toEqual([]);
  });

  it("marks the deploys the Releases list has, when the list dates them", () => {
    const { db, web, api, release, mark } = twoProjects();
    // 1.0.0 shipped and was marked, 1.1.0 followed, then 1.0.0 went out again.
    release(api, "api@1.0.0", T - 2 * DAY + HOUR);
    mark("p1", "1.0.0", T - 2 * DAY);
    release(api, "api@1.1.0", T - DAY);
    mark("p1", "1.0.0", T - 2 * HOUR);
    // Marked before the window, first seen in it: shipped before it.
    release(web, "web@3.0.0", T - 3 * HOUR);
    mark("p1", "web@3.0.0", T - 5 * DAY);
    const listed = (from: number, to: number) =>
      markersOf(
        deployList(db, "u1", web.projectId, [web.id, api.id]).filter(
          (d) => d.at >= from && d.at < to,
        ),
      );
    expect(deployMarkers(db, "u1", web.projectId, T - 3 * DAY, T)).toEqual([
      { at: T - 2 * DAY, label: "api@1.0.0" },
      { at: T - DAY, label: "api@1.1.0" },
      { at: T - 2 * HOUR, label: "1.0.0" },
    ]);
    for (const from of [T - 6 * DAY, T - 3 * DAY, T - 36 * HOUR, T - 6 * HOUR])
      expect(
        deployMarkers(db, "u1", web.projectId, from, T),
        `${from}`,
      ).toEqual(listed(from, T));
  });

  it("marks twenty deploys at most, the newest, whatever the scope", () => {
    const { db, web, blog, release, mark } = twoProjects();
    for (let i = 0; i < 15; i++) {
      release(web, `web@1.0.${i}`, T - (2 * i + 1) * HOUR);
      mark("p-blog", `blog ${i}`, T - (2 * i + 2) * HOUR);
    }
    const every = deployMarkers(db, "u1", null, T - 3 * DAY, T);
    expect(every).toHaveLength(MARKERS_MAX);
    expect(every[MARKERS_MAX - 1]).toEqual({
      at: T - HOUR,
      label: "web@1.0.0",
    });
    expect(every[0]).toEqual({ at: T - 20 * HOUR, label: "blog 9" });
    expect(
      deployMarkers(db, "u1", blog.projectId, T - 3 * DAY, T),
    ).toHaveLength(15);
  });
});

describe("a widget's groups", () => {
  it("count every group, past the rows kept, for the categories without a section", async () => {
    ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
    const made = createApp(handle.db, "u1", { name: "Web" }, T);
    if ("error" in made) throw new Error(made.error);
    const num = made.app.num;
    const ch: ChClient = {
      async query<R>(sql: string) {
        if (sql.includes("GROUP BY app_num, g ORDER BY"))
          return Array.from({ length: 12 }, (_, i) => ({
            app_num: num,
            g: `c${i}`,
            m: String(20 - i),
          })) as R[];
        return [{ m: "174" }] as R[];
      },
      async insert() {},
    };
    const r = await runWidget(
      ch,
      handle.db,
      { apps: [made.app], env: null, from: T - HOUR, to: T },
      { ...EMPTY_QUERY, groupBy: "category" },
      { rows: true },
    );
    expect(r.rows).toHaveLength(10);
    expect(r.groups).toBe(12);
  });
});

describe("the app's page, where its dashboard was", () => {
  it("keeps an old address's search, every key and each value", () => {
    expect(searchQuery({})).toBe("");
    expect(searchQuery({ range: "7d", env: undefined })).toBe("?range=7d");
    expect(appHomePath("a1")).toBe("/app/apps/a1");
    expect(
      appHomePath("a1", {
        env: "production",
        range: "14d",
        category: "billing",
        field: "plan",
        value: "pro & more",
        apps: ["a1", "a2"],
      }),
    ).toBe(
      "/app/apps/a1?env=production&range=14d&category=billing&field=plan&value=pro+%26+more&apps=a1&apps=a2",
    );
  });
});

describe("eventFilter", () => {
  const schema = {
    appId: "a1",
    version: 1,
    levels: [],
    categories: [
      { key: "billing", label: "Billing", hidden: false, mergedInto: null },
      { key: "old", label: "Old", hidden: true, mergedInto: null },
      { key: "bills", label: "Bills", hidden: false, mergedInto: "billing" },
    ],
    fields: [
      { key: "plan", label: "Plan", filterable: true, mergedInto: null },
      { key: "note", label: "Note", filterable: false, mergedInto: null },
      { key: "tier", label: "Tier", filterable: true, mergedInto: "plan" },
    ],
    rules: [],
  } as unknown as AppSchema;

  it("offers the shown categories and the filterable fields, merged ones left out", () => {
    const f = eventFilter(schema, {});
    expect(f.categoryOptions.map((c) => c.key)).toEqual(["billing"]);
    expect(f.fieldOptions.map((x) => x.key)).toEqual(["plan"]);
    expect([f.category, f.field, f.value]).toEqual(["", "", ""]);
    expect(f.query).toEqual(EMPTY_QUERY);
  });

  it("takes a category and a field's value from the address", () => {
    const f = eventFilter(schema, {
      category: "billing",
      field: ["plan", "note"],
      value: "pro",
    });
    expect([f.category, f.field, f.value]).toEqual(["billing", "plan", "pro"]);
    expect(f.query.categories).toEqual(["billing"]);
    expect(f.query.fields).toEqual([{ key: "plan", value: "pro" }]);
  });

  it("drops what the schema does not offer, and a value without its field", () => {
    const f = eventFilter(schema, {
      category: "old",
      field: "note",
      value: "x",
    });
    expect([f.category, f.field, f.value]).toEqual(["", "", ""]);
    expect(f.query).toEqual(EMPTY_QUERY);
    // A field with no value yet narrows nothing; a long value is cut.
    expect(eventFilter(schema, { field: "plan" }).query.fields).toEqual([]);
    expect(
      eventFilter(schema, { field: "plan", value: "v".repeat(300) }).value,
    ).toHaveLength(200);
  });
});

describe("setupProgress", () => {
  function web() {
    ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
    const made = createApp(handle.db, "u1", { name: "Web" }, T);
    if ("error" in made) throw new Error(made.error);
    return made.app;
  }

  it("names the first step still to do, in the setup's order", () => {
    const a = web();
    expect(setupProgress(handle.db, a)).toEqual({
      release: undefined,
      bundles: [],
      bundleCount: 0,
      open: "No error has arrived.",
    });
    const sent = { ...a, firstEventAt: T };
    expect(setupProgress(handle.db, sent).open).toBe("No release is named.");
    handle.db
      .insert(appRelease)
      .values({ id: "r1", appId: a.id, version: "1.0.0", createdAt: T })
      .run();
    const named = setupProgress(handle.db, sent);
    expect(named.release?.version).toBe("1.0.0");
    expect(named.open).toBe("Source maps are not uploaded.");
  });

  it("lists the newest ten bundles, counts them all, and has nothing open then", () => {
    const a = web();
    handle.db
      .insert(appRelease)
      .values([
        { id: "r1", appId: a.id, version: "1.0.0", createdAt: T - DAY },
        { id: "r2", appId: a.id, version: "1.1.0", createdAt: T },
      ])
      .run();
    handle.db
      .insert(artifactBundle)
      .values(
        Array.from({ length: 12 }, (_, i) => ({
          id: `b${i}`,
          appId: a.id,
          checksum: `sum${i}`,
          maps: 1,
          debugIds: "[]",
          size: 2048,
          createdAt: T + i * MIN,
        })),
      )
      .run();
    const p = setupProgress(handle.db, { ...a, firstEventAt: T });
    expect(p.release?.version).toBe("1.1.0");
    expect(p.bundleCount).toBe(12);
    expect(p.bundles).toHaveLength(10);
    expect(p.bundles[0].id).toBe("b11");
    expect(p.open).toBeNull();
  });
});

describe("readAppView", () => {
  const pick = { range: "24h", env: null } as const;

  function sending() {
    ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
    const made = createApp(handle.db, "u1", { name: "Web" }, T);
    if ("error" in made) throw new Error(made.error);
    handle.db
      .update(appTable)
      .set({ firstEventAt: T - DAY, lastEventAt: T })
      .where(eq(appTable.id, made.app.id))
      .run();
    handle.db
      .insert(appRelease)
      .values([
        {
          id: "r1",
          appId: made.app.id,
          version: "1.1.0",
          firstSeen: T - HOUR,
          createdAt: T - HOUR,
        },
        {
          id: "r0",
          appId: made.app.id,
          version: "1.0.0",
          firstSeen: T - 3 * DAY,
          createdAt: T - 3 * DAY,
        },
      ])
      .run();
    return handle.db
      .select()
      .from(appTable)
      .where(eq(appTable.id, made.app.id))
      .get()!;
  }

  it("reads the counts and the markers without ClickHouse, the events left out", async () => {
    const a = sending();
    const filter = eventFilter(appSchema(handle.db, a), {});
    const view = await readAppView(null, handle.db, a, pick, filter, T);
    expect(view.events).toBeNull();
    expect(view.win).toEqual(chartWindow("24h", T));
    expect(view.now).toBe(T);
    expect(view.counts).toEqual({ fresh: 0, unresolved: 0 });
    // Only the release first seen inside the window is marked: with a
    // project, as its deploy.
    expect(view.markers).toEqual([{ at: T - HOUR, label: "1.1.0" }]);
    expect(view.markerNoun).toBe("Deploy");
  });

  it("marks its project's deploys, and its own releases without a project", async () => {
    const a = sending();
    const filter = eventFilter(appSchema(handle.db, a), {});
    handle.db
      .insert(statusPage)
      .values({
        id: "p-web",
        userId: "u1",
        name: "Web status",
        slug: "web-status",
        projectId: a.projectId,
      })
      .run();
    const made = recordDeploy(
      handle.db,
      "p-web",
      { version: "build 81", ts: T - 2 * HOUR },
      T,
    );
    if ("error" in made) throw new Error(made.error);
    const view = await readAppView(null, handle.db, a, pick, filter, T);
    expect(view.markers).toEqual([
      { at: T - 2 * HOUR, label: "build 81" },
      { at: T - HOUR, label: "1.1.0" },
    ]);
    expect(view.markerNoun).toBe("Deploy");
    // Without a project there are no deploys to merge: its releases alone.
    const loose = { ...a, projectId: null };
    const own = await readAppView(null, handle.db, loose, pick, filter, T);
    expect(own.markers).toEqual([{ at: T - HOUR, label: "1.1.0" }]);
    expect(own.markerNoun).toBe("Release");
  });

  it("shows no events when ClickHouse fails, and does not throw", async () => {
    const a = sending();
    const failing: ChClient = {
      async query() {
        throw new Error("connect ECONNREFUSED");
      },
      async insert() {},
    };
    const filter = eventFilter(appSchema(handle.db, a), {});
    const errors: unknown[] = [];
    const log = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      const view = await readAppView(failing, handle.db, a, pick, filter, T);
      expect(view.events).toBeNull();
      expect(view.markers).toHaveLength(1);
    } finally {
      console.error = log;
    }
    expect(errors).toHaveLength(1);
  });

  it("does not ask ClickHouse about an app that has sent nothing", async () => {
    ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
    const made = createApp(handle.db, "u1", { name: "Quiet" }, T);
    if ("error" in made) throw new Error(made.error);
    let asked = 0;
    const ch: ChClient = {
      async query() {
        asked++;
        return [];
      },
      async insert() {},
    };
    const filter = eventFilter(appSchema(handle.db, made.app), {});
    const view = await readAppView(ch, handle.db, made.app, pick, filter, T);
    expect(view.events).toBeNull();
    expect(asked).toBe(0);
  });

  it("reads the events once a minute for the same view", async () => {
    const a = sending();
    let asked = 0;
    const ch: ChClient = {
      async query<R>() {
        asked++;
        return [{ m: "7" }] as R[];
      },
      async insert() {},
    };
    const filter = eventFilter(appSchema(handle.db, a), {});
    // A minute of its own, so no other test's reading is shown.
    const at = T + 10 * DAY;
    const first = await readAppView(ch, handle.db, a, pick, filter, at);
    expect(first.events?.levels.total).toBe(7);
    expect(first.events?.users).toBe(7);
    const once = asked;
    expect(once).toBeGreaterThan(0);
    const again = await readAppView(
      ch,
      handle.db,
      a,
      pick,
      filter,
      at + 30_000,
    );
    expect(asked).toBe(once);
    // The window is the one that reading covered.
    expect(again.win).toEqual(first.win);
    expect(again.now).toBe(at);
  });
});
