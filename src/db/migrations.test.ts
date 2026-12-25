import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { is } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./index";
import * as schema from "./schema";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

const TABLES = Object.values(schema)
  .filter((value) => is(value, SQLiteTable))
  .map((table) => getTableConfig(table));

function migrated(): Database.Database {
  const sqlite = new Database(":memory:");
  migrate(drizzle(sqlite), { migrationsFolder: "./drizzle" });
  return sqlite;
}

const namesOf = (sqlite: Database.Database, type: string) =>
  sqlite
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = ? AND sql IS NOT NULL
         AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_\\_%' ESCAPE '\\'
       ORDER BY name`,
    )
    .pluck()
    .all(type) as string[];

describe("the migrations", () => {
  it("make an empty file a database, and leave it alone the second time", () => {
    const dir = mkdtempSync(join(tmpdir(), "statoss-db-"));
    dirs.push(dir);
    const path = join(dir, "statoss.db");
    const objects = () => {
      const { sqlite } = openDb(path);
      const found = sqlite
        .prepare("SELECT type, name, sql FROM sqlite_master ORDER BY 1, 2")
        .all();
      const ran = sqlite
        .prepare("SELECT count(*) FROM __drizzle_migrations")
        .pluck()
        .get();
      sqlite.close();
      return { found, ran };
    };
    const first = objects();
    expect(first.found.length).toBeGreaterThan(TABLES.length);
    expect(objects()).toEqual(first);
  });

  it("keep the rows that are there when they run again", () => {
    const sqlite = migrated();
    sqlite.exec(
      "INSERT INTO user (id, name, email) VALUES ('u1', 'Owner', 'o@x.test')",
    );
    migrate(drizzle(sqlite), { migrationsFolder: "./drizzle" });
    expect(sqlite.prepare("SELECT id FROM user").pluck().all()).toEqual(["u1"]);
  });
});

/**
 * A change of schema.ts without its migration (`pnpm db:generate`), or a
 * migration that says something else, such as an added column whose
 * reference lost its ON DELETE, which drizzle-kit leaves out.
 */
describe("the database the migrations make", () => {
  const sqlite = migrated();

  it("has the schema's tables and indexes, and no others", () => {
    expect(namesOf(sqlite, "table")).toEqual(TABLES.map((t) => t.name).sort());
    const indexes = TABLES.flatMap((t) => [
      ...t.indexes.map((i) => i.config.name),
      ...t.columns.flatMap((c) =>
        c.isUnique && c.uniqueName ? [c.uniqueName] : [],
      ),
    ]);
    expect(namesOf(sqlite, "index")).toEqual(indexes.sort());
  });

  it.each(TABLES.map((t) => [t.name, t] as const))(
    "has %s as the schema says",
    (name, table) => {
      const columns = sqlite.pragma(`table_info("${name}")`) as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }>;
      const inKey = new Set(
        table.primaryKeys.flatMap((k) => k.columns.map((c) => c.name)),
      );
      const byName = (a: { name: string }, b: { name: string }) =>
        a.name < b.name ? -1 : 1;
      expect(
        columns
          .map((c) => ({
            name: c.name,
            type: c.type.toLowerCase(),
            required: c.notnull === 1,
            default: c.dflt_value !== null,
            key: c.pk > 0,
          }))
          .sort(byName),
      ).toEqual(
        table.columns
          .map((c) => ({
            name: c.name,
            type: c.getSQLType(),
            required: c.notNull,
            default: c.default !== undefined,
            key: c.primary || inKey.has(c.name),
          }))
          .sort(byName),
      );

      const references = sqlite.pragma(`foreign_key_list("${name}")`) as Array<{
        from: string;
        table: string;
        to: string;
        on_delete: string;
      }>;
      expect(
        references
          .map(
            (r) =>
              `${r.from} > ${r.table}.${r.to} ${r.on_delete.toLowerCase()}`,
          )
          .sort(),
      ).toEqual(
        table.foreignKeys
          .map((key) => {
            const r = key.reference();
            return `${r.columns[0].name} > ${getTableConfig(r.foreignTable).name}.${r.foreignColumns[0].name} ${key.onDelete ?? "no action"}`;
          })
          .sort(),
      );
    },
  );
});
