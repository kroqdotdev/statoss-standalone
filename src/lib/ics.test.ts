import { describe, expect, it } from "vitest";
import { icsCalendar, icsLine, icsText, icsTime } from "./ics";

describe("iCalendar text", () => {
  it("escapes what the format reads as markup", () => {
    expect(icsText("a,b;c\\d\ne")).toBe("a\\,b\\;c\\\\d\\ne");
    expect(icsTime(Date.parse("2026-10-04T02:05:00.123Z"))).toBe(
      "20261004T020500Z",
    );
  });

  it("folds a long line at 75 octets without splitting a character", () => {
    const line = `DESCRIPTION:${"ø".repeat(60)}`;
    const folded = icsLine(line).split("\r\n");
    expect(folded.length).toBeGreaterThan(1);
    for (const part of folded)
      expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(75);
    expect(folded.slice(1).every((p) => p.startsWith(" "))).toBe(true);
    expect(folded.map((p, i) => (i === 0 ? p : p.slice(1))).join("")).toBe(
      line,
    );
  });

  it("writes a calendar with CRLF between lines", () => {
    const text = icsCalendar(
      "Acme maintenance",
      [
        {
          uid: "w1@statoss",
          start: 0,
          end: 60_000,
          stamp: 0,
          summary: "Acme: Upgrade",
          url: "https://status.acme.test/incidents/w1",
        },
      ],
      0,
    );
    expect(text.split("\r\n").slice(0, 2)).toEqual([
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
    ]);
    expect(text).toContain("DTEND:19700101T000100Z\r\nSUMMARY:Acme: Upgrade");
    expect(text).not.toMatch(/[^\r]\n/);
  });
});
