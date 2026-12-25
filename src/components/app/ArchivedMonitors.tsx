"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import type { ActionState } from "@/app/app/actions";
import { LocalTime } from "@/components/LocalTime";
import { FormMessage } from "./FormMessage";

export interface ArchivedMonitorRow {
  id: string;
  name: string;
  target: string;
  archivedAt: number;
}

/**
 * A page's archived monitors, under its live ones: each can come back,
 * last on the page, or be removed with its history.
 */
export function ArchivedMonitors({
  rows,
  now,
  restore,
  remove,
}: {
  rows: ArchivedMonitorRow[];
  now: number;
  restore: (prev: ActionState, formData: FormData) => Promise<ActionState>;
  remove: (formData: FormData) => Promise<void>;
}) {
  if (rows.length === 0) return null;
  return (
    <section className="mt-10" aria-labelledby="archived-monitors">
      <h2 id="archived-monitors" className="display-sm text-[1.25rem]">
        Archived
      </h2>
      <p className="text-muted mt-1 text-[14px]">
        Off the page and unchecked, with their history.
      </p>
      <div className="sheet sheet-list mt-3">
        {rows.map((row) => (
          <ArchivedRow
            key={row.id}
            row={row}
            now={now}
            restore={restore}
            remove={remove}
          />
        ))}
      </div>
    </section>
  );
}

function ArchivedRow({
  row,
  now,
  restore,
  remove,
}: {
  row: ArchivedMonitorRow;
  now: number;
  restore: (prev: ActionState, formData: FormData) => Promise<ActionState>;
  remove: (formData: FormData) => Promise<void>;
}) {
  const [state, action, pending] = useActionState(restore, {});
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{row.name}</p>
        <p className="text-muted truncate text-[13.5px]">
          {row.target} · archived{" "}
          <LocalTime ts={row.archivedAt} style="when" now={now} />
        </p>
        {state.error && <FormMessage state={state} />}
      </div>
      <div className="flex items-center gap-2">
        <form action={action}>
          <input type="hidden" name="monitorId" value={row.id} />
          <button
            type="submit"
            disabled={pending}
            className="btn-secondary btn-sm"
            aria-label={`Restore ${row.name}`}
          >
            Restore
          </button>
        </form>
        <form
          action={remove}
          onSubmit={(e) => {
            if (!window.confirm(`Remove ${row.name} and its history?`))
              e.preventDefault();
          }}
        >
          <input type="hidden" name="monitorId" value={row.id} />
          <RemoveButton name={row.name} />
        </form>
      </div>
    </div>
  );
}

/** Remove, held while its form is on its way so a second press sends nothing. */
function RemoveButton({ name }: { name: string }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="btn-ghost btn-sm text-fail"
      aria-label={`Remove ${name}`}
    >
      Remove
    </button>
  );
}
