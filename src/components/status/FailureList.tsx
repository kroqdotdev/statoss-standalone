import { LocalTime } from "@/components/LocalTime";
import { describeError, formatSpan, joinPlaces, pluralize } from "@/lib/format";
import type { FailureRun } from "@/lib/queries";

const SHOW = 6;

function runLabel(run: FailureRun): string {
  const labels = Array.from(new Set(run.errors.map(describeError)));
  return labels.length > 0 ? labels.join(", ") : "Failed";
}

/**
 * How long the monitor was not responding: from the first failed check to
 * the first successful one after it. While the run is still going, the
 * timer counts from the first failure to now.
 */
function runExtent(run: FailureRun, now: number, unconfirmed: boolean): string {
  const checks = pluralize(run.checks, "check");
  // One failed check does not make the monitor down; the row says so
  // rather than sit red under a status line that says up.
  if (run.ongoing && unconfirmed) return `${checks} so far, unconfirmed`;
  if (run.ongoing) return `${formatSpan(now - run.startTs)} so far, ${checks}`;
  if (run.recoveredTs === null) return checks;
  return `${formatSpan(run.recoveredTs - run.startTs)}, ${checks}`;
}

export function FailureList({
  runs,
  now,
  tz = "UTC",
  seenFrom = false,
  down = true,
  listedFrom = null,
}: {
  runs: FailureRun[];
  now: number;
  tz?: string;
  /** Whether each run names the locations that saw it fail. */
  seenFrom?: boolean;
  /** Whether the monitor counts as down, so an ongoing run is a confirmed one. */
  down?: boolean;
  /**
   * When the list begins, where the bars show failures from before it: the
   * single checks it is read from are not kept that long.
   */
  listedFrom?: number | null;
}) {
  const days =
    listedFrom == null
      ? null
      : Math.max(1, Math.round((now - listedFrom) / (24 * 60 * 60 * 1000)));
  const older =
    days === null
      ? null
      : `Failures older than ${pluralize(days, "day")} show on the bars only.`;
  if (runs.length === 0)
    return older ? (
      <p className="text-muted mt-4 text-[13px] leading-snug">{older}</p>
    ) : null;
  const shown = runs.slice(0, SHOW);
  const rest = runs.length - shown.length;
  return (
    <div className="mt-4 text-[13px] leading-snug">
      <ul className="grid grid-cols-[auto_1fr_auto] gap-x-3 gap-y-1.5 sm:grid-cols-[auto_minmax(9rem,max-content)_1fr_auto]">
        {shown.map((run) => (
          <li key={run.startTs} className="contents">
            <span
              aria-hidden="true"
              className={`mt-[5px] size-2 rounded-full ${
                run.ongoing && !down
                  ? "bg-rule-strong"
                  : run.timeouts === run.checks
                    ? "bg-timeout"
                    : "bg-fail"
              }`}
            />
            <span className="text-ink">{runLabel(run)}</span>
            <span className="text-muted col-start-2 sm:col-start-auto">
              <LocalTime
                ts={run.startTs}
                style="dateTime"
                now={now}
                fallback={tz}
              />
              {seenFrom && run.locations.length > 0
                ? `, from ${joinPlaces(run.locations)}`
                : ""}
            </span>
            <span className="text-muted col-start-3 row-start-auto text-right sm:col-start-auto">
              {runExtent(run, now, !down)}
            </span>
          </li>
        ))}
      </ul>
      {rest > 0 && (
        <p className="text-muted mt-2">
          and {pluralize(rest, "earlier failed run")} in this window
        </p>
      )}
      {older && <p className="text-muted mt-2">{older}</p>}
    </div>
  );
}
