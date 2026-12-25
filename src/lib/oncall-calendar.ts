import { onCallOn } from "./on-call";
import type { Db } from "@/db";
import { calendarOwner } from "./people";
import { personShifts } from "./schedules";

/**
 * A person's on-call shifts as an iCalendar feed, for calendar apps to
 * subscribe to: a month back and three ahead, every schedule they are on.
 */

const DAY_MS = 24 * 60 * 60_000;

function stamp(ts: number): string {
  return new Date(ts).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
}

/** RFC 5545 text: backslashes, commas, semicolons and line breaks escaped. */
function escapeText(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

/** Lines longer than 75 octets go on as continuation lines. */
function fold(line: string): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let start = 0;
  let limit = 75;
  while (start < bytes.length) {
    let end = Math.min(start + limit, bytes.length);
    // Never split a character: back off to the start of one.
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    parts.push(bytes.subarray(start, end).toString("utf8"));
    start = end;
    limit = 74;
  }
  return parts.join("\r\n ");
}

export function calendarFeed(db: Db, userId: string, now: number): string {
  const from = now - 30 * DAY_MS;
  // One cut short by the start of the range would change its id with every
  // fetch.
  const shifts = onCallOn()
    ? personShifts(db, userId, from, now + 90 * DAY_MS).filter(
        (s) => s.start > from,
      )
    : [];
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//StatOSS//On-call//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:On-call",
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
    "X-PUBLISHED-TTL:PT1H",
  ];
  for (const s of shifts)
    lines.push(
      "BEGIN:VEVENT",
      `UID:${s.schedule.id}-${s.start}-${userId}@statoss`,
      `DTSTAMP:${stamp(now)}`,
      `DTSTART:${stamp(s.start)}`,
      `DTEND:${stamp(s.end)}`,
      `SUMMARY:${escapeText(`On call: ${s.schedule.name}`)}`,
      "TRANSP:TRANSPARENT",
      "END:VEVENT",
    );
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

/** Feeds made in the last CACHE_MS, by person: calendar apps ask often. */
const CACHE_MS = 15 * 60_000;
const cache = new Map<string, { at: number; body: string }>();

/** The feed behind a calendar address, or undefined for an unknown one. */
export function feedFor(db: Db, file: string, now: number): string | undefined {
  const owner = calendarOwner(db, file.replace(/\.ics$/, ""));
  if (!owner) return undefined;
  const hit = cache.get(owner);
  if (hit && now - hit.at < CACHE_MS) return hit.body;
  const body = calendarFeed(db, owner, now);
  if (cache.size >= 1000) cache.clear();
  cache.set(owner, { at: now, body });
  return body;
}
