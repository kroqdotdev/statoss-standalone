import { useId, type ReactNode } from "react";

/**
 * A section of a page: its heading on the paper, with one action beside
 * it at most, and what it holds on a sheet under it. A sheet is the white
 * surface data sits on (the `sheet` utility): every list, table, chart
 * and band of figures goes on one, and never a sheet inside a sheet.
 */
export function SheetSection({
  id,
  title,
  action,
  note,
  children,
  bare = false,
  className = "",
}: {
  /** The heading's id: the section is named by it. */
  id?: string;
  title: string;
  /** A link or a button at the heading's end. */
  action?: ReactNode;
  /** A line under the sheet, on the paper: what the numbers cover. */
  note?: ReactNode;
  children: ReactNode;
  /** The children bring their own sheet (or are not data: a sentence). */
  bare?: boolean;
  className?: string;
}) {
  const own = useId();
  const headingId = id ?? own;
  return (
    <section aria-labelledby={headingId} className={className}>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id={headingId} className="display-sm text-[1.25rem]">
          {title}
        </h2>
        {action && <div className="text-[14px]">{action}</div>}
      </div>
      {bare ? children : <div className="sheet">{children}</div>}
      {note && <p className="text-muted mt-2 text-[12.5px]">{note}</p>}
    </section>
  );
}
