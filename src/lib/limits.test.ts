import { describe, expect, it } from "vitest";
import { monitor, statusPage } from "@/db/schema";
import {
  accountMonitorCount,
  activeMonitorIds,
  activeMonitorsByUser,
  activePageIds,
} from "./limits";
import { serverLimits } from "./server-limits";
import { testDb } from "./test-db";

/** The server's limits with some of them set lower. */
const most = (over: Partial<ReturnType<typeof serverLimits>>) => ({
  ...serverLimits(),
  ...over,
});

describe("the server's limits", () => {
  it("keeps the oldest pages up to the limit", () => {
    const { db } = testDb();
    db.insert(statusPage)
      .values({
        id: "p2",
        userId: "u1",
        name: "Second",
        slug: "second",
        createdAt: new Date(Date.now() + 1000),
      })
      .run();
    expect([...activePageIds(db, "u1", most({ pages: 1 }))]).toEqual(["p1"]);
    expect([...activePageIds(db, "u1", most({ pages: 2 }))]).toEqual([
      "p1",
      "p2",
    ]);
  });

  it("keeps the first monitors by position", () => {
    const { db } = testDb();
    db.insert(monitor)
      .values({
        id: "m2",
        pageId: "p1",
        name: "Second",
        url: "https://example.com/2",
        position: 1,
      })
      .run();
    expect([
      ...activeMonitorIds(db, "p1", most({ monitorsPerPage: 1 })),
    ]).toEqual(["m1"]);
    expect([
      ...activeMonitorIds(db, "p1", most({ monitorsPerPage: 2 })),
    ]).toEqual(["m1", "m2"]);
  });
});

describe("components", () => {
  it("never take a monitor slot", () => {
    const { db } = testDb();
    db.insert(monitor)
      .values({
        id: "c1",
        pageId: "p1",
        name: "Mobile app",
        type: "component",
        url: "",
        position: -1,
      })
      .run();
    db.insert(monitor)
      .values({
        id: "m2",
        pageId: "p1",
        name: "Second",
        url: "https://example.com/2",
        position: 1,
      })
      .run();
    // One monitor a page: the component sits before it in order but
    // the slot still goes to m1, and the component is active too.
    expect(
      [...activeMonitorIds(db, "p1", most({ monitorsPerPage: 1 }))].sort(),
    ).toEqual(["c1", "m1"]);
  });
});

describe("the team-wide count", () => {
  it("fills the pages in order and stops at the total", () => {
    const { db } = testDb();
    db.insert(statusPage)
      .values({
        id: "p2",
        userId: "u1",
        name: "Second",
        slug: "second",
        createdAt: new Date(Date.now() + 1000),
      })
      .run();
    for (const [id, pageId, position] of [
      ["m2", "p1", 1],
      ["m3", "p2", 0],
      ["m4", "p2", 1],
      ["c1", "p2", 2],
    ] as const)
      db.insert(monitor)
        .values({
          id,
          pageId,
          name: id,
          type: id === "c1" ? "component" : "http",
          url: id === "c1" ? "" : `https://example.com/${id}`,
          position,
        })
        .run();
    expect(accountMonitorCount(db, "u1")).toBe(4);
    // Three across two pages: both on the first page, then one on the second.
    const limits = most({ monitors: 3, monitorsPerPage: 2 });
    const active = activeMonitorsByUser(db, "u1", limits);
    expect([...active.get("p1")!].sort()).toEqual(["m1", "m2"]);
    expect([...active.get("p2")!].sort()).toEqual(["c1", "m3"]);
    // With one page allowed the second is never reached, whatever the total.
    expect(activeMonitorsByUser(db, "u1", most({ pages: 1 })).has("p2")).toBe(
      false,
    );
    // The per-page limit still holds when the total would allow more.
    const wide = most({ monitors: 10, monitorsPerPage: 1 });
    expect([...activeMonitorsByUser(db, "u1", wide).get("p2")!].sort()).toEqual(
      ["c1", "m3"],
    );
  });
});

describe("archived monitors", () => {
  it("take no slot, are not checked, and are off the public page", async () => {
    const handle = testDb();
    const { db } = handle;
    (globalThis as { __statossDb?: unknown }).__statossDb = handle;
    db.insert(monitor)
      .values({
        id: "m2",
        pageId: "p1",
        name: "Second",
        url: "https://example.com/2",
        position: 1,
      })
      .run();
    const { archiveMonitorRow } = await import("./monitor-ops");
    const m1 = db
      .select()
      .from(monitor)
      .all()
      .find((m) => m.id === "m1")!;
    archiveMonitorRow(db, m1, Date.now());
    // With room for one, m2 now has the one slot m1 held.
    expect([
      ...activeMonitorIds(db, "p1", most({ monitorsPerPage: 1 })),
    ]).toEqual(["m2"]);
    expect(accountMonitorCount(db, "u1")).toBe(1);
    expect([
      ...(activeMonitorsByUser(db, "u1", most({ monitors: 1 })).get("p1") ??
        []),
    ]).toEqual(["m2"]);
    const { findPageBySlug } = await import("./status-data");
    expect(findPageBySlug("example")?.monitors.map((m) => m.id)).toEqual([
      "m2",
    ]);
  });
});
