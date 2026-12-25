import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  appRelease,
  deploy,
  incident,
  issue,
  monitor,
  statusPage,
  user,
  type App,
  type IssueStatus,
} from "@/db/schema";
import { createApp } from "./apps";
import { FIND_MAX, findThings, type FoundGroup, type FoundKind } from "./find";
import { createProject } from "./projects";
import { testDb } from "./test-db";

const T = Date.UTC(2026, 10, 14, 12);
const HOUR = 3_600_000;

let db: ReturnType<typeof testDb>["db"];
/** Team u1's projects and apps. */
let shop: string;
let billing: string;
let web: App;
let worker: App;

function project(teamId: string, name: string): string {
  const made = createProject(db, teamId, { name }, T);
  if ("error" in made) throw new Error(made.error);
  return made.project.id;
}

function appIn(teamId: string, name: string, projectId: string): App {
  const made = createApp(db, teamId, { name, projectId }, T);
  if ("error" in made) throw new Error(made.error);
  return made.app;
}

let seq = 0;
function addIssue(
  a: App,
  num: number,
  title: string,
  lastSeen: number,
  status: IssueStatus = "unresolved",
): string {
  const id = `is-${++seq}`;
  db.insert(issue)
    .values({
      id,
      appId: a.id,
      num,
      title,
      status,
      firstSeen: lastSeen - HOUR,
      lastSeen,
      createdAt: lastSeen - HOUR,
    })
    .run();
  return id;
}

function addRelease(a: App, version: string, firstSeen: number | null): string {
  const id = `re-${++seq}`;
  db.insert(appRelease)
    .values({ id, appId: a.id, version, firstSeen, createdAt: T - 48 * HOUR })
    .run();
  return id;
}

function addIncident(
  pageId: string,
  title: string,
  startedAt: number,
  resolvedAt: number | null,
  kind: "incident" | "maintenance" = "incident",
): string {
  const id = `in-${++seq}`;
  db.insert(incident)
    .values({
      id,
      pageId,
      kind,
      title,
      status: resolvedAt === null ? "investigating" : "resolved",
      startedAt,
      resolvedAt,
    })
    .run();
  return id;
}

function addMarker(pageId: string, version: string, ts: number): string {
  const id = `de-${++seq}`;
  db.insert(deploy).values({ id, pageId, version, ts }).run();
  return id;
}

const find = (
  text: string,
  opts: { projectId?: string | null; scan?: number } = {},
  teamId = "u1",
): FoundGroup[] => findThings(db, teamId, text, opts);

const rows = (groups: FoundGroup[], kind: FoundKind) =>
  groups.find((g) => g.kind === kind)?.rows ?? [];

const labels = (groups: FoundGroup[], kind: FoundKind) =>
  rows(groups, kind).map((r) => r.label);

beforeEach(() => {
  seq = 0;
  db = testDb().db;
  // u1 has the page p1 "Example" with the monitor m1 "Main site".
  shop = project("u1", "Shop");
  billing = project("u1", "Billing");
  db.update(statusPage)
    .set({ projectId: shop })
    .where(eq(statusPage.id, "p1"))
    .run();
  db.insert(statusPage)
    .values({
      id: "p2",
      userId: "u1",
      name: "Billing status",
      slug: "billing",
      projectId: billing,
    })
    .run();
  web = appIn("u1", "Web", shop);
  worker = appIn("u1", "Billing worker", billing);
  // Another team, with things of the same names.
  db.insert(user)
    .values({ id: "u2", name: "Other", email: "other@example.com" })
    .run();
  const theirs = project("u2", "Shop");
  db.insert(statusPage)
    .values({
      id: "p9",
      userId: "u2",
      name: "Example",
      slug: "theirs",
      projectId: theirs,
    })
    .run();
  db.insert(monitor)
    .values({ id: "m9", pageId: "p9", name: "Main site", url: "https://t" })
    .run();
  const other = appIn("u2", "Web", theirs);
  addIssue(other, 1, "TypeError: checkout total is undefined", T);
  addRelease(other, "web@1.4.0", T);
  addIncident("p9", "Checkout is failing", T, null);
  addMarker("p9", "v1.8.2", T);
});

