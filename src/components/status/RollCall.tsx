import type { MonitorView } from "./MonitorSection";
import { formatDuration } from "@/lib/format";
import { monitorAnchor } from "@/lib/overview";
import { shownState, type Stated } from "@/lib/stated";

type Tone = "up" | "down" | "slow" | "degraded" | "quiet";

export interface RollEntry {
  /** "Up", "Down from Asia for 12 min", "Major outage for 3 min". */
  word: string;
  tone: Tone;
  /** Down, slow or given a state by an open incident: listed even when left out. */
  trouble: boolean;
}

const STATED = {
  degraded: "Degraded",
  partial: "Partial outage",
  major: "Major outage",
} as const;

/**
 * A monitor's state in a few words, as its row below says it: an open
 * incident's state when that is worse than the checks, maintenance, or
 * the checks. Components and vendors are operational or degraded, not up
 * or slow, and a vendor's state is the vendor's alone.
 */
export function rollEntry(
  m: MonitorView,
  stated: Stated | undefined,
  now: number,
): RollEntry {
  // A vendor's row shows the vendor's word alone, whatever the owner says.
  const shown = m.vendor ? "checks" : shownState(m.status, stated);
  if (shown === "stated" && stated?.impact)
    return {
      word: `${STATED[stated.impact]} for ${formatDuration(now - (stated.since ?? now))}`,
      tone: stated.impact === "degraded" ? "slow" : "down",
      trouble: true,
    };
  if (shown === "maintenance")
    return { word: "Under maintenance", tone: "quiet", trouble: false };
  if (m.vendor?.problem)
    return { word: "No status available", tone: "quiet", trouble: false };
  const component = m.type === "component";
  const age = m.since === null ? "" : ` for ${formatDuration(now - m.since)}`;
  switch (m.status) {
    case "down": {
      const from =
        m.downFrom && m.downFrom.length > 0
          ? ` from ${m.downFrom.join(" and ")}`
          : "";
      return { word: `Down${from}${age}`, tone: "down", trouble: true };
    }
    case "slow":
      return component
        ? {
            word: `Degraded${age}`,
            // A vendor's "degraded" is its word, not a response time.
            tone: m.vendor ? "degraded" : "slow",
            trouble: true,
          }
        : { word: `Slow${age}`, tone: "slow", trouble: true };
    case "unknown":
      return component
        ? { word: "Operational", tone: "up", trouble: false }
        : {
            word: "Waiting for the first check",
            tone: "quiet",
            trouble: false,
          };
    default:
      return {
        word: component ? "Operational" : "Up",
        tone: "up",
        trouble: false,
      };
  }
}

const DOT: Record<Tone, string> = {
  up: "bg-up",
  down: "bg-fail",
  slow: "bg-slow",
  degraded: "bg-timeout",
  quiet: "bg-rule-strong",
};

const WORD: Record<Tone, string> = {
  up: "text-muted",
  down: "text-fail font-medium",
  slow: "text-slow font-medium",
  degraded: "text-timeout-ink font-medium",
  quiet: "text-muted",
};

/**
 * "1 of 5 down", over every monitor in the group, listed or not, as the
 * group's heading further down counts them; empty while none has trouble.
 */
function troubleLine(entries: RollEntry[], degraded: boolean): string {
  const n = entries.length;
  const down = entries.filter((e) => e.tone === "down").length;
  const slow = entries.filter(
    (e) => e.tone === "slow" || e.tone === "degraded",
  ).length;
  if (down > 0) return `${down} of ${n} down`;
  if (slow > 0) return `${slow} of ${n} ${degraded ? "degraded" : "slow"}`;
  return "";
}

function troubleTone(entries: RollEntry[]): string {
  if (entries.some((e) => e.tone === "down")) return "text-fail";
  if (entries.some((e) => e.tone === "slow")) return "text-slow";
  return "text-timeout-ink";
}

/** A group this long may run on into the next column; a shorter one stays whole. */
const WHOLE_UP_TO = 8;

export interface RollGroup {
  /** Null on a page without groups. */
  name: string | null;
  monitors: MonitorView[];
}

type Row = { m: MonitorView; entry: RollEntry };

function Rows({ rows, label }: { rows: Row[]; label?: string }) {
  return (
    <ul aria-label={label}>
      {rows.map(({ m, entry }) => (
        <li key={m.id} className="border-rule break-inside-avoid border-b">
          <a
            href={`#${monitorAnchor(m.id)}`}
            className="group flex flex-wrap items-baseline gap-x-2.5 py-[7px] text-[15px] leading-snug"
          >
            <span
              aria-hidden="true"
              className={`size-2 shrink-0 translate-y-[-1px] rounded-full ${DOT[entry.tone]}`}
            />
            <span className="min-w-0 flex-1 basis-32 underline-offset-4 group-hover:underline">
              {m.name}
            </span>
            {/* A long state drops under the name instead of squeezing it. */}
            <span
              className={`ml-auto text-right text-[13.5px] ${WORD[entry.tone]}`}
            >
              {entry.word}
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

/**
 * Every monitor on the page by name with its state, under the headline,
 * each linked to its details further down. The owner can leave monitors
 * out; one with trouble is listed anyway, so the list never hides what
 * the headline names.
 */
export function RollCall({
  groups,
  stated,
  hidden,
  now,
}: {
  groups: RollGroup[];
  stated: Map<string, Stated>;
  /** Monitor ids the owner left out. */
  hidden: ReadonlySet<string>;
  now: number;
}) {
  const shown = groups
    .map((g) => {
      const all = g.monitors.map((m) => ({
        m,
        entry: rollEntry(m, stated.get(m.id), now),
      }));
      return {
        name: g.name,
        all,
        rows: all.filter(({ m, entry }) => entry.trouble || !hidden.has(m.id)),
      };
    })
    .filter((g) => g.rows.length > 0);
  if (shown.length === 0) return null;
  if (shown.every((g) => g.name === null))
    return (
      <section aria-label="Monitors" className="mt-10 sm:mt-12">
        <div className="border-rule-strong gap-x-10 border-t sm:columns-2">
          <Rows rows={shown.flatMap((g) => g.rows)} />
        </div>
      </section>
    );
  return (
    <section aria-label="Monitors" className="mt-10 sm:mt-12">
      <div className="gap-x-10 sm:columns-2">
        {shown.map((g, i) => {
          const name = g.name ?? "Other";
          const entries = g.all.map((r) => r.entry);
          const line = troubleLine(
            entries,
            g.all.every(({ m }) => m.type === "component"),
          );
          return (
            <div
              key={i}
              className={`mb-7 ${g.rows.length <= WHOLE_UP_TO ? "break-inside-avoid" : ""}`}
            >
              <div className="border-rule-strong flex break-inside-avoid break-after-avoid items-baseline justify-between gap-4 border-b pb-1.5">
                <p className="page-label">{name}</p>
                {line && (
                  <span className={`text-[13px] ${troubleTone(entries)}`}>
                    {line}
                  </span>
                )}
              </div>
              <Rows rows={g.rows} label={name} />
            </div>
          );
        })}
      </div>
    </section>
  );
}
