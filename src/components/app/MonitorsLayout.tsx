"use client";

import { useState, type ReactNode } from "react";

/**
 * The Monitors tab's two columns: the count line with its buttons over the
 * list, and the add panel beside them, sticky. On a phone the panel is
 * behind an "Add a monitor" button, unless the page is being set up.
 */
export function MonitorsLayout({
  count,
  actions,
  list,
  panel,
  startOpen,
}: {
  count: ReactNode;
  /** Import and Export. */
  actions: ReactNode;
  list: ReactNode;
  panel: ReactNode;
  startOpen: boolean;
}) {
  const [open, setOpen] = useState(startOpen);
  return (
    <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="min-w-0">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <p className="text-muted mr-auto text-[14.5px]">{count}</p>
          <button
            type="button"
            aria-expanded={open}
            aria-controls="add"
            onClick={() => {
              setOpen((o) => !o);
              if (!open)
                setTimeout(
                  () =>
                    document
                      .getElementById("add")
                      ?.scrollIntoView({ behavior: "smooth", block: "start" }),
                  0,
                );
            }}
            className="btn-primary btn-sm xl:hidden"
          >
            Add a monitor
          </button>
          <div className="flex shrink-0 gap-2">{actions}</div>
        </div>
        {list}
      </div>
      <aside id="add" className={`min-w-0 ${open ? "" : "max-xl:hidden"}`}>
        {/* A card taller than the window scrolls by itself instead of hiding its button. */}
        <div className="xl:sticky xl:top-24 xl:max-h-[calc(100vh-7rem)] xl:overflow-y-auto">
          {panel}
        </div>
      </aside>
    </div>
  );
}
