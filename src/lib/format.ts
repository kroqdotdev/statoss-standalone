const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function pad(n: number): string {
  return n.toString().padStart(2, "0");
}

/**
 * The clock parts of a moment in a zone. UTC is read straight off the
 * Date; any other zone goes through Intl, which every runtime here has.
 */
export interface ClockParts {
  year: number;
  /** 0 to 11. */
  month: number;
  day: number;
  hours: number;
  minutes: number;
  /** 0 is Sunday. */
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
      hourCycle: "h23",
    });
    formatters.set(tz, f);
  }
  return f;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function clockParts(ts: number, tz: string): ClockParts {
  if (tz === "UTC") {
    const d = new Date(ts);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth(),
      day: d.getUTCDate(),
      hours: d.getUTCHours(),
      minutes: d.getUTCMinutes(),
      weekday: d.getUTCDay(),
    };
  }
  const out: ClockParts = {
    year: 0,
    month: 0,
    day: 0,
    hours: 0,
    minutes: 0,
    weekday: 0,
  };
  for (const part of formatterFor(tz).formatToParts(new Date(ts))) {
    switch (part.type) {
      case "year":
        out.year = Number(part.value);
        break;
      case "month":
        out.month = Number(part.value) - 1;
        break;
      case "day":
        out.day = Number(part.value);
        break;
      case "hour":
        out.hours = Number(part.value) % 24;
        break;
      case "minute":
        out.minutes = Number(part.value);
        break;
      case "weekday":
        out.weekday = WEEKDAY_INDEX[part.value] ?? 0;
        break;
    }
  }
  return out;
}

/** Whether a string names a zone the runtime knows. */
export function isTimezone(tz: string): boolean {
  if (tz === "UTC") return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Every zone the runtime knows, for a picker. */
export function timezones(): string[] {
  return Intl.supportedValuesOf("timeZone");
}

/**
 * Zones as a select lists them: UTC first, then one group per region,
 * each zone named by what follows the region ("Argentina/Buenos Aires").
 * `current` is kept when the list does not have it, so saving the form
 * never changes a zone nobody touched.
 */
export function timezoneGroups(
  zones: string[],
  current: string,
): Array<{ group: string; zones: Array<{ value: string; label: string }> }> {
  const groups = new Map<string, Array<{ value: string; label: string }>>([
    ["UTC", [{ value: "UTC", label: "UTC" }]],
  ]);
  const all =
    zones.includes(current) || current === "UTC" ? zones : [...zones, current];
  for (const zone of [...all].sort()) {
    if (zone === "UTC") continue;
    const cut = zone.indexOf("/");
    const group = cut < 0 ? "Other" : zone.slice(0, cut);
    const label = (cut < 0 ? zone : zone.slice(cut + 1)).replace(/_/g, " ");
    groups.set(group, [...(groups.get(group) ?? []), { value: zone, label }]);
  }
  return [...groups].map(([group, list]) => ({ group, zones: list }));
}

/** "14:32". In UTC unless a zone is given. */
export function formatUtcClock(ts: number, tz = "UTC"): string {
  const p = clockParts(ts, tz);
  return `${pad(p.hours)}:${pad(p.minutes)}`;
}

/**
 * "12 Aug". In UTC unless a zone is given. With `now`, a day in another year
 * than now's says which: "12 Aug 2025".
 */
export function formatUtcDay(ts: number, tz = "UTC", now?: number): string {
  const p = clockParts(ts, tz);
  const year =
    now !== undefined && clockParts(now, tz).year !== p.year
      ? ` ${p.year}`
      : "";
  return `${p.day} ${MONTHS[p.month]}${year}`;
}

/** "10 October", with the year when it is not the one `now` is in. UTC. */
export function longDay(ts: number, now: number): string {
  const d = new Date(ts);
  return d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    ...(d.getUTCFullYear() !== new Date(now).getUTCFullYear()
      ? { year: "numeric" }
      : {}),
    timeZone: "UTC",
  });
}

/** "Tue 14:00". In UTC unless a zone is given. */
export function formatUtcWeekdayClock(ts: number, tz = "UTC"): string {
  const p = clockParts(ts, tz);
  return `${WEEKDAYS[p.weekday]} ${formatUtcClock(ts, tz)}`;
}

/** A day number in the zone, for "today" and "yesterday". */
function dayIndex(ts: number, tz: string): number {
  const p = clockParts(ts, tz);
  return Math.floor(Date.UTC(p.year, p.month, p.day) / DAY_MS);
}

/**
 * "Today 14:32", "Yesterday 03:10", "12 Aug 14:32", or "12 Aug 2025 14:32"
 * in another year, relative to `now`.
 */
