import { describe, expect, it } from "vitest";
import {
  joinPlaces,
  describeError,
  formatDuration,
  formatExpiry,
  formatPercent,
  formatSpan,
  formatUtcClock,
  formatUtcDateTime,
  formatUtcDay,
  formatUtcStamp,
  formatWindow,
  isTimezone,
  timezoneGroups,
  timezones,
  pluralize,
} from "./format";

const NOW = Date.UTC(2024, 0, 10, 12, 0, 0);

describe("formatDuration", () => {
  it("rounds sub-minute spans up to one minute", () => {
    expect(formatDuration(5_000)).toBe("1 min");
  });
  it("drops zero remainders", () => {
    expect(formatDuration(60 * 60_000)).toBe("1 h");
    expect(formatDuration(48 * 60 * 60_000)).toBe("2 d");
    expect(formatDuration(50 * 60 * 60_000)).toBe("2 d 2 h");
  });
});

describe("formatSpan", () => {
  it("shows seconds under a minute and minutes above", () => {
    expect(formatSpan(400)).toBe("1 s");
    expect(formatSpan(42_000)).toBe("42 s");
    expect(formatSpan(60_000)).toBe("1 min");
    expect(formatSpan(125 * 60_000)).toBe("2 h 5 min");
  });
});

describe("formatUtcDateTime", () => {
  it("uses Today and Yesterday relative to now", () => {
    expect(formatUtcDateTime(NOW - 60_000, NOW)).toBe("Today 11:59");
    expect(formatUtcDateTime(Date.UTC(2024, 0, 9, 3, 10), NOW)).toBe(
      "Yesterday 03:10",
    );
    // Another year says which.
    expect(formatUtcDateTime(Date.UTC(2023, 11, 24, 8, 5), NOW)).toBe(
      "24 Dec 2023 08:05",
    );
    expect(formatUtcDateTime(Date.UTC(2024, 0, 2, 8, 5), NOW)).toBe(
      "2 Jan 08:05",
    );
  });

  it("gives a day its year only when it is not now's", () => {
    expect(formatUtcDay(Date.UTC(2025, 7, 12), "UTC", NOW)).toBe("12 Aug 2025");
    expect(formatUtcDay(Date.UTC(2024, 7, 12), "UTC", NOW)).toBe("12 Aug");
    expect(formatUtcDay(Date.UTC(2025, 7, 12))).toBe("12 Aug");
  });
});

describe("formatWindow", () => {
  it("writes the end's day only when it differs from the start's", () => {
    const at = (d: number, h: number, m = 0) => Date.UTC(2024, 0, d, h, m);
    expect(formatWindow(at(27, 18, 23), at(27, 20, 23), NOW)).toBe(
      "27 Jan, 18:23 to 20:23",
    );
    expect(formatWindow(at(10, 18), at(10, 20), NOW)).toBe(
      "today, 18:00 to 20:00",
    );
    expect(formatWindow(at(11, 22), at(12, 2), NOW)).toBe(
      "tomorrow, 22:00 to 12 Jan, 02:00",
    );
    // The same window a zone east of UTC, where it ends the next day.
    expect(formatWindow(at(27, 20), at(27, 23), NOW, "Europe/Copenhagen")).toBe(
      "27 Jan, 21:00 to 28 Jan, 00:00",
    );
  });
});

describe("formatPercent", () => {
  it("shows 100% exactly and two decimals otherwise", () => {
    expect(formatPercent(10, 10)).toBe("100%");
    expect(formatPercent(1439, 1440)).toBe("99.93%");
    expect(formatPercent(0, 0)).toBe("");
  });
});

describe("pluralize", () => {
  it("handles singular, plural and irregular forms", () => {
    expect(pluralize(1, "check")).toBe("1 check");
    expect(pluralize(1440, "check")).toBe("1,440 checks");
    expect(pluralize(2, "timeout")).toBe("2 timeouts");
  });
});

