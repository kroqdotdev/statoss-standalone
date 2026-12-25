import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { serverSetting } from "@/db/schema";

/**
 * Admins made without ADMIN_EMAILS: the file's `admin:`, and whoever
 * `pnpm admin make-admin` names. Kept as one row beside the settings, which
 * is not a setting of its own: the dashboard does not list it.
 */

const KEY = "admins";

export function namedAdmins(db: Db): string[] {
  const row = db
    .select({ value: serverSetting.value })
    .from(serverSetting)
    .where(eq(serverSetting.key, KEY))
    .get();
  return row ? row.value.split(",").filter(Boolean) : [];
}

function save(db: Db, admins: string[], now: number): void {
  const row = { value: admins.join(","), updatedAt: now };
  db.insert(serverSetting)
    .values({ key: KEY, ...row })
    .onConflictDoUpdate({ target: serverSetting.key, set: row })
    .run();
}

/** Makes an address an admin's, beside the others. */
export function nameAdmin(db: Db, email: string, now: number): void {
  const address = email.toLowerCase();
  const held = namedAdmins(db);
  if (!held.includes(address)) save(db, [...held, address], now);
}

/** Takes an address off again, when the account has another one now. */
export function forgetAdmin(db: Db, email: string, now: number): void {
  const held = namedAdmins(db);
  const left = held.filter((a) => a !== email.toLowerCase());
  if (left.length < held.length) save(db, left, now);
}
