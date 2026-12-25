import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { insertCheck, ROLLUP_TABLES } from "@/lib/checks";
import { openDb } from "./index";
import { monitor, statusPage, user } from "./schema";

/**
 * What the migrations write by hand because Drizzle cannot: a migration
 * that Drizzle generates to rebuild one of these tables would quietly drop
 * it, so a fresh database made from every migration is checked here.
 */
describe("the hand-written parts of the schema", () => {
  const { sqlite, db } = openDb(":memory:");
  const sqlOf = (name: string) =>
    sqlite
      .prepare(`SELECT sql FROM sqlite_master WHERE name = ?`)
      .pluck()
      .get(name) as string | undefined;

  it.each(["check_result", "check_region", ...ROLLUP_TABLES])(
    "%s is a WITHOUT ROWID table",
    (table) => {
      expect(sqlOf(table)).toMatch(/\)\s*WITHOUT ROWID$/);
    },
  );

  it("gives the rollups no index besides their key", () => {
    const indexes = sqlite
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'index' AND tbl_name IN (${ROLLUP_TABLES.map(() => "?").join(", ")})`,
      )
      .pluck()
      .all(...ROLLUP_TABLES);
    expect(indexes).toEqual([]);
  });

  it("numbers every new monitor, and its checks go with it", () => {
    expect(sqlOf("monitor_num_assign")).toMatch(/AFTER INSERT ON `monitor`/);
    db.insert(user)
      .values({ id: "u1", name: "Owner", email: "owner@example.com" })
      .run();
    db.insert(statusPage)
      .values({ id: "p1", userId: "u1", name: "Example", slug: "example" })
      .run();
    for (const id of ["a", "b", "c"])
      db.insert(monitor)
        .values({ id, pageId: "p1", name: id, url: "https://x.test" })
        .run();
    const nums = () =>
      db
        .select({ id: monitor.id, num: monitor.num })
        .from(monitor)
        .orderBy(monitor.id)
        .all();
    expect(nums()).toEqual([
      { id: "a", num: 1 },
      { id: "b", num: 2 },
      { id: "c", num: 3 },
    ]);
    for (const id of ["b", "c"])
      insertCheck(sqlite, {
        monitorId: id,
        ts: 1000,
        ok: 1,
        statusCode: 200,
        latencyMs: 40,
        error: null,
      });
    db.delete(monitor).where(eq(monitor.id, "c")).run();
    expect(
      sqlite
        .prepare(`SELECT monitor_num, ts, location FROM check_result`)
        .all(),
    ).toEqual([{ monitor_num: 2, ts: 1000, location: "" }]);
    db.insert(monitor)
      .values({ id: "d", pageId: "p1", name: "d", url: "https://x.test" })
      .run();
    expect(nums().at(-1)).toEqual({ id: "d", num: 3 });

    // Deleted with foreign keys off, as the sqlite3 shell does, a monitor
    // leaves its rows; the next monitor does not take its number.
    insertCheck(sqlite, {
      monitorId: "d",
      ts: 2000,
      ok: 0,
      statusCode: null,
      latencyMs: null,
      error: "timeout",
    });
    sqlite.pragma("foreign_keys = OFF");
    sqlite.prepare(`DELETE FROM monitor WHERE id = 'd'`).run();
    sqlite.pragma("foreign_keys = ON");
    db.insert(monitor)
      .values({ id: "e", pageId: "p1", name: "e", url: "https://x.test" })
      .run();
    expect(nums().at(-1)).toEqual({ id: "e", num: 4 });
  });
});
