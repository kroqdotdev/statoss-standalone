import { eq } from "drizzle-orm";
import {
  keepStoredValues,
  readSetting,
  type AnyValue,
  type SettingKey,
} from "@/lib/settings";
import type { Db } from "./index";
import { serverSetting } from "./schema";

/**
 * The settings saved in the dashboard. They are kept in memory for
 * setting() (src/lib/settings.ts), read when the database opens and again
 * after each change here, so a change counts at once.
 */
export function loadStoredSettings(db: Db): void {
  keepStoredValues(
    db
      .select({ key: serverSetting.key, value: serverSetting.value })
      .from(serverSetting)
      .all(),
  );
}

/** As the column holds it, in a form readSetting takes back. */
function asText(value: AnyValue): string {
  return Array.isArray(value) ? value.join(",") : String(value);
}

/** Saves a setting, or says why the value is not one. */
export function saveSetting(
  db: Db,
  key: SettingKey,
  given: unknown,
  userId: string | null,
  now: number,
): { value: AnyValue } | { error: string } {
  const read = readSetting(key, given);
  if ("error" in read) return read;
  const row = {
    value: asText(read.value),
    updatedAt: now,
    updatedBy: userId,
  };
  db.insert(serverSetting)
    .values({ key, ...row })
    .onConflictDoUpdate({ target: serverSetting.key, set: row })
    .run();
  loadStoredSettings(db);
  return read;
}

/** Forgets the dashboard's value, which leaves the setting to its default. */
export function clearSetting(db: Db, key: SettingKey): void {
  db.delete(serverSetting).where(eq(serverSetting.key, key)).run();
  loadStoredSettings(db);
}
