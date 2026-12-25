import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDrizzle, getSqlite } from "@/db";
import {
  incident,
  incidentMonitor,
  issue,
  monitor,
  statusPage,
  user,
} from "@/db/schema";
import { createApp } from "./apps";
import { setState } from "./checks";
import { createProject, updateProject } from "./projects";
import type { Bucket } from "./queries";
import {
  calmOf,
  pageState,
  restWords,
  SLOTS,
  shellOf,
  slotOf,
  stripOf,
  worse,
  worstState,
  type Pulse,
} from "./shell";

const MIN = 60 * 1000;

function bucket(ts: number, b: Partial<Bucket>): Bucket {
  return {
    ts,
    total: 0,
    up: 0,
    timeouts: 0,
    slow: 0,
    maintenance: 0,
    latencyMs: null,
    ...b,
  };
}

afterEach(() => vi.unstubAllEnvs());

describe("slotOf", () => {
  it("reads a bucket as failed, timed out, slow, up or empty", () => {
    expect(slotOf(bucket(0, {}))).toBe("n");
    expect(slotOf(bucket(0, { total: 5, up: 5 }))).toBe("u");
    expect(slotOf(bucket(0, { total: 5, up: 5, slow: 1 }))).toBe("s");
    expect(slotOf(bucket(0, { total: 5, up: 4, timeouts: 1 }))).toBe("t");
    expect(slotOf(bucket(0, { total: 5, up: 3, timeouts: 1 }))).toBe("f");
  });
});

describe("pageState", () => {
  it("calls a page paused when the server's limit leaves none of its monitors checked", () => {
    expect(pageState([], new Set(), false, 3)).toBe("paused");
    expect(pageState([], new Set(), false, 0)).toBe("none");
    expect(pageState([], new Set(), true, 0)).toBe("paused");
  });
});

describe("worse", () => {
  it("keeps the worse of two slots", () => {
    expect(worse("u", "f")).toBe("f");
    expect(worse("f", "s")).toBe("f");
    expect(worse("n", "u")).toBe("u");
    expect(worse("s", "t")).toBe("t");
  });
});

describe("stripOf", () => {
  const now = Date.UTC(2026, 9, 10, 18, 3);
  it("has a day of ten-minute slots, the last one holding now", () => {
    const slots = stripOf([[bucket(now - 2 * MIN, { total: 4, up: 3 })]], now);
    expect(slots).toHaveLength(SLOTS);
    expect(slots.at(-1)).toBe("f");
    expect(slots.slice(0, -1).every((s) => s === "n")).toBe(true);
  });

  it("takes the worst monitor in each slot", () => {
    const at = now - 60 * MIN;
    const slots = stripOf(
      [
        [bucket(at, { total: 4, up: 4 })],
        [bucket(at, { total: 4, up: 4, slow: 2 })],
      ],
      now,
    );
    expect(slots.filter((s) => s !== "n")).toEqual(["s"]);
  });

  it("drops buckets older than a day", () => {
    const slots = stripOf(
      [[bucket(now - 25 * 60 * MIN, { total: 4, up: 0 })]],
      now,
    );
    expect(slots.every((s) => s === "n")).toBe(true);
  });
});

