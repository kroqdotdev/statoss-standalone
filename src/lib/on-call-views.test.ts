import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { alert, project, statusPage, user } from "@/db/schema";
import {
  acknowledgeAlert,
  resolveAlert,
  triggerAlert,
  unacknowledgedCount,
} from "./alert-records";
import { markOf } from "./app-mark";
import {
  alertCounts,
  alertPickQuery,
  alertPicker,
  onCallPages,
  onCallProjects,
  onCallTabs,
  pickAlertPages,
  rowProjects,
  type OnCallPage,
} from "./on-call-views";
import { testDb } from "./test-db";

const mark = markOf("Shop", "teal");

/** A page in a project; the project's name is its id in capitals unless given. */
const page = (id: string, projectId: string | null, name = id): OnCallPage => ({
  id,
  name,
  title: name,
  internal: false,
  href: `/app/${id}`,
  project: projectId
    ? { id: projectId, name: projectId.toUpperCase(), mark }
    : null,
});

/** A project's on-call page, named by its project. */
const onCall = (id: string, projectId: string): OnCallPage => ({
  id,
  name: projectId.toUpperCase(),
  title: `On-call for ${projectId.toUpperCase()}`,
  internal: true,
  href: `/app/on-call/projects/${projectId}`,
  project: { id: projectId, name: projectId.toUpperCase(), mark },
});

/** Two projects: Shop with two status pages, Docs with one. */
const PAGES = [
  page("shop-eu", "shop"),
  page("docs", "docs"),
  page("shop-us", "shop"),
];

describe("the team's pages with their projects", () => {
  let db: ReturnType<typeof testDb>["db"];

  beforeEach(() => {
    // testDb makes team u1 with the page p1, in no project.
    db = testDb().db;
    db.insert(user)
      .values({ id: "u2", name: "Other", email: "other@example.com" })
      .run();
    db.insert(project)
      .values([
        {
          id: "shop",
          teamId: "u1",
          name: "Shop",
          slug: "shop",
          hue: "teal",
          createdAt: 1,
        },
        {
          id: "theirs",
          teamId: "u2",
          name: "Theirs",
          slug: "theirs",
          hue: "pink",
          createdAt: 1,
        },
      ])
      .run();
    db.insert(statusPage)
      .values([
        {
          id: "p2",
          userId: "u1",
          name: "Shop EU",
          slug: "shop-eu",
          projectId: "shop",
          createdAt: new Date(2_000_000_000_000),
        },
        {
          id: "p3",
          userId: "u2",
          name: "Their page",
          slug: "their-page",
          projectId: "theirs",
        },
      ])
      .run();
  });

  it("reads each of the team's pages with its project, oldest first", () => {
    expect(onCallPages(db, "u1")).toEqual([
      {
        id: "p1",
        name: "Example",
        title: "Example",
        internal: false,
        href: "/app/p1",
        project: null,
      },
      {
        id: "p2",
        name: "Shop EU",
        title: "Shop EU",
        internal: false,
        href: "/app/p2",
        project: { id: "shop", name: "Shop", mark: markOf("Shop", "teal") },
      },
    ]);
    expect(onCallPages(db, "u2").map((p) => p.id)).toEqual(["p3"]);
  });

  it("names a project's on-call page by its project, and links to its on-call", () => {
    db.insert(statusPage)
      .values({
        id: "oc",
        userId: "u1",
        name: "Shop on-call",
        slug: "oncall_oc",
        projectId: "shop",
        internal: true,
        createdAt: new Date(2_200_000_000_000),
      })
      .run();
    expect(onCallPages(db, "u1").find((p) => p.id === "oc")).toEqual({
      id: "oc",
      name: "Shop",
      title: "On-call for Shop",
      internal: true,
      href: "/app/on-call/projects/shop",
      project: { id: "shop", name: "Shop", mark: markOf("Shop", "teal") },
    });
  });

  it("never says another team's project of a page", () => {
    // A page pointing at a project that is not its team's.
    db.insert(statusPage)
      .values({
        id: "p4",
        userId: "u1",
        name: "Stray",
        slug: "stray",
        projectId: "theirs",
        createdAt: new Date(2_100_000_000_000),
      })
      .run();
    expect(onCallPages(db, "u1").find((p) => p.id === "p4")?.project).toBe(
      null,
    );
  });
});

describe("the projects alerts come in on", () => {
  it("groups the pages by project, projects and pages by name", () => {
    expect(onCallProjects(PAGES)).toEqual([
      { id: "docs", name: "DOCS", mark, pages: [{ id: "docs", name: "docs" }] },
      {
        id: "shop",
        name: "SHOP",
        mark,
        pages: [
          { id: "shop-eu", name: "shop-eu" },
          { id: "shop-us", name: "shop-us" },
        ],
      },
    ]);
  });

  it("leaves out a page that is in no project", () => {
    expect(onCallProjects([page("loose", null)])).toEqual([]);
  });
});

