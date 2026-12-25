import { describe, expect, it } from "vitest";
import {
  describeRepeat,
  repeatDays,
  startsBetween,
  zonedTime,
  type SeriesTimes,
} from "./repeats";

const iso = (ts: number) => new Date(ts).toISOString().replace(".000", "");
const at = (text: string) => Date.parse(text);
const YEAR = 366 * 24 * 60 * 60_000;

function starts(series: SeriesTimes, count: number, after = 0): string[] {
  return startsBetween(
    series,
    after,
    series.firstStartsAt + 2 * YEAR,
    count,
  ).map(iso);
}

describe("when repeating maintenance falls", () => {
  it("keeps a weekly window at its wall-clock time across daylight saving", () => {
    const series: SeriesTimes = {
      cadence: "weekly",
      zone: "Europe/Copenhagen",
      firstStartsAt: at("2026-10-18T01:00:00Z"),
    };
    // 03:00 in Copenhagen each Sunday: summer time, then winter time.
    expect(starts(series, 3, series.firstStartsAt - 1)).toEqual([
      "2026-10-18T01:00:00Z",
      "2026-10-25T02:00:00Z",
      "2026-11-01T02:00:00Z",
    ]);
    expect(describeRepeat(series)).toBe(
      "Every week on Sunday at 03:00 Copenhagen time",
    );
  });

  it("moves a time the clocks skip on by the jump", () => {
    // 02:30 does not happen in Copenhagen on 28 March 2027.
    expect(iso(zonedTime(2027, 2, 28, 2, 30, "Europe/Copenhagen"))).toBe(
      "2027-03-28T01:30:00Z",
    );
    expect(iso(zonedTime(2027, 2, 21, 2, 30, "Europe/Copenhagen"))).toBe(
      "2027-03-21T01:30:00Z",
    );
    expect(iso(zonedTime(2027, 3, 4, 2, 30, "Europe/Copenhagen"))).toBe(
      "2027-04-04T00:30:00Z",
    );
    // West of UTC too.
    expect(iso(zonedTime(2026, 10, 8, 9, 0, "America/New_York"))).toBe(
      "2026-11-08T14:00:00Z",
    );
  });

  it("puts a monthly date a month does not have on its last day", () => {
    const series: SeriesTimes = {
      cadence: "monthly",
      zone: "UTC",
      firstStartsAt: at("2027-01-31T10:00:00Z"),
    };
    expect(starts(series, 4, series.firstStartsAt - 1)).toEqual([
      "2027-01-31T10:00:00Z",
      "2027-02-28T10:00:00Z",
      "2027-03-31T10:00:00Z",
      "2027-04-30T10:00:00Z",
    ]);
    expect(repeatDays("monthly", series.firstStartsAt, "UTC")).toBe(
      "Every month on the 31st",
    );
  });

  it("finds the second Tuesday, and the last Friday, of each month", () => {
    const tuesday: SeriesTimes = {
      cadence: "monthly-weekday",
      zone: "UTC",
      firstStartsAt: at("2026-10-13T22:00:00Z"),
    };
    expect(starts(tuesday, 4, tuesday.firstStartsAt - 1)).toEqual([
      "2026-10-13T22:00:00Z",
      "2026-11-10T22:00:00Z",
      "2026-12-08T22:00:00Z",
      "2027-01-12T22:00:00Z",
    ]);
    expect(describeRepeat(tuesday)).toBe(
      "Every month on the second Tuesday at 22:00 UTC",
    );
    const friday: SeriesTimes = {
      cadence: "monthly-weekday",
      zone: "UTC",
      firstStartsAt: at("2026-10-30T06:00:00Z"),
    };
    expect(starts(friday, 3, friday.firstStartsAt - 1)).toEqual([
      "2026-10-30T06:00:00Z",
      "2026-11-27T06:00:00Z",
      "2026-12-25T06:00:00Z",
    ]);
    expect(repeatDays("monthly-weekday", friday.firstStartsAt, "UTC")).toBe(
      "Every month on the last Friday",
    );
  });

  it("stops looking at a time past what a date can hold", () => {
    const series: SeriesTimes = {
      cadence: "weekly",
      zone: "UTC",
      firstStartsAt: 8.64e15 - 60 * 60_000,
    };
    expect(startsBetween(series, 0, Infinity)).toEqual([]);
    expect(startsBetween(series, series.firstStartsAt - 1, 8.64e15)).toEqual([
      series.firstStartsAt,
    ]);
  });

  it("gives the starts after one moment and up to another, however long it has run", () => {
    const series: SeriesTimes = {
      cadence: "weekly",
      zone: "UTC",
      firstStartsAt: at("2020-01-05T02:00:00Z"),
    };
    expect(
      startsBetween(
        series,
        at("2026-10-04T02:00:00Z"),
        at("2026-10-18T02:00:00Z"),
      ).map(iso),
    ).toEqual(["2026-10-11T02:00:00Z", "2026-10-18T02:00:00Z"]);
    expect(
      startsBetween(
        series,
        at("2026-10-04T02:00:00Z"),
        at("2026-10-05T00:00:00Z"),
      ),
    ).toEqual([]);
  });
});