export function formatUtcDateTime(ts: number, now: number, tz = "UTC"): string {
  const day = dayIndex(ts, tz);
  const today = dayIndex(now, tz);
  const clock = formatUtcClock(ts, tz);
  if (day === today) return `Today ${clock}`;
  if (day === today - 1) return `Yesterday ${clock}`;
  return `${formatUtcDay(ts, tz, now)} ${clock}`;
}

/** The same after a preposition: "since today 14:32", "since 12 Aug 14:32". */
export function formatUtcWhen(ts: number, now: number, tz = "UTC"): string {
  const s = formatUtcDateTime(ts, now, tz);
  return s.startsWith("Today") || s.startsWith("Yesterday")
    ? s[0].toLowerCase() + s.slice(1)
    : s;
}

/**
 * A window of time relative to `now`: "27 Sep, 18:23 to 20:23", "today,
 * 18:23 to 20:23", or "27 Sep, 22:00 to 28 Sep, 02:00". The end's day is
 * written only when it is not the start's.
 */
export function formatWindow(
  from: number,
  to: number,
  now: number,
  tz = "UTC",
): string {
  const today = dayIndex(now, tz);
  const day = (ts: number) => {
    const d = dayIndex(ts, tz);
    if (d === today) return "today";
    if (d === today - 1) return "yesterday";
    if (d === today + 1) return "tomorrow";
    return formatUtcDay(ts, tz);
  };
  const end =
    dayIndex(to, tz) === dayIndex(from, tz)
      ? formatUtcClock(to, tz)
      : `${day(to)}, ${formatUtcClock(to, tz)}`;
  return `${day(from)}, ${formatUtcClock(from, tz)} to ${end}`;
}

/** "12 Dec 2026, in 76 days", or "12 Dec 2026, 3 days ago" once past. In UTC. */
export function formatExpiry(ts: number, now: number): string {
  const date = `${formatUtcDay(ts)} ${clockParts(ts, "UTC").year}`;
  const days = Math.floor(Math.abs(ts - now) / (24 * 60 * 60 * 1000));
  const span = days === 0 ? "today" : days === 1 ? "1 day" : `${days} days`;
  if (days === 0) return `${date}, today`;
  return ts >= now ? `${date}, in ${span}` : `${date}, ${span} ago`;
}

/**
 * "27 Sep 16:23 UTC", for mail: a date and a time that still read right
 * days later, unlike "today".
 */
export function formatMailMoment(ts: number): string {
  return `${formatUtcDay(ts)} ${formatUtcClock(ts)} UTC`;
}

/** "27 Sep, 16:23 to 18:23 UTC", or across midnight "27 Sep, 23:00 to 28 Sep, 01:00 UTC". */
export function formatMailWindow(from: number, to: number): string {
  const sameDay = formatUtcDay(from) === formatUtcDay(to);
  return `${formatUtcDay(from)}, ${formatUtcClock(from)} to ${
    sameDay ? formatUtcClock(to) : `${formatUtcDay(to)}, ${formatUtcClock(to)}`
  } UTC`;
}

/** "2026-09-10 02:51 UTC", for emails. Names the zone when it is not UTC. */
export function formatUtcStamp(ts: number, tz = "UTC"): string {
  const p = clockParts(ts, tz);
  return `${p.year}-${pad(p.month + 1)}-${pad(p.day)} ${formatUtcClock(ts, tz)} ${tz}`;
}

