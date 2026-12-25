/**
 * One figure for a dashboard, set as the figures of a band are: the
 * number, what it counts under it, and a line under that. No chart, so no
 * colour: the number is the point.
 */
export function BigNumber({
  label,
  value,
  sub,
}: {
  label: string;
  /** Null when it could not be read. */
  value: number | null;
  sub?: string;
}) {
  return (
    <div>
      <p className="font-display text-[2.5rem] leading-none font-semibold tabular-nums">
        {value === null ? "?" : value.toLocaleString("en")}
      </p>
      <p className="text-muted mt-1.5 text-[13px] leading-snug">{label}</p>
      {sub && (
        <p className="text-muted mt-0.5 text-[12.5px] leading-snug">{sub}</p>
      )}
    </div>
  );
}
