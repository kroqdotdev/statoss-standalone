import { describe, expect, it } from "vitest";
import { isShown, viewHref, viewsIn, type ViewShape } from "./view-links";

const addr = (href: string) => {
  const u = new URL(href, "https://statoss.test");
  return { path: u.pathname, params: Object.fromEntries(u.searchParams) };
};

describe("saved views as addresses", () => {
  it("opens a Logs view with its search, apps, environment and range", () => {
    expect(
      addr(
        viewHref({
          area: "logs",
          query: "service:checkout level:>=error",
          filters: {
            apps: ["a1", "a2"],
            environment: "production",
            range: "7d",
          },
        }),
      ),
    ).toEqual({
      path: "/app/logs",
      params: {
        q: "service:checkout level:>=error",
        apps: "a1,a2",
        env: "production",
        range: "7d",
      },
    });
  });

  it("writes every app and environment, so the filter bar's cookie does not put them back", () => {
    expect(
      addr(viewHref({ area: "logs", query: "", filters: {} })).params,
    ).toEqual({ apps: "all", env: "" });
    expect(
      addr(
        viewHref({
          area: "logs",
          query: "",
          filters: { apps: "my", environment: null },
        }),
      ).params,
    ).toEqual({ apps: "my", env: "" });
  });

  it("carries Issues' tab and sort, and Explore's level, category and field", () => {
    expect(
      addr(
        viewHref({
          area: "issues",
          query: "is:unread",
          filters: { apps: "all", range: "14d", tab: "review", sort: "events" },
        }),
      ).params,
    ).toEqual({
      q: "is:unread",
      apps: "all",
      env: "",
      range: "14d",
      tab: "review",
      sort: "events",
    });
    const explore = addr(
      viewHref({
        area: "explore",
        query: "timeout",
        filters: {
          level: "error",
          category: "billing",
          field: "browser",
          value: "Firefox",
          // Not Explore's: left out.
          tab: "review",
        },
      }),
    );
    expect(explore.path).toBe("/app/explore");
    expect(explore.params).toEqual({
      q: "timeout",
      apps: "all",
      env: "",
      level: "error",
      category: "billing",
      field: "browser",
      value: "Firefox",
    });
  });

  it("opens a view saved in a project at the project's address", () => {
    const issues = addr(
      viewHref({
        area: "issues",
        query: "is:unread",
        filters: { project: "p1", apps: ["a1"], tab: "review" },
      }),
    );
    expect(issues.path).toBe("/app/projects/p1/issues");
    // The project is in the path, not in the search.
    expect(issues.params).toEqual({
      q: "is:unread",
      apps: "a1",
      env: "",
      tab: "review",
    });
    expect(
      addr(viewHref({ area: "logs", query: "", filters: { project: "p1" } })),
    ).toEqual({
      path: "/app/projects/p1/logs",
      params: { apps: "all", env: "" },
    });
    expect(
      addr(viewHref({ area: "explore", query: "", filters: { project: "p2" } }))
        .path,
    ).toBe("/app/projects/p2/explore");
  });

  it("lists a project's views inside it, the others with every project", () => {
    const views = [
      { name: "old", filters: {} },
      { name: "all", filters: { apps: ["a1"] } },
      { name: "one", filters: { project: "p1" } },
      { name: "two", filters: { project: "p2" } },
      { name: "gone", filters: { project: "p9" } },
    ];
    const known = (id: string) => id === "p1" || id === "p2";
    const names = (projectId: string | null) =>
      viewsIn(views, projectId, known).map((v) => v.name);
    expect(names("p1")).toEqual(["one"]);
    expect(names("p2")).toEqual(["two"]);
    expect(names(null)).toEqual(["old", "all", "gone"]);
    // A team's only project also lists the ones saved in none: no screen
    // of every project would ever show them.
    const sole = viewsIn(views, "p1", known, true);
    expect(sole.map((v) => v.name)).toEqual(["old", "all", "one", "gone"]);
    // As the project's own, so each opens there and shows as current.
    expect(sole.map((v) => v.filters.project)).toEqual([
      "p1",
      "p1",
      "p1",
      "p1",
    ]);
    expect(sole[1].filters).toEqual({ apps: ["a1"], project: "p1" });
  });

  it("does not take a project's view for the same search with every project", () => {
    const v: ViewShape = {
      area: "issues",
      query: "",
      filters: { project: "p1", tab: "review" },
    };
    expect(isShown(v, v)).toBe(true);
    expect(
      isShown(v, { area: "issues", query: "", filters: { tab: "review" } }),
    ).toBe(false);
    expect(
      isShown(v, {
        area: "issues",
        query: "",
        filters: { project: "p2", tab: "review" },
      }),
    ).toBe(false);
  });

  it("knows the view a page shows: the same search and filters, apps in any order", () => {
    const v: ViewShape = {
      area: "logs",
      query: "timeout",
      filters: { apps: ["a1", "a2"], environment: null, range: "24h" },
    };
    expect(
      isShown(v, {
        area: "logs",
        query: " timeout ",
        filters: { apps: ["a2", "a1"], environment: null, range: "24h" },
      }),
    ).toBe(true);
    for (const now of [
      { ...v, query: "timeouts" },
      { ...v, filters: { ...v.filters, range: "1h" } },
      { ...v, filters: { ...v.filters, environment: "staging" } },
      { ...v, filters: { ...v.filters, apps: "all" as const } },
      { ...v, area: "explore" as const },
    ])
      expect(isShown(v, now), JSON.stringify(now)).toBe(false);
    expect(
      isShown(
        { area: "issues", query: "", filters: { tab: "review" } },
        { area: "issues", query: "", filters: { tab: "unresolved" } },
      ),
    ).toBe(false);
  });
});
