import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import {
  drizzle,
  type BetterSQLite3Database,
} from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { env } from "@/lib/env";
import { ensureProjects } from "@/lib/projects";
import { assertSecretsKey } from "@/lib/secrets";
import * as tables from "./schema";
import * as relations from "./relations";
import { checkSecretsKey, sealStoredSecrets } from "./seal-secrets";
import { loadStoredSettings } from "./settings";

const schema = { ...tables, ...relations };

export type Db = BetterSQLite3Database<typeof schema>;

const MIGRATIONS = "./drizzle";

/**
 * Opens (or creates) the SQLite file and brings it up to date. Every migration
 * in ./drizzle is applied in order, so a fresh file and an old one both end
 * up with the current schema.
 */
export function openDb(path = env.dbPath): {
  sqlite: Database.Database;
  db: Db;
} {
  // Sealed columns cannot be read without the key: fail at start, not on
  // the first request that reads one. The key is checked against the
  // database once it is open.
  assertSecretsKey();
  // READ_ONLY: a copy of the database that this server shows and never
  // changes. No migrations and no pragmas that write.
  if (env.readOnly) {
    const sqlite = new Database(path, { readonly: true });
    sqlite.pragma("busy_timeout = 5000");
    checkSecretsKey(sqlite);
    const db = drizzle(sqlite, { schema });
    loadStoredSettings(db);
    return { sqlite, db };
  }
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const sqlite = new Database(path);
  sqlite.pragma("journal_mode = WAL");
  // In WAL mode NORMAL is safe against crashes of the process; a power cut
  // can lose the last few commits, which for check results is fine. FULL
  // costs an fsync per insert, over a millisecond each on a virtual disk.
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  // The daily prune writes a burst; without a limit the WAL keeps that
  // high-water mark on disk for good.
  sqlite.pragma("journal_size_limit = 67108864");
  // The status pages and the long ranges read the same pages over and
  // over: up to 128 MB of page cache (the default is 2 MB) and reads
  // through a memory map.
  sqlite.pragma("cache_size = -131072");
  sqlite.pragma("mmap_size = 268435456");
  const db = drizzle(sqlite, { schema });
  runMigrations(db);
  loadStoredSettings(db);
  // Asked by the proxy, which cannot import the database (src/proxy.ts).
  const pageDomain = sqlite.prepare(
    "SELECT 1 FROM status_page WHERE custom_domain = ?",
  );
  (
    globalThis as { __statossPageDomain?: (host: string) => boolean }
  ).__statossPageDomain = (host) => pageDomain.get(host) !== undefined;
  // Pages and apps from before projects, each into a project of its own.
  const placed = ensureProjects(db, Date.now());
  if (placed > 0)
    console.log(`[db] placed ${placed} pages and apps in projects`);
  const sealed = sealStoredSecrets(sqlite);
  if (sealed > 0) console.log(`[db] sealed ${sealed} stored secrets`);
  return { sqlite, db };
}

/**
 * Two processes can open the same new file at once (build workers, tests).
 * Both see the migrations as pending, and the slower one fails on a table
 * that now exists. A second attempt then finds the journal filled in.
 */
function runMigrations(db: Db): void {
  try {
    migrate(db, { migrationsFolder: MIGRATIONS });
  } catch (first) {
    try {
      migrate(db, { migrationsFolder: MIGRATIONS });
    } catch {
      throw first;
    }
  }
}

const globals = globalThis as {
  __statossDb?: { sqlite: Database.Database; db: Db };
};

/**
 * `next build` runs in the project's folder, where the file may be a real
 * one: whatever asks for a database there gets an empty one in memory.
 */
function handlePath(): string {
  return process.env.NEXT_PHASE === "phase-production-build"
    ? ":memory:"
    : env.dbPath;
}

function handle() {
  globals.__statossDb ??= openDb(handlePath());
  return globals.__statossDb;
}

/** The drizzle instance, for reads and writes of accounts, pages and monitors. */
export function getDrizzle(): Db {
  return handle().db;
}

/** The raw connection, for the check queries that use window functions. */
export function getSqlite(): Database.Database {
  return handle().sqlite;
}
