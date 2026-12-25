import Link from "next/link";
import { LevelMark } from "../LevelMark";

export interface TopRow {
  key: string;
  label: string;
  /** A CSS colour for its mark, or null for none. */
  color: string | null;
  value: number;
  href?: string;
  shortId?: string;
  /** For an issue: its level, which the mark names as well as colours. */
  level?: { label: string; like: string };
}

/**
 * The largest groups of a dashboard panel, most first, each with its share
 * of the largest behind its name in ink; issues link to their page. It is
 * a sheet's table: put it straight on a sheet, with no padding around it.
 */
export function TopTable({
  rows,
  unit,
  empty,
  head = true,
}: {
  rows: TopRow[];
  /** What the numbers count, for the column's name. */
  unit: string;
  empty?: string;
  /** The columns' names shown; without, they are for a screen reader alone. */
  head?: boolean;
}) {
  if (rows.length === 0)
    return (
      <p className="text-muted p-4 text-[13.5px]">
        {empty ?? `No ${unit.toLowerCase()} in this time.`}
      </p>
    );
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <table className="sheet-table text-[13.5px]">
      <thead className={head ? undefined : "sr-only"}>
        <tr>
          <th scope="col">Name</th>
          <th scope="col" className="!text-right">
            {unit}
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const name = (
            <span className="flex min-w-0 items-center gap-2">
              {r.color &&
                (r.level ? (
                  <LevelMark
                    like={r.level.like}
                    color={r.color}
                    label={r.level.label}
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className="inline-block size-2.5 shrink-0 rounded-[2px]"
                    style={{ background: r.color }}
                  />
                ))}
              {r.shortId && (
                <span className="text-muted shrink-0 font-mono text-[12px]">
                  {r.shortId}
                </span>
              )}
              <span className="truncate">{r.label}</span>
            </span>
          );
          return (
            // A row that leads somewhere answers the pointer.
            <tr key={r.key} className={r.href ? "sheet-row" : undefined}>
              <td className="max-w-0">
                <span className="relative block">
                  <span
                    aria-hidden="true"
                    className="bg-chart-tint absolute -inset-y-1 -left-1.5 rounded-[4px]"
                    style={{
                      width: `calc(${Math.max(1, (r.value / max) * 100)}% + 0.375rem)`,
                    }}
                  />
                  <span className="relative block">
                    {r.href ? (
                      <Link
                        href={r.href}
                        className="underline-offset-4 hover:underline"
                      >
                        {name}
                      </Link>
                    ) : (
                      name
                    )}
                  </span>
                </span>
              </td>
              <td className="w-24 text-right tabular-nums">
                {r.value.toLocaleString("en")}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
