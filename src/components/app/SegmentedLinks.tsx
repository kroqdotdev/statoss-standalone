import Link from "next/link";

export interface Segment {
  href: string;
  label: string;
  /** How many it holds, beside the label. */
  count?: number;
  current: boolean;
}

/**
 * A segmented control whose segments are links: the state of a list
 * (open, acknowledged, resolved), a range, lines or patterns. One look for
 * in-page state wherever it is kept in the address.
 */
export function SegmentedLinks({
  segments,
  label,
  className = "",
}: {
  segments: Segment[];
  /** What is being picked, read out: "State". */
  label: string;
  className?: string;
}) {
  return (
    <nav
      aria-label={label}
      className={`border-rule bg-bg-sunken inline-flex max-w-full gap-0.5 overflow-x-auto rounded-[9px] border p-[3px] ${className}`}
    >
      {segments.map((s) => (
        <Link
          key={s.href}
          href={s.href}
          aria-current={s.current ? "page" : undefined}
          className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[13px] font-medium whitespace-nowrap transition-colors pointer-coarse:min-h-10 ${
            s.current
              ? "bg-bg-raised text-ink shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
              : "text-muted hover:text-ink"
          }`}
        >
          {s.label}
          {s.count !== undefined && (
            <span className="font-display text-muted text-[12px] font-medium tabular-nums">
              {s.count.toLocaleString("en-US")}
            </span>
          )}
        </Link>
      ))}
    </nav>
  );
}
