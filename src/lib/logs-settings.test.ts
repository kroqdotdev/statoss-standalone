import { afterEach, describe, expect, it, vi } from "vitest";
import { logsSetting } from "@/db/schema";
import {
  cleanLogsSettings,
  LOGS_CAP_MIN_BYTES,
  LOGS_DEFAULT_CAP_BYTES,
  LOGS_DEFAULT_RETENTION_DAYS,
  logsCapMaxBytes,
  logsSettingsOf,
  saveLogsSettings,
} from "./logs-settings";
import { testDb } from "./test-db";

const T = Date.UTC(2026, 9, 8, 12, 34, 56);
const MIB = 1024 ** 2;

afterEach(() => vi.unstubAllEnvs());

describe("logs settings", () => {
  it("has the defaults until a team sets its own, then keeps what it set", () => {
    const { db } = testDb();
    expect(logsSettingsOf(db, "u1")).toEqual({
      dailyCapBytes: LOGS_DEFAULT_CAP_BYTES,
      retentionDays: LOGS_DEFAULT_RETENTION_DAYS,
    });
    expect(
      saveLogsSettings(
        db,
        "u1",
        "u1",
        { dailyCapBytes: 512 * MIB, retentionDays: 7 },
        T,
      ),
    ).toEqual({
      settings: { dailyCapBytes: 512 * MIB, retentionDays: 7 },
      before: {
        dailyCapBytes: LOGS_DEFAULT_CAP_BYTES,
        retentionDays: LOGS_DEFAULT_RETENTION_DAYS,
      },
    });
    saveLogsSettings(
      db,
      "u1",
      null,
      { dailyCapBytes: logsCapMaxBytes(), retentionDays: 30 },
      T + 1,
    );
    expect(logsSettingsOf(db, "u1")).toEqual({
      dailyCapBytes: logsCapMaxBytes(),
      retentionDays: 30,
    });
    expect(db.select().from(logsSetting).all()).toEqual([
      {
        teamId: "u1",
        dailyCapBytes: logsCapMaxBytes(),
        retentionDays: 30,
        updatedAt: T + 1,
        updatedBy: null,
      },
    ]);
  });

  it("takes the highest cap from the server's setting", () => {
    const { db } = testDb();
    expect(logsCapMaxBytes()).toBe(10 * 1024 ** 3);
    vi.stubEnv("LOGS_MAX_DAILY_MB", "500");
    expect(logsCapMaxBytes()).toBe(500 * MIB);
    // Below the usual start, a team starts at the most it may have.
    expect(logsSettingsOf(db, "u1").dailyCapBytes).toBe(500 * MIB);
    expect(
      cleanLogsSettings({ dailyCapBytes: 501 * MIB, retentionDays: 14 }),
    ).toEqual({ error: "The cap is 10 to 500 MB a day." });
  });

  it("refuses a cap outside its range and a retention not offered", () => {
    for (const [given, error] of [
      [
        { dailyCapBytes: LOGS_CAP_MIN_BYTES - 1, retentionDays: 14 },
        "The cap is 10 to 10,240 MB a day.",
      ],
      [
        { dailyCapBytes: logsCapMaxBytes() + 1, retentionDays: 14 },
        "The cap is 10 to 10,240 MB a day.",
      ],
      [
        { dailyCapBytes: Number.NaN, retentionDays: 14 },
        "The cap is 10 to 10,240 MB a day.",
      ],
      [
        { dailyCapBytes: 100 * MIB, retentionDays: 10 },
        "Lines are kept 3, 7, 14 or 30 days.",
      ],
    ] as const)
      expect(cleanLogsSettings(given)).toEqual({ error });
    const { db } = testDb();
    expect(
      saveLogsSettings(
        db,
        "u1",
        "u1",
        { dailyCapBytes: 1, retentionDays: 14 },
        T,
      ),
    ).toEqual({ error: "The cap is 10 to 10,240 MB a day." });
    expect(db.select().from(logsSetting).all()).toEqual([]);
  });
});
