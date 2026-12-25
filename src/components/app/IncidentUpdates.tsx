"use client";

import { useEffect, useRef, useState } from "react";
import { LocalTime } from "@/components/LocalTime";
import { editUpdate } from "@/app/app/[pageId]/incidents/actions";
import type { ActionState } from "@/app/app/actions";
import { STATUS_LABELS } from "@/lib/incidents";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

function statusWord(status: string): string {
  return (
    STATUS_LABELS[status as keyof typeof STATUS_LABELS] ??
    (status === "completed" ? "Completed" : status)
  );
}

const PIP: Record<string, string> = {
  resolved: "bg-up",
  completed: "bg-up",
  monitoring: "bg-slow",
  identified: "bg-fail",
  investigating: "bg-fail",
};

/** One entry of the timeline: the time as its marker, a pip, the words. */
function Entry({
  ts,
  now,
  pip,
  children,
  aside,
}: {
  ts: number;
  now: number;
  pip: string;
  children: React.ReactNode;
  aside?: React.ReactNode;
}) {
  return (
    <li className="relative grid grid-cols-[3.25rem_14px_minmax(0,1fr)] gap-x-2.5 pb-4 after:absolute after:top-4 after:bottom-0 after:left-[4.1rem] after:w-px after:bg-[var(--rule)] last:pb-0 last:after:hidden sm:grid-cols-[3.25rem_14px_minmax(0,1fr)_auto]">
      <span className="text-muted font-display pt-px text-[14px] font-medium tabular-nums">
        <LocalTime ts={ts} style="clock" now={now} />
      </span>
      <span
        aria-hidden="true"
        className={`relative z-10 mt-1.5 size-[9px] rounded-full ${pip}`}
      />
      <div className="min-w-0 text-[14.5px] leading-relaxed">{children}</div>
      {aside && (
        <div className="col-start-3 mt-1 sm:col-start-4 sm:mt-0">{aside}</div>
      )}
    </li>
  );
}

/** One posted update, with its text open to a fix that mails nobody. */
function UpdateRow({
  incidentId,
  update,
  now,
}: {
  incidentId: string;
  update: {
    id: string;
    status: string;
    body: string;
    createdAt: number;
    /** Who posted it from the dashboard. */
    author?: string | null;
  };
  now: number;
}) {
  const [editing, setEditing] = useState(false);
  // Focus goes back to the Edit button once the box closes, not to the page.
  const editButton = useRef<HTMLButtonElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (!editing && opened.current) editButton.current?.focus();
    opened.current = editing;
  }, [editing]);
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await editUpdate(prev, formData);
      if (result.ok) setEditing(false);
      return result;
    },
    {},
  );
  const word = statusWord(update.status);
  return (
    <Entry
      ts={update.createdAt}
      now={now}
      pip={PIP[update.status] ?? "bg-rule-strong"}
      aside={
        editing ? undefined : (
          <button
            ref={editButton}
            type="button"
            onClick={() => setEditing(true)}
            aria-label={`Edit the ${word.toLowerCase()} update`}
            className="btn-ghost btn-sm"
          >
            Edit
          </button>
        )
      }
    >
      {editing ? (
        <form onSubmit={action} className="space-y-2">
          <input type="hidden" name="incidentId" value={incidentId} />
          <input type="hidden" name="updateId" value={update.id} />
          <label className="block">
            <span className="label">{word}</span>
            <textarea
              name="message"
              rows={4}
              required
              maxLength={4000}
              defaultValue={update.body}
              className="field"
              autoFocus
            />
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={pending}
              className="btn-secondary btn-sm"
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="btn-ghost btn-sm"
            >
              Cancel
            </button>
            <span className="text-muted text-[13.5px]">
              Subscribers are not told.
            </span>
            <FormMessage state={state} />
          </div>
        </form>
      ) : (
        <>
          <p>
            <span className="font-semibold">{word}.</span>{" "}
            <span className="whitespace-pre-line">{update.body}</span>
          </p>
          {(update.author || state.ok) && (
            <p className="text-muted mt-0.5 text-[13px]" role="status">
              {state.ok ? state.message : update.author}
            </p>
          )}
        </>
      )}
    </Entry>
  );
}

/**
 * An incident's updates as a timeline, newest first, each open to a fix,
 * and at the foot the moment it began. It sits on a sheet, which the
 * screen around it brings; the sides are set here.
 */
export function IncidentUpdates({
  incidentId,
  updates,
  opened,
  now,
}: {
  incidentId: string;
  /** What "today" is measured from. */
  now: number;
  updates: Array<{
    id: string;
    status: string;
    body: string;
    createdAt: number;
    author?: string | null;
  }>;
  /** When it began, and how. */
  opened: {
    at: number;
    kind: "incident" | "maintenance";
    auto: boolean;
    /** Maintenance still to come: the start is ahead. */
    planned: boolean;
  };
}) {
  return (
    <ol className="px-4 py-4 lg:px-5">
      {updates.map((u) => (
        <UpdateRow key={u.id} incidentId={incidentId} update={u} now={now} />
      ))}
      <Entry
        ts={opened.at}
        now={now}
        pip={
          opened.kind === "maintenance"
            ? "bg-transparent ring-2 ring-inset ring-slow"
            : "bg-fail"
        }
      >
        <span className="text-muted">
          {opened.kind === "maintenance"
            ? opened.planned
              ? "Starts"
              : "Started"
            : opened.auto
              ? "Opened by the checks"
              : "Opened"}
          {", "}
          <LocalTime ts={opened.at} style="when" now={now} />
        </span>
      </Entry>
    </ol>
  );
}
