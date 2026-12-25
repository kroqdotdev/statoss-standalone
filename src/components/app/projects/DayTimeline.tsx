import Link from "next/link";
import { AppTag } from "@/components/app/AppMark";
import { LocalTime } from "@/components/LocalTime";
import type { NowEvent } from "@/lib/now";

const EVENT_DOT: Record<NowEvent["tone"], string> = {
  fail: "bg-fail",
  slow: "bg-slow",
  up: "bg-up",
  plum: "bg-brand",
  none: "bg-rule-strong",
};

/**
 * The last day's events down a line, newest first: when, a dot in the
 * event's colour, and what happened. Now tells the team's, a project's
 * overview its own; where the lines are several projects', each carries
 * its project's mark and name before the text. It draws no surface of
 * its own: it stands on a sheet, or on the paper as a rail.
 */
export function DayTimeline({
  events,
  now,
  tagged = false,
  className = "mt-1",
}: {
  events: NowEvent[];
  now: number;
  /** Whether each line names its project. */
  tagged?: boolean;
  /** Its place where it stands: on a sheet or down a rail it brings no margin. */
  className?: string;
}) {
  return (
    <ol className={className}>
      {events.map((e, i) => (
        <li
          key={`${e.at}-${i}`}
          className="relative grid grid-cols-[3.25rem_0.75rem_minmax(0,1fr)] gap-x-2.5 pb-3.5 last:pb-0"
        >
          <span className="font-display text-muted pt-px text-[14px] tabular-nums">
            <LocalTime ts={e.at} style="clock" now={now} />
          </span>
          <span
            aria-hidden="true"
            className={`relative z-[1] mt-[6px] size-2.5 rounded-full ${EVENT_DOT[e.tone]}`}
          />
          {i < events.length - 1 && (
            <span
              aria-hidden="true"
              className="bg-rule absolute top-4 bottom-0 left-[calc(3.25rem+0.625rem+0.3125rem)] w-px"
            />
          )}
          <span className="min-w-0 text-[14.5px] leading-snug break-words">
            {tagged && e.project && (
              <AppTag
                mark={e.project.mark}
                name={e.project.name}
                size="sm"
                className="text-muted mr-2 text-[13.5px]"
              />
            )}
            {e.href ? (
              <Link href={e.href} className="hover:underline">
                {e.text}
              </Link>
            ) : (
              e.text
            )}
            {e.detail && !(tagged && e.detail === e.project?.name) && (
              <span className="text-muted text-[13.5px]"> {e.detail}</span>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}
