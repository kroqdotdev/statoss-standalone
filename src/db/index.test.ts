import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSqlite, openDb } from "./index";
import { user } from "./schema";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const dirs: string[] = [];

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "statoss-db-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  globals.__statossDb?.sqlite.close();
  globals.__statossDb = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

describe("opening the database", () => {
  it("makes the folder it is in, and the file in WAL mode", () => {
    const path = join(folder(), "data", "deeper", "statoss.db");
    const { sqlite } = openDb(path);
    expect(existsSync(path)).toBe(true);
    expect(sqlite.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
    sqlite.close();
  });

  it("changes nothing on a READ_ONLY server", () => {
    const path = join(folder(), "statoss.db");
    const first = openDb(path);
    first.db.insert(user).values({ id: "u1", name: "O", email: "o@x" }).run();
    first.sqlite.close();

    vi.stubEnv("READ_ONLY", "1");
    const { sqlite, db } = openDb(path);
    expect(db.select({ id: user.id }).from(user).all()).toEqual([{ id: "u1" }]);
    expect(() => db.delete(user).run()).toThrow(/readonly/);
    sqlite.close();
  });

  it("leaves the real file alone during next build", () => {
    const path = join(folder(), "data", "statoss.db");
    vi.stubEnv("DB_PATH", path);
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    globals.__statossDb = undefined;
    expect(getSqlite().name).toBe(":memory:");
    expect(existsSync(path)).toBe(false);
  });
});