describe("finding: what is asked", () => {
  it("looks for nothing under two characters, or for an address", () => {
    addIssue(web, 1, "TypeError: boom", T);
    expect(find("T")).toEqual([]);
    expect(find(" T ")).toEqual([]);
    expect(find(`https://${"a".repeat(32)}@ingest.example.net/1`)).toEqual([]);
    expect(find("Ty")).toHaveLength(1);
  });

  it("gives the groups that have rows, in the order of the kinds", () => {
    addIssue(web, 1, "Checkout fails", T);
    addIncident("p1", "Checkout is failing", T, null);
    db.insert(monitor)
      .values({ id: "m2", pageId: "p1", name: "Checkout", url: "https://c" })
      .run();
    addRelease(web, "checkout@1.0.0", T);
    expect(find("checkout").map((g) => [g.kind, g.label])).toEqual([
      ["issue", "Issues"],
      ["monitor", "Monitors"],
      ["incident", "Incidents"],
      ["release", "Releases"],
    ]);
    expect(find("nothing has this")).toEqual([]);
  });

  it("takes % and _ in what is typed as text", () => {
    addIssue(web, 1, "Checkout fails", T);
    addIncident("p1", "Checkout is failing", T, null);
    addMarker("p1", "v1.8.2", T);
    for (const q of ["%%", "__", "Check_ut", "C%t", "v1_8"])
      expect(find(q), q).toEqual([]);
  });

  it("never gives another team's rows", () => {
    for (const q of [
      "web-1",
      "WEB",
      "checkout total",
      "Main site",
      "Checkout is failing",
      "web@1.4.0",
      "v1.8.2",
    ]) {
      const found = find(q).flatMap((g) => g.rows);
      // u1 has the monitor m1 of that name, and nothing else of these.
      expect(
        found.map((r) => r.id),
        q,
      ).toEqual(q === "Main site" ? ["m1"] : []);
    }
    // The other team finds its own, and its own alone.
    expect(
      rows(find("Main site", {}, "u2"), "monitor").map((r) => r.id),
    ).toEqual(["m9"]);
    expect(labels(find("web-1", {}, "u2"), "issue")).toEqual([
      "TypeError: checkout total is undefined",
    ]);
    // Another team's project orders nothing and finds nothing.
    expect(
      rows(find("Main site", { projectId: shop }, "u2"), "monitor").map(
        (r) => r.id,
      ),
    ).toEqual(["m9"]);
  });
});

