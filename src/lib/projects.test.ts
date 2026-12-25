import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  alert,
  alertSource,
  app,
  project,
  statusPage,
  user,
} from "@/db/schema";
import { MARK_HUES } from "./app-mark";
import { createApp, deleteApp, updateApp } from "./apps";
import { onCallPageOf } from "./on-call-page";
import { createStatusPage, removePage } from "./page-ops";
import { serverLimits } from "./server-limits";
import {
  MAX_PROJECTS,
  ON_CALL_ALERTS_KEEP,
  projectOnCallHolds,
  createProject,
  dropIfEmpty,
  ensureProjects,
  markerOf,
  moveApp,
  movePage,
  projectApps,
  projectPages,
  removeProject,
  teamProject,
  teamProjects,
  updateProject,
} from "./projects";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const T = Date.UTC(2026, 10, 14, 12);

let db: ReturnType<typeof testDb>["db"];

beforeEach(() => {
  db = testDb().db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  db.insert(user)
    .values({ id: "u2", name: "Other", email: "other@example.com" })
    .run();
  ensureOwnTeam(db, { id: "u2", name: "Other" });
});

function made<T extends object>(r: T | { error: string }): T {
  if ("error" in r) throw new Error(r.error);
  return r;
}

const pageOf = (id: string) =>
  db.select().from(statusPage).where(eq(statusPage.id, id)).get()!;
const appOf = (id: string) =>
  db.select().from(app).where(eq(app.id, id)).get()!;

describe("createProject", () => {
  it("names it, gives it a free slug and the hue used least", () => {
    const a = made(createProject(db, "u1", { name: " widgets.example " }, T));
    expect(a.project).toMatchObject({
      teamId: "u1",
      name: "widgets.example",
      slug: "widgets-example",
      hue: MARK_HUES[0],
    });
    const b = made(createProject(db, "u1", { name: "Widgets EXAMPLE" }, T));
    expect(b.project.slug).toBe("widgets-example-2");
    expect(b.project.hue).toBe(MARK_HUES[1]);
    // Another team starts its own slugs and hues.
    const c = made(createProject(db, "u2", { name: "widgets.example" }, T));
    expect([c.project.slug, c.project.hue]).toEqual([
      "widgets-example",
      MARK_HUES[0],
    ]);
  });

  it("goes round the hues once each is used", () => {
    const hues = MARK_HUES.map(
      (_, i) => made(createProject(db, "u1", { name: `P${i}` }, T)).project.hue,
    );
    expect(hues).toEqual([...MARK_HUES]);
    expect(made(createProject(db, "u1", { name: "Next" }, T)).project.hue).toBe(
      MARK_HUES[0],
    );
  });

  it("refuses no name, a long one, and one past the most", () => {
    expect(createProject(db, "u1", { name: "  " }, T)).toEqual({
      error: "Give it a name.",
    });
    expect(createProject(db, "u1", { name: "x".repeat(81) }, T)).toEqual({
      error: "Keep the name to 80 characters.",
    });
    for (let i = 0; i < MAX_PROJECTS; i++)
      made(createProject(db, "u1", { name: `P${i}` }, T));
    expect(createProject(db, "u1", { name: "One more" }, T)).toEqual({
      error: `Keep at most ${MAX_PROJECTS} projects.`,
    });
  });

  it("keeps a long name's slug inside its length with a number", () => {
    const name = "a".repeat(60);
    const a = made(createProject(db, "u1", { name }, T));
    const b = made(createProject(db, "u1", { name }, T));
    expect(a.project.slug).toBe("a".repeat(40));
    expect(b.project.slug).toBe(`${"a".repeat(38)}-2`);
  });
});

