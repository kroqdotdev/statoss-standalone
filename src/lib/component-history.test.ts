import { describe, expect, it } from "vitest";
import { componentState, monitor } from "@/db/schema";
import {
  componentBuckets,
  pruneComponentStates,
  recordComponentState,
} from "./component-history";
import { RANGES } from "./ranges";
import { testDb } from "./test-db";

const H = 3_600_000;
const DAY = 24 * H;

describe("a component's strip", () => {
  it("draws the worst state of each bucket, and nothing before its history", () => {
    const { db } = testDb();
    db.insert(monitor)
      .values({
        id: "c1",
        pageId: "p1",
        name: "Mobile app",
        type: "component",
        url: "",
      })
      .run();
    const now = Date.UTC(2026, 8, 26, 12);
    recordComponentState(db, "c1", "up", now - 3 * DAY);
    recordComponentState(db, "c1", "down", now - 2 * DAY + H);
    recordComponentState(db, "c1", "up", now - 2 * DAY + 2 * H);
    recordComponentState(db, "c1", "slow", now - DAY + H);
    recordComponentState(db, "c1", "up", now - DAY + 3 * H);
    const days = componentBuckets(db, "c1", RANGES["7d"], now);
    // Hourly buckets over a week: before three days ago there is nothing.
    const kinds = days.map((b) =>
      b.total === 0 ? "none" : b.up === 0 ? "down" : b.slow > 0 ? "slow" : "up",
    );
    expect(kinds.slice(0, 90).every((k) => k === "none")).toBe(true);
    expect(kinds.filter((k) => k === "down")).toHaveLength(1);
    expect(kinds.filter((k) => k === "slow")).toHaveLength(2);
    expect(kinds[kinds.length - 1]).toBe("up");
  });

  it("forgets old states but keeps the last one before the cutoff", () => {
    const { db } = testDb();
    db.insert(monitor)
      .values({
        id: "c1",
        pageId: "p1",
        name: "Mobile app",
        type: "component",
        url: "",
      })
      .run();
    const now = Date.UTC(2026, 8, 26);
    recordComponentState(db, "c1", "up", now - 500 * DAY);
    recordComponentState(db, "c1", "down", now - 450 * DAY);
    recordComponentState(db, "c1", "up", now - 10 * DAY);
    expect(pruneComponentStates(db, now)).toBe(1);
    expect(
      db
        .select()
        .from(componentState)
        .all()
        .map((r) => r.status),
    ).toEqual(["down", "up"]);
  });
});
