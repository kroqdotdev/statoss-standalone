import { describe, expect, it } from "vitest";
import { sectionsOf } from "@/lib/app-areas";
import { FIND_MIN, type Found, type FoundGroup } from "@/lib/find";
import { FIND_FROM, places, readGroups, rowsOf } from "./CommandPalette";

describe("the palette's places", () => {
  const labels = (projects: number) =>
    places({ onCall: false, projects }).map((p) => p.label);

  it("always offers a new project", () => {
    expect(labels(0)).toContain("New project");
    expect(labels(1)).toContain("New project");
  });

  it("lists the projects only once there is more than one", () => {
    expect(labels(1)).not.toContain("All projects");
    expect(labels(2)).toContain("All projects");
  });
});

describe("the palette's places in a scope", () => {
  const SCOPED = ["Issues", "Releases", "Logs", "Log patterns", "Events"];
  const team = { onCall: true, projects: 3 };
  const byLabel = (scope?: { id: string; name: string } | null) =>
    new Map(places({ ...team, scope }).map((p) => [p.label, p]));

  it("opens the lists of every project with all projects or none", () => {
    for (const scope of [undefined, null]) {
      const all = byLabel(scope);
      expect(SCOPED.map((l) => all.get(l)?.href)).toEqual([
        "/app/issues",
        "/app/releases",
        "/app/logs",
        "/app/logs?tab=patterns",
        "/app/explore",
      ]);
      expect(SCOPED.map((l) => all.get(l)?.detail)).toEqual([
        "Go to",
        "Issues",
        "Go to",
        "Logs",
        "Issues",
      ]);
    }
  });

  it("opens the project's own screens and says its name", () => {
    const shop = byLabel({ id: "p1", name: "Shop" });
    expect(SCOPED.map((l) => shop.get(l)?.href)).toEqual([
      "/app/projects/p1/issues",
      "/app/projects/p1/releases",
      "/app/projects/p1/logs",
      "/app/projects/p1/logs?tab=patterns",
      "/app/projects/p1/explore",
    ]);
    for (const l of SCOPED) expect(shop.get(l)?.detail).toBe("Shop");
  });

  /** A project's sections that no list of every project has. */
  const OWN = ["Monitors", "Incidents", "Status page", "Project settings"];

  it("leaves the team's own places as they are", () => {
    const all = byLabel(null);
    const shop = byLabel({ id: "p1", name: "Shop" });
    expect([...shop.keys()].filter((l) => !OWN.includes(l))).toEqual([
      ...all.keys(),
    ]);
    for (const [label, place] of all)
      if (!SCOPED.includes(label)) expect(shop.get(label)).toEqual(place);
  });

  it("lists the project's Monitors, Incidents, Status page and Project settings", () => {
    const shop = byLabel({ id: "p1", name: "Shop" });
    expect(OWN.map((l) => shop.get(l))).toEqual([
      { label: "Monitors", detail: "Shop", href: "/app/projects/p1/monitors" },
      {
        label: "Incidents",
        detail: "Shop",
        href: "/app/projects/p1/incidents",
      },
      {
        label: "Status page",
        detail: "Shop",
        href: "/app/projects/p1/status-page",
      },
      {
        label: "Project settings",
        detail: "Shop",
        href: "/app/projects/p1/settings",
      },
    ]);
    // With all projects, or none, there is no one project's section to open.
    for (const scope of [undefined, null])
      for (const l of OWN) expect(byLabel(scope).has(l)).toBe(false);
  });

  it("lists every section the sidebar shows for the project", () => {
    // The project's overview is found by the project's name.
    const shop = places({ ...team, scope: { id: "p1", name: "Shop" } });
    for (const s of sectionsOf("p1"))
      if (s.key !== "overview")
        expect(
          shop.map((p) => p.href),
          s.label,
        ).toContain(s.href);
  });
});

describe("the palette's rows", () => {
  const go = [
    { label: "Issues", detail: "Shop", href: "/app/projects/p1/issues" },
    { label: "Incidents", detail: "Shop", href: "/app/projects/p1/incidents" },
    { label: "Settings", detail: "Go to", href: "/app/account" },
  ];
  const thing = (kind: Found["kind"], id: string, label: string): Found => ({
    kind,
    id,
    label,
    what: "",
    href: `/app/${kind}/${id}`,
    mark: null,
    project: null,
    part: "Shop",
  });
  const found: FoundGroup[] = [
    {
      kind: "issue",
      label: "Issues",
      rows: [
        thing("issue", "a", "Issues do not load"),
        thing("issue", "b", "Boom"),
      ],
    },
    {
      kind: "incident",
      label: "Incidents",
      rows: [thing("incident", "c", "Issues page is down")],
    },
  ];

  it("asks the server from as many characters as it answers for", () => {
    expect(FIND_FROM).toBe(FIND_MIN);
  });

  it("lists every place for no text, and those with the text in their label", () => {
    expect(rowsOf("", [], go, []).rows.map((r) => r.href)).toEqual(
      go.map((g) => g.href),
    );
    expect(rowsOf(" iss ", [], go, []).rows.map((r) => r.href)).toEqual([
      "/app/projects/p1/issues",
    ]);
    expect(rowsOf("zz", [], go, []).rows).toEqual([]);
  });

  it("puts the things found under the hits and the places, kind by kind", () => {
    const hit = { label: "Issues inc", detail: "Project", href: "/app/x" };
    const { rows, groups } = rowsOf("issues", [hit], go, found);
    // The arrow keys walk them in this order: the place stays before any
    // issue whose title starts the same.
    expect(rows.map((r) => r.href)).toEqual([
      "/app/x",
      "/app/projects/p1/issues",
      "/app/issue/a",
      "/app/issue/b",
      "/app/incident/c",
    ]);
    expect(groups.map((g) => [g.label, g.from, g.rows.length])).toEqual([
      ["Issues", 2, 2],
      ["Incidents", 4, 1],
    ]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
    expect(rows[2].found?.label).toBe("Issues do not load");
    expect(rows[1].entry?.detail).toBe("Shop");
  });

  it("reads the server's answer, and nothing from one of another shape", () => {
    expect(readGroups({ groups: found })).toEqual(found);
    for (const body of [
      null,
      undefined,
      "",
      {},
      { groups: "no" },
      { error: "Not found." },
    ])
      expect(readGroups(body)).toEqual([]);
    expect(
      readGroups({ groups: [{ kind: "issue", label: "Issues" }] }),
    ).toEqual([]);
  });
});