describe("which pages an address picks", () => {
  const all = ["shop-eu", "docs", "shop-us"];

  it("shows every page with nothing asked", () => {
    expect(pickAlertPages(PAGES, {})).toEqual({
      project: "",
      page: "",
      pageIds: all,
    });
  });

  it("shows every page of a project", () => {
    expect(pickAlertPages(PAGES, { project: "shop" })).toEqual({
      project: "shop",
      page: "",
      pageIds: ["shop-eu", "shop-us"],
    });
  });

  it("keeps ?page= working, and says the page's project", () => {
    expect(pickAlertPages(PAGES, { page: "shop-us" })).toEqual({
      project: "shop",
      page: "shop-us",
      pageIds: ["shop-us"],
    });
    // The page wins where both are given, as an older link gave it alone.
    expect(pickAlertPages(PAGES, { page: "docs", project: "shop" })).toEqual({
      project: "docs",
      page: "docs",
      pageIds: ["docs"],
    });
  });

  it("ignores a project or a page that is not the team's", () => {
    // Another team's ids are not among the team's pages: they pick nothing.
    for (const asked of [
      { project: "theirs" },
      { page: "their-page" },
      { project: "" },
      { project: ["shop"] },
      { page: 7, project: null },
    ])
      expect(pickAlertPages(PAGES, asked).pageIds).toEqual(all);
    // An unknown page falls back to the project asked with it.
    expect(
      pickAlertPages(PAGES, { page: "gone", project: "shop" }).pageIds,
    ).toEqual(["shop-eu", "shop-us"]);
  });

  it("picks nothing for a team with no page", () => {
    expect(pickAlertPages([], { project: "shop" })).toEqual({
      project: "",
      page: "",
      pageIds: [],
    });
  });

  it("writes the pick as the address carries it", () => {
    expect(alertPickQuery(pickAlertPages(PAGES, {}))).toEqual({});
    expect(alertPickQuery(pickAlertPages(PAGES, { project: "shop" }))).toEqual({
      project: "shop",
    });
    expect(alertPickQuery(pickAlertPages(PAGES, { page: "docs" }))).toEqual({
      page: "docs",
    });
  });
});

describe("the filter over the alerts list", () => {
  const none = { project: "", page: "" };

  it("is not there with one page or none", () => {
    expect(alertPicker([], none)).toBeNull();
    expect(alertPicker([page("shop-eu", "shop")], none)).toBeNull();
  });

  it("lists the projects, and the pages of one that has several under it", () => {
    expect(alertPicker(PAGES, none)).toEqual({
      label: "Project",
      current: "",
      options: [
        { value: "", label: "All projects", inner: false },
        { value: "project:docs", label: "DOCS", inner: false },
        { value: "project:shop", label: "SHOP", inner: false },
        // Each page under a project carries its name, to be read out with it.
        {
          value: "page:shop-eu",
          label: "shop-eu",
          inner: true,
          project: "SHOP",
        },
        {
          value: "page:shop-us",
          label: "shop-us",
          inner: true,
          project: "SHOP",
        },
      ],
    });
  });

  it("says the choice in force", () => {
    const current = (asked: { page?: string; project?: string }) =>
      alertPicker(PAGES, pickAlertPages(PAGES, asked))?.current;
    expect(current({ project: "shop" })).toBe("project:shop");
    expect(current({ page: "shop-us" })).toBe("page:shop-us");
    // A page that is all of its project is not listed: its project is.
    expect(current({ page: "docs" })).toBe("project:docs");
    expect(current({ project: "theirs" })).toBe("");
  });

  it("picks among the pages where they are all in one project", () => {
    const one = [page("shop-eu", "shop"), page("shop-us", "shop")];
    expect(alertPicker(one, pickAlertPages(one, { page: "shop-us" }))).toEqual({
      label: "Page",
      current: "page:shop-us",
      options: [
        { value: "", label: "All pages", inner: false },
        { value: "page:shop-eu", label: "shop-eu", inner: false },
        { value: "page:shop-us", label: "shop-us", inner: false },
      ],
    });
    // The one project picked is every page.
    expect(
      alertPicker(one, pickAlertPages(one, { project: "shop" }))?.current,
    ).toBe("");
  });

  it("lists a project's on-call page as its project, never as a page", () => {
    const pages = [
      ...PAGES,
      onCall("oc-tools", "tools"),
      onCall("oc-shop", "shop"),
    ];
    const picker = alertPicker(pages, none)!;
    expect(picker.options.map((o) => o.value)).toEqual([
      "",
      "project:docs",
      "project:shop",
      "page:shop-eu",
      "page:shop-us",
      "project:tools",
    ]);
    // Its address picks its project in the filter, its alerts in the list.
    const pick = pickAlertPages(pages, { page: "oc-tools" });
    expect(pick.pageIds).toEqual(["oc-tools"]);
    expect(alertPicker(pages, pick)?.current).toBe("project:tools");
    expect(pickAlertPages(pages, { project: "shop" }).pageIds).toEqual([
      "shop-eu",
      "shop-us",
      "oc-shop",
    ]);
    // Where every page is in one project, it reads as that project's on-call.
    const one = [page("shop-eu", "shop"), onCall("oc-shop", "shop")];
    expect(alertPicker(one, none)?.options[2]).toEqual({
      value: "page:oc-shop",
      label: "On-call for SHOP",
      inner: false,
    });
  });

  it("lists a page in no project after the projects", () => {
    const mixed = [page("loose", null), page("docs", "docs")];
    expect(alertPicker(mixed, none)?.options).toEqual([
      { value: "", label: "All projects", inner: false },
      { value: "project:docs", label: "DOCS", inner: false },
      { value: "page:loose", label: "loose", inner: false },
    ]);
  });
});

