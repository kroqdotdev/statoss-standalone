import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverLimits } from "./server-limits";
import {
  isSettingKey,
  keepStoredValues,
  readSetting,
  resolveSetting,
  setting,
  SETTINGS,
  unknownFileSettings,
  type SettingKey,
} from "./settings";

let dir: string;
let config: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "statoss-settings-"));
  config = join(dir, "config.yaml");
  vi.stubEnv("CONFIG_PATH", config);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  keepStoredValues([]);
  rmSync(dir, { recursive: true });
});

describe("where a setting comes from", () => {
  it("is the environment, then the file, then the dashboard, then the default", () => {
    expect(resolveSetting("maxPages")).toEqual({
      value: SETTINGS.maxPages.default,
      origin: "default",
    });
    keepStoredValues([{ key: "maxPages", value: "3" }]);
    expect(resolveSetting("maxPages")).toEqual({
      value: 3,
      origin: "dashboard",
    });
    writeFileSync(config, "settings:\n  maxPages: 20\n");
    expect(resolveSetting("maxPages")).toEqual({ value: 20, origin: "file" });
    vi.stubEnv("MAX_PAGES", "100");
    expect(resolveSetting("maxPages")).toEqual({
      value: 100,
      origin: "environment",
    });
    expect(serverLimits().pages).toBe(100);
  });

  it("takes an empty variable for one that is not set", () => {
    vi.stubEnv("MAX_PAGES", "");
    keepStoredValues([{ key: "maxPages", value: "3" }]);
    expect(setting("maxPages")).toBe(3);
  });

  it("reads the file again once it changes, and does without it when it goes", () => {
    writeFileSync(config, "settings:\n  appName: Acme\n");
    expect(setting("appName")).toBe("Acme");
    writeFileSync(config, "settings:\n  appName: Northwind\n");
    expect(setting("appName")).toBe("Northwind");
    rmSync(config);
    expect(setting("appName")).toBe("StatOSS");
  });

  it("keeps what the file said while an edit of it does not parse", () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(config, "settings:\n  maxPages: 20\n");
    expect(setting("maxPages")).toBe(20);
    writeFileSync(config, "settings: [maxPages: {\n");
    expect(setting("maxPages")).toBe(20);
    expect(setting("maxPages")).toBe(20);
    // Said once, not at every read.
    expect(said).toHaveBeenCalledTimes(1);
  });

  it("passes over a value that will not do, says so once, and asks the next", () => {
    const said = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("MAX_TEAM", "many");
    keepStoredValues([{ key: "maxTeam", value: "5" }]);
    expect(resolveSetting("maxTeam")).toEqual({
      value: 5,
      origin: "dashboard",
    });
    setting("maxTeam");
    expect(said).toHaveBeenCalledTimes(1);
    expect(said.mock.calls[0][0]).toContain("Ignored from the environment.");
  });

  it("names what the file sets that means nothing", () => {
    writeFileSync(config, "settings:\n  maxPages: 20\n  maxPagez: 3\n");
    expect(unknownFileSettings()).toEqual(["maxPagez"]);
    expect(isSettingKey("maxPages")).toBe(true);
    expect(isSettingKey("toString")).toBe(false);
  });
});

describe("a value as given", () => {
  it("is read in the setting's own type", () => {
    for (const [key, given, value] of [
      ["maxPages", "12", 12],
      ["maxPages", 12, 12],
      ["poweredBy", "off", false],
      ["poweredBy", "Yes", true],
      ["poweredBy", false, false],
      ["signup", " open ", "open"],
      ["appName", " Acme ", "Acme"],
      ["canaryUrls", "https://a.test, ,https://b.test", 2],
      ["canaryUrls", ["https://a.test"], 1],
      ["canaryUrls", "", 0],
    ] as const) {
      const read = readSetting(key, given);
      const got = "value" in read ? read.value : read.error;
      expect(Array.isArray(got) ? got.length : got, `${key} ${given}`).toBe(
        value,
      );
    }
  });

  it("is refused outside its range, its choices or its length", () => {
    for (const [key, given] of [
      ["maxPages", "0"],
      ["maxPages", "1.5"],
      ["maxPages", ""],
      ["maxPages", SETTINGS.maxPages.max + 1],
      ["poweredBy", "perhaps"],
      ["signup", "closed"],
      ["appName", "a".repeat(41)],
      ["canaryUrls", [1]],
    ] as const)
      expect(readSetting(key, given), `${key} ${given}`).toHaveProperty(
        "error",
      );
  });
});

describe("the table", () => {
  it("has a default that its own rules take, and a variable of its own", () => {
    const names = new Set<string>();
    for (const key of Object.keys(SETTINGS) as SettingKey[]) {
      const { env, default: given } = SETTINGS[key];
      expect(readSetting(key, given), key).toEqual({ value: given });
      expect(names.has(env), env).toBe(false);
      names.add(env);
    }
  });
});

describe("the server's address", () => {
  it("is kept as an origin, and refuses what is not one", () => {
    expect(readSetting("address", "https://status.acme.test/")).toEqual({
      value: "https://status.acme.test",
    });
    expect(readSetting("address", "")).toEqual({ value: "" });
    for (const bad of ["status.acme.test", "ftp://acme.test", "javascript:1"])
      expect(readSetting("address", bad)).toHaveProperty("error");
  });
});