describe("a new app's project", () => {
  it("is its page's, made for the page when the page has none yet", () => {
    // The test page p1 is from before projects.
    expect(pageOf("p1").projectId).toBeNull();
    const one = made(createApp(db, "u1", { name: "Web", pageId: "p1" }, T));
    const p = pageOf("p1").projectId!;
    expect(teamProject(db, "u1", p)).toMatchObject({ name: "Example" });
    expect(one.app.projectId).toBe(p);
    // The next app on the page joins it.
    const two = made(createApp(db, "u1", { name: "Worker", pageId: "p1" }, T));
    expect(two.app.projectId).toBe(p);
    expect(teamProjects(db, "u1")).toHaveLength(1);
  });

  it("is a new one of its name when it shows on no page", () => {
    const a = made(createApp(db, "u1", { name: "Anchor" }, T));
    expect(teamProject(db, "u1", a.app.projectId!)).toMatchObject({
      name: "Anchor",
      slug: "anchor",
    });
  });

  it("is the one asked for, when that is the team's", () => {
    const p = made(createProject(db, "u1", { name: "Shop" }, T)).project;
    const a = made(createApp(db, "u1", { name: "API", projectId: p.id }, T));
    expect(a.app.projectId).toBe(p.id);
    const theirs = made(createProject(db, "u2", { name: "Theirs" }, T)).project;
    expect(
      createApp(db, "u1", { name: "Sneak", projectId: theirs.id }, T),
    ).toEqual({ error: "Pick one of the team's projects." });
    expect(projectApps(db, theirs.id)).toHaveLength(0);
  });
});

describe("a new status page's project", () => {
  it("is a new one of its name, with an app of its name", () => {
    const r = createStatusPage(db, "u1", serverLimits(), { name: "Shop" }, T);
    if (!("page" in r)) throw new Error("no page");
    const p = teamProject(db, "u1", r.page.projectId!)!;
    expect(p.name).toBe("Shop");
    expect(projectApps(db, p.id).map((a) => [a.name, a.pageId])).toEqual([
      ["Shop", r.page.id],
    ]);
  });

  it("joins the project asked for and brings no second app", () => {
    const first = createStatusPage(
      db,
      "u1",
      serverLimits(),
      { name: "Shop" },
      T,
    );
    if (!("page" in first)) throw new Error("no page");
    const projectId = first.page.projectId!;
    const second = createStatusPage(
      db,
      "u1",
      serverLimits(),
      { name: "Shop internal", projectId },
      T,
    );
    if (!("page" in second)) throw new Error("no page");
    expect(second.page.projectId).toBe(projectId);
    expect(projectPages(db, projectId).map((p) => p.name)).toEqual([
      "Shop",
      "Shop internal",
    ]);
    expect(projectApps(db, projectId)).toHaveLength(1);
  });

  it("refuses another team's project and makes nothing", () => {
    const theirs = made(createProject(db, "u2", { name: "Theirs" }, T)).project;
    const before = db.select().from(statusPage).all().length;
    const r = createStatusPage(
      db,
      "u1",
      serverLimits(),
      { name: "Sneak", projectId: theirs.id },
      T,
    );
    expect(r).toMatchObject({ error: "Pick one of the team's projects." });
    expect(db.select().from(statusPage).all()).toHaveLength(before);
    expect(teamProjects(db, "u1")).toHaveLength(0);
  });
});

describe("updateProject", () => {
  it("renames, and changes the slug and the hue", () => {
    const p = made(createProject(db, "u1", { name: "Shop" }, T)).project;
    const r = made(
      updateProject(db, "u1", p.id, {
        name: "Shop EU",
        slug: "shop-eu",
        hue: "purple",
      }),
    );
    expect(r.project).toMatchObject({
      name: "Shop EU",
      slug: "shop-eu",
      hue: "purple",
    });
  });

  it("refuses a taken or malformed slug, an unknown hue, and another team's project", () => {
    const a = made(createProject(db, "u1", { name: "Shop" }, T)).project;
    made(createProject(db, "u1", { name: "Blog" }, T));
    expect(updateProject(db, "u1", a.id, { slug: "blog" })).toEqual({
      error: "Another project has that slug.",
    });
    expect(updateProject(db, "u1", a.id, { slug: "Not OK" })).toMatchObject({
      error: expect.stringContaining("lowercase"),
    });
    expect(updateProject(db, "u1", a.id, { hue: "red" })).toEqual({
      error: "Pick one of the colours.",
    });
    expect(updateProject(db, "u2", a.id, { name: "Mine now" })).toEqual({
      error: "No such project.",
    });
    expect(teamProject(db, "u1", a.id)!.name).toBe("Shop");
  });
});

