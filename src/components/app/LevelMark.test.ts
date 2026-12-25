import { describe, expect, it } from "vitest";
import { SEVERITY_RANGES } from "@/lib/app-schema";
import { markShape } from "./LevelMark";

describe("a level's mark", () => {
  it("draws every severity range in a shape of its own, but debug and trace", () => {
    const shapes = SEVERITY_RANGES.map((r) => markShape(r.like));
    expect(shapes).toEqual([
      "square",
      "circle",
      "triangle",
      "diamond",
      "ring",
      "ring",
    ]);
    // The three the Sentry list knows apart by shape.
    expect(markShape("warning")).toBe("triangle");
    expect(markShape("error")).toBe("circle");
    expect(markShape("fatal")).toBe("square");
    // Anything else ranks as an error.
    expect(markShape("whatever")).toBe("circle");
  });
});