describe("finding issues", () => {
  it("finds one by its short id, in any case, before the rest", () => {
    const one = addIssue(worker, 1, "Queue stalled", T - 9 * HOUR, "resolved");
    addIssue(worker, 10, "Timeout talking to the bank", T);
    addIssue(worker, 11, "Retry storm", T - HOUR);
    addIssue(worker, 2, "Out of memory", T);
    for (const q of [
      "BILLING-WORKER-1",
      "billing-worker-1",
      "Billing-Worker-1",
    ])
      expect(labels(find(q), "issue"), q).toEqual([
        "Queue stalled",
        "Timeout talking to the bank",
        "Retry storm",
      ]);
    const [first] = rows(find("billing-worker-1"), "issue");
    expect(first).toMatchObject({
      id: one,
      what: "BILLING-WORKER-1, resolved",
      href: `/app/issues/${one}`,
      project: "Billing",
      part: "Billing worker",
    });
    expect(first.mark).toMatchObject({ letters: "BI" });
    expect(rows(find("billing-worker-2"), "issue")[0].what).toBe(
      "BILLING-WORKER-2",
    );
    // A number no issue has, and digits that are no number of an id.
    expect(find("billing-worker-7")).toEqual([]);
    expect(find("billing-worker-01")).toEqual([]);
  });

  it("finds an app's issues by the start of their short ids", () => {
    addIssue(worker, 1, "Queue stalled", T - 2 * HOUR);
    addIssue(worker, 2, "Out of memory", T, "resolved");
    addIssue(worker, 3, "Retry storm", T - HOUR);
    addIssue(web, 1, "Blank page", T);
    for (const q of ["BILLING-WORKER", "billing-worker-", "bill"])
      expect(labels(find(q), "issue"), q).toEqual([
        // Unresolved ones first, the newest last seen first.
        "Retry storm",
        "Queue stalled",
        "Out of memory",
      ]);
  });

  it("finds by the words of the title, every one of them", () => {
    addIssue(web, 1, "TypeError: checkout total is undefined", T - HOUR);
    addIssue(web, 2, "TypeError: cart is undefined", T);
    addIssue(worker, 1, "Checkout webhook timed out", T - 2 * HOUR, "archived");
    expect(labels(find("undefined"), "issue")).toEqual([
      "TypeError: cart is undefined",
      "TypeError: checkout total is undefined",
    ]);
    expect(labels(find("undefined  checkout"), "issue")).toEqual([
      "TypeError: checkout total is undefined",
    ]);
    expect(labels(find("CHECKOUT"), "issue")).toEqual([
      "TypeError: checkout total is undefined",
      "Checkout webhook timed out",
    ]);
  });

  it("gives five at most, unresolved ones before the rest", () => {
    for (let i = 1; i <= 4; i++)
      addIssue(web, i, `Boom ${i}`, T - i * HOUR, "resolved");
    for (let i = 5; i <= 8; i++) addIssue(web, i, `Boom ${i}`, T - i * HOUR);
    expect(labels(find("boom"), "issue")).toEqual([
      "Boom 5",
      "Boom 6",
      "Boom 7",
      "Boom 8",
      "Boom 1",
    ]);
    expect(FIND_MAX).toBe(5);
  });

  it("puts the project's own first inside a project", () => {
    addIssue(web, 1, "Boom in the shop", T - 5 * HOUR, "resolved");
    addIssue(worker, 1, "Boom in billing", T);
    expect(labels(find("boom"), "issue")).toEqual([
      "Boom in billing",
      "Boom in the shop",
    ]);
    expect(labels(find("boom", { projectId: shop }), "issue")).toEqual([
      "Boom in the shop",
      "Boom in billing",
    ]);
    // A project that is not the team's orders nothing.
    expect(labels(find("boom", { projectId: "nope" }), "issue")).toEqual([
      "Boom in billing",
      "Boom in the shop",
    ]);
  });

  it("reads titles only among each app's newest", () => {
    addIssue(web, 1, "Needle in the hay", T - 3 * HOUR);
    addIssue(web, 2, "Hay", T - 2 * HOUR);
    addIssue(web, 3, "More hay", T - HOUR);
    expect(labels(find("needle"), "issue")).toEqual(["Needle in the hay"]);
    expect(find("needle", { scan: 2 })).toEqual([]);
    // Its short id still finds it: that is no scan.
    expect(labels(find("web-1", { scan: 2 }), "issue")).toEqual([
      "Needle in the hay",
    ]);
  });
});

describe("finding monitors and incidents", () => {
  it("finds a monitor by its name and opens its place on the Monitors tab", () => {
    db.insert(monitor)
      .values([
        { id: "m2", pageId: "p2", name: "Site API", url: "https://a" },
        {
          id: "m3",
          pageId: "p2",
          name: "Site CDN",
          url: "",
          type: "component",
        },
      ])
      .run();
    const found = rows(find("site"), "monitor");
    expect(found.map((r) => [r.label, r.what])).toEqual([
      ["Main site", "Monitor"],
      ["Site API", "Monitor"],
      ["Site CDN", "Component"],
    ]);
    expect(found[0]).toMatchObject({
      href: "/app/p1/monitors#monitor-m1",
      project: "Shop",
      part: "Example",
    });
    expect(labels(find("site", { projectId: billing }), "monitor")).toEqual([
      "Site API",
      "Site CDN",
      "Main site",
    ]);
  });

  it("names the page alone for one without a project", () => {
    db.update(statusPage)
      .set({ projectId: null })
      .where(eq(statusPage.id, "p1"))
      .run();
    expect(rows(find("main site"), "monitor")[0]).toMatchObject({
      mark: null,
      project: null,
      part: "Example",
    });
  });

  it("finds incidents by title, open ones first, then the newest", () => {
    addIncident(
      "p1",
      "Checkout slow last week",
      T - 200 * HOUR,
      T - 190 * HOUR,
    );
    const open = addIncident("p2", "Checkout is failing", T - 30 * HOUR, null);
    addIncident("p1", "Checkout errors", T - 10 * HOUR, T - 9 * HOUR);
    addIncident(
      "p1",
      "Checkout database move",
      T - 20 * HOUR,
      T - 19 * HOUR,
      "maintenance",
    );
    const found = rows(find("checkout"), "incident");
    expect(found.map((r) => [r.label, r.what])).toEqual([
      ["Checkout is failing", "Open incident"],
      ["Checkout errors", "Resolved incident"],
      ["Checkout database move", "Maintenance"],
      ["Checkout slow last week", "Resolved incident"],
    ]);
    expect(found[0]).toMatchObject({
      href: `/app/p2/incidents/${open}`,
      project: "Billing",
      part: "Billing status",
    });
    // Inside the shop, its own first, the open one of billing after them.
    expect(labels(find("checkout", { projectId: shop }), "incident")).toEqual([
      "Checkout errors",
      "Checkout database move",
      "Checkout slow last week",
      "Checkout is failing",
    ]);
  });
});

