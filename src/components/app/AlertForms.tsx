"use client";

import { useRef, useState } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  actOnAlert,
  addAlertToIncident,
  incidentFromAlert,
  noteOnAlert,
} from "@/app/app/[pageId]/alerts/actions";
import type { AlertStatus } from "@/db/schema";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/** The snoozes the dashboard offers, in minutes. */
const SNOOZES = [
  { minutes: 60, label: "1 h", name: "Snooze for 1 hour" },
  { minutes: 240, label: "4 h", name: "Snooze for 4 hours" },
  { minutes: 1440, label: "24 h", name: "Snooze for 24 hours" },
] as const;

/**
 * Acknowledge (or take it back) and resolve, for an open alert, and with
 * `snooze` the snoozes. `quiet` for rows in a list, where a plum button
 * on every row would outweigh the alerts themselves.
 */
export function AlertActions({
  alertId,
  status,
  snoozed = false,
  snooze = false,
  quiet = false,
}: {
  alertId: string;
  status: AlertStatus;
  snoozed?: boolean;
  snooze?: boolean;
  quiet?: boolean;
}) {
  const [state, action, pending] = useFormAction<ActionState>(actOnAlert, {});
  if (status === "resolved") return null;
  return (
    <form onSubmit={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="alertId" value={alertId} />
      {status === "triggered" || snoozed ? (
        <button
          type="submit"
          name="act"
          value="acknowledge"
          className={quiet ? "btn-secondary btn-sm" : "btn-primary btn-sm"}
          disabled={pending}
        >
          Acknowledge
        </button>
      ) : (
        <button
          type="submit"
          name="act"
          value="unacknowledge"
          className="btn-secondary btn-sm"
          disabled={pending}
        >
          Unacknowledge
        </button>
      )}
      <button
        type="submit"
        name="act"
        value="resolve"
        className={quiet ? "btn-ghost btn-sm" : "btn-secondary btn-sm"}
        disabled={pending}
      >
        Resolve
      </button>
      {snooze && (
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-muted text-[13.5px]">Snooze</span>
          {SNOOZES.map((s) => (
            <button
              key={s.minutes}
              type="submit"
              name="act"
              value={`snooze-${s.minutes}`}
              aria-label={s.name}
              className="btn-ghost btn-sm"
              disabled={pending}
            >
              {s.label}
            </button>
          ))}
        </span>
      )}
      {state.error && <FormMessage state={state} />}
    </form>
  );
}

export function AlertNoteForm({ alertId }: { alertId: string }) {
  const form = useRef<HTMLFormElement>(null);
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await noteOnAlert(prev, formData);
      if (result.ok) form.current?.reset();
      return result;
    },
    {},
  );
  return (
    <form ref={form} onSubmit={action} className="space-y-3">
      <input type="hidden" name="alertId" value={alertId} />
      <label className="block">
        <span className="label">Note</span>
        <textarea name="note" rows={2} className="field" maxLength={25000} />
      </label>
      <div className="flex items-center gap-3">
        <button
          type="submit"
          className="btn-secondary btn-sm"
          disabled={pending}
        >
          Add note
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/**
 * On-call: an alert's incidents. Opens one from the alert, internal by
 * default, or adds the alert to one already open on the page.
 */
export function AlertIncidentForms({
  alertId,
  summary,
  intro,
  openIncidents,
}: {
  alertId: string;
  summary: string;
  /** The first update, written from the alert. */
  intro: string;
  openIncidents: Array<{ id: string; title: string; internal: boolean }>;
}) {
  const [openState, openAction, opening] = useFormAction<ActionState>(
    incidentFromAlert,
    {},
  );
  const [addState, addAction, adding] = useFormAction<ActionState>(
    addAlertToIncident,
    {},
  );
  const [internal, setInternal] = useState(true);
  // One form at a time, opened from its button: most alerts need neither.
  const [shown, setShown] = useState<"open" | "add" | null>(null);
  if (shown === null)
    return (
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn-secondary btn-sm"
          onClick={() => setShown("open")}
        >
          Open an incident
        </button>
        {openIncidents.length > 0 && (
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={() => setShown("add")}
          >
            Add to an open incident
          </button>
        )}
      </div>
    );
  return (
    <div className="space-y-6">
      {shown === "open" && (
        <form onSubmit={openAction} className="space-y-3">
          <input type="hidden" name="alertId" value={alertId} />
          <h3 className="text-[16px] font-medium">Open an incident</h3>
          <label className="block">
            <span className="label">Title</span>
            <input
              name="title"
              className="field"
              maxLength={120}
              defaultValue={summary.slice(0, 120)}
              required
            />
          </label>
          <label className="block">
            <span className="label">First update</span>
            <textarea
              name="message"
              rows={3}
              className="field"
              maxLength={4000}
              defaultValue={intro}
            />
          </label>
          <label className="block">
            <span className="label">Impact on the page</span>
            <select name="impact" className="field" defaultValue="partial">
              <option value="none">None</option>
              <option value="degraded">Degraded</option>
              <option value="partial">Partial outage</option>
              <option value="major">Major outage</option>
            </select>
          </label>
          <label className="flex items-center gap-2 text-[14.5px]">
            <input
              type="checkbox"
              name="internal"
              checked={internal}
              onChange={(e) => setInternal(e.target.checked)}
              className="size-4 accent-[var(--brand)]"
            />
            Internal, not on the page
          </label>
          <p className="text-muted text-[13.5px]">
            {internal
              ? "Nobody is told until it is published."
              : "Opens on the page and tells subscribers."}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              className="btn-primary btn-sm"
              disabled={opening}
            >
              Open incident
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => setShown(null)}
            >
              Cancel
            </button>
            <FormMessage state={openState} />
          </div>
        </form>
      )}
      {shown === "add" && openIncidents.length > 0 && (
        <form onSubmit={addAction} className="space-y-3">
          <input type="hidden" name="alertId" value={alertId} />
          <h3 className="text-[16px] font-medium">Add to an open incident</h3>
          <select name="incidentId" className="field">
            {openIncidents.map((i) => (
              <option key={i.id} value={i.id}>
                {i.title}
                {i.internal ? " (internal)" : ""}
              </option>
            ))}
          </select>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              className="btn-primary btn-sm"
              disabled={adding}
            >
              Add to incident
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => setShown(null)}
            >
              Cancel
            </button>
            <FormMessage state={addState} />
          </div>
        </form>
      )}
    </div>
  );
}
