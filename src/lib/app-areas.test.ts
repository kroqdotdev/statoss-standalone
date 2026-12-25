import { describe, expect, it } from "vitest";
import {
  ALL_PROJECTS,
  areaOf,
  listOrder,
  resolveScope,
  sectionsOf,
  type AreaProject,
} from "./app-areas";

describe("areaOf", () => {
  it("names the team's own areas by the first segment", () => {
    expect(areaOf("/app")).toBe("now");
    expect(areaOf("/app/new")).toBe("new");
    expect(areaOf("/app/on-call/schedules/s1")).toBe("oncall");
    expect(areaOf("/app/dashboards/new")).toBe("dashboards");
    expect(areaOf("/app/account/keys")).toBe("settings");
    expect(areaOf("/app/server")).toBe("server");
    expect(areaOf("/app/probers")).toBe("probers");
    // An alert's and a source's address is a status page's; the area is On-call.
    expect(areaOf("/app/p1/alerts/al1")).toBe("oncall");
    expect(areaOf("/app/p1/alerts/sources/s1")).toBe("oncall");
    expect(areaOf("/app/account/alerts")).toBe("settings");
    expect(areaOf("/app/apps/a1/alerts")).toBeNull();
  });

  it("names none inside a scope's sections", () => {
    for (const path of [
      "/app/projects",
      "/app/projects/pr1/issues",
      "/app/issues/x",
      "/app/releases/r1",
      "/app/logs",
      "/app/explore",
      "/app/apps/a1/schema",
      "/app/p1",
      "/app/p1/incidents/i1",
      "/app/pages",
    ])
      expect(areaOf(path), path).toBeNull();
  });
});

