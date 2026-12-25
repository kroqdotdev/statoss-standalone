import { describe, expect, it } from "vitest";
import { told } from "./PulseBand";

describe("the band for a screen reader", () => {
  it("says no checks yet when no slot has a check", () => {
    expect(told(Array(144).fill("n"))).toBe("no checks yet");
  });

  it("says all up only when some slot has a check and none had trouble", () => {
    expect(told(["n", "u", "u"])).toBe("all up");
  });

  it("counts the slots with trouble", () => {
    expect(told(["n", "u", "f", "s", "f"])).toBe(
      "failed checks in 2 of 5 ten-minute spells, slow checks in 1 of 5 ten-minute spells",
    );
  });
});
