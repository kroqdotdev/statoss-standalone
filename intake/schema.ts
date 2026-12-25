import { readFileSync } from "node:fs";
import type { ClickHouse } from "./clickhouse.ts";

/**
 * The tables, made by the intake as it starts, so an empty ClickHouse needs
 * no setup of its own. schema.sql is safe to run again, and runs at every
 * start: a new release brings its new columns with it.
 */

/** A file's statements: comments off, cut at the semicolons. */
export function statementsOf(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function readSchema(): string[] {
  return statementsOf(
    readFileSync(new URL("./schema.sql", import.meta.url), "utf8"),
  );
}

/** One statement may wait for a table's merges on a slow disk. */
const STATEMENT_TIMEOUT_MS = 60_000;

export async function makeTables(
  store: Pick<ClickHouse, "text">,
  statements: string[] = readSchema(),
): Promise<void> {
  for (const statement of statements)
    await store.text(statement, {}, STATEMENT_TIMEOUT_MS);
}