describe("describeError", () => {
  it("labels timeouts, HTTP statuses and connection causes", () => {
    expect(describeError("timeout")).toBe("Timed out");
    expect(describeError("unexpected status 503")).toBe("HTTP 503");
    expect(describeError("fetch failed (ECONNREFUSED)")).toBe(
      "Connection refused",
    );
    expect(describeError("fetch failed (ENOTFOUND)")).toBe("DNS lookup failed");
    expect(describeError("fetch failed")).toBe("Connection failed");
    expect(describeError(null)).toBe("Failed");
    expect(describeError("fetch failed (EPROTO)")).toBe("Connection failed");
    expect(describeError("connect to internal-db.local failed")).toBe("Failed");
  });
});

describe("time zones", () => {
  const ts = Date.UTC(2026, 8, 14, 23, 30);
  it("formats in UTC by default and in a named zone when asked", () => {
    expect(formatUtcClock(ts)).toBe("23:30");
    expect(formatUtcClock(ts, "Europe/Copenhagen")).toBe("01:30");
    expect(formatUtcDay(ts, "Europe/Copenhagen")).toBe("15 Sep");
    expect(formatUtcStamp(ts, "Europe/Copenhagen")).toBe(
      "2026-09-15 01:30 Europe/Copenhagen",
    );
    expect(formatUtcStamp(ts)).toBe("2026-09-14 23:30 UTC");
  });
  it("decides today and yesterday in the zone", () => {
    const now = Date.UTC(2026, 8, 15, 0, 30);
    expect(formatUtcDateTime(ts, now)).toBe("Yesterday 23:30");
    expect(formatUtcDateTime(ts, now, "Europe/Copenhagen")).toBe("Today 01:30");
  });
  it("knows which zones exist", () => {
    expect(isTimezone("UTC")).toBe(true);
    expect(isTimezone("Europe/Copenhagen")).toBe(true);
    expect(isTimezone("Mars/Olympus")).toBe(false);
  });
});

describe("joinPlaces", () => {
  it("joins plain places as a sentence and places with a country by a dot", () => {
    expect(joinPlaces(["Aarhus"])).toBe("Aarhus");
    expect(joinPlaces(["Aarhus", "Falkenstein", "Copenhagen"])).toBe(
      "Aarhus, Falkenstein and Copenhagen",
    );
    expect(joinPlaces(["Aarhus, Denmark", "Falkenstein, Germany"])).toBe(
      "Aarhus, Denmark · Falkenstein, Germany",
    );
  });
});

describe("formatExpiry", () => {
  it("gives the date with the year, and how far off it is", () => {
    const now = Date.UTC(2026, 8, 27, 12);
    expect(formatExpiry(Date.UTC(2026, 11, 12, 8), now)).toBe(
      "12 Dec 2026, in 75 days",
    );
    expect(formatExpiry(Date.UTC(2026, 8, 28, 13), now)).toBe(
      "28 Sep 2026, in 1 day",
    );
    expect(formatExpiry(Date.UTC(2026, 8, 27, 18), now)).toBe(
      "27 Sep 2026, today",
    );
    expect(formatExpiry(Date.UTC(2026, 8, 20), now)).toBe(
      "20 Sep 2026, 7 days ago",
    );
  });
});

describe("the time zone picker", () => {
  it("puts UTC first, groups the rest by region, and keeps a saved zone it lacks", () => {
    const groups = timezoneGroups(
      ["Europe/Copenhagen", "America/Argentina/Buenos_Aires", "Asia/Tokyo"],
      "Europe/Kiev",
    );
    expect(groups.map((g) => g.group)).toEqual([
      "UTC",
      "America",
      "Asia",
      "Europe",
    ]);
    expect(groups[1].zones).toEqual([
      {
        value: "America/Argentina/Buenos_Aires",
        label: "Argentina/Buenos Aires",
      },
    ]);
    expect(groups[3].zones.map((z) => z.value)).toEqual([
      "Europe/Copenhagen",
      "Europe/Kiev",
    ]);
    expect(timezoneGroups(timezones(), "UTC")[0].zones).toEqual([
      { value: "UTC", label: "UTC" },
    ]);
  });
});