describe("moving", () => {
  it("moves an app; it keeps its page only inside the project, and is never put on one", () => {
    const shop = createStatusPage(
      db,
      "u1",
      serverLimits(),
      { name: "Shop" },
      T,
    );
    const blog = createStatusPage(
      db,
      "u1",
      serverLimits(),
      { name: "Blog" },
      T,
    );
    if (!("page" in shop) || !("page" in blog)) throw new Error("no page");
    const a = made(
      createApp(db, "u1", { name: "Worker", pageId: shop.page.id }, T),
    ).app;
    // To a project with one page: it shows on none there. A page is not
    // picked for it: that would put it in reach of the page's keys.
    expect(moveApp(db, "u1", a.id, blog.page.projectId!)).toEqual({ ok: true });
    expect(appOf(a.id)).toMatchObject({
      projectId: blog.page.projectId,
      pageId: null,
    });
    // Back, then onto its page there, then moved with nothing changed.
    moveApp(db, "u1", a.id, shop.page.projectId!);
    expect(
      updateApp(db, appOf(a.id), {
        name: "Worker",
        platform: null,
        pageId: shop.page.id,
      }),
    ).toBeNull();
    expect(moveApp(db, "u1", a.id, shop.page.projectId!)).toEqual({ ok: true });
    expect(appOf(a.id).pageId).toBe(shop.page.id);
  });

  it("refuses to show an app on another project's page", () => {
    const shop = createStatusPage(
      db,
      "u1",
      serverLimits(),
      { name: "Shop" },
      T,
    );
    const blog = createStatusPage(
      db,
      "u1",
      serverLimits(),
      { name: "Blog" },
      T,
    );
    if (!("page" in shop) || !("page" in blog)) throw new Error("no page");
    const a = made(
      createApp(db, "u1", { name: "Worker", pageId: shop.page.id }, T),
    ).app;
    expect(
      updateApp(db, a, {
        name: "Worker",
        platform: null,
        pageId: blog.page.id,
      }),
    ).toBe("That status page is in another project.");
    expect(
      createApp(
        db,
        "u1",
        { name: "Other", pageId: blog.page.id, projectId: shop.page.projectId },
        T,
      ),
    ).toEqual({ error: "That status page is in another project." });
    expect(appOf(a.id).pageId).toBe(shop.page.id);
  });

  it("takes an emptied project along, and leaves one that still holds something", () => {
    const lone = made(createApp(db, "u1", { name: "Lone" }, T)).app;
    const from = lone.projectId!;
    const shop = createStatusPage(
      db,
      "u1",
      serverLimits(),
      { name: "Shop" },
      T,
    );
    if (!("page" in shop)) throw new Error("no page");
    const to = shop.page.projectId!;
    moveApp(db, "u1", lone.id, to);
    // Its own project held nothing else: gone.
    expect(teamProject(db, "u1", from)).toBeUndefined();
    // Moving the page out leaves Lone behind in Shop, which stays.
    const next = made(createProject(db, "u1", { name: "Next" }, T)).project;
    movePage(db, "u1", shop.page.id, next.id);
    expect(projectApps(db, to).map((a) => a.name)).toEqual(["Lone"]);
    expect(teamProject(db, "u1", to)).toBeDefined();
  });

  it("moves a page with the apps that show on it", () => {
    const shop = createStatusPage(
      db,
      "u1",
      serverLimits(),
      { name: "Shop" },
      T,
    );
    if (!("page" in shop)) throw new Error("no page");
    const from = shop.page.projectId!;
    const lone = made(
      createApp(db, "u1", { name: "Lone", projectId: from }, T),
    );
    const to = made(createProject(db, "u1", { name: "Group" }, T)).project;
    expect(movePage(db, "u1", shop.page.id, to.id)).toEqual({ ok: true });
    expect(pageOf(shop.page.id).projectId).toBe(to.id);
    // The page's own app went along; the one that shows on no page stayed.
    expect(projectApps(db, to.id).map((a) => a.name)).toEqual(["Shop"]);
    expect(appOf(lone.app.id).projectId).toBe(from);
  });

  it("refuses another team's app, page or project", () => {
    const mine = made(createProject(db, "u1", { name: "Mine" }, T)).project;
    const theirs = made(createProject(db, "u2", { name: "Theirs" }, T)).project;
    const a = made(createApp(db, "u1", { name: "API", projectId: mine.id }, T));
    expect(moveApp(db, "u1", a.app.id, theirs.id)).toMatchObject({
      error: expect.any(String),
    });
    expect(moveApp(db, "u2", a.app.id, theirs.id)).toMatchObject({
      error: expect.any(String),
    });
    expect(movePage(db, "u2", "p1", theirs.id)).toMatchObject({
      error: expect.any(String),
    });
    expect(appOf(a.app.id).projectId).toBe(mine.id);
    expect(pageOf("p1").projectId).toBeNull();
  });
});

