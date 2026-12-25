import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { alertSource, statusPage, user } from "@/db/schema";
import { alertPageLink } from "./on-call-place";
import { createStatusPage } from "./page-ops";
import { SLUG_PATTERN, slugProblem } from "./slug";
import { serverLimits } from "./server-limits";
import {
  ON_CALL_CREATED,
  onCallPageOf,
  onCallSlug,
  projectOnCallPage,
} from "./on-call-page";
import { createProject, projectPages } from "./projects";
import { ensureOwnTeam } from "./teams";
import { callerPages } from "./api";
import { listOwnedPages } from "./dashboard-data";
import { activePageIds } from "./limits";
import { findPageBySlug } from "./status-data";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const T = Date.UTC(2026, 10, 14, 12);

let db: ReturnType<typeof testDb>["db"];
const globals = globalThis as {
  __statossDb?: ReturnType<typeof testDb>;
};

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle as typeof globals.__statossDb;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  db.insert(user)
    .values({ id: "u2", name: "Other", email: "other@example.com" })
    .run();
  ensureOwnTeam(db, { id: "u2", name: "Other" });
});

function newProject(name: string, teamId = "u1"): string {
  const r = createProject(db, teamId, { name }, T);
  if ("error" in r) throw new Error(r.error);
  return r.project.id;
}

function newPage(projectId: string, name: string, at: number) {
  const r = createStatusPage(
    db,
    "u1",
    serverLimits(),
    { name, slug: name.toLowerCase(), projectId },
    at,
  );
  if ("error" in r) throw new Error(r.error);
  // Made at `at`, so which is oldest is plain.
  db.update(statusPage)
    .set({ createdAt: new Date(at) })
    .where(eq(statusPage.id, r.page.id))
    .run();
  return r.page;
}

function sourceOn(pageId: string, id = "src1") {
  db.insert(alertSource)
    .values({
      id,
      pageId,
      name: "Grafana",
      keyHash: `hash-${id}`,
      key: "0".repeat(32),
      createdAt: T,
    })
    .run();
}

const pagesOf = (projectId: string) =>
  db.select().from(statusPage).where(eq(statusPage.projectId, projectId)).all();

describe("onCallPageOf", () => {
  it("makes a project with no status page its on-call page once", () => {
    const p = newProject("Checkout");
    expect(projectOnCallPage(db, p)).toBeUndefined();
    const page = onCallPageOf(db, "u1", p)!;
    expect(page).toMatchObject({
      userId: "u1",
      projectId: p,
      name: "On-call for Checkout",
      slug: onCallSlug(page.id),
      internal: true,
      alertsEnabled: true,
      monthlyReport: false,
    });
    // The second call finds it; nothing more is made.
    expect(onCallPageOf(db, "u1", p)?.id).toBe(page.id);
    expect(pagesOf(p)).toHaveLength(1);
    expect(projectOnCallPage(db, p)?.id).toBe(page.id);
    // It is no status page of the project's.
    expect(projectPages(db, p)).toEqual([]);
  });

  it("gives it an address no public page can have, private and unindexed", () => {
    const page = onCallPageOf(db, "u1", newProject("Shop"))!;
    expect(SLUG_PATTERN.test(page.slug)).toBe(false);
    expect(slugProblem(page.slug)).not.toBeNull();
    // A release from before on-call pages would read it as a status page:
    // private, it asks for a sign-in there instead of showing anything.
    expect(page).toMatchObject({ isPrivate: true, noindex: true });
    // Last by age, so an older release never keeps it checked in place of
    // a real status page.
    expect(page.createdAt.getTime()).toBe(ON_CALL_CREATED);
    // Its alerts link to On-call, by that name: it has no public page.
    const link = alertPageLink(page);
    expect(link.pageLabel).toBe("On-call");
    expect(link.pageUrl).toMatch(
      new RegExp(`/app/on-call\\?project=${page.projectId}$`),
    );
  });

  it("is the project's oldest status page when it has one, and makes nothing", () => {
    const p = newProject("Shop");
    const later = newPage(p, "Shop-b", T + 1000);
    const first = newPage(p, "Shop-a", T);
    expect(later.id).not.toBe(first.id);
    expect(onCallPageOf(db, "u1", p)?.id).toBe(first.id);
    expect(projectOnCallPage(db, p)).toBeUndefined();
  });

  it("keeps the on-call page once it holds sources, after a status page is added", () => {
    const p = newProject("Shop");
    const own = onCallPageOf(db, "u1", p)!;
    sourceOn(own.id);
    const page = newPage(p, "Shop-status", T + 1000);
    // Senders' keys keep working: the sources stay where they are.
    expect(onCallPageOf(db, "u1", p)?.id).toBe(own.id);
    expect(page.internal).toBe(false);
  });

  it("goes to the status page once one is added, while the on-call page holds nothing", () => {
    const p = newProject("Shop");
    const own = onCallPageOf(db, "u1", p)!;
    const page = newPage(p, "Shop-status", T + 1000);
    expect(onCallPageOf(db, "u1", p)?.id).toBe(page.id);
    // The on-call page stays, with what it holds.
    expect(projectOnCallPage(db, p)?.id).toBe(own.id);
  });

  it("refuses another team's project and makes nothing", () => {
    const theirs = newProject("Theirs", "u2");
    expect(onCallPageOf(db, "u1", theirs)).toBeUndefined();
    expect(pagesOf(theirs)).toEqual([]);
  });

  it("does not count against the team's status pages", () => {
    // u2 has no page yet and room for one; the on-call page takes none of it.
    const p = newProject("Shop", "u2");
    onCallPageOf(db, "u2", p);
    const r = createStatusPage(
      db,
      "u2",
      { ...serverLimits(), pages: 1 },
      { name: "Shop", projectId: p },
      T,
    );
    expect("error" in r ? r.error : "made").toBe("made");
  });
});

describe("an on-call page as a status page", () => {
  it("is not served, listed or counted", () => {
    const page = onCallPageOf(db, "u1", newProject("Shop"))!;
    expect(findPageBySlug(page.slug)).toBeUndefined();
    // p1 from the test database is the team's one status page.
    expect(listOwnedPages("u1", T).map((s) => s.page.id)).toEqual(["p1"]);
    expect([
      ...activePageIds(db, "u1", { ...serverLimits(), pages: 1 }),
    ]).toEqual(["p1"]);
    const caller = {
      userId: "u1",
      key: { pageId: null },
    } as unknown as Parameters<typeof callerPages>[0];
    expect(callerPages(caller).map((p) => p.id)).toEqual(["p1"]);
  });
});
