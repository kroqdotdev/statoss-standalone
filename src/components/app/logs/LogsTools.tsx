"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useInertBehind, useNarrow } from "./layers";

/** A log alert rule from the search: straight to it for one app, else pick the app. */
export function CreateLogAlert({
  apps,
  q,
}: {
  apps: Array<{ id: string; name: string }>;
  q: string;
}) {
  const [open, setOpen] = useState(false);
  const [appId, setAppId] = useState(apps[0]?.id ?? "");
  const href = (id: string) =>
    `/app/apps/${id}/log-alerts/new${q.trim() ? `?${new URLSearchParams({ q: q.trim() })}` : ""}`;
  if (apps.length === 0) return null;
  if (apps.length === 1)
    return (
      <Link href={href(apps[0].id)} className="btn-secondary btn-sm">
        New log alert
      </Link>
    );
  return (
    <div className="contents">
      <button
        type="button"
        className="btn-secondary btn-sm"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        New log alert
      </button>
      {open && (
        <div className="border-rule order-last flex w-full max-w-[32rem] flex-wrap items-end gap-3 rounded-lg border p-3">
          <label className="block min-w-0 flex-1">
            <span className="label">App</span>
            <select
              className="field"
              value={appId}
              onChange={(e) => setAppId(e.target.value)}
            >
              {apps.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <Link href={href(appId)} className="btn-primary btn-sm mb-1">
            Continue
          </Link>
        </div>
      )}
    </div>
  );
}

/**
 * Facets beside the list on a wide screen, on a sheet of their own: they
 * are counts, and their rows answer the pointer as the list's do. On a
 * phone, behind a button that opens them over the page as a modal layer,
 * closed again by Close, Escape or picking one, with focus back on the
 * button.
 */
export function FacetsDrawer({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const narrow = useNarrow();
  // Open only where it covers the page; a wide screen shows them beside.
  const shown = open && narrow;
  const layer = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useInertBehind(layer, shown);
  const wasShown = useRef(false);
  useEffect(() => {
    if (shown) heading.current?.focus();
    else if (wasShown.current) button.current?.focus();
    wasShown.current = shown;
  }, [shown]);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="btn-secondary btn-sm lg:hidden"
        aria-expanded={shown}
        onClick={() => setOpen(true)}
      >
        Facets
      </button>
      <aside
        ref={layer}
        role={shown ? "dialog" : undefined}
        aria-modal={shown ? true : undefined}
        aria-label={shown ? undefined : "Facets"}
        aria-labelledby={shown ? titleId : undefined}
        onKeyDown={(e) => {
          if (shown && e.key === "Escape") {
            e.stopPropagation();
            setOpen(false);
          }
        }}
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("a")) setOpen(false);
        }}
        className={
          shown
            ? "bg-bg-raised fixed inset-0 z-[55] overflow-y-auto px-5 py-4"
            : "lg:sheet-inset hidden self-start lg:block lg:p-3"
        }
      >
        {shown && (
          <div className="mb-3 flex items-center justify-between">
            <h2
              id={titleId}
              ref={heading}
              tabIndex={-1}
              className="text-[16px] font-medium outline-none"
            >
              Facets
            </h2>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => setOpen(false)}
            >
              Close
            </button>
          </div>
        )}
        {children}
      </aside>
    </>
  );
}