describe("the most projects, and what removals leave", () => {
  it("refuses an app or a page that would make one past the most", () => {
    for (let i = 0; i < MAX_PROJECTS; i++)
      made(createProject(db, "u1", { name: `P${i}` }, T));
    const full = `Keep at most ${MAX_PROJECTS} projects.`;
    expect(createApp(db, "u1", { name: "One more" }, T)).toEqual({
      error: full,
    });
    expect(
      createStatusPage(db, "u1", serverLimits(), { name: "One more" }, T),
    ).toMatchObject({ error: full });
    // Into a project there is: fine.
    const into = teamProjects(db, "u1")[0].id;
    expect(
      "app" in createApp(db, "u1", { name: "Fits", projectId: into }, T),
    ).toBe(true);
    expect(teamProjects(db, "u1")).toHaveLength(MAX_PROJECTS);
  });

  it("leaves no empty project behind an app or a page made and removed", () => {
    for (let i = 0; i < 3; i++) {
      const a = made(createApp(db, "u1", { name: `Try ${i}` }, T)).app;
      deleteApp(db, a);
      const p = createStatusPage(
        db,
        "u1",
        serverLimits(),
        { name: `Try ${i}` },
        T,
      );
      if (!("page" in p)) throw new Error("no page");
      // The page brought an app: the project stays for it, then goes too.
      removePage(db, p.page);
      const left = projectApps(db, p.page.projectId!);
      expect(left).toHaveLength(1);
      deleteApp(db, left[0]);
    }
    expect(teamProjects(db, "u1")).toHaveLength(0);
  });

  it("keeps a project made empty on purpose", () => {
    const p = made(createProject(db, "u1", { name: "Later" }, T)).project;
    const a = made(createApp(db, "u1", { name: "Lone" }, T)).app;
    deleteApp(db, a);
    expect(teamProjects(db, "u1").map((x) => x.id)).toEqual([p.id]);
  });

  it("goes with the account, pages and apps and all", () => {
    const shop = createStatusPage(
      db,
      "u1",
      serverLimits(),
      { name: "Shop" },
      T,
    );
    if (!("page" in shop)) throw new Error("no page");
    made(createProject(db, "u1", { name: "Empty" }, T));
    made(createProject(db, "u2", { name: "Theirs" }, T));
    // Foreign keys are on: the cascade must not trip over a page that
    // still names its project.
    db.delete(user).where(eq(user.id, "u1")).run();
    expect(
      db
        .select()
        .from(project)
        .all()
        .map((p) => p.name),
    ).toEqual(["Theirs"]);
    expect(
      db.select().from(statusPage).where(eq(statusPage.userId, "u1")).all(),
    ).toEqual([]);
    expect(db.select().from(app).where(eq(app.teamId, "u1")).all()).toEqual([]);
  });
});

describe("removeProject", () => {
  it("removes an empty project only", () => {
    const p = made(createProject(db, "u1", { name: "Shop" }, T)).project;
    const a = made(createApp(db, "u1", { name: "API", projectId: p.id }, T));
    expect(removeProject(db, "u1", p.id)).toEqual({
      error: "Move or remove its status pages and apps first.",
    });
    db.delete(app).where(eq(app.id, a.app.id)).run();
    expect(removeProject(db, "u2", p.id)).toEqual({
      error: "No such project.",
    });
    expect(removeProject(db, "u1", p.id)).toEqual({ ok: true });
    expect(teamProjects(db, "u1")).toHaveLength(0);
  });
});