describe("finding releases and deploy markers", () => {
  it("finds a release by its version, whole or in part", () => {
    const worker14 = addRelease(worker, "worker@1.4.0", T - 3 * HOUR);
    addRelease(worker, "worker@1.4.1", T - HOUR);
    addRelease(web, "1.4.0", null);
    expect(labels(find("worker@1.4.0"), "release")).toEqual(["worker@1.4.0"]);
    // The version typed whole first, then the newest.
    expect(labels(find("1.4.0"), "release")).toEqual(["1.4.0", "worker@1.4.0"]);
    expect(labels(find("v1.4.0"), "release")).toEqual([
      "1.4.0",
      "worker@1.4.0",
    ]);
    expect(labels(find("1.4"), "release")).toEqual([
      "worker@1.4.1",
      "worker@1.4.0",
      "1.4.0",
    ]);
    expect(rows(find("worker@1.4.0"), "release")[0]).toMatchObject({
      what: "Release",
      href: `/app/releases/${worker14}`,
      project: "Billing",
      part: "Billing worker",
    });
    expect(labels(find("1.4", { projectId: shop }), "release")).toEqual([
      "1.4.0",
      "worker@1.4.1",
      "worker@1.4.0",
    ]);
  });

  it("finds a deploy marker by its label, once for a label marked again", () => {
    addMarker("p1", "v1.8.2", T - 5 * HOUR);
    addMarker("p1", "v1.8.2", T - HOUR);
    addMarker("p2", "v1.8.3", T);
    const found = rows(find("v1.8"), "release");
    expect(found.map((r) => [r.label, r.what, r.href, r.part])).toEqual([
      ["v1.8.3", "Deploy marker", "/app/p2", "Billing status"],
      ["v1.8.2", "Deploy marker", "/app/p1", "Example"],
    ]);
    expect(labels(find("v1.8.2"), "release")).toEqual(["v1.8.2"]);
  });

  it("leaves a marker to the release it names in its project", () => {
    addRelease(web, "web@2.0.0", T - HOUR);
    addMarker("p1", "v2.0.0", T);
    // Billing's page marked the same label: no release of billing says it.
    addMarker("p2", "v2.0.0", T - 2 * HOUR);
    expect(
      rows(find("2.0.0"), "release").map((r) => [r.label, r.what, r.project]),
    ).toEqual([
      ["web@2.0.0", "Release", "Shop"],
      ["v2.0.0", "Deploy marker", "Billing"],
    ]);
    // The marker's own label typed whole: still the release's row.
    expect(
      rows(find("v2.0.0"), "release").map((r) => [r.label, r.project]),
    ).toEqual([
      ["v2.0.0", "Billing"],
      ["web@2.0.0", "Shop"],
    ]);
  });

  it("reads versions only among each app's newest, a version typed whole aside", () => {
    addRelease(web, "web@1.0.0", T - 3 * HOUR);
    addRelease(web, "web@1.0.1", T - 2 * HOUR);
    addRelease(web, "web@1.0.2", T - HOUR);
    expect(labels(find("1.0.0", { scan: 2 }), "release")).toEqual([]);
    expect(labels(find("web@1.0.0", { scan: 2 }), "release")).toEqual([
      "web@1.0.0",
    ]);
  });
});