describe("what Now says of the monitors that need nothing", () => {
  const pulse = (over: Partial<Pulse>): Pulse => ({
    slots: [],
    monitors: 0,
    waiting: 0,
    maintenance: [],
    down: [],
    slow: [],
    unacknowledged: null,
    onCall: null,
    ...over,
  });
  const held = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      monitorId: `m${i}`,
      name: `M${i}`,
      pageId: "p1",
      until: 1,
    }));

  it("says all are up, or the one is", () => {
    expect(restWords(pulse({}))).toBe("");
    expect(restWords(pulse({ monitors: 1 }))).toBe(" The monitor is up.");
    expect(restWords(pulse({ monitors: 3 }))).toBe(" All 3 monitors are up.");
  });

  it("says plainly which have not had a first check or are in maintenance", () => {
    expect(restWords(pulse({ monitors: 3, waiting: 3 }))).toBe(
      " 3 monitors waiting for a first check.",
    );
    expect(restWords(pulse({ monitors: 1, waiting: 1 }))).toBe(
      " 1 monitor waiting for a first check.",
    );
    expect(restWords(pulse({ monitors: 3, waiting: 2 }))).toBe(
      " 1 of 3 monitors up, 2 waiting for a first check.",
    );
    expect(
      restWords(pulse({ monitors: 4, waiting: 1, maintenance: held(1) })),
    ).toBe(
      " 2 of 4 monitors up, 1 in maintenance, 1 waiting for a first check.",
    );
    // With none up, the first part names what is counted.
    expect(restWords(pulse({ monitors: 2, maintenance: held(2) }))).toBe(
      " 2 monitors in maintenance.",
    );
    expect(
      restWords(pulse({ monitors: 3, waiting: 2, maintenance: held(1) })),
    ).toBe(" 1 monitor in maintenance, 2 waiting for a first check.");
  });
});

describe("the frame's reading of the team's monitors", () => {
  const NOW = Date.UTC(2026, 9, 10, 18, 3);
  const HOUR = 60 * MIN;

  /** A team with one page and monitors m1.. in order; states come from the test. */
  function team(monitors: number, page = "p1") {
    const db = getDrizzle();
    db.insert(user)
      .values({ id: "t1", name: "Owner", email: "owner@example.test" })
      .onConflictDoNothing()
      .run();
    db.insert(statusPage)
      .values({ id: page, userId: "t1", name: "Example", slug: page })
      .run();
    for (let i = 1; i <= monitors; i++)
      db.insert(monitor)
        .values({
          id: `${page}-m${i}`,
          pageId: page,
          name: `Monitor ${i}`,
          url: "https://example.com",
          position: i,
        })
        .run();
  }

  function state(
    id: string,
    status: "up" | "slow" | "down",
    since = NOW - HOUR,
  ) {
    setState(getSqlite(), {
      monitorId: id,
      status,
      consecutiveFails: status === "down" ? 2 : 0,
      consecutiveSlow: 0,
      since,
    });
  }

  function window(over: Partial<typeof incident.$inferInsert> = {}) {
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
        ...over,
      })
      .run();
  }

  beforeEach(() => {
    getDrizzle().delete(user).run();
  });

  it("counts monitors with no result apart, and is calm only once one has a state", () => {
    team(3);
    let pulse = shellOf("t1", NOW).pulse;
    expect(pulse).toMatchObject({ monitors: 3, waiting: 3 });
    expect(calmOf(pulse)).toMatchObject({ up: 0, waiting: 3, calm: false });
    expect(shellOf("t1", NOW).pages[0].state).toBe("none");

    state("p1-m1", "up");
    pulse = shellOf("t1", NOW).pulse;
    expect(pulse.waiting).toBe(2);
    expect(calmOf(pulse)).toMatchObject({ up: 1, waiting: 2, calm: true });
    expect(shellOf("t1", NOW).pages[0].state).toBe("up");

    state("p1-m2", "up");
    state("p1-m3", "up");
    expect(calmOf(shellOf("t1", NOW).pulse)).toMatchObject({
      up: 3,
      waiting: 0,
      calm: true,
    });
  });

  it("is not calm while one is down, however many are up", () => {
    team(2);
    state("p1-m1", "up");
    state("p1-m2", "down");
    const shell = shellOf("t1", NOW);
    expect(shell.pulse.down.map((t) => t.monitorId)).toEqual(["p1-m2"]);
    expect(calmOf(shell.pulse).calm).toBe(false);
    expect(shell.pages[0].state).toBe("down");
  });

  it("leaves out monitors past the server's limit, in the dots and the lists", () => {
    // Ten monitors are checked on a page; the eleventh is paused with the
    // state it had.
    vi.stubEnv("MAX_MONITORS_PER_PAGE", "10");
    team(11);
    for (let i = 1; i <= 10; i++) state(`p1-m${i}`, "up");
    state("p1-m11", "down");
    const shell = shellOf("t1", NOW);
    expect(shell.counted).toHaveLength(10);
    expect(shell.pulse.monitors).toBe(10);
    expect(shell.pulse.down).toEqual([]);
    expect(shell.pages[0].state).toBe("up");
  });

  it("reads a monitor inside a maintenance window as in maintenance, not down", () => {
    team(2);
    state("p1-m1", "down");
    state("p1-m2", "up");
    window();
    getDrizzle()
      .insert(incidentMonitor)
      .values({ incidentId: "w1", monitorId: "p1-m1" })
      .run();
    const shell = shellOf("t1", NOW);
    expect(shell.pulse.down).toEqual([]);
    expect(shell.pulse.maintenance).toEqual([
      {
        monitorId: "p1-m1",
        name: "Monitor 1",
        pageId: "p1",
        until: NOW + HOUR,
      },
    ]);
    expect(calmOf(shell.pulse)).toMatchObject({ up: 1, maintenance: 1 });
    expect(shell.pages[0].state).toBe("up");
  });

  it("says a page is in maintenance when every monitor on it is", () => {
    team(2);
    state("p1-m1", "down");
    state("p1-m2", "slow");
    window();
    const shell = shellOf("t1", NOW);
    expect(shell.pulse.down).toEqual([]);
    expect(shell.pulse.slow).toEqual([]);
    expect(shell.pulse.maintenance).toHaveLength(2);
    expect(shell.pages[0].state).toBe("maintenance");
    // Once the window is over the state it held shows again.
    expect(shellOf("t1", NOW + 2 * HOUR).pulse.down).toHaveLength(1);
  });
});

