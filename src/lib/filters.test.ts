import { describe, expect, it } from "vitest";
import { chosenApps, DEFAULT_FILTER, filterQuery, readFilter } from "./filters";

const known = new Set(["a1", "a2", "a3"]);

describe("filterQuery", () => {
  it("carries only what differs from the default", () => {
    expect(filterQuery(DEFAULT_FILTER)).toBe("");
    expect(filterQuery({ apps: "my", env: null, range: "14d" })).toBe(
      "?apps=my",
    );
    expect(
      filterQuery({ apps: ["a1", "a2"], env: "production", range: "24h" }),
    ).toBe("?apps=a1%2Ca2&env=production&range=24h");
  });
});

describe("readFilter", () => {
  it("reads back what filterQuery wrote", () => {
    const f = { apps: ["a1", "a3"], env: "staging", range: "7d" } as const;
    const params = Object.fromEntries(
      new URLSearchParams(filterQuery({ ...f, apps: [...f.apps] })),
    );
    expect(readFilter(params, undefined, known)).toEqual({
      ...f,
      apps: ["a1", "a3"],
    });
  });

  it("takes the address over the cookie, field by field", () => {
    const cookie = JSON.stringify({ apps: "my", env: "staging", range: "30d" });
    expect(readFilter({ range: "1h" }, cookie, known)).toEqual({
      apps: "all",
      env: "staging",
      range: "1h",
    });
    expect(readFilter({ env: "" }, cookie, known).env).toBeNull();
  });

  it("never takes the apps from the cookie", () => {
    const cookie = JSON.stringify({ apps: ["a2"], env: null, range: "14d" });
    expect(readFilter({}, cookie, known).apps).toBe("all");
    expect(readFilter({}, JSON.stringify({ apps: "my" }), known).apps).toBe(
      "all",
    );
  });

  it("drops apps it does not know, and falls back to all", () => {
    expect(readFilter({ apps: "a1,zz" }, undefined, known).apps).toEqual([
      "a1",
    ]);
    expect(readFilter({ apps: "zz" }, undefined, known).apps).toBe("all");
  });

  it("takes the apps from the address alone, the rest from the cookie too", () => {
    const cookie = JSON.stringify({
      apps: ["a2"],
      env: "staging",
      range: "30d",
    });
    expect(readFilter({}, cookie, known)).toEqual({
      apps: "all",
      env: "staging",
      range: "30d",
    });
    expect(readFilter({ apps: "a1" }, cookie, known).apps).toEqual(["a1"]);
    expect(readFilter({ apps: "my" }, cookie, known).apps).toBe("my");
    // An app of another project is not among the project's: dropped.
    expect(readFilter({ apps: "a2" }, cookie, new Set(["a1"])).apps).toBe(
      "all",
    );
  });

  it("ignores a broken cookie and unknown ranges", () => {
    expect(readFilter({ range: "2y" }, "{not json", known)).toEqual(
      DEFAULT_FILTER,
    );
    expect(readFilter({}, '"a string"', known)).toEqual(DEFAULT_FILTER);
  });
});

describe("chosenApps", () => {
  const all = ["a1", "a2", "a3"];
  it("means every app, the starred ones, or the picked ones", () => {
    expect(chosenApps(DEFAULT_FILTER, all, new Set())).toEqual(all);
    expect(
      chosenApps({ ...DEFAULT_FILTER, apps: "my" }, all, new Set(["a2"])),
    ).toEqual(["a2"]);
    expect(
      chosenApps({ ...DEFAULT_FILTER, apps: ["a3", "a1"] }, all, new Set()),
    ).toEqual(["a1", "a3"]);
  });
});