describe("resolveScope", () => {
  // By name: Andel, Shop, Web.
  const projects: AreaProject[] = [
    { id: "andel", pages: [], apps: ["a-andel"] },
    { id: "shop", pages: ["p-shop", "p-shop2"], apps: ["a-shop"] },
    { id: "web", pages: ["p-web"], apps: [] },
  ];
  const at = (
    pathname: string,
    over: { marker?: string | null; last?: string | null } = {},
  ) =>
    resolveScope({
      pathname,
      projects,
      marker: over.marker ?? null,
      last: over.last ?? null,
    });

  it("a. shows the project the address names, and its section", () => {
    const base = "/app/projects/shop";
    expect(at(base)).toEqual({
      scope: "shop",
      section: "overview",
      settled: true,
    });
    for (const [path, section] of [
      ["issues", "issues"],
      ["explore", "issues"],
      ["releases", "issues"],
      ["alerts", "issues"],
      ["alerts/new", "issues"],
      ["logs", "logs"],
      ["monitors", "monitors"],
      ["incidents", "incidents"],
      ["status-page", "page"],
      ["settings", "settings"],
    ] as const)
      expect(at(`${base}/${path}`), path).toEqual({
        scope: "shop",
        section,
        settled: true,
      });
    // An address under it that no section has: the project, none current.
    expect(at(`${base}/something`)).toEqual({
      scope: "shop",
      section: null,
      settled: true,
    });
  });

  it("a. beats the page's marker and the last scope", () => {
    expect(
      at("/app/projects/shop/issues", { marker: "web", last: "andel" }).scope,
    ).toBe("shop");
  });

  it("a. keeps the last scope for a project that is not the team's", () => {
    expect(at("/app/projects/other/issues", { last: "web" })).toEqual({
      scope: "web",
      section: null,
      settled: false,
    });
  });

  it("b. shows a status page's project: Monitors, Incidents, or Status page for the rest", () => {
    const page = (path: string) => at(`/app/p-shop${path}`, { last: "web" });
    expect(page("")).toEqual({ scope: "shop", section: "page", settled: true });
    expect(page("/monitors").section).toBe("monitors");
    expect(page("/monitors/m1/edit").section).toBe("monitors");
    expect(page("/incidents").section).toBe("incidents");
    expect(page("/incidents/i1").section).toBe("incidents");
    for (const tab of ["/subscribers", "/settings/access"])
      expect(page(tab), tab).toEqual({
        scope: "shop",
        section: "page",
        settled: true,
      });
    // An alert is On-call's: its project shows, with no section current.
    expect(page("/alerts/al1")).toEqual({
      scope: "shop",
      section: null,
      settled: true,
    });
    expect(at("/app/p-shop2/monitors").scope).toBe("shop");
    expect(at("/app/p-web").scope).toBe("web");
  });

  it("b. shows an app's project, under its Overview, which lists the apps", () => {
    for (const path of ["", "/setup", "/settings", "/alerts/new"])
      expect(at(`/app/apps/a-shop${path}`, { last: "web" }), path).toEqual({
        scope: "shop",
        section: "overview",
        settled: true,
      });
    expect(at("/app/apps/a-andel").scope).toBe("andel");
  });

  it("b. keeps the last scope for a page or an app in no project", () => {
    expect(at("/app/p-gone/monitors", { last: "shop" })).toEqual({
      scope: "shop",
      section: null,
      settled: false,
    });
    expect(at("/app/apps/a-gone", { last: ALL_PROJECTS })).toEqual({
      scope: ALL_PROJECTS,
      section: null,
      settled: false,
    });
  });

  it("c. shows the project an issue's or a release's page says it is in", () => {
    expect(at("/app/issues/is1", { marker: "web", last: "shop" })).toEqual({
      scope: "web",
      section: "issues",
      settled: true,
    });
    expect(at("/app/releases/r1", { marker: "web" }).section).toBe("issues");
    expect(at("/app/logs/line", { marker: "web" }).section).toBe("logs");
    // A new app or a new page for a named project keeps that project.
    expect(at("/app/apps/new", { marker: "web", last: "shop" })).toEqual({
      scope: "web",
      section: "overview",
      settled: true,
    });
    expect(at("/app/new", { marker: "web", last: "shop" })).toEqual({
      scope: "web",
      section: null,
      settled: true,
    });
  });

  it("c. takes no marker that names another team's project", () => {
    expect(at("/app/issues/is1", { marker: "other", last: "shop" })).toEqual({
      scope: "shop",
      section: null,
      settled: false,
    });
  });

  it("d. shows all projects on the lists across them", () => {
    for (const [path, section] of [
      ["/app/projects", "overview"],
      ["/app/issues", "issues"],
      ["/app/explore", "issues"],
      ["/app/releases", "issues"],
      ["/app/logs", "logs"],
      ["/app/apps", "overview"],
      ["/app/apps/new", "overview"],
    ] as const)
      expect(at(path, { last: "shop" }), path).toEqual({
        scope: ALL_PROJECTS,
        section,
        settled: true,
      });
  });

  it("e. keeps the last scope on team screens, with no section current", () => {
    for (const path of [
      "/app",
      "/app/on-call",
      "/app/on-call/schedules/s1",
      "/app/dashboards",
      "/app/dashboards/d1",
      "/app/account",
      "/app/server",
      "/app/probers",
      "/app/new",
      "/app/pages",
      // An issue's or a release's page before it has said its project.
      "/app/issues/is1",
      "/app/releases/r1",
    ]) {
      expect(at(path, { last: "web" }), path).toEqual({
        scope: "web",
        section: null,
        settled: false,
      });
      expect(at(path, { last: ALL_PROJECTS }).scope, path).toBe(ALL_PROJECTS);
    }
  });

  it("e. starts on the first project by name with nothing remembered, or a project that is gone", () => {
    expect(at("/app")).toEqual({
      scope: "andel",
      section: null,
      settled: false,
    });
    expect(at("/app", { last: "removed" }).scope).toBe("andel");
    expect(at("/app", { last: "" }).scope).toBe("andel");
  });

  it("e. with nothing remembered starts on a project in trouble, the worst first", () => {
    const start = (states: string[]) =>
      resolveScope({
        pathname: "/app",
        projects: projects.map((p, i) => ({ ...p, state: states[i] })),
        marker: null,
        last: null,
      }).scope;
    expect(start(["up", "up", "slow"])).toBe("web");
    expect(start(["none", "slow", "down"])).toBe("web");
    expect(start(["up", "maintenance", "up"])).toBe("shop");
    expect(start(["up", "up", "up"])).toBe("andel");
    // What was shown last wins over trouble: the sidebar stays put.
    expect(
      resolveScope({
        pathname: "/app",
        projects: projects.map((p) => ({ ...p, state: "down" })),
        marker: null,
        last: "shop",
      }).scope,
    ).toBe("shop");
  });

  it("shows no scope for a team with no project", () => {
    for (const path of ["/app", "/app/projects", "/app/issues", "/app/new"])
      expect(
        resolveScope({
          pathname: path,
          projects: [],
          marker: "web",
          last: ALL_PROJECTS,
        }),
        path,
      ).toEqual({ scope: null, section: null, settled: false });
  });

  describe("a team with one project", () => {
    const one: AreaProject[] = [
      { id: "shop", pages: ["p-shop"], apps: ["a-shop"] },
    ];
    const only = (pathname: string, last: string | null = null) =>
      resolveScope({ pathname, projects: one, marker: null, last });

    it("always shows that project, whatever was remembered", () => {
      for (const path of ["/app", "/app/on-call", "/app/issues/is1"])
        for (const last of [null, ALL_PROJECTS, "removed"])
          expect(only(path, last), path).toEqual({
            scope: "shop",
            section: null,
            settled: false,
          });
    });

    it("counts the lists of all projects as the project's own sections", () => {
      for (const [path, section] of [
        ["/app/projects", "overview"],
        ["/app/issues", "issues"],
        ["/app/explore", "issues"],
        ["/app/releases", "issues"],
        ["/app/logs", "logs"],
        ["/app/apps", "overview"],
        ["/app/apps/new", "overview"],
      ] as const)
        expect(only(path), path).toEqual({
          scope: "shop",
          section,
          settled: true,
        });
    });

    it("marks its own addresses as any team's", () => {
      expect(only("/app/projects/shop/logs").section).toBe("logs");
      expect(only("/app/p-shop/incidents/i1").section).toBe("incidents");
      expect(only("/app/apps/a-shop/setup").section).toBe("overview");
    });
  });
});

