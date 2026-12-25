import { describe, expect, it } from "vitest";
import { laneCell } from "@/components/status/CheckStrip";

describe("a lane cell", () => {
  it("is red while the region was down in it, whatever else", () => {
    expect(laneCell(1000, 5, 2)).toBe("down");
    expect(laneCell(0, 2, 2)).toBe("down");
  });

  it("shades failed runs that took nothing down by their share", () => {
    // One failed run in a day of one-minute checks from one region of four.
    expect(laneCell(359, 1, 0)).toBe(0);
    expect(laneCell(1439, 1, 0)).toBe(0);
    expect(laneCell(358, 2, 0)).toBe(1);
    expect(laneCell(350, 10, 0)).toBe(2);
    expect(laneCell(340, 20, 0)).toBe(3);
    // A five-minute bucket with its one run failed.
    expect(laneCell(0, 1, 0)).toBe(3);
  });

  it("is green when all passed and empty without checks", () => {
    expect(laneCell(12, 0, 0)).toBe("up");
    expect(laneCell(0, 0, 0)).toBe("none");
  });
});
