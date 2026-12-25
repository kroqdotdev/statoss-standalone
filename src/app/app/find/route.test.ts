import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  appRelease,
  deploy,
  incident,
  issue,
  monitor,
  statusPage,
  user,
} from "@/db/schema";
import { createApp } from "@/lib/apps";
import type { FoundGroup } from "@/lib/find";
import { createProject } from "@/lib/projects";

/*
 * The palette's search answers for the session's team alone. Two teams
 * hold things of the same names; whoever asks, and whatever project the
 * address names, only their own team's rows come back. The session also
 * claims the other team as its active one, as a person removed from it
 * still would: the membership decides.
 */

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const state = vi.hoisted(() => ({
  /** Who is signed in: "a", "b", or null for no one. */
  person: "b" as string | null,
  /** The team the session says it works in. */
  claimed: "a" as string | null,
}));

vi.mock("@/lib/session", async () => {
  const { getDrizzle } = await import("@/db");
  const { activeTeam } = await import("@/lib/teams");
  const person = () => ({
    id: state.person!,
    name: state.person!,
    email: `${state.person}@x.test`,
  });
  return {
    getSession: async () =>
      state.person === null
        ? null
        : {
            user: person(),
            session: { activeOrganizationId: state.claimed },
          },
    sessionTeam: () => activeTeam(getDrizzle(), person(), state.claimed),
  };
});

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const NOW = Date.UTC(2026, 10, 14, 12);

beforeEach(() => {
  state.person = "b";
  state.claimed = "a";
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  const { db } = handle;
  for (const t of ["a", "b"]) {
    db.insert(user)
      .values({ id: t, name: `Team ${t}`, email: `${t}@x.test` })
      .run();
    const made = createProject(db, t, { name: "Shop" }, NOW);
    if ("error" in made) throw new Error(made.error);
    const projectId = made.project.id;
    db.insert(statusPage)
      .values({
        id: `p-${t}`,
        userId: t,
        name: "Shop status",
        slug: `shop-${t}`,
        projectId,
      })
      .run();
    db.insert(monitor)
      .values({
        id: `m-${t}`,
        pageId: `p-${t}`,
        name: "Checkout",
        url: "https://shop.example/checkout",
      })
      .run();
    db.insert(incident)
      .values({
        id: `i-${t}`,
        pageId: `p-${t}`,
        kind: "incident",
        title: "Checkout is failing",
        status: "investigating",
        startedAt: NOW,
      })
      .run();
    db.insert(deploy)
      .values({ id: `d-${t}`, pageId: `p-${t}`, version: "v1.8.2", ts: NOW })
      .run();
    const app = createApp(db, t, { name: "Web", projectId }, NOW);
    if ("error" in app) throw new Error(app.error);
    db.insert(issue)
      .values({
        id: `is-${t}`,
        appId: app.app.id,
        num: 1,
        title: "TypeError: checkout total is undefined",
        firstSeen: NOW,
        lastSeen: NOW,
        createdAt: NOW,
      })
      .run();
    db.insert(appRelease)
      .values({
        id: `r-${t}`,
        appId: app.app.id,
        version: "web@1.4.0",
        firstSeen: NOW,
        createdAt: NOW,
      })
      .run();
  }
});

const { GET } = await import("./route");

async function ask(q: string, project?: string) {
  const url = new URL("https://statoss.test/app/find");
  url.searchParams.set("q", q);
  if (project !== undefined) url.searchParams.set("project", project);
  const res = await GET(new Request(url));
  const body = (await res.json()) as { groups?: FoundGroup[] };
  return {
    status: res.status,
    cache: res.headers.get("cache-control"),
    ids: (body.groups ?? []).flatMap((g) => g.rows.map((r) => r.id)).sort(),
    hrefs: (body.groups ?? []).flatMap((g) => g.rows.map((r) => r.href)),
  };
}

/** Text that finds every kind of thing, in both teams. */
const QUERIES = ["checkout", "WEB-1", "web", "1.4.0", "v1.8.2"];

describe("the palette's search route", () => {
  it("answers no one who is not signed in", async () => {
    state.person = null;
    const res = await ask("checkout");
    expect(res.status).toBe(404);
    expect(res.ids).toEqual([]);
  });

  it("finds the session's own team's things, of every kind", async () => {
    const found = await ask("checkout");
    expect(found.status).toBe(200);
    expect(found.cache).toBe("private, no-store");
    expect(found.ids).toEqual(["i-b", "is-b", "m-b"]);
    expect((await ask("WEB-1")).ids).toEqual(["is-b"]);
    expect((await ask("1.4.0")).ids).toEqual(["r-b"]);
    expect((await ask("v1.8.2")).ids).toEqual(["d-b"]);
  });

  it("never gives another team's rows, whoever asks", async () => {
    for (const person of ["a", "b"]) {
      state.person = person;
      // Each claims the other's team, and names the other's project.
      state.claimed = person === "a" ? "b" : "a";
      const other = person === "a" ? "b" : "a";
      const theirs = globals
        .__statossDb!.db.select({ projectId: statusPage.projectId })
        .from(statusPage)
        .all()
        .map((p) => p.projectId!);
      for (const q of QUERIES)
        for (const project of [undefined, ...theirs]) {
          const found = await ask(q, project);
          expect(found.ids.length, q).toBeGreaterThan(0);
          expect(
            found.ids.filter((id) => !id.endsWith(`-${person}`)),
            `${person} asked ${q}`,
          ).toEqual([]);
          for (const href of found.hrefs)
            expect(href, q).not.toContain(`-${other}`);
        }
    }
  });

  it("answers nothing for a single character or no text", async () => {
    for (const q of ["", "c", " "]) {
      const found = await ask(q);
      expect(found.status).toBe(200);
      expect(found.ids).toEqual([]);
    }
  });
});
