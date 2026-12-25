import { describe, expect, it } from "vitest";
import { changeOf } from "./Figure";

describe("changeOf", () => {
  it("says how many more or fewer than the time before, with its direction", () => {
    expect(changeOf(289, 163, "the day before")).toEqual({
      dir: "up",
      text: "126 more than the day before",
    });
    expect(changeOf(40, 1240, "the day before")).toEqual({
      dir: "down",
      text: "1,200 fewer than the day before",
    });
  });

  it("says there was none before, rather than how many more than none", () => {
    expect(changeOf(685, 0, "the 14 days before")).toEqual({
      dir: "up",
      text: "None the 14 days before",
    });
  });

  it("says the same without a direction", () => {
    expect(changeOf(7, 7, "the week before")).toEqual({
      dir: "same",
      text: "The same as the week before",
    });
  });

  it("counts with the formatter it is given", () => {
    expect(
      changeOf(12_000, 2_000, "the day before", (n) => `${n / 1000}k`),
    ).toEqual({ dir: "up", text: "10k more than the day before" });
  });
});
