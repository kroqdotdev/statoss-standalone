import { openDb } from "@/db";
import { monitor, statusPage, user } from "@/db/schema";

/**
 * An in-memory database with the full schema and one page with one monitor,
 * so tests can insert checks without tripping the foreign keys.
 */
export function testDb(monitorId = "m1") {
  const { sqlite, db } = openDb(":memory:");
  db.insert(user)
    .values({ id: "u1", name: "Owner", email: "owner@example.com" })
    .run();
  db.insert(statusPage)
    .values({ id: "p1", userId: "u1", name: "Example", slug: "example" })
    .run();
  db.insert(monitor)
    .values({
      id: monitorId,
      pageId: "p1",
      name: "Main site",
      url: "https://example.com",
    })
    .run();
  return { sqlite, db };
}

/**
 * Every row of every table as one string, to see that a call changed
 * nothing. `ignore` names columns per table that may change anyway.
 */
export function snapshotDb(
  sqlite: ReturnType<typeof openDb>["sqlite"],
  ignore: Record<string, string[]> = {},
): string {
  const tables = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' ORDER BY name",
    )
    .all() as { name: string }[];
  return JSON.stringify(
    tables.map(({ name }) => {
      const columns = (
        sqlite.prepare(`PRAGMA table_info("${name}")`).all() as {
          name: string;
        }[]
      )
        .map((c) => c.name)
        .filter((c) => !ignore[name]?.includes(c))
        .map((c) => `"${c}"`)
        .join(", ");
      // Some tables have no rowid; the rows are sorted here instead.
      const rows = sqlite
        .prepare(`SELECT ${columns} FROM "${name}"`)
        .raw()
        .all()
        .map((row) => JSON.stringify(row))
        .sort();
      return [name, rows];
    }),
  );
}