describe("sectionsOf", () => {
  const labels = (scope: string) =>
    sectionsOf(scope).map((s) => [s.label, s.href]);

  it("lists a project's seven sections under its own address", () => {
    expect(labels("pr1")).toEqual([
      ["Overview", "/app/projects/pr1"],
      ["Issues", "/app/projects/pr1/issues"],
      ["Logs", "/app/projects/pr1/logs"],
      ["Monitors", "/app/projects/pr1/monitors"],
      ["Incidents", "/app/projects/pr1/incidents"],
      ["Status page", "/app/projects/pr1/status-page"],
      ["Project settings", "/app/projects/pr1/settings"],
    ]);
  });

  it("lists three for all projects, at the lists across them", () => {
    expect(labels(ALL_PROJECTS)).toEqual([
      ["Overview", "/app/projects"],
      ["Issues", "/app/issues"],
      ["Logs", "/app/logs"],
    ]);
  });
});

describe("listOrder", () => {
  const named = (states: string[]) =>
    states.map((state, i) => ({ name: `P${i}`, state }));

  it("keeps a short list by name", () => {
    const list = named(["up", "down", "slow"]);
    expect(listOrder(list)).toBe(list);
  });

  it("puts the troubled first once the list scrolls, each group still by name", () => {
    const list = named([
      "up",
      "slow",
      "none",
      "down",
      "up",
      "maintenance",
      "paused",
      "down",
      "up",
      "up",
      "up",
    ]);
    expect(listOrder(list).map((p) => p.name)).toEqual([
      "P3",
      "P7",
      "P1",
      "P5",
      "P0",
      "P2",
      "P4",
      "P6",
      "P8",
      "P9",
      "P10",
    ]);
  });
});
