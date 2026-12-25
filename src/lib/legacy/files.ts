import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";

/**
 * Finding the database of a standalone release from before the dashboard
 * (0.5 and older), and opening it without changing it. That file is a
 * person's history and their way back to the old version.
 */

/** Where the container kept it. */
const CONTAINER_DB = "/data/status.db";

/** Opens a file for reading alone; `close` also removes a copy that was needed. */
export function openReadOnly(path: string): {
  db: Database.Database;
  close(): void;
} {
  let direct: Database.Database | undefined;
  try {
    direct = new Database(path, { readonly: true, fileMustExist: true });
    // Reads the file: opening alone does not.
    direct.prepare("SELECT COUNT(*) FROM sqlite_master").get();
    const db = direct;
    return { db, close: () => db.close() };
  } catch {
    direct?.close();
  }
  // A write-ahead log cannot be read from a folder that is mounted
  // read-only. A copy of both files can.
  const dir = mkdtempSync(join(tmpdir(), "statoss-legacy-"));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  try {
    const copy = join(dir, "status.db");
    copyFileSync(path, copy);
    if (existsSync(/* turbopackIgnore: true */ `${path}-wal`))
      copyFileSync(`${path}-wal`, `${copy}-wal`);
    const db = new Database(copy, { fileMustExist: true });
    db.prepare("SELECT COUNT(*) FROM sqlite_master").get();
    return {
      db,
      close() {
        db.close();
        remove();
      },
    };
  } catch (err) {
    remove();
    throw err;
  }
}

/** The columns of each table, by table. */
export function columnsOf(db: Database.Database, table: string): Set<string> {
  return new Set(
    (
      db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Array<{
        name: string;
      }>
    ).map((c) => c.name),
  );
}

/** Whether a file is a database of a release from before the dashboard. */
export function isLegacyDb(path: string): boolean {
  if (path === ":memory:" || !existsSync(/* turbopackIgnore: true */ path))
    return false;
  let opened: ReturnType<typeof openReadOnly>;
  try {
    opened = openReadOnly(path);
  } catch {
    // Not a database, or not ours to read: it is not one to bring over.
    return false;
  }
  try {
    return (
      columnsOf(opened.db, "checks").has("site") &&
      columnsOf(opened.db, "status_page").size === 0
    );
  } finally {
    opened.close();
  }
}

/**
 * When DB_PATH points at an old file, as a compose file from then has it,
 * the new database goes in a file next to it and the old one is read from.
 * Nothing is ever written over it.
 */
export function settleDbPath(log: (message: string) => void = say): void {
  const given = process.env.DB_PATH;
  if (!given || !isLegacyDb(given)) return;
  const name =
    basename(given) === "statoss.db" ? "statoss-new.db" : "statoss.db";
  const path = join(dirname(given), name);
  process.env.LEGACY_DB_PATH ??= given;
  process.env.DB_PATH = path;
  log(
    `DB_PATH points at ${given}, the database of an older release. It is left as it is; this version keeps its data in ${path}. Set DB_PATH to ${path} to stop seeing this.`,
  );
}

/** The old files to look for, the first that is one being it. */
export function findLegacyDb(): string | null {
  const own = process.env.DB_PATH || "./data/statoss.db";
  const places = [
    ...(process.env.LEGACY_DB_PATH ? [process.env.LEGACY_DB_PATH] : []),
    ...(own === ":memory:"
      ? []
      : [join(dirname(own), "status.db"), CONTAINER_DB]),
  ];
  return (
    places.find(
      (p) =>
        resolve(/* turbopackIgnore: true */ p) !==
          resolve(/* turbopackIgnore: true */ own) && isLegacyDb(p),
    ) ?? null
  );
}

export function say(message: string): void {
  console.log(`[legacy] ${message}`);
}
