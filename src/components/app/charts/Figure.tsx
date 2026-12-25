import Link from "next/link";
import type { ReactNode } from "react";
import { Rising } from "@/components/app/charts/Rising";

/**
 * A band of figures across the top of an overview: two to four numbers
 * on one sheet, hairlines between them, each with what it counts under
 * it, how it moved, and its last days as a line. On a phone they sit two
 * to a row. A figure in a signal colour is one outside its bounds; the
 * rest are ink.
 */
export function Figures({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`sheet overflow-hidden ${className}`}>
      {/* The hairlines are the rule's colour showing between the cells. */}
      <div className="bg-rule grid grid-cols-2 gap-px sm:auto-cols-fr sm:grid-flow-col sm:grid-cols-none">
        {children}
      </div>
    </div>
  );
}

/** How a figure moved against the time before it. */
export interface FigureChange {
  dir: "up" | "down" | "same";
  /** "86 more than the day before", "the same as the day before". */
  text: string;
}

/** The change between two counts, in words: never a colour, more is not worse. */
export function changeOf(
  now: number,
  before: number,
  than: string,
  count: (n: number) => string = (n) => n.toLocaleString("en"),
): FigureChange {
  if (now === before) return { dir: "same", text: `The same as ${than}` };
  // Nothing before: "685 more" than none says less than that.
  if (before === 0) return { dir: "up", text: `None ${than}` };
  const more = now > before;
  return {
    dir: more ? "up" : "down",
    text: `${count(Math.abs(now - before))} ${more ? "more" : "fewer"} than ${than}`,
  };
}

/**
 * A figure's last days or hours as a line: for the eye only, the number
 * above it is what is read. Hidden on a phone.
 */
function Sparkline({
  points,
  fitted = false,
}: {
  points: number[];
  /**
   * A share in percent: drawn from 95, or from its own lowest point below
   * that, so a small dip shows without looking like a fall to nothing.
   */
  fitted?: boolean;
}) {
  if (points.length < 2) return null;
  const low = fitted ? Math.min(95, ...points) : 0;
  const high = Math.max(...points);
  // A line that does not move sits at its height, not at the floor.
  const span = high - low || (fitted ? 1 : Math.max(1, high));
  const x = (i: number) => (i / (points.length - 1)) * 100;
  // 2px kept clear above and below, so the line's width is not cut.
  const y = (v: number) =>
    fitted && high === low ? 2 : 22 - ((v - low) / span) * 20;
  const line = points
    .map(
      (v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(2)} ${y(v).toFixed(2)}`,
    )
    .join(" ");
  const last = points[points.length - 1];
  return (
    <span aria-hidden="true" className="relative mt-3 hidden h-6 sm:block">
      <svg
        viewBox="0 0 100 24"
        preserveAspectRatio="none"
        className="absolute inset-0 size-full overflow-visible"
      >
        <path d={`${line} L100 24 L0 24 Z`} fill="var(--chart-tint)" />
        <path
          d={line}
          fill="none"
          stroke="var(--chart-ink)"
          strokeWidth="1.5"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <span
        className="absolute right-0 size-1 translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--chart-ink)]"
        style={{ top: `${(y(last) / 24) * 100}%` }}
      />
    </span>
  );
}

export function Figure({
  value,
  label,
  sub,
  change,
  spark,
  sparkFitted = false,
  tone = "",
  href,
  name,
}: {
  /** The number as it reads: "99.36%", "114 ms", "1,204". */
  value: ReactNode;
  /** What it counts, in lower case: "checks passed, last 24 hours". */
  label: string;
  /** A second line under the label: "of 1,310 sent". */
  sub?: ReactNode;
  /** How it moved against the time before. */
  change?: FigureChange | null;
  /** Its last days or hours, oldest first. */
  spark?: number[] | null;
  /** The spark is a share: drawn from its own lowest point, not from zero. */
  sparkFitted?: boolean;
  /** A text colour class for a figure outside its bounds. */
  tone?: string;
  /** Where the figure's list is, when it has one. */
  href?: string;
  /** The value as it is spoken, when `value` is not plain text. */
  name?: string;
}) {
  const spoken =
    name ??
    (typeof value === "string" || typeof value === "number"
      ? String(value)
      : null);
  const number = (
    <span
      className={`font-display block text-[2.5rem] leading-none font-semibold tabular-nums ${tone}`}
    >
      {spoken === null ? value : <Rising text={spoken}>{value}</Rising>}
    </span>
  );
  return (
    <div className="bg-bg-raised flex min-w-0 flex-col px-5 py-4 max-sm:px-4 max-sm:last:odd:col-span-2">
      {href ? (
        <Link
          href={href}
          aria-label={spoken === null ? undefined : `${spoken} ${label}`}
          className="block underline-offset-4 hover:underline"
        >
          {number}
        </Link>
      ) : (
        <div>{number}</div>
      )}
      <p className="text-muted mt-1.5 text-[13px] leading-snug">{label}</p>
      {change && (
        <p className="text-muted mt-0.5 flex items-start gap-1.5 text-[12.5px] leading-snug">
          {change.dir !== "same" && (
            <svg
              viewBox="0 0 8 8"
              width="8"
              height="8"
              aria-hidden="true"
              className="mt-[5px] shrink-0"
              fill="currentColor"
            >
              <path
                d={change.dir === "up" ? "M4 1 7.5 7h-7z" : "M4 7 .5 1h7z"}
              />
            </svg>
          )}
          <span className="min-w-0">{change.text}</span>
        </p>
      )}
      {sub && (
        <p className="text-muted mt-0.5 text-[12.5px] leading-snug">{sub}</p>
      )}
      {spark && spark.length > 1 && (
        <>
          <span className="flex-1" />
          <Sparkline points={spark} fitted={sparkFitted} />
        </>
      )}
    </div>
  );
}
