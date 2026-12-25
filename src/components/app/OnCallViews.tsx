import { clockParts, formatUtcClock, formatUtcDay } from "@/lib/format";
import type { DayBar } from "@/lib/on-call-views";
import type { Layer } from "@/lib/schedules";

/** Where on-call is off on this server: no schedules and no escalation. */
export function OnCallOff({ what }: { what: string }) {
  return (
    <p className="text-[14.5px]">
      {what} are part of on-call, which is off on this server. Setting
      MAX_ALERT_SOURCES above 0 turns it on.
    </p>
  );
}

/*
 * People on a timeline in steps of the plum, never in the signal colours,
 * which say up, slow, timeout and down everywhere else. --brand is the
 * day's plum and the night's light plum, so each step mixes towards the
 * sheet it is on in either theme.
 */
const COLOURS = [
  "var(--brand)",
  "color-mix(in srgb, var(--brand) 55%, var(--bg-raised))",
  "var(--muted)",
  "color-mix(in srgb, var(--brand) 28%, var(--bg-raised))",
  "var(--rule-strong)",
  "var(--faint)",
];

/** An override: the person's colour, striped. */
function striped(colour: string): string {
  return `repeating-linear-gradient(135deg, ${colour} 0 4px, color-mix(in srgb, ${colour} 45%, var(--bg-raised)) 4px 8px)`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Two weeks of who is on call, a bar a day on the schedule's clock. On a sheet, which the screen brings. */
export function ShiftTimeline({
  days,
  zone,
  names,
  now,
}: {
  days: DayBar[];
  zone: string;
  names: Map<string, string>;
  now: number;
}) {
  // Colours go by who comes first on the timeline, so the person on call
  // now has the strongest.
  const seen = [...new Set(days.flatMap((d) => d.parts.map((p) => p.userId)))];
  const colour = (userId: string) =>
    COLOURS[Math.max(0, seen.indexOf(userId)) % COLOURS.length];
  const anyOverride = days.some((d) => d.parts.some((p) => p.override));
  return (
    <div className="space-y-3">
      <ol className="space-y-1">
        {days.map((d) => {
          const weekday = WEEKDAYS[clockParts(d.start, zone).weekday];
          const nowAt =
            now >= d.start && now < d.end
              ? (now - d.start) / (d.end - d.start)
              : null;
          return (
            <li
              key={d.start}
              className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-2 text-[13.5px]"
            >
              <span className="text-muted tabular-nums">
                {weekday} {formatUtcDay(d.start, zone)}
              </span>
              <span
                className="bg-bg-sunken relative block h-4 overflow-hidden rounded-sm"
                role="img"
                aria-label={
                  d.parts.length === 0
                    ? "Nobody"
                    : d.parts
                        .map(
                          (p) =>
                            `${names.get(p.userId) ?? "Someone"}${p.override ? ", override" : ""}`,
                        )
                        .join(", ")
                }
              >
                {d.parts.map((p, i) => (
                  <span
                    key={i}
                    className="absolute inset-y-0 block"
                    style={{
                      left: `${p.from * 100}%`,
                      width: `${(p.to - p.from) * 100}%`,
                      background: p.override
                        ? striped(colour(p.userId))
                        : colour(p.userId),
                    }}
                    title={`${names.get(p.userId) ?? "Someone"}${p.override ? ", override" : ""}`}
                  />
                ))}
                {nowAt !== null && (
                  <span
                    aria-hidden="true"
                    className="bg-ink absolute inset-y-0 block w-0.5"
                    style={{ left: `${nowAt * 100}%` }}
                  />
                )}
              </span>
            </li>
          );
        })}
      </ol>
      {seen.length > 0 && (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[13.5px]">
          {seen.map((id) => (
            <li key={id} className="flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="size-3 rounded-sm"
                style={{ background: colour(id) }}
              />
              {names.get(id) ?? "Someone"}
            </li>
          ))}
          {anyOverride && (
            <li className="flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="size-3 rounded-sm"
                style={{ background: striped("var(--muted)") }}
              />
              Override
            </li>
          )}
        </ul>
      )}
      <p className="hint">{zone} time.</p>
    </div>
  );
}

/** "Mon 13 Oct 09:00": a moment on the schedule's clock. */
export function momentWords(t: number, zone: string, now: number): string {
  return `${WEEKDAYS[clockParts(t, zone).weekday]} ${formatUtcDay(t, zone, now)} ${formatUtcClock(t, zone)}`;
}

/** "Mon 6 Oct 09:00 to Mon 13 Oct 09:00": a shift on the schedule's clock. */
export function shiftWords(
  start: number,
  end: number,
  zone: string,
  now: number,
): string {
  return `${momentWords(start, zone, now)} to ${momentWords(end, zone, now)}`;
}

/**
 * A shift seen through a window: "now, until Mon 12 Oct 09:00", "from Mon
 * 19 Oct 12:00" when it runs past the window's end, or both ends.
 */
export function shiftSpan(
  start: number,
  end: number,
  zone: string,
  now: number,
  windowEnd: number,
): string {
  const from = start <= now ? "now" : `from ${momentWords(start, zone, now)}`;
  if (end >= windowEnd) return from;
  return `${from}${start <= now ? "," : ""} until ${momentWords(end, zone, now)}`;
}

const DAY_NAMES = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** "Mon to Fri", "Sat and Sun", "Mon, Wed and Fri". */
function dayList(days: number[]): string {
  const d = [...new Set(days)].sort((a, b) => a - b);
  if (d.length === 7) return "Every day";
  const run = d.every((x, i) => i === 0 || x === d[i - 1] + 1);
  if (run && d.length > 2)
    return `${DAY_NAMES[d[0]]} to ${DAY_NAMES[d[d.length - 1]]}`;
  const names = d.map((x) => DAY_NAMES[x]);
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

const UNIT_WORDS: Record<Layer["unit"], [string, string]> = {
  hour: ["an hour", "hours"],
  day: ["a day", "days"],
  week: ["a week", "weeks"],
};

/**
 * A rotation in one line: "Anna Holm, Ines Brandt and Tomas Riis, a week
 * each from Mon 28 Sep 09:00. Mon to Fri, 09:00 to 12:00."
 */
export function rotationSummary(
  layer: Layer,
  names: Map<string, string>,
  zone: string,
  now: number,
): string {
  // One person in every turn is that person, whatever the turns' count.
  const alone = new Set(layer.members).size === 1;
  const people = (alone ? layer.members.slice(0, 1) : layer.members).map(
    (m) => names.get(m) ?? "someone who left",
  );
  const who =
    people.length <= 1
      ? (people[0] ?? "Nobody")
      : `${people.slice(0, -1).join(", ")} and ${people[people.length - 1]}`;
  const [one, many] = UNIT_WORDS[layer.unit];
  const each = layer.length === 1 ? one : `${layer.length} ${many}`;
  const turns = people.length > 1 ? `, ${each} each` : `, turns of ${each}`;
  const ends =
    layer.endsAt === null
      ? ""
      : ` until ${momentWords(layer.endsAt, zone, now)}`;
  const r = layer.restriction;
  const hours = r
    ? ` ${dayList(r.days)}, ${r.start === r.end ? "all day" : `${r.start} to ${r.end}`}.`
    : "";
  return `${who}${turns} from ${momentWords(layer.startsAt, zone, now)}${ends}.${hours}`;
}
