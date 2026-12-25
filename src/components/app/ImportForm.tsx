"use client";

import { useState } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  applyImport,
  readImport,
  type ReadState,
} from "@/app/app/[pageId]/monitors/import/actions";
import { LocalTime } from "@/components/LocalTime";
import { SOURCE_LABELS } from "@/lib/import";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/**
 * Two steps: paste and read, then tick and import. The rows travel back
 * to the server as JSON in the second form, so nothing is kept between
 * the steps on the server.
 */
export function ImportForm({
  pageId,
  room,
}: {
  pageId: string;
  /** How many more monitors the server allows on this page. */
  room: number;
}) {
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const [applied, setApplied] = useState(false);
  // "Today" and the year are measured from when the preview opened.
  const [openedAt] = useState(() => Date.now());
  const [read, readAction, reading] = useFormAction<ReadState>(
    async (prev, formData) => {
      const next = await readImport(prev, formData);
      // Rows are keyed by position, so a choice made on the previous
      // paste must not silently drop rows of this one.
      if (next.result) {
        setUnticked(new Set());
        setApplied(false);
      }
      return next;
    },
    {},
  );
  const [apply, applyAction, applying] = useFormAction<ActionState>(
    async (prev, formData) => {
      const next = await applyImport(prev, formData);
      // Once applied, the list goes: a second press would add everything again.
      if (next.ok) setApplied(true);
      return next;
    },
    {},
  );
  const result = applied ? undefined : read.result;
  const toggle = (key: string, on: boolean) =>
    setUnticked((prev) => {
      const next = new Set(prev);
      if (on) next.delete(key);
      else next.add(key);
      return next;
    });
  const chosenMonitors =
    result?.monitors.filter((c) => !unticked.has(c.key)) ?? [];
  const chosenIncidents =
    result?.incidents.filter((i) => !unticked.has(i.key)) ?? [];
  const checked = chosenMonitors.filter(
    (c) => c.fields.type !== "component",
  ).length;

  return (
    <div className="space-y-8">
      <form onSubmit={readAction} className="space-y-3">
        <label className="block">
          <span className="label">Paste the export</span>
          <textarea
            name="text"
            rows={8}
            spellCheck={false}
            className="field font-mono text-[12.5px]"
          />
          <span className="hint">
            UptimeRobot monitors (the API&apos;s JSON or the CSV export), Better
            Stack monitors (API JSON), Statuspage components or incidents (API
            JSON), or any CSV with a URL column.
          </span>
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={reading} className="btn-secondary">
            {reading ? "Reading" : "Read it"}
          </button>
          {read.error && <FormMessage state={{ error: read.error }} />}
        </div>
      </form>

      {result && (
        <form onSubmit={applyAction} className="space-y-4">
          <input type="hidden" name="pageId" value={pageId} />
          <input
            type="hidden"
            name="monitors"
            value={JSON.stringify(chosenMonitors)}
          />
          <input
            type="hidden"
            name="incidents"
            value={JSON.stringify(chosenIncidents)}
          />
          <p className="text-[14.5px]">
            Read as{" "}
            <b className="font-medium">{SOURCE_LABELS[result.source]}</b>:{" "}
            {result.monitors.length > 0 &&
              `${result.monitors.length} monitor${result.monitors.length === 1 ? "" : "s"}`}
            {result.monitors.length > 0 &&
              result.incidents.length > 0 &&
              " and "}
            {result.incidents.length > 0 &&
              `${result.incidents.length} past incident${result.incidents.length === 1 ? "" : "s"}`}
            . Untick what should stay behind.
          </p>
          {result.monitors.length > 0 && (
            <ul className="sheet sheet-list">
              {result.monitors.map((c) => (
                <li
                  key={c.key}
                  className="flex items-start gap-3 px-4 py-2.5 text-[14.5px] lg:px-5"
                >
                  <input
                    type="checkbox"
                    checked={!unticked.has(c.key)}
                    onChange={(e) => toggle(c.key, e.target.checked)}
                    className="mt-1 size-4 accent-[var(--brand)]"
                    aria-label={`Import ${c.fields.name}`}
                  />
                  <span className="min-w-0">
                    <span className="block font-medium">
                      {c.fields.name}
                      {c.fields.groupName ? (
                        <span className="text-muted font-normal">
                          , in {c.fields.groupName}
                        </span>
                      ) : null}
                    </span>
                    <span className="text-muted block truncate text-[12.5px]">
                      {c.summary}
                    </span>
                    {c.warning && (
                      <span className="text-timeout-ink block text-[12.5px]">
                        {c.warning}
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {result.incidents.length > 0 && (
            <ul className="sheet sheet-list">
              {result.incidents.map((i) => (
                <li
                  key={i.key}
                  className="flex items-start gap-3 px-4 py-2.5 text-[14.5px] lg:px-5"
                >
                  <input
                    type="checkbox"
                    checked={!unticked.has(i.key)}
                    onChange={(e) => toggle(i.key, e.target.checked)}
                    className="mt-1 size-4 accent-[var(--brand)]"
                    aria-label={`Import ${i.title}`}
                  />
                  <span className="min-w-0">
                    <span className="block font-medium">
                      {i.kind === "maintenance" ? "Maintenance: " : ""}
                      {i.title}
                    </span>
                    <span className="text-muted block text-[12.5px]">
                      <LocalTime
                        ts={i.startedAt}
                        style="dateTime"
                        now={openedAt}
                      />{" "}
                      · {i.updates.length} update
                      {i.updates.length === 1 ? "" : "s"}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          )}
          {checked > room && (
            <p className="text-timeout-ink text-[13.5px]">
              {room === 0
                ? "This server allows no more monitors on this page, so only components will be added. Components do not count."
                : `This server allows ${room} more monitor${room === 1 ? "" : "s"} on this page. The first ${room} ticked will be added and the rest skipped. Components do not count.`}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={
                applying ||
                (chosenMonitors.length === 0 && chosenIncidents.length === 0)
              }
              className="btn-primary"
            >
              {applying ? "Importing" : "Import what is ticked"}
            </button>
            <FormMessage state={apply} />
          </div>
        </form>
      )}
    </div>
  );
}
