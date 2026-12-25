import { firstWithData, mergeBuckets, mergeFactorFor } from "@/lib/buckets";
import { LocalTime } from "@/components/LocalTime";
import type { Bucket } from "@/lib/queries";
import {
  MINI_STRIP,
  STRIP_H as H,
  stripLayers,
  type StripLayers,
} from "@/lib/strip-shapes";

/** One path per colour, in drawing order (see CheckStrip). */
const LAYERS: Array<[keyof StripLayers, string]> = [
  ["bars", "var(--up-soft)"],
  ["caps", "var(--up)"],
  ["timeouts", "var(--timeout)"],
  ["fails", "var(--fail)"],
];

/**
 * A compact, non-interactive strip for cards and lists. Buckets are merged
 * to the width the strip is likely to get, and a monitor with only a
 * little history shows just that history, labelled with when it began.
 */
export function MiniStrip({
  buckets,
  className = "h-10",
  widthPx = 360,
}: {
  buckets: Bucket[];
  className?: string;
  /** The width the strip will be drawn at, to pick the merge factor. */
  widthPx?: number;
}) {
  const first = firstWithData(buckets);
  if (first < 0) {
    return (
      <div
        className={`bg-bg-sunken text-muted flex items-center rounded-md px-3 text-[12.5px] ${className}`}
      >
        No checks yet
      </div>
    );
  }
  const young = first / buckets.length > 0.75;
  const shown = young ? buckets.slice(first) : buckets;
  const merged = mergeBuckets(
    shown,
    mergeFactorFor(shown.length, young ? widthPx / 2 : widthPx),
  );
  const n = merged.length;
  const scaleMax = Math.max(...merged.map((b) => b.latencyMs ?? 0), 1);
  const layers = stripLayers(merged, scaleMax, null, true, MINI_STRIP);
  const svg = (
    <svg
      viewBox={`0 0 ${n} ${H}`}
      preserveAspectRatio="none"
      className={`block w-full ${className}`}
      aria-hidden="true"
    >
      {LAYERS.map(([layer, fill]) =>
        layers[layer] ? (
          <path key={layer} d={layers[layer]} fill={fill} />
        ) : null,
      )}
    </svg>
  );
  if (!young) return svg;
  return (
    <div className="flex items-end gap-3">
      <span className="text-muted shrink-0 pb-0.5 text-[12.5px] leading-none">
        since <LocalTime ts={buckets[first].ts} style="clock" />
      </span>
      <div className="min-w-0 flex-1">{svg}</div>
    </div>
  );
}
