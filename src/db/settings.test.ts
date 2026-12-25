import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSetting, setting } from "@/lib/settings";
import { openDb } from "./index";
import { serverSetting, user } from "./schema";
import { clearSetting, saveSetting } from "./settings";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "statoss-settings-"));
  vi.stubEnv("CONFIG_PATH", join(dir, "config.yaml"));
  vi.stubEnv("DOWN_AFTER", "");
  vi.stubEnv("CANARY_URLS", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  openDb(":memory:").sqlite.close();
  rmSync(dir, { recursive: true });
});

describe("settings saved in the dashboard", () => {
  it("count at once, and still after the database is opened again", () => {
    const path = join(dir, "statoss.db");
    const { sqlite, db } = openDb(path);
    db.insert(user).values({ id: "u1", name: "O", email: "o@x" }).run();
    expect(saveSetting(db, "downAfter", "5", "u1", 1000)).toEqual({ value: 5 });
    expect(resolveSetting("downAfter")).toEqual({
      value: 5,
      origin: "dashboard",
    });
    sqlite.close();

    // Another database, without any, and then the first one again.
    openDb(":memory:").sqlite.close();
    expect(setting("downAfter")).toBe(2);
    const again = openDb(path);
    expect(setting("downAfter")).toBe(5);
    expect(again.db.select().from(serverSetting).all()).toEqual([
      { key: "downAfter", value: "5", updatedAt: 1000, updatedBy: "u1" },
    ]);
    again.sqlite.close();
  });

  it("are replaced, and give way to the default once cleared", () => {
    const { db } = openDb(":memory:");
    saveSetting(db, "downAfter", 5, null, 1000);
    saveSetting(db, "downAfter", 7, null, 2000);
    expect(setting("downAfter")).toBe(7);
    clearSetting(db, "downAfter");
    expect(resolveSetting("downAfter").origin).toBe("default");
  });

  it("are refused when they are not a value of the setting", () => {
    const { db } = openDb(":memory:");
    expect(saveSetting(db, "downAfter", "often", null, 0)).toHaveProperty(
      "error",
    );
    expect(db.select().from(serverSetting).all()).toEqual([]);
  });

  it("keep a list, an empty one too", () => {
    const { db } = openDb(":memory:");
    saveSetting(
      db,
      "canaryUrls",
      ["https://a.test", "https://b.test"],
      null,
      0,
    );
    expect(setting("canaryUrls")).toEqual(["https://a.test", "https://b.test"]);
    saveSetting(db, "canaryUrls", [], null, 0);
    expect(setting("canaryUrls")).toEqual([]);
  });

  it("give way to the environment", () => {
    const { db } = openDb(":memory:");
    saveSetting(db, "downAfter", 5, null, 0);
    vi.stubEnv("DOWN_AFTER", "3");
    expect(resolveSetting("downAfter")).toEqual({
      value: 3,
      origin: "environment",
    });
  });
});
