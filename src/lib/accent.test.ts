import { describe, expect, it } from "vitest";
import { accentShades, contrast, nearSignal } from "./accent";

describe("an owner's accent", () => {
  it("keeps a colour that already reads, and darkens or lightens one that does not", () => {
    // Plum reads on paper as it is, and needs lifting on charcoal.
    expect(accentShades("#6b2d5c").day).toBe("#6b2d5c");
    // An amber link on paper and a navy one on charcoal.
    const amber = accentShades("#f5a623");
    const navy = accentShades("#1b2a4a");
    for (const bg of ["#f5f5f2", "#ffffff"])
      expect(contrast(amber.day, bg)).toBeGreaterThanOrEqual(4.5);
    for (const bg of ["#121312", "#1a1c1a"])
      expect(contrast(navy.night, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#f5a623", "#f5f5f2")).toBeLessThan(2.5);
    // Toward black keeps the hue: the channels shrink in proportion.
    const [r, g] = [1, 3].map((i) => parseInt(amber.day.slice(i, i + 2), 16));
    expect(r / g).toBeCloseTo(0xf5 / 0xa6, 1);
  });

  it("says when it sits next to a signal colour", () => {
    expect(nearSignal("#5666fa")).toBe("slow checks");
    expect(nearSignal("#dc2626")).toBe("failed checks");
    expect(nearSignal("#6b2d5c")).toBeNull();
    expect(nearSignal("#000000")).toBeNull();
    expect(nearSignal("")).toBeNull();
  });
});
