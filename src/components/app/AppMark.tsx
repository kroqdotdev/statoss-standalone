import type { CSSProperties } from "react";
import { MARK_COLOR, type AppMarkData } from "@/lib/app-mark";

/**
 * An app's mark, and the mark with the app's name beside it. The mark is
 * for the eye only: wherever it stands, the name is said next to it or in
 * the row's own text.
 */

const SIZES = {
  /** In a dense row: a log line, a facet. */
  sm: "size-4 rounded-[4px] text-[9px]",
  md: "size-5 rounded-[5px] text-[10.5px]",
  /** Beside a page's title. */
  lg: "size-8 rounded-[7px] text-[15px]",
  /** Beside the title of a project's or an app's own page. */
  xl: "size-9 rounded-lg text-[17px]",
} as const;

export function AppMark({
  mark,
  size = "md",
  className = "",
}: {
  mark: AppMarkData;
  size?: keyof typeof SIZES;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      style={{ "--mark": MARK_COLOR[mark.hue] } as CSSProperties}
      data-letters={mark.letters}
      className={`app-mark ${SIZES[size]} ${className}`}
    />
  );
}

export function AppTag({
  mark,
  name,
  size = "md",
  className = "",
}: {
  mark: AppMarkData;
  name: string;
  size?: keyof typeof SIZES;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex max-w-full min-w-0 items-center gap-1.5 align-middle ${className}`}
    >
      <AppMark mark={mark} size={size} />
      <span className="truncate">{name}</span>
    </span>
  );
}

/**
 * Whose a row is, in a list that holds several projects' rows: the
 * project's mark and name, then the app's name when it says more than the
 * project's does.
 */
export function ScopeTag({
  mark,
  project,
  app,
  size = "md",
  className = "",
}: {
  mark: AppMarkData;
  project: string;
  /** Left out, or the project's own name: only the project is named. */
  app?: string | null;
  size?: keyof typeof SIZES;
  className?: string;
}) {
  const more = app && app !== project ? app : null;
  return (
    <span
      className={`inline-flex max-w-full min-w-0 items-center gap-1.5 align-middle ${className}`}
    >
      <AppMark mark={mark} size={size} />
      <span className="truncate">{project}</span>
      {more && <span className="text-muted truncate font-normal">{more}</span>}
    </span>
  );
}
