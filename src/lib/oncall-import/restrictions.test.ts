import { describe, expect, it } from "vitest";
import { dailyGroup, restrictionGroups } from "./restrictions";

const DAY = 1440;

describe("restriction groups", () => {
  it("make weekday office hours one group", () => {
    const windows = [0, 1, 2, 3, 4].map((d) => ({
      start: d * DAY + 9 * 60,
      minutes: 8 * 60,
    }));
    expect(restrictionGroups(windows)).toEqual([
      { days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" },
    ]);
  });

  it("cut a weekend window at midnights, exactly", () => {
    // Friday 18:00 to Monday 09:00.
    const groups = restrictionGroups([
      { start: 4 * DAY + 18 * 60, minutes: 63 * 60 },
    ]);
    expect(groups).toEqual([
      { days: [1], start: "00:00", end: "09:00" },
      { days: [5], start: "18:00", end: "00:00" },
      { days: [6, 7], start: "00:00", end: "00:00" },
    ]);
  });

  it("wrap a window past the end of the week", () => {
    // Sunday 22:00 for four hours.
    expect(
      restrictionGroups([{ start: 6 * DAY + 22 * 60, minutes: 240 }]),
    ).toEqual([
      { days: [1], start: "00:00", end: "02:00" },
      { days: [7], start: "22:00", end: "00:00" },
    ]);
  });

  it("say always for the whole week, and nothing for no windows", () => {
    expect(restrictionGroups([{ start: 0, minutes: 7 * DAY }])).toBeNull();
    expect(
      restrictionGroups(
        [0, 1, 2, 3, 4, 5, 6].map((d) => ({ start: d * DAY, minutes: DAY })),
      ),
    ).toBeNull();
    expect(restrictionGroups([])).toEqual([]);
  });

  it("keep a nightly window as one group past midnight", () => {
    expect(dailyGroup(22 * 60, 8 * 60)).toEqual([
      { days: [1, 2, 3, 4, 5, 6, 7], start: "22:00", end: "06:00" },
    ]);
    expect(dailyGroup(0, DAY)).toBeNull();
  });
});
