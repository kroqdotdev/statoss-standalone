import { describe, expect, it } from "vitest";
import { session, verification } from "@/db/schema";
import { pruneExpiredAuth } from "./sessions";
import { testDb } from "./test-db";

describe("expired sign-in data", () => {
  it("goes, and what is still valid stays", () => {
    const { db } = testDb();
    db.insert(session)
      .values([
        {
          id: "old",
          token: "t-old",
          userId: "u1",
          expiresAt: new Date(1_000),
          ipAddress: "203.0.113.7",
        },
        {
          id: "live",
          token: "t-live",
          userId: "u1",
          expiresAt: new Date(10_000),
        },
      ])
      .run();
    db.insert(verification)
      .values([
        { id: "v1", identifier: "a", value: "x", expiresAt: new Date(1_000) },
        { id: "v2", identifier: "b", value: "y", expiresAt: new Date(10_000) },
      ])
      .run();
    expect(pruneExpiredAuth(db, 5_000)).toBe(2);
    expect(
      db
        .select({ id: session.id })
        .from(session)
        .all()
        .map((s) => s.id),
    ).toEqual(["live"]);
    expect(
      db
        .select({ id: verification.id })
        .from(verification)
        .all()
        .map((v) => v.id),
    ).toEqual(["v2"]);
  });
});