describe("ensureProjects", () => {
  it("puts a page from before projects in one of its name, with its apps, and a lone app in its own", () => {
    // As rows were before projects: no project on any of them.
    db.insert(statusPage)
      .values({ id: "p2", userId: "u1", name: "widgets.example", slug: "wh" })
      .run();
    const web = made(createApp(db, "u1", { name: "Web", pageId: "p2" }, T));
    const edge = made(createApp(db, "u1", { name: "Edge" }, T));
    db.update(app).set({ projectId: null }).run();
    db.update(statusPage).set({ projectId: null }).run();
    db.delete(project).run();

    expect(ensureProjects(db, T)).toBe(4);
    const byName = new Map(teamProjects(db, "u1").map((p) => [p.name, p]));
    expect([...byName.keys()].sort()).toEqual([
      "Edge",
      "Example",
      "widgets.example",
    ]);
    expect(pageOf("p2").projectId).toBe(byName.get("widgets.example")!.id);
    expect(pageOf("p1").projectId).toBe(byName.get("Example")!.id);
    expect(appOf(web.app.id).projectId).toBe(byName.get("widgets.example")!.id);
    expect(appOf(edge.app.id).projectId).toBe(byName.get("Edge")!.id);
    // Each its own hue, and nothing left to place.
    expect(new Set([...byName.values()].map((p) => p.hue)).size).toBe(3);
    expect(ensureProjects(db, T)).toBe(0);
    expect(teamProjects(db, "u1")).toHaveLength(3);
  });

  it("keeps each team's projects its own", () => {
    db.insert(statusPage)
      .values({ id: "q1", userId: "u2", name: "Example", slug: "theirs" })
      .run();
    ensureProjects(db, T);
    expect(teamProjects(db, "u1").map((p) => p.slug)).toEqual(["example"]);
    expect(teamProjects(db, "u2").map((p) => p.slug)).toEqual(["example"]);
    expect(pageOf("q1").projectId).toBe(teamProjects(db, "u2")[0].id);
  });
});

describe("markerOf", () => {
  it("gives a project its letters and an app its own letters on the project's hue", () => {
    const p = made(
      createProject(db, "u1", { name: "widgets.example" }, T),
    ).project;
    const a = made(
      createApp(db, "u1", { name: "Edge worker", projectId: p.id }, T),
    ).app;
    const marks = markerOf(teamProjects(db, "u1"));
    expect(marks.ofProject(p)).toEqual({ letters: "WI", hue: p.hue });
    expect(marks.ofApp(a)).toEqual({ letters: "EW", hue: p.hue });
    expect(marks.project(a.projectId)?.name).toBe("widgets.example");
    // An app whose project is not among them still gets a steady hue.
    expect(MARK_HUES as readonly string[]).toContain(
      marks.ofApp({ name: "X", num: 7, projectId: "gone" }).hue,
    );
  });
});