describe("worstState", () => {
  it("takes down, then slow, maintenance, up, paused, and none last", () => {
    expect(worstState([])).toBe("none");
    expect(worstState(["none", "paused"])).toBe("paused");
    expect(worstState(["paused", "up", "none"])).toBe("up");
    expect(worstState(["up", "maintenance"])).toBe("maintenance");
    expect(worstState(["maintenance", "slow", "up"])).toBe("slow");
    expect(worstState(["slow", "down", "up"])).toBe("down");
  });
});

describe("the frame's projects", () => {
  const NOW = Date.UTC(2026, 9, 10, 18, 3);
  const DAY = 24 * 60 * MIN;

  beforeEach(() => {
    const db = getDrizzle();
    db.delete(user).run();
    db.insert(user)
      .values({ id: "t1", name: "Owner", email: "owner@example.test" })
      .run();
  });

  function project(name: string): string {
    const made = createProject(getDrizzle(), "t1", { name }, NOW);
    if ("error" in made) throw new Error(made.error);
    return made.project.id;
  }

  function page(id: string, name: string, projectId: string | null) {
    const db = getDrizzle();
    db.insert(statusPage)
      .values({ id, userId: "t1", name, slug: id, projectId })
      .run();
    db.insert(monitor)
      .values({
        id: `${id}-m1`,
        pageId: id,
        name: "Monitor",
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
      since: NOW - 60 * MIN,
    });
  }

  function appIn(projectId: string, name: string): string {
    const made = createApp(getDrizzle(), "t1", { name, projectId }, NOW);
    if ("error" in made) throw new Error(made.error);
    return made.app.id;
  }

  let seq = 0;
  function issueOn(appId: string, over: Partial<typeof issue.$inferInsert>) {
    seq += 1;
    getDrizzle()
      .insert(issue)
      .values({
        id: `is-${seq}`,
        appId,
        num: seq,
        title: "Boom",
        firstSeen: NOW - 60 * MIN,
        lastSeen: NOW,
        createdAt: NOW - 60 * MIN,
        substatusAt: NOW - 60 * MIN,
        ...over,
      })
      .run();
  }

  it("lists every project by name with its mark, its pages and its apps", () => {
    const web = project("widgets.example");
    const andel = project("Anchor");
    updateProject(getDrizzle(), "t1", andel, { hue: "olive" });
    page("p-web", "widgets.example", web);
    page("p-docs", "Docs", web);
    const api = appIn(web, "API");
    // A project's on-call page is no status page: named apart, not listed.
    getDrizzle()
      .insert(statusPage)
      .values({
        id: "p-oncall",
        userId: "t1",
        name: "Anchor on-call",
        slug: "oncall_p-oncall",
        projectId: andel,
        internal: true,
      })
      .run();
    const shell = shellOf("t1", NOW);
    expect(shell.projects).toEqual([
      {
        id: andel,
        name: "Anchor",
        mark: { letters: "AN", hue: "olive" },
        state: "none",
        review: 0,
        pages: [],
        onCallPageId: "p-oncall",
        apps: [],
      },
      {
        id: web,
        name: "widgets.example",
        mark: { letters: "WI", hue: shell.projects[1].mark.hue },
        state: "none",
        review: 0,
        pages: [
          { id: "p-docs", name: "Docs", state: "none" },
          { id: "p-web", name: "widgets.example", state: "none" },
        ],
        onCallPageId: null,
        apps: [api],
      },
    ]);
    // The pages are still listed on their own, for what reads them.
    expect(shell.pages.map((p) => p.id)).toEqual(["p-docs", "p-web"]);
  });

  it("gives a project the worst of its pages' states", () => {
    const shop = project("Shop");
    const blog = project("Blog");
    page("p-shop", "Shop", shop);
    page("p-pay", "Payments", shop);
    page("p-blog", "Blog", blog);
    const states = () =>
      Object.fromEntries(
        shellOf("t1", NOW).projects.map((p) => [p.name, p.state]),
      );
    expect(states()).toEqual({ Blog: "none", Shop: "none" });
    state("p-shop-m1", "up");
    state("p-blog-m1", "up");
    expect(states()).toEqual({ Blog: "up", Shop: "up" });
    state("p-pay-m1", "slow");
    expect(states()).toEqual({ Blog: "up", Shop: "slow" });
    state("p-shop-m1", "down");
    expect(states()).toEqual({ Blog: "up", Shop: "down" });
  });

  it("counts each project's issues for review: unresolved, new or come back, not reviewed", () => {
    const shop = project("Shop");
    const blog = project("Blog");
    project("Empty");
    const api = appIn(shop, "API");
    const web = appIn(shop, "Web");
    const posts = appIn(blog, "Posts");
    issueOn(api, {});
    issueOn(api, { substatus: "regressed" });
    issueOn(web, {});
    // None of these wait for review.
    issueOn(api, { substatus: "ongoing" });
    issueOn(api, { status: "resolved" });
    issueOn(api, { status: "archived" });
    issueOn(web, { reviewedAt: NOW - MIN });
    issueOn(web, { substatusAt: NOW - 8 * DAY });
    issueOn(posts, { substatus: "regressed" });
    const review = () =>
      Object.fromEntries(
        shellOf("t1", NOW).projects.map((p) => [p.name, p.review]),
      );
    expect(review()).toEqual({ Blog: 1, Empty: 0, Shop: 3 });

    // Another team's issues are not counted, whatever its project is named.
    const db = getDrizzle();
    db.insert(user)
      .values({ id: "t2", name: "Other", email: "other@example.test" })
      .run();
    const other = createApp(db, "t2", { name: "Shop" }, NOW);
    if ("error" in other) throw new Error(other.error);
    issueOn(other.app.id, {});
    expect(review()).toEqual({ Blog: 1, Empty: 0, Shop: 3 });
    expect(shellOf("t2", NOW).projects.map((p) => p.review)).toEqual([1]);
  });

  it("has no project for a team with none", () => {
    expect(shellOf("t1", NOW).projects).toEqual([]);
  });
});
