import { describe, expect, it } from "vitest";
import { clampRange, rangesWithin } from "./ranges";

describe("ranges and retention", () => {
  it("offers only the ranges the server keeps history for", () => {
    expect(rangesWithin(7).map((r) => r.key)).toEqual(["24h", "7d"]);
    expect(rangesWithin(30).map((r) => r.key)).toEqual(["24h", "7d", "30d"]);
    expect(rangesWithin(90).map((r) => r.key)).toEqual([
      "24h",
      "7d",
      "30d",
      "90d",
    ]);
  });

  it("clamps a longer range to the longest one the server can fill", () => {
    expect(clampRange("90d", 7)).toBe("7d");
    expect(clampRange("90d", 30)).toBe("30d");
    expect(clampRange("7d", 7)).toBe("7d");
    expect(clampRange("90d", 90)).toBe("90d");
  });
});
