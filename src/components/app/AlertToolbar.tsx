"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";
import type { AlertPicker } from "@/lib/on-call-views";

/** Three no-break spaces: what sets a page in under its project in a select. */
const INSET = "\u00a0".repeat(3);

/**
 * Which alerts the list shows: a select that changes the address. With
 * pages in several projects it picks a project, or one status page of a
 * project that has several; with one project, a page. The state filter
 * beside it is a row of links (SegmentedLinks).
 */
export function AlertProjectPicker({
  picker,
  state,
}: {
  /** The choices and the one in force (alertPicker); null draws nothing. */
  picker: AlertPicker | null;
  /** The state filter in force, kept in the address. */
  state: string;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  if (!picker) return null;
  return (
    <>
      <label className="sr-only" htmlFor="alerts-scope">
        {picker.label}
      </label>
      <select
        id="alerts-scope"
        value={picker.current}
        aria-busy={pending}
        onChange={(e) => {
          const q = new URLSearchParams();
          if (state) q.set("state", state);
          // "project:<id>" or "page:<id>"; "" for all.
          const at = e.target.value.indexOf(":");
          if (at > 0)
            q.set(e.target.value.slice(0, at), e.target.value.slice(at + 1));
          const s = q.toString();
          start(() =>
            router.replace(`/app/on-call${s ? `?${s}` : ""}`, {
              scroll: false,
            }),
          );
        }}
        className="field h-[34px] w-auto max-w-full min-w-0 py-0 text-[14px] sm:ml-auto"
      >
        {picker.options.map((o) => (
          <option
            key={o.value}
            value={o.value}
            // Set in only shows: read out, a page says whose it is.
            aria-label={
              o.inner && o.project
                ? `${o.label}, status page of ${o.project}`
                : undefined
            }
          >
            {/* A project's pages sit under it, set in. */}
            {o.inner ? `${INSET}${o.label}` : o.label}
          </option>
        ))}
      </select>
    </>
  );
}
