import { describe, expect, it } from "vitest";
import {
  createApiKey,
  deleteApiKey,
  findApiKey,
  touchApiKey,
  keyReachesPage,
  listApiKeys,
} from "./api-keys";
import { testDb } from "./test-db";

describe("api keys", () => {
  it("mints a key, finds it by secret, and never keeps the secret", () => {
    const { db } = testDb();
    const made = createApiKey(
      db,
      { userId: "u1", name: "CI", access: "write", pageId: "p1" },
      1000,
    );
    if ("error" in made) throw new Error(made.error);
    expect(made.secret.startsWith("sk_")).toBe(true);
    expect(made.row.prefix).toBe(made.secret.slice(0, 9));
    expect(JSON.stringify(listApiKeys(db, "u1"))).not.toContain(made.secret);
    const found = findApiKey(made.secret, db);
    expect(found?.id).toBe(made.row.id);
    expect(found?.lastUsedAt).toBe(null);
    // Finding a key does not stamp it; letting it in does.
    expect(listApiKeys(db, "u1")[0].lastUsedAt).toBe(null);
    touchApiKey(found!, 2000, db);
    // Last use is stamped on the row, not the object already read.
    expect(listApiKeys(db, "u1")[0].lastUsedAt).toBe(2000);
    expect(findApiKey("sk_nope", db)).toBeUndefined();
    expect(findApiKey("not-a-key", db)).toBeUndefined();
  });

  it("scopes a key to one page or every page", () => {
    const { db } = testDb();
    const one = createApiKey(
      db,
      { userId: "u1", name: "one", access: "read", pageId: "p1" },
      0,
    );
    const all = createApiKey(
      db,
      { userId: "u1", name: "all", access: "read", pageId: null },
      0,
    );
    if ("error" in one || "error" in all) throw new Error("unreachable");
    expect(keyReachesPage(one.row, "p1")).toBe(true);
    expect(keyReachesPage(one.row, "p2")).toBe(false);
    expect(keyReachesPage(all.row, "p2")).toBe(true);
  });

  it("refuses an empty name and deletes only the owner's keys", () => {
    const { db } = testDb();
    expect(
      createApiKey(
        db,
        { userId: "u1", name: " ", access: "read", pageId: null },
        0,
      ),
    ).toEqual({
      error: "Name the key.",
    });
    const made = createApiKey(
      db,
      { userId: "u1", name: "x", access: "read", pageId: null },
      0,
    );
    if ("error" in made) throw new Error("unreachable");
    expect(deleteApiKey(db, "someone-else", made.row.id)).toBe(false);
    expect(deleteApiKey(db, "u1", made.row.id)).toBe(true);
    expect(listApiKeys(db, "u1")).toHaveLength(0);
  });
});
