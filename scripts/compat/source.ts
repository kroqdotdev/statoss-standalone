/**
 * Adds an alert source to the seeded database's first page and prints its
 * key, for scripts/compat/check.sh. The database must be one of the
 * journeys' (under .e2e/), never a real one.
 *
 *   DB_PATH=.e2e/compat.db pnpm exec tsx scripts/compat/source.ts
 */
import { openDb } from "@/db";
import { createSource } from "@/lib/on-call";

const path = process.env.DB_PATH ?? "";
if (!path.startsWith(".e2e/"))
  throw new Error(`DB_PATH must be under .e2e/, not ${path}`);
const { db } = openDb(path);
const made = createSource(
  db,
  { id: "p1", userId: "u1" },
  { name: "Compatibility check" },
  Date.now(),
  10,
);
if ("error" in made) throw new Error(made.error);
console.log(made.key);
