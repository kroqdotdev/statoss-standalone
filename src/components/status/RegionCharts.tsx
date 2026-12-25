import { linePath } from "@/lib/buckets";
import { formatCount } from "@/lib/format";
import { regionSeries, type RegionView } from "@/lib/region-views";

/** How many points a region's line has, whatever the range's buckets. */
const POINTS = 72;
const H = 28;

/** A round top for a shared scale: 200, 500, 800, 1,000, 2,000 ms and so on. */
export function scaleTop(max: number): number {
  const steps = [100, 200, 300, 500, 800, 1000, 1500, 2000, 3000, 5000];
  return steps.find((s) => s >= max) ?? Math.ceil(max / 5000) * 5000;
}

/**
 * Each region's response times under a strip, one small chart per region
 * on one scale, so Singapore's 600 ms sits above Aarhus's 100 rather than
 * dragging a single line up and down as the regions take their turns.
 */
export function RegionCharts({ regions }: { regions: RegionView[] }) {
  const series = regions.map((region) => ({
    region,
    values: regionSeries(region.latency, POINTS),
    median: region.medianMs,
  }));
  const top = scaleTop(
    Math.max(1, ...series.flatMap((s) => s.values.map((v) => v ?? 0))),
  );
  return (
    <details className="group mt-3 text-[13px]">
      <summary className="text-muted hover:text-ink w-fit cursor-pointer select-none pointer-coarse:min-h-11">
        Response time by region
      </summary>
      <div className="mt-2 space-y-1.5">
        {series.map(({ region, values, median }) => (
          <div
            key={region.region}
            className="grid grid-cols-[4.25rem_minmax(0,1fr)_4.5rem] items-end gap-x-2.5 sm:grid-cols-[6rem_minmax(0,1fr)_5rem]"
          >
            <span className="truncate pb-0.5">
              <span className="sm:hidden">{region.short}</span>
              <span className="max-sm:hidden">{region.name}</span>
            </span>
            <svg
              viewBox={`0 0 ${values.length} ${H}`}
              preserveAspectRatio="none"
              className="block w-full"
              style={{ height: H }}
              aria-hidden="true"
            >
              <line
                x1={0}
                x2={values.length}
                y1={0.5}
                y2={0.5}
                stroke="var(--rule)"
                vectorEffect="non-scaling-stroke"
              />
              <line
                x1={0}
                x2={values.length}
                y1={H - 0.5}
                y2={H - 0.5}
                stroke="var(--rule-strong)"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={linePath(values, top, H)}
                fill="none"
                stroke="var(--ink)"
                strokeWidth={1.25}
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            <span className="text-muted pb-0.5 text-right">
              {median === null ? "no readings" : `${formatCount(median)} ms`}
            </span>
          </div>
        ))}
        <p className="text-muted text-[12px]">
          Medians over this range, on one scale up to {formatCount(top)} ms.
          {regions
            .filter((r) => r.speedPlace !== null)
            .map(
              (r) =>
                ` ${r.name}'s places are scaled to ${r.speedPlace?.split(", ")[0]}, its fastest place.`,
            )
            .join("")}
        </p>
      </div>
    </details>
  );
}
