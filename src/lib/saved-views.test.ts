import { beforeEach, describe, expect, it } from "vitest";
import { savedView, user, type App } from "@/db/schema";
import { createApp } from "./apps";
import {
  VIEWS_MAX,
  createView,
  getView,
  listViews,
  readViewFilters,
  removeView,
  updateView,
  viewAddress,
  viewResource,
} from "./saved-views";
import { moveApp, teamProject } from "./projects";
import { viewsIn } from "./view-links";
import { testDb } from "./test-db";

const T = Date.UTC(2026, 9, 8, 12);

let handle: ReturnType<typeof testDb>;
let db: ReturnType<typeof testDb>["db"];
let web: App;
let shop: App;
let theirs: App;

function made(result: ReturnType<typeof createView>) {
  if ("error" in result) throw new Error(result.error);
  return result.view;
}

function problem(result: unknown): string {
  return (result as { error?: string }).error ?? "";
}

beforeEach(() => {
  handle = testDb();
  db = handle.db;
  db.insert(user)
    .values({ id: "u2", name: "Other", email: "other@example.com" })
    .run();
  const app = (team: string, name: string) => {
    const r = createApp(db, team, { name }, T);
    if ("error" in r) throw new Error(r.error);
    return r.app;
  };
  web = app("u1", "Web");
  shop = app("u1", "Shop");
  theirs = app("u2", "Theirs");
});

