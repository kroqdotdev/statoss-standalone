"use client";

import { useState } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  addIssueToIncident,
  incidentFromIssue,
} from "@/app/app/issues/actions";
import { FormMessage } from "../FormMessage";
import { useFormAction } from "../useFormAction";

/** Opening an incident from an issue, or adding the issue to one open. */
export function IssueIncidentForms({
  issueId,
  title,
  intro,
  pages,
  pageId,
  openIncidents,
}: {
  issueId: string;
  title: string;
  /** The first update, written from the issue. */
  intro: string;
  pages: Array<{ id: string; name: string }>;
  /** The page picked at first: the open alert's, else the app's. */
  pageId: string;
  openIncidents: Array<{
    id: string;
    title: string;
    internal: boolean;
    pageName: string;
  }>;
}) {
  const [openState, openAction, opening] = useFormAction<ActionState>(
    incidentFromIssue,
    {},
  );
  const [addState, addAction, adding] = useFormAction<ActionState>(
    addIssueToIncident,
    {},
  );
  const [internal, setInternal] = useState(true);
  const [shown, setShown] = useState<"open" | "add" | null>(null);
  if (shown === null)
    return (
      <div className="flex flex-wrap gap-2">
        {pages.length > 0 && (
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={() => setShown("open")}
          >
            Open an incident
          </button>
        )}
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
          <input type="hidden" name="issueId" value={issueId} />
          <h3 className="text-[15px] font-medium">Open an incident</h3>
          <label className="block">
            <span className="label">Page</span>
            <select name="pageId" className="field" defaultValue={pageId}>
              {pages.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="label">Title</span>
            <input
              name="title"
              className="field"
              maxLength={120}
              defaultValue={title.slice(0, 120)}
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
          <input type="hidden" name="issueId" value={issueId} />
          <h3 className="text-[15px] font-medium">Add to an open incident</h3>
          <select name="incidentId" className="field">
            {openIncidents.map((i) => (
              <option key={i.id} value={i.id}>
                {i.title}, {i.pageName}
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
