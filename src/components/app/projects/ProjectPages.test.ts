import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { getDrizzle, getSqlite } from "@/db";
import { incident, monitor, statusPage, user } from "@/db/schema";
import { setState } from "@/lib/checks";
import type { IncidentView } from "@/lib/incidents";
import { createProject } from "@/lib/projects";
import { CLOSED_SHOWN, splitIncidents } from "./PageIncidents";
import { ProjectPages } from "./ProjectPages";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

// The screen is the signed-in team's: "u1" here, whatever the project asked for.
vi.mock("@/lib/session", async (original) => ({
  ...(await original<typeof import("@/lib/session")>()),
  requireTeam: async () => ({ team: { id: "u1" } }),
}));
// A 404 and a redirect end the render; here they throw what they were.
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  notFound: () => {
    throw new Error("not found");
  },
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// The frame reads the clock, so the rows are set against it.
const NOW = Date.now();

let shop = "";
let solo = "";
let theirs = "";

function project(teamId: string, name: string): string {
  const made = createProject(getDrizzle(), teamId, { name }, NOW);
  if ("error" in made) throw new Error(made.error);
  return made.project.id;
}

function page(teamId: string, id: string, name: string, projectId: string) {
  getDrizzle()
    .insert(statusPage)
    .values({ id, userId: teamId, name, slug: id, projectId })
    .run();
}

function check(
  id: string,
  pageId: string,
  name: string,
  status: "up" | "down",
  position: number,
) {
  getDrizzle()
    .insert(monitor)
    .values({ id, pageId, name, url: "https://example.com", position })
    .run();
  setState(getSqlite(), {
    monitorId: id,
    status,
    consecutiveFails: status === "down" ? 2 : 0,
    consecutiveSlow: 0,
    since: NOW - HOUR,
  });
}

beforeAll(() => {
  const db = getDrizzle();
  db.insert(user)
    .values([
      { id: "u1", name: "Owner", email: "owner@example.test" },
      { id: "u2", name: "Other", email: "other@example.test" },
    ])
    .run();
  shop = project("u1", "Shop");
  page("u1", "api", "Api", shop);
  page("u1", "web", "Web", shop);
  check("api-home", "api", "Home", "up", 1);
  check("api-checkout", "api", "Checkout", "down", 2);
  check("web-site", "web", "Site", "up", 1);
  db.insert(incident)
    .values([
      {
        id: "open",
        pageId: "api",
        kind: "incident",
        title: "Checkout is down",
        status: "investigating",
        impact: "major",
        startedAt: NOW - HOUR,
      },
      // Six closed: the screen names the latest five.
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `closed-${i}`,
        pageId: "api",
        kind: "incident" as const,
        title: `Closed ${i}`,
        status: "resolved",
        impact: "partial" as const,
        startedAt: NOW - (i + 2) * DAY,
        resolvedAt: NOW - (i + 2) * DAY + HOUR,
      })),
    ])
    .run();
  solo = project("u1", "Solo");
  page("u1", "solo", "Solo page", solo);
  theirs = project("u2", "Theirs");
  page("u2", "their-a", "Their A", theirs);
  page("u2", "their-b", "Their B", theirs);
});

const draw = async (projectId: string, tab: "" | "/monitors" | "/incidents") =>
  renderToStaticMarkup(await ProjectPages({ projectId, title: "Screen", tab }));

describe("a project's Monitors with several pages", () => {
  it("draws each page's monitors as its Overview does, the troubled first", async () => {
    const html = await draw(shop, "/monitors");
    expect(html).toContain("Api");
    expect(html).toContain("Web");
    // One table per page, with the Overview's columns.
    expect(html.match(/<table class="sheet-table"/g)).toHaveLength(2);
    expect(html).toContain("Last 24 hours");
    expect(html).toContain("Median");
    // Checkout is down, so it comes before Home though placed after it.
    expect(html.indexOf("Checkout")).toBeLessThan(html.indexOf("Home"));
    expect(html).toContain("Down 1 h");
    // A row's name opens it on its page's Overview.
    expect(html).toContain('href="/app/api?open=api-checkout#m-api-checkout"');
    // Adding happens on each page's Monitors tab.
    expect(html).toContain('href="/app/api/monitors"');
    expect(html).toContain('href="/app/web/monitors"');
    expect(html.match(/Add a monitor/g)).toHaveLength(2);
  });
});

describe("a project's Incidents with several pages", () => {
  it("shows what is open and the latest closed, per page", async () => {
    const html = await draw(shop, "/incidents");
    expect(html).toContain("Checkout is down");
    for (let i = 0; i < CLOSED_SHOWN; i++)
      expect(html).toContain(`Closed ${i}`);
    expect(html).not.toContain(`Closed ${CLOSED_SHOWN}`);
    expect(html).toContain("Nothing open.");
    // Each page has its own way to post, and the header asks which page.
    expect(html).toContain('href="/app/api/incidents"');
    expect(html).toContain('href="/app/web/incidents"');
    expect(html).toContain('aria-haspopup="menu"');
  });
});

describe("a project's Status page with several pages", () => {
  it("lists the pages with their address, monitors up and subscribers", async () => {
    const html = await draw(shop, "");
    expect(html).toContain('href="/app/api"');
    expect(html).toContain('href="/app/web"');
    expect(html).toContain("Copy the address of Api");
    expect(html).toContain("Monitors up");
    expect(html).toContain("Subscribers");
    // Api has one of its two monitors up.
    expect(html).toMatch(/1<span[^>]*> of 2<\/span>/);
  });
});

describe("the project's own pages", () => {
  it("goes straight to the one page's own screen", async () => {
    await expect(draw(solo, "/monitors")).rejects.toThrow(
      "redirect /app/solo/monitors",
    );
    await expect(draw(solo, "")).rejects.toThrow("redirect /app/solo");
  });

  it("does not show another team's project", async () => {
    await expect(draw(theirs, "/monitors")).rejects.toThrow("not found");
    await expect(draw(theirs, "")).rejects.toThrow("not found");
  });
});

describe("splitIncidents", () => {
  const view = (over: Partial<IncidentView>): IncidentView =>
    ({
      id: "x",
      kind: "incident",
      title: "X",
      status: "investigating",
      impact: "major",
      startedAt: NOW - HOUR,
      resolvedAt: null,
      endsAt: null,
      ...over,
    }) as IncidentView;

  it("puts open ones before maintenance under way, planned windows soonest first, then the closed", () => {
    const { open, planned, closed } = splitIncidents(
      [
        view({ id: "work", kind: "maintenance", endsAt: NOW + HOUR }),
        view({ id: "open" }),
        view({
          id: "later",
          kind: "maintenance",
          startedAt: NOW + 2 * DAY,
          endsAt: NOW + 2 * DAY + HOUR,
        }),
        view({
          id: "soon",
          kind: "maintenance",
          startedAt: NOW + DAY,
          endsAt: NOW + DAY + HOUR,
        }),
        view({ id: "done", resolvedAt: NOW - MIN }),
      ],
      NOW,
    );
    expect(open.map((i) => i.id)).toEqual(["open", "work"]);
    expect(planned.map((i) => i.id)).toEqual(["soon", "later"]);
    expect(closed.map((i) => i.id)).toEqual(["done"]);
  });
});
