import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { monitor, statusPage } from "@/db/schema";
import {
  deleteDeploy,
  deploysBetween,
  listDeploys,
  markersFor,
  pruneDeploys,
  recordDeploy,
  scopeDeploys,
} from "./deploys";
import { createProject } from "./projects";
import { testDb } from "./test-db";

const DAY = 24 * 60 * 60_000;

describe("deploy markers", () => {
  it("records, lists, filters by monitor and deletes", () => {
    const { db } = testDb();
    db.insert(monitor)
      .values({ id: "m2", pageId: "p1", name: "Web", url: "https://w" })
      .run();
    const now = 10 * DAY;
    const all = recordDeploy(db, "p1", { version: "v1" }, now);
    const one = recordDeploy(
      db,
      "p1",
      { version: "v2", monitorIds: ["m2", "not-on-page"], ts: now - 60_000 },
      now,
    );
    if ("error" in all || "error" in one) throw new Error("unreachable");
    expect(one.deploy.monitorIds).toBe('["m2"]');
    expect(listDeploys(db, "p1").map((d) => d.version)).toEqual(["v1", "v2"]);
    const rows = deploysBetween(db, "p1", now - DAY, now + 1);
    expect(markersFor(rows, "m1").map((m) => m.version)).toEqual(["v1"]);
    expect(markersFor(rows, "m2").map((m) => m.version)).toEqual(["v1", "v2"]);
    expect(deleteDeploy(db, "p2", all.deploy.id)).toBe(false);
    expect(deleteDeploy(db, "p1", all.deploy.id)).toBe(true);
    expect(listDeploys(db, "p1")).toHaveLength(1);
  });

  it("refuses an empty version, a bad url and a time out of range", () => {
    const { db } = testDb();
    const now = 500 * DAY;
    expect(recordDeploy(db, "p1", { version: " " }, now)).toMatchObject({
      error: expect.stringContaining("version"),
    });
    expect(
      recordDeploy(db, "p1", { version: "v", url: "ftp://x" }, now),
    ).toMatchObject({
      error: expect.stringContaining("URL"),
    });
    expect(
      recordDeploy(db, "p1", { version: "v", ts: now + DAY }, now),
    ).toMatchObject({
      error: expect.stringContaining("future"),
    });
    const old = recordDeploy(
      db,
      "p1",
      { version: "old", ts: now - 364 * DAY },
      now,
    );
    expect("error" in old).toBe(false);
    expect(pruneDeploys(db, now + 2 * DAY)).toBe(1);
    // A server that keeps less takes and holds less.
    vi.stubEnv("RECORD_DAYS", "30");
    expect(
      recordDeploy(db, "p1", { version: "v", ts: now - 31 * DAY }, now),
    ).toMatchObject({ error: expect.stringContaining("last 30 days") });
    vi.unstubAllEnvs();
  });

  it("reads a project's markers, or the team's, in a span of time, newest first", () => {
    const { db } = testDb();
    const now = 10 * DAY;
    const made = createProject(db, "u1", { name: "Shop" }, now);
    if ("error" in made) throw new Error(made.error);
    const shop = made.project.id;
    db.update(statusPage)
      .set({ projectId: shop })
      .where(eq(statusPage.id, "p1"))
      .run();
    // A page of the team's with no project yet.
    db.insert(statusPage)
      .values({ id: "p2", userId: "u1", name: "Loose", slug: "loose" })
      .run();
    const mark = (pageId: string, version: string, ago: number) => {
      const row = recordDeploy(
        db,
        pageId,
        { version, ts: now - ago, note: `${version} went out` },
        now,
      );
      if ("error" in row) throw new Error(row.error);
    };
    mark("p1", "v3", 0);
    mark("p2", "v2", 60_000);
    mark("p1", "v1", DAY);
    const versions = (rows: ReturnType<typeof scopeDeploys>) =>
      rows.map((d) => d.version);
    const every = scopeDeploys(db, "u1", null, { limit: 10 });
    expect(versions(every)).toEqual(["v3", "v2", "v1"]);
    expect(every[0]).toMatchObject({
      pageId: "p1",
      pageName: "Example",
      projectId: shop,
      note: "v3 went out",
      url: null,
      ts: now,
    });
    expect(every[1].projectId).toBeNull();
    expect(versions(scopeDeploys(db, "u1", shop, { limit: 10 }))).toEqual([
      "v3",
      "v1",
    ]);
    // From `since`, up to but not at `until`, the newest `limit`.
    expect(
      versions(
        scopeDeploys(db, "u1", null, { since: now - 60_000, limit: 10 }),
      ),
    ).toEqual(["v3", "v2"]);
    expect(
      versions(scopeDeploys(db, "u1", null, { until: now, limit: 10 })),
    ).toEqual(["v2", "v1"]);
    expect(versions(scopeDeploys(db, "u1", null, { limit: 1 }))).toEqual([
      "v3",
    ]);
    expect(scopeDeploys(db, "u2", null, { limit: 10 })).toEqual([]);
  });
});
