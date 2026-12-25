import Link from "next/link";
import { DEFAULT_RANGE, rangesWithin, type RangeKey } from "@/lib/ranges";

export function RangeSwitch({
  current,
  basePath = "/",
  fragment = "",
  maxDays = Infinity,
  home = DEFAULT_RANGE,
}: {
  current: RangeKey;
  basePath?: string;
  /** Appended to each link, so a switch inside a section stays in view. */
  fragment?: string;
  /** Hides ranges longer than the server keeps totals. */
  maxDays?: number;
  /** The range the bare address shows, which its link leaves out. */
  home?: RangeKey;
}) {
  return (
    <nav
      aria-label="Time range"
      className="bg-bg-sunken flex flex-wrap gap-1 rounded-lg p-1 text-[13.5px]"
    >
      {rangesWithin(maxDays).map((spec) => {
        const isCurrent = spec.key === current;
        return (
          <Link
            key={spec.key}
            href={`${spec.key === home ? basePath : `${basePath}?range=${spec.key}`}${fragment}`}
            aria-current={isCurrent ? "page" : undefined}
            className={
              isCurrent
                ? "bg-bg-raised text-ink shadow-card rounded-md px-2 py-1 font-medium whitespace-nowrap sm:px-3 pointer-coarse:py-2.5"
                : "text-muted hover:text-ink rounded-md px-2 py-1 whitespace-nowrap sm:px-3 pointer-coarse:py-2.5"
            }
          >
            {spec.label}
          </Link>
        );
      })}
    </nav>
  );
}