describe("whose a row is", () => {
  it("says the project only where the pages are in several", () => {
    const of = rowProjects(PAGES);
    expect(of("shop-us")).toEqual({ name: "SHOP", mark });
    expect(of("docs")).toEqual({ name: "DOCS", mark });
    expect(of("gone")).toBeNull();
    const one = rowProjects([page("shop-eu", "shop"), page("shop-us", "shop")]);
    expect(one("shop-eu")).toBeNull();
  });
});

describe("what the alerts list counts", () => {
  const T = Date.UTC(2026, 10, 14, 12);
  let db: ReturnType<typeof testDb>["db"];
  let n = 0;

  /** An alert on a page, each with a key of its own. */
  const trigger = (pageId: string) =>
    triggerAlert(db, {
      pageId,
      sourceId: null,
      scope: "s1",
      dedupKey: `k${++n}`,
      summary: "Database is down",
      severity: "critical",
      affected: null,
      details: {},
      via: "pagerduty",
      by: "Grafana",
      now: T + n,
    }).alert;

  beforeEach(() => {
    // testDb makes team u1 with the page p1; p2 is in a project of its own.
    db = testDb().db;
    db.insert(project)
      .values({
        id: "shop",
        teamId: "u1",
        name: "Shop",
        slug: "shop",
        hue: "teal",
        createdAt: 1,
      })
      .run();
    db.insert(statusPage)
      .values({
        id: "p2",
        userId: "u1",
        name: "Shop EU",
        slug: "shop-eu",
        projectId: "shop",
      })
      .run();
    // p1: one waiting, one acknowledged, one resolved.
    trigger("p1");
    acknowledgeAlert(db, trigger("p1").id, { by: "Ana" }, T + 50);
    resolveAlert(db, trigger("p1").id, { by: "Ana" }, T + 51);
    // p2: two waiting, one of them held by maintenance, and two resolved.
    trigger("p2");
    db.update(alert)
      .set({ heldByMaintenance: "w1" })
      .where(eq(alert.id, trigger("p2").id))
      .run();
    resolveAlert(db, trigger("p2").id, { by: "Ana" }, T + 52);
    resolveAlert(db, trigger("p2").id, { by: "Ana" }, T + 53);
  });

  it("counts every page with nothing picked", () => {
    expect(alertCounts(db, ["p1", "p2"])).toEqual({
      open: 4,
      acknowledged: 1,
      resolved: 3,
      waiting: 2,
    });
  });

  it("counts only the pages the filter picks, in every count", () => {
    const pages = onCallPages(db, "u1");
    const shop = pickAlertPages(pages, { project: "shop" });
    expect(shop.pageIds).toEqual(["p2"]);
    // The held alert is open, and waits for its window: not in the tab's.
    expect(alertCounts(db, shop.pageIds)).toEqual({
      open: 2,
      acknowledged: 0,
      resolved: 2,
      waiting: 1,
    });
    expect(
      alertCounts(db, pickAlertPages(pages, { page: "p1" }).pageIds),
    ).toEqual({ open: 2, acknowledged: 1, resolved: 1, waiting: 1 });
    // The sidebar and the band read the team's own count, whatever is picked.
    expect(unacknowledgedCount(db, ["p1", "p2"])).toBe(2);
  });

  it("counts nothing with no page", () => {
    expect(alertCounts(db, [])).toEqual({
      open: 0,
      acknowledged: 0,
      resolved: 0,
      waiting: 0,
    });
  });

  it("puts the count on the Alerts tab alone", () => {
    const tabs = onCallTabs(3);
    expect(tabs[0]).toEqual({
      href: "/app/on-call",
      label: "Alerts",
      count: 3,
    });
    expect(tabs.slice(1).every((t) => t.count === undefined)).toBe(true);
    // None waiting still says so: 0, as the header does on its other pages.
    expect(onCallTabs(0)[0].count).toBe(0);
  });
});
