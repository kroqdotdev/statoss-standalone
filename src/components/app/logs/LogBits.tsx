"use client";

import { AppMark } from "@/components/app/AppMark";
import { LevelMark } from "@/components/app/LevelMark";
import { RowMenuButton } from "@/components/app/Menu";
import type { AppMarkData } from "@/lib/app-mark";
import { formatUtcDay, formatUtcStamp } from "@/lib/format";
import type { LogLevelLike } from "@/lib/log-query";
import {
  LEVEL_NAMES,
  LOUD_LEVELS,
  formatLogTime,
  levelColor,
  levelOf,
  msOf,
  type Line,
} from "@/lib/logs-view";
import { useViewerZone } from "@/lib/viewer-zone";

/** A line's time in the visitor's zone, to the millisecond. */
export function LogTime({ time, now }: { time: string; now: number }) {
  const zone = useViewerZone("UTC");
  const ms = msOf(time);
  if (!Number.isFinite(ms)) return <span>{time}</span>;
  return (
    // dateTime takes at most three digits of a second; the title has all nine.
    <time
      dateTime={new Date(ms).toISOString()}
      title={`${formatUtcStamp(ms, zone)}, ${time}`}
    >
      {formatLogTime(ms, zone, now)}
    </time>
  );
}

/** A severity range's mark, in the schema's colour for it; its name is written beside it. */
export function RangeMark({
  like,
  className = "size-2.5",
}: {
  like: LogLevelLike;
  className?: string;
}) {
  return (
    <LevelMark like={like} color={levelColor(like)} className={className} />
  );
}

/**
 * Whether any of the lines is from another day than now, so their times
 * carry the day and the time column is wider for all of them. The lines
 * are in time's order, so the ends say it.
 */
export function useDated(lines: Line[], now: number): boolean {
  const zone = useViewerZone("UTC");
  const today = formatUtcDay(now, zone, now);
  return [lines[0], lines[lines.length - 1]].some((l) => {
    if (!l) return false;
    const ms = msOf(l.time);
    return Number.isFinite(ms) && formatUtcDay(ms, zone, now) !== today;
  });
}

/**
 * One line as a row, 28px of mono: its time, its level's mark, whose it
 * is, then the message. The whole row opens it. Warning and above say
 * their level before the message and carry it on the row's left edge;
 * the rest are told by the mark alone, with the level in its title.
 * Inside a ContextRow the row's menu button sits at its end; elsewhere
 * there is none.
 */
export function LineRow({
  line,
  now,
  appName,
  appMark,
  projectName,
  onOpen,
  current = false,
  dated = false,
  owner = true,
}: {
  line: Line;
  now: number;
  appName?: string;
  /**
   * Shown before the service where the list holds several apps' lines:
   * the app's mark inside a project, its project's with every project.
   */
  appMark?: AppMarkData;
  /** The app's project, with every project: said in the title. */
  projectName?: string;
  onOpen: (line: Line) => void;
  current?: boolean;
  /** Some line of the list is from another day: room for the day in every row. */
  dated?: boolean;
  /** Whose the line is, as a column; left out where every line is one service's. */
  owner?: boolean;
}) {
  const like = levelOf(line.severity);
  const label = line.levelLabel || LEVEL_NAMES[like];
  const loud = LOUD_LEVELS.has(like);
  return (
    <div
      className={`sheet-row flex items-start rounded-[inherit] sm:items-center ${current ? "sheet-row-selected" : ""}`}
      // The open line's edge is the plum one; no row is tinted.
      style={
        loud && !current
          ? { boxShadow: `inset 3px 0 0 ${levelColor(like)}` }
          : undefined
      }
    >
      <button
        type="button"
        onClick={() => onOpen(line)}
        aria-current={current ? "true" : undefined}
        className="flex min-w-0 flex-1 flex-col gap-0.5 py-1.5 pr-2 pl-4 text-left font-mono text-[12.5px] -outline-offset-2 sm:h-7 sm:flex-row sm:items-center sm:gap-3 sm:py-0"
      >
        <span className="text-muted flex max-w-full min-w-0 shrink-0 items-center gap-2">
          <span
            className={`shrink-0 whitespace-nowrap tabular-nums ${dated ? "sm:w-[8.5rem]" : "sm:w-24"}`}
          >
            <LogTime time={line.time} now={now} />
          </span>
          <span
            className="flex w-4 shrink-0 items-center justify-center"
            title={line.level || label}
          >
            <RangeMark like={like} className="size-2.5" />
            <span className="sr-only">{label}</span>
          </span>
          {owner && (
            <span
              className="flex min-w-0 items-center gap-1.5 sm:w-[9rem] xl:w-[14rem]"
              title={[projectName, appName, line.service]
                .filter((part) => part)
                .join(", ")}
            >
              {appMark && <AppMark mark={appMark} size="sm" />}
              {/* The app by name, so two apps' lines never read as one's;
                  its service after it where the row is wide. */}
              <span className="truncate">
                {appName || line.service || ""}
                {appName && line.service && line.service !== appName && (
                  <span className="max-xl:hidden"> / {line.service}</span>
                )}
              </span>
            </span>
          )}
        </span>
        <span className="text-ink block w-full min-w-0 truncate sm:w-auto sm:flex-1">
          {loud && (
            // Said once: the level's name is beside its mark for a reader.
            <span aria-hidden="true" className="mr-2 font-semibold">
              {label}
            </span>
          )}
          {line.body.slice(0, 400)}
        </span>
      </button>
      <RowMenuButton className="text-muted hover:text-ink hover:bg-hover mr-1 inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors pointer-coarse:size-11" />
    </div>
  );
}