describe("a project's on-call page", () => {
  /** A project with one app and its on-call page, holding a source. */
  function withOnCall(name: string) {
    const p = made(createProject(db, "u1", { name }, T)).project;
    const a = made(createApp(db, "u1", { name: "API", projectId: p.id }, T));
    const page = onCallPageOf(db, "u1", p.id)!;
    db.insert(alertSource)
      .values({
        id: `src-${p.id}`,
        pageId: page.id,
        name: "Grafana",
        keyHash: `hash-${p.id}`,
        key: "0".repeat(32),
        createdAt: T,
      })
      .run();
    return { project: p, app: a.app, page };
  }

  function alertOn(pageId: string) {
    db.insert(alert)
      .values({
        id: `al-${pageId}`,
        pageId,
        number: 1,
        dedupKey: "k",
        scope: "s",
        status: "triggered",
        severity: "error",
        summary: "Down",
        via: "monitor",
        createdAt: T,
        lastTriggeredAt: T,
      })
      .run();
  }

  const sourcesOn = (pageId: string) =>
    db.select().from(alertSource).where(eq(alertSource.pageId, pageId)).all();
  const exists = (pageId: string) =>
    db.select().from(statusPage).where(eq(statusPage.id, pageId)).get() !==
    undefined;

  it("is not one of the project's pages", () => {
    const { project: p, page } = withOnCall("Shop");
    expect(projectPages(db, p.id)).toEqual([]);
    expect(page.projectId).toBe(p.id);
  });

  it("goes with the project's last app while it holds nothing", () => {
    const { project: p, app: a, page } = withOnCall("Shop");
    db.delete(alertSource).where(eq(alertSource.pageId, page.id)).run();
    deleteApp(db, a);
    expect(teamProject(db, "u1", p.id)).toBeUndefined();
    expect(exists(page.id)).toBe(false);
  });

  it("keeps the project, its sources and their rules, when the last app goes or moves", () => {
    const { project: p, app: a, page } = withOnCall("Shop");
    deleteApp(db, a);
    expect(teamProject(db, "u1", p.id)).toBeDefined();
    expect(sourcesOn(page.id)).toHaveLength(1);
    expect(dropIfEmpty(db, p.id)).toBe(ON_CALL_ALERTS_KEEP);
    const { project: q, app: b, page: own } = withOnCall("Kiosk");
    const to = made(createProject(db, "u1", { name: "Next" }, T)).project;
    expect(moveApp(db, "u1", b.id, to.id)).toEqual({
      ok: true,
      kept: ON_CALL_ALERTS_KEEP,
    });
    expect(sourcesOn(own.id)).toHaveLength(1);
    expect(teamProject(db, "u1", q.id)).toBeDefined();
  });

  it("keeps the project when it would take alerts with it", () => {
    const { project: p, app: a, page } = withOnCall("Shop");
    alertOn(page.id);
    deleteApp(db, a);
    expect(teamProject(db, "u1", p.id)).toBeDefined();
    expect(exists(page.id)).toBe(true);
    expect(dropIfEmpty(db, p.id)).toBe(ON_CALL_ALERTS_KEEP);
  });

  it("keeps alerts where they are when the app moves", () => {
    const { project: p, app: a, page } = withOnCall("Shop");
    alertOn(page.id);
    const to = made(createProject(db, "u1", { name: "Next" }, T)).project;
    // The project stays, and says why.
    expect(moveApp(db, "u1", a.id, to.id)).toEqual({
      ok: true,
      kept: ON_CALL_ALERTS_KEEP,
    });
    // The app left; the on-call page and its alert stayed, so did the project.
    expect(pageOf(page.id).projectId).toBe(p.id);
    expect(
      db.select().from(alert).where(eq(alert.pageId, page.id)).all(),
    ).toHaveLength(1);
    expect(teamProject(db, "u1", p.id)).toBeDefined();
  });

  it("is never moved", () => {
    const { project: p, page } = withOnCall("Shop");
    const to = made(createProject(db, "u1", { name: "Next" }, T)).project;
    expect(movePage(db, "u1", page.id, to.id)).toEqual({
      error: "A project's on-call stays in its project.",
    });
    expect(pageOf(page.id).projectId).toBe(p.id);
  });

  it("is removed with its project once that is confirmed, refused before", () => {
    const { project: p, app: a, page } = withOnCall("Shop");
    // Removed straight from the table: dropIfEmpty is not asked.
    db.delete(app).where(eq(app.id, a.id)).run();
    alertOn(page.id);
    expect(projectOnCallHolds(db, p.id)).toBe(true);
    expect(removeProject(db, "u1", p.id)).toEqual({
      error: "Its on-call sources and alerts would be removed with it.",
    });
    expect(exists(page.id)).toBe(true);
    // The person confirmed: the page, its source and its alert go too.
    expect(removeProject(db, "u1", p.id, true)).toEqual({ ok: true });
    expect(exists(page.id)).toBe(false);
    expect(sourcesOn(page.id)).toEqual([]);
    expect(teamProject(db, "u1", p.id)).toBeUndefined();
  });

  it("never makes a project of its own", () => {
    db.insert(statusPage)
      .values({
        id: "oc",
        userId: "u1",
        name: "Loose on-call",
        slug: "oncall_oc",
        internal: true,
      })
      .run();
    const before = teamProjects(db, "u1").length;
    ensureProjects(db, T);
    // p1 from the test database gets one; the on-call page does not.
    expect(pageOf("oc").projectId).toBeNull();
    expect(teamProjects(db, "u1").map((p) => p.name)).not.toContain(
      "Loose on-call",
    );
    expect(teamProjects(db, "u1").length).toBeLessThanOrEqual(before + 1);
  });
});