describe("saved views", () => {
  it("makes, lists, reads, changes and removes a team's views", () => {
    const v = made(
      createView(
        db,
        "u1",
        "u1",
        {
          area: "logs",
          name: "  Checkout errors ",
          query: "service:checkout level:>=error ",
          filters: {
            apps: ["shop", web.id],
            environment: "production",
            range: "7d",
          },
        },
        T,
      ),
    );
    expect(v).toEqual({
      id: expect.any(String),
      area: "logs",
      name: "Checkout errors",
      query: "service:checkout level:>=error",
      filters: {
        apps: [shop.id, web.id],
        environment: "production",
        range: "7d",
      },
      createdBy: "u1",
      createdAt: T,
      updatedAt: T,
    });
    made(createView(db, "u1", "u1", { area: "logs", name: "alpha" }, T));
    made(createView(db, "u1", null, { area: "issues", name: "Mine" }, T));
    expect(listViews(db, "u1", "logs").map((x) => x.name)).toEqual([
      "alpha",
      "Checkout errors",
    ]);
    expect(listViews(db, "u1", "issues").map((x) => x.name)).toEqual(["Mine"]);
    expect(getView(db, "u1", v.id)).toEqual(v);

    const changed = updateView(
      db,
      "u1",
      v.id,
      { name: "Checkout", filters: { range: "1h" } },
      T + 1,
    );
    expect(changed).toEqual({
      view: {
        ...v,
        name: "Checkout",
        filters: { range: "1h" },
        updatedAt: T + 1,
      },
    });
    expect(updateView(db, "u1", v.id, { query: "" }, T + 2)).toMatchObject({
      view: { query: "", name: "Checkout" },
    });
    expect(viewResource(getView(db, "u1", v.id)!)).toMatchObject({
      id: v.id,
      area: "logs",
      createdAt: new Date(T).toISOString(),
      updatedAt: new Date(T + 2).toISOString(),
      url: expect.stringMatching(new RegExp(`/app/logs\\?view=${v.id}$`)),
    });
    expect(removeView(db, "u1", v.id)).toBe(true);
    expect(removeView(db, "u1", v.id)).toBe(false);
    expect(getView(db, "u1", v.id)).toBeUndefined();
  });

  it("never reaches another team's view by its id", () => {
    const v = made(createView(db, "u1", "u1", { area: "logs", name: "A" }, T));
    expect(getView(db, "u2", v.id)).toBeUndefined();
    expect(updateView(db, "u2", v.id, { name: "B" }, T)).toBeNull();
    expect(removeView(db, "u2", v.id)).toBe(false);
    expect(listViews(db, "u2", "logs")).toEqual([]);
    expect(getView(db, "u1", "")).toBeUndefined();
    expect(getView(db, "u1", v.id)?.name).toBe("A");
  });

  it("holds names, searches and areas to what they may be", () => {
    const make = (input: Record<string, unknown>) =>
      problem(
        createView(
          db,
          "u1",
          "u1",
          { area: "logs", name: "A", ...input } as never,
          T,
        ),
      );
    expect(make({ area: "dashboards" })).toBe(
      "area is one of logs, issues, explore.",
    );
    expect(make({ name: " " })).toBe("Give the view a name.");
    expect(make({ name: 5 })).toBe("Give the view a name.");
    expect(make({ name: "x".repeat(81) })).toBe(
      "Keep the name to 80 characters.",
    );
    expect(make({ name: "x".repeat(80) })).toBe("");
    expect(make({ query: "x".repeat(2_001) })).toBe(
      "A search here is at most 2000 characters.",
    );
    expect(make({ query: "level:>=loud" })).toBe(
      "level:>= takes trace, debug, info, warn, error or fatal.",
    );
    expect(make({ query: 7 })).toBe("query is text.");
    expect(make({ area: "explore", query: "x".repeat(201) })).toBe(
      "A search here is at most 200 characters.",
    );
    expect(make({ area: "issues", query: "x".repeat(500) })).toBe("");
    // Every area's search must read in the shared language.
    expect(make({ area: "issues", query: "priority:urgent" })).toBe(
      "priority: takes high, medium or low.",
    );
    expect(make({ area: "explore", query: "/(/" })).toBe(
      "/(/ is not a regular expression.",
    );
    expect(
      make({
        area: "issues",
        query: "is:unresolved !assigned:me browser:[Chrome, Firefox] age:-24h",
      }),
    ).toBe("");
    expect(
      make({ area: "explore", query: '-healthz "a b" route:/api* OR has:x' }),
    ).toBe("");
    const v = made(createView(db, "u1", "u1", { area: "logs", name: "B" }, T));
    expect(problem(updateView(db, "u1", v.id, { name: "" }, T))).toBe(
      "Give the view a name.",
    );
    expect(problem(updateView(db, "u1", v.id, { query: "/(/" }, T))).toBe(
      "/(/ is not a regular expression.",
    );
    expect(getView(db, "u1", v.id)?.name).toBe("B");
  });

  it("checks each area's filters, and keeps apps as the team's ids", () => {
    const read = (area: "logs" | "issues" | "explore", raw: unknown) =>
      readViewFilters(db, "u1", area, raw);
    expect(read("logs", undefined)).toEqual({ filters: {} });
    expect(read("logs", '{"apps":"web,shop","range":"30d"}')).toEqual({
      filters: { apps: [web.id, shop.id], range: "30d" },
    });
    expect(read("logs", { apps: "my", environment: " " })).toEqual({
      filters: { apps: "my", environment: null },
    });
    expect(read("logs", { apps: [] })).toEqual({ filters: { apps: "all" } });
    expect(
      read("issues", { range: "90d", tab: "resolved", sort: "users" }),
    ).toEqual({
      filters: { range: "90d", tab: "resolved", sort: "users" },
    });
    expect(
      read("explore", {
        apps: "all",
        level: "error",
        category: "billing",
        field: "http.route",
        value: "/api",
      }),
    ).toEqual({
      filters: {
        apps: "all",
        level: "error",
        category: "billing",
        field: "http.route",
        value: "/api",
      },
    });
    const refused: Array<[string, unknown, string]> = [
      ["logs", "[1]", "filters is a JSON object."],
      ["logs", "{", "filters is a JSON object."],
      ["logs", 5, "filters is a JSON object."],
      [
        "logs",
        { tab: "resolved" },
        "filters in logs takes apps, environment, range, project; not tab.",
      ],
      [
        "issues",
        { level: "error" },
        "filters in issues takes apps, environment, range, tab, sort, project; not level.",
      ],
      [
        "logs",
        { range: "90d" },
        "filters.range is one of 15m, 1h, 24h, 7d, 14d, 30d.",
      ],
      [
        "issues",
        { range: "15m" },
        "filters.range is one of 1h, 24h, 7d, 14d, 30d, 90d.",
      ],
      [
        "issues",
        { tab: "open" },
        "filters.tab is one of unresolved, review, regressed, archived, resolved.",
      ],
      [
        "issues",
        { sort: "name" },
        "filters.sort is one of last, first, events, users.",
      ],
      ["logs", { apps: [theirs.id] }, `No app ${theirs.id} in this team.`],
      [
        "logs",
        { apps: [1] },
        'filters.apps is "all", "my" or a list of app ids or slugs.',
      ],
      [
        "logs",
        { environment: "e".repeat(65) },
        "filters.environment is at most 64 characters.",
      ],
      ["logs", { environment: 3 }, "filters.environment is text."],
      [
        "explore",
        { value: "v".repeat(201) },
        "filters.value is at most 200 characters.",
      ],
    ];
    for (const [area, raw, message] of refused)
      expect(problem(read(area as "logs", raw)), JSON.stringify(raw)).toBe(
        message,
      );
    const many = Array.from({ length: 51 }, (_, i) => `a${i}`);
    expect(problem(read("logs", { apps: many }))).toBe(
      "filters.apps names at most 50 apps.",
    );
  });

  it("keeps the project a view was saved in, when it is the team's and holds its apps", () => {
    const read = (raw: unknown) => readViewFilters(db, "u1", "issues", raw);
    // Each app made on its own is in a project of its name.
    expect(web.projectId).toBeTruthy();
    expect(shop.projectId).not.toBe(web.projectId);
    expect(read({ project: web.projectId, apps: [web.id] })).toEqual({
      filters: { project: web.projectId, apps: [web.id] },
    });
    expect(
      read({ project: web.projectId, apps: "all", tab: "review" }),
    ).toEqual({
      filters: { project: web.projectId, apps: "all", tab: "review" },
    });
    // None named: a view of every project, as before projects.
    expect(read({ project: null, apps: [web.id, shop.id] })).toEqual({
      filters: { apps: [web.id, shop.id] },
    });
    expect(read({ project: "" })).toEqual({ filters: {} });
    for (const project of [theirs.projectId, "nope", 5, ["x"]])
      expect(problem(read({ project })), JSON.stringify(project)).toBe(
        "No such project in this team.",
      );
    expect(problem(read({ project: web.projectId, apps: [shop.id] }))).toBe(
      "No app Shop in that project.",
    );
  });

  it("opens a view inside its project, and lists it only there", () => {
    const inWeb = made(
      createView(
        db,
        "u1",
        "u1",
        {
          area: "issues",
          name: "Web review",
          query: "is:unread",
          filters: { project: web.projectId, apps: [web.id], tab: "review" },
        },
        T,
      ),
    );
    const everywhere = made(
      createView(
        db,
        "u1",
        "u1",
        { area: "issues", name: "All review", filters: { tab: "review" } },
        T,
      ),
    );
    expect(viewAddress(db, "u1", "issues", inWeb.id)).toBe(
      `/app/projects/${web.projectId}/issues?q=is%3Aunread&apps=${web.id}&env=&tab=review`,
    );
    expect(viewAddress(db, "u1", "issues", everywhere.id)).toBe(
      "/app/issues?apps=all&env=&tab=review",
    );
    // Another area's address, another team and no view open nothing.
    expect(viewAddress(db, "u1", "logs", inWeb.id)).toBeNull();
    expect(viewAddress(db, "u2", "issues", inWeb.id)).toBeNull();
    expect(viewAddress(db, "u1", "issues", "nope")).toBeNull();

    const views = listViews(db, "u1", "issues");
    const known = (id: string) => [web.projectId, shop.projectId].includes(id);
    const names = (projectId: string | null) =>
      viewsIn(views, projectId, known).map((v) => v.name);
    expect(names(web.projectId)).toEqual(["Web review"]);
    expect(names(shop.projectId)).toEqual([]);
    expect(names(null)).toEqual(["All review"]);

    // Its project gone (its one app moved out, which takes the emptied
    // project along): it opens, and is listed, with every project.
    expect(moveApp(db, "u1", web.id, shop.projectId!)).toEqual({ ok: true });
    expect(teamProject(db, "u1", web.projectId!)).toBeUndefined();
    expect(viewAddress(db, "u1", "issues", inWeb.id)).toBe(
      `/app/issues?q=is%3Aunread&apps=${web.id}&env=&tab=review`,
    );
    expect(
      viewsIn(views, null, (id) => id === shop.projectId).map((v) => v.name),
    ).toEqual(["All review", "Web review"]);
  });

  it("keeps at most 100 views a team in each area", () => {
    db.insert(savedView)
      .values(
        Array.from({ length: VIEWS_MAX }, (_, i) => ({
          id: `v${i}`,
          teamId: "u1",
          area: "logs" as const,
          name: `View ${i}`,
          createdAt: T,
          updatedAt: T,
        })),
      )
      .run();
    expect(
      problem(
        createView(db, "u1", "u1", { area: "logs", name: "One more" }, T),
      ),
    ).toBe("A team keeps at most 100 views in logs.");
    made(createView(db, "u1", "u1", { area: "explore", name: "Fine" }, T));
    made(createView(db, "u2", "u2", { area: "logs", name: "Theirs" }, T));
  });
});