/** "1 min", "2 h 10 min", "3 d 4 h". Under a minute rounds up to "1 min". */
export function formatDuration(ms: number): string {
  const mins = Math.round(ms / MINUTE_MS);
  if (mins < 60) return `${Math.max(mins, 1)} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    const rest = mins % 60;
    return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours === 0 ? `${days} d` : `${days} d ${restHours} h`;
}

/** Like formatDuration, but spans under a minute show seconds: "42 s". */
export function formatSpan(ms: number): string {
  if (ms < MINUTE_MS) return `${Math.max(1, Math.round(ms / 1000))} s`;
  return formatDuration(ms);
}

/** "1,438" with a thousands separator. */
export function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

/**
 * The share of checks that passed as a percentage to two places, floored so
 * one failure never reads as 100: the page, the API and status.json alike.
 * Null without checks.
 */
export function uptimePercent(up: number, total: number): number | null {
  if (total === 0) return null;
  return Math.floor((up / total) * 10_000) / 100;
}

/**
 * "99.93%": two decimals, but "100%" when nothing failed. Rounded down, so
 * a page with one failed check in a hundred thousand never claims 100.
 */
export function formatPercent(up: number, total: number): string {
  const pct = uptimePercent(up, total);
  if (pct === null) return "";
  if (up === total) return "100%";
  return `${pct.toFixed(2)}%`;
}

export function pluralize(n: number, one: string, many = `${one}s`): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

const CAUSE_LABELS: Array<[RegExp, string]> = [
  [/ECONNREFUSED/, "Connection refused"],
  [/ECONNRESET/, "Connection reset"],
  [/ENOTFOUND|EAI_AGAIN/, "DNS lookup failed"],
  [/EHOSTUNREACH|ENETUNREACH/, "Host unreachable"],
  [/CERT_|certificate|SSL|TLS/i, "TLS error"],
];

/**
 * A failed check in a line: what went wrong, and the status code when it
 * adds something ("Keyword missing (200)", but "HTTP 503" alone).
 */
export function describeFailure(
  error: string | null,
  statusCode: number | null | undefined,
): string {
  const text = describeError(error);
  return statusCode && !text.includes(String(statusCode))
    ? `${text} (${statusCode})`
    : text;
}

/**
 * Turns a stored check error into a short label for the page. Unknown
 * messages are not shown verbatim, because the page is public and a raw
 * error could name an internal host.
 * Old rows with plain "fetch failed" still get a sensible label.
 */
export function describeError(error: string | null): string {
  if (error === null) return "Failed";
  // "timeout (connected to ..., waiting for the response)", as a first
  // look's error keeps where it stopped.
  if (error === "timeout" || error.startsWith("timeout (")) return "Timed out";
  if (error === "private address") return "Private address";
  if (error === "keyword missing") return "Keyword missing";
  if (error === "keyword present") return "Unwanted keyword";
  if (error === "no records") return "No DNS answer";
  if (error === "expected record missing") return "Wrong DNS answer";
  if (error === "no reply") return "No reply";
  if (error === "no ping yet") return "No ping yet";
  if (error.startsWith("no ping for")) return "Missed ping";
  if (error === "certificate expired") return "Certificate expired";
  if (error.startsWith("certificate expires in"))
    return error[0].toUpperCase() + error.slice(1);
  if (error.startsWith("certificate invalid")) return "Certificate invalid";
  if (error === "domain expired") return "Domain expired";
  if (error === "domain not registered") return "Domain not registered";
  if (error.startsWith("domain expires in"))
    return error[0].toUpperCase() + error.slice(1);
  if (error.startsWith("registry answered")) return "Registry error";
  if (error.startsWith("ping unavailable")) return "Ping unavailable";
  const status = /^unexpected status (\d{3})$/.exec(error);
  if (status) return `HTTP ${status[1]}`;
  for (const [pattern, label] of CAUSE_LABELS) {
    if (pattern.test(error)) return label;
  }
  if (error.startsWith("fetch failed")) return "Connection failed";
  return "Failed";
}

/**
 * "2 timeouts", "3 failed checks", "3 failed checks, 1 timeout", or null
 * when nothing failed.
 */
export function failureSummary(
  failed: number,
  timeouts: number,
): string | null {
  if (failed === 0) return null;
  if (timeouts === failed) return pluralize(failed, "timeout");
  const base = pluralize(failed, "failed check");
  return timeouts === 0 ? base : `${base}, ${pluralize(timeouts, "timeout")}`;
}

/** "every minute", "every 5 minutes", "every day", "every 30 seconds". */
export function formatInterval(seconds: number): string {
  if (seconds === 60) return "every minute";
  if (seconds === 3600) return "every hour";
  if (seconds === 86400) return "every day";
  if (seconds % 86400 === 0) return `every ${seconds / 86400} days`;
  if (seconds % 3600 === 0) return `every ${seconds / 3600} hours`;
  if (seconds % 60 === 0) return `every ${seconds / 60} minutes`;
  return `every ${seconds} seconds`;
}

/** "1.6 GB", "412 MB", "18 KB". Base 1024, one decimal above a megabyte. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${gb < 10 ? gb.toFixed(1) : Math.round(gb)} GB`;
}

/**
 * "Aarhus", "Aarhus and Falkenstein", "A, B and C". Places that carry a
 * comma of their own ("Aarhus, Denmark") are set apart with a middle dot,
 * so the list still reads as a list.
 */
export function joinPlaces(places: string[]): string {
  if (places.some((p) => p.includes(","))) return places.join(" \u00b7 ");
  if (places.length <= 1) return places.join("");
  return `${places.slice(0, -1).join(", ")} and ${places[places.length - 1]}`;
}
