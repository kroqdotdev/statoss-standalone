import Link from "next/link";
import { LevelMark } from "@/components/app/LevelMark";
import { LocalTime } from "@/components/LocalTime";
import type { StreamLine } from "@/lib/log-widgets";
import { LOUD_LEVELS, levelColor } from "@/lib/logs-view";

/**
 * A log stream widget: a search's newest lines, newest first, set as the
 * Logs area's lines are. Each is 28px of mono: its time, its level's mark
 * (with the level's word for warning and above, and an edge in its colour),
 * its service, then what it says. It is a sheet's list: put it straight on
 * a sheet, with no padding around it.
 */
export function LogStream({
  lines,
  href,
  now,
}: {
  lines: StreamLine[];
  /** The search in the Logs area. */
  href: string;
  now: number;
}) {
  return (
    <div>
      {lines.length === 0 ? (
        <p className="text-muted px-4 pt-4 text-[13.5px] lg:px-5">
          No lines in this time.
        </p>
      ) : (
        <ul className="divide-y divide-[var(--rule)] font-mono text-[12.5px]">
          {lines.map((l) => {
            const loud = LOUD_LEVELS.has(l.like);
            return (
              <li
                key={l.id}
                className="flex min-h-7 min-w-0 items-center gap-2 px-4 lg:px-5"
                style={
                  loud
                    ? { boxShadow: `inset 3px 0 0 ${levelColor(l.like)}` }
                    : undefined
                }
              >
                <span className="text-muted w-28 shrink-0 truncate tabular-nums">
                  <LocalTime ts={l.at} style="dateTime" now={now} />
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  <span className="flex w-4 justify-center">
                    <LevelMark
                      like={l.like}
                      color={levelColor(l.like)}
                      label={loud ? undefined : l.level}
                    />
                  </span>
                  {loud && <span className="max-w-20 truncate">{l.level}</span>}
                </span>
                {l.service && (
                  <span className="text-muted max-w-24 shrink-0 truncate max-sm:hidden">
                    {l.service}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate" title={l.body}>
                  {l.body}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <p
        className={`px-4 py-3 text-[13.5px] lg:px-5 ${lines.length > 0 ? "border-rule border-t" : ""}`}
      >
        <Link href={href} className="link">
          Open in Logs
        </Link>
      </p>
    </div>
  );
}
