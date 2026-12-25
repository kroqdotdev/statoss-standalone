import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { logsSetting } from "@/db/schema";
import { setting } from "./settings";

/**
 * A team's daily cap and retention for logs, these unless it set its own.
 */
export const LOGS_DEFAULT_CAP_BYTES = 1024 ** 3;
export const LOGS_DEFAULT_RETENTION_DAYS = 14;
export const LOGS_RETENTION_CHOICES = [3, 7, 14, 30] as const;
/** The cap a team may set, at most: the server's setting. */
export function logsCapMaxBytes(): number {
  return setting("logsMaxDailyMegabytes") * 1024 ** 2;
}
/** And at least 10 MiB, so a cap is never zero by mistake. */
export const LOGS_CAP_MIN_BYTES = 10 * 1024 ** 2;

export interface LogsSettings {
  dailyCapBytes: number;
  retentionDays: number;
}

/** A team's logs settings, or the defaults when it has set none. */
export function logsSettingsOf(db: Db, teamId: string): LogsSettings {
  const row = db
    .select()
    .from(logsSetting)
    .where(eq(logsSetting.teamId, teamId))
    .get();
  return {
    dailyCapBytes:
      row?.dailyCapBytes ?? Math.min(LOGS_DEFAULT_CAP_BYTES, logsCapMaxBytes()),
    retentionDays: row?.retentionDays ?? LOGS_DEFAULT_RETENTION_DAYS,
  };
}

const MIB = 1024 ** 2;

/** Settings as given, checked, or why they cannot be saved. */
export function cleanLogsSettings(
  input: LogsSettings,
): LogsSettings | { error: string } {
  const cap = input.dailyCapBytes;
  const most = logsCapMaxBytes();
  if (!Number.isInteger(cap) || cap < LOGS_CAP_MIN_BYTES || cap > most)
    return {
      error: `The cap is ${LOGS_CAP_MIN_BYTES / MIB} to ${(most / MIB).toLocaleString("en")} MB a day.`,
    };
  if (
    !(LOGS_RETENTION_CHOICES as readonly number[]).includes(input.retentionDays)
  )
    return {
      error: `Lines are kept ${LOGS_RETENTION_CHOICES.slice(0, -1).join(", ")} or ${LOGS_RETENTION_CHOICES.at(-1)} days.`,
    };
  return { dailyCapBytes: cap, retentionDays: input.retentionDays };
}

/**
 * Sets a team's cap and retention, with what they were before. The caller
 * asks for the keys to be pushed, so intake hears within seconds.
 */
export function saveLogsSettings(
  db: Db,
  teamId: string,
  by: string | null,
  input: LogsSettings,
  now: number,
): { settings: LogsSettings; before: LogsSettings } | { error: string } {
  const clean = cleanLogsSettings(input);
  if ("error" in clean) return clean;
  const before = logsSettingsOf(db, teamId);
  db.insert(logsSetting)
    .values({ teamId, ...clean, updatedAt: now, updatedBy: by })
    .onConflictDoUpdate({
      target: logsSetting.teamId,
      set: { ...clean, updatedAt: now, updatedBy: by },
    })
    .run();
  return { settings: clean, before };
}
