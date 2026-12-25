"use client";

import { Fragment, useState, type ReactNode } from "react";
import { ContextRow, RowMenuButton, type MenuItem } from "./Menu";

export interface MonitorRowData {
  id: string;
  /** The row for a screen reader: "Checkout, down". */
  label: string;
  /** Whether the row starts open: it does when something is wrong. */
  open: boolean;
  items: MenuItem[];
  /** The dot's colour classes; drawn here, as the row's own element. */
  dot: string;
  name: string;
  /** "HTTP, Payments" under the name. */
  meta: string;
  /** The state words and their colour classes: under the name on a phone, where the State column is not. */
  state: ReactNode;
  stateTone: string;
  /** The readout cells, drawn on the server. */
  cells: ReactNode;
  /** What opens under the row: the chart, regions, failures and actions. */
  detail: ReactNode;
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      viewBox="0 0 12 12"
      aria-hidden="true"
      className={`text-faint mt-[5px] size-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
    >
      <path
        d="M4 2.5 7.5 6 4 9.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * The overview's monitors, one row each, opening to the monitor's chart on
 * a click. Rows with trouble start open; a right-click or the row's "⋯"
 * has what can be done to the monitor. The rows are a sheet's table
 * (`sheet-table`), which sets their sides and the hairlines between them;
 * an open row has no hairline between it and its chart.
 */
export function MonitorRows({
  rows,
  columns,
}: {
  rows: MonitorRowData[];
  /** How many cells a row has, for the detail to span. */
  columns: number;
}) {
  const [open, setOpen] = useState<Set<string>>(
    () => new Set(rows.filter((r) => r.open).map((r) => r.id)),
  );
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <>
      {rows.map((r) => {
        const isOpen = open.has(r.id);
        return (
          <Fragment key={r.id}>
            <ContextRow
              as="tr"
              items={r.items}
              label={r.label}
              id={`m-${r.id}`}
              className={`sheet-row align-middle ${
                isOpen ? "[&>td]:!border-b-0" : ""
              }`}
            >
              {/* Takes what the readouts leave, and wraps inside it. */}
              <td className="w-full">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  aria-controls={`detail-${r.id}`}
                  onClick={() => toggle(r.id)}
                  className="flex w-full min-w-[8.5rem] items-start gap-2 text-left"
                >
                  <Chevron open={isOpen} />
                  <span
                    aria-hidden="true"
                    className={`mt-[5px] size-2.5 shrink-0 rounded-full ${r.dot}`}
                  />
                  <span className="min-w-0">
                    <span className="block text-[15px] leading-tight font-medium break-words">
                      {r.name}
                    </span>
                    <span className="text-muted mt-0.5 block text-[13px] leading-snug">
                      {r.meta}
                    </span>
                    <span
                      className={`mt-0.5 block text-[13px] leading-snug sm:hidden ${r.stateTone}`}
                    >
                      {r.state}
                    </span>
                  </span>
                </button>
              </td>
              {/* Made here, so the server's cells are not an unkeyed array child. */}
              <Fragment>{r.cells}</Fragment>
              <td className="w-10 !pr-2 !pl-0 text-right lg:!pr-3">
                <RowMenuButton />
              </td>
            </ContextRow>
            {isOpen && (
              <tr id={`detail-${r.id}`}>
                {/* Set in under the row's name from 640px. */}
                <td
                  colSpan={columns}
                  className="!px-4 !pt-1 !pb-5 sm:!pl-12 lg:!pr-5 lg:!pl-[3.25rem]"
                >
                  {/* The chart measures itself, so the cell must not grow to it. */}
                  <div className="w-0 min-w-full">{r.detail}</div>
                </td>
              </tr>
            )}
          </Fragment>
        );
      })}
    </>
  );
}
