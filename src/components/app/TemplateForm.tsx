"use client";

import { useRef, useState } from "react";
import type { ActionState } from "@/app/app/actions";
import { saveTemplate } from "@/app/app/[pageId]/incidents/templates/actions";
import {
  IMPACT_LABELS,
  IMPACTS,
  INCIDENT_STATUSES,
  STATUS_LABELS,
} from "@/lib/incidents";
import type { TemplateView } from "@/lib/templates";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/** Creates a template, or edits one when `template` is given. */
export function TemplateForm({
  pageId,
  monitors,
  template,
  onDone,
}: {
  pageId: string;
  monitors: Array<{ id: string; name: string }>;
  template?: TemplateView;
  /** Called after a successful save, so a card can close its editor. */
  onDone?: () => void;
}) {
  const [kind, setKind] = useState<"incident" | "maintenance">(
    template?.kind ?? "incident",
  );
  const form = useRef<HTMLFormElement>(null);
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await saveTemplate(prev, formData);
      if (result.ok) {
        // A new template's form clears, so a second click does not add a twin.
        if (!template) form.current?.reset();
        onDone?.();
      }
      return result;
    },
    {},
  );
  return (
    <form ref={form} onSubmit={action} className="space-y-4">
      <input type="hidden" name="pageId" value={pageId} />
      {template && (
        <input type="hidden" name="templateId" value={template.id} />
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="label">Template name</span>
          <input
            name="name"
            required
            maxLength={60}
            className="field"
            defaultValue={template?.name}
          />
        </label>
        <label className="block">
          <span className="label">Used for</span>
          <select
            name="kind"
            className="field"
            value={kind}
            onChange={(e) =>
              setKind(
                e.target.value === "maintenance" ? "maintenance" : "incident",
              )
            }
          >
            <option value="incident">An incident</option>
            <option value="maintenance">A maintenance window</option>
          </select>
        </label>
      </div>
      <label className="block">
        <span className="label">Title</span>
        <input
          name="title"
          required
          maxLength={120}
          className="field"
          defaultValue={template?.title}
        />
      </label>
      {kind === "incident" && (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="label">Status</span>
            <select
              name="status"
              className="field"
              defaultValue={template?.status ?? "investigating"}
            >
              {INCIDENT_STATUSES.filter((s) => s !== "resolved").map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABELS[s]}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="label">Impact</span>
            <select
              name="impact"
              className="field"
              defaultValue={template?.impact ?? "partial"}
            >
              {IMPACTS.map((i) => (
                <option key={i} value={i}>
                  {IMPACT_LABELS[i]}
                </option>
              ))}
            </select>
            <span className="hint">
              What the page headline says while it is open.
            </span>
          </label>
        </div>
      )}
      <label className="block">
        <span className="label">
          {kind === "incident" ? "First update" : "Notice"}
        </span>
        <textarea
          name="body"
          rows={3}
          maxLength={4000}
          className="field"
          defaultValue={template?.body}
        />
      </label>
      {monitors.length > 0 && (
        <fieldset>
          <legend className="label">Affects</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {monitors.map((m) => (
              <label
                key={m.id}
                className="flex items-center gap-2 text-[14.5px]"
              >
                <input
                  type="checkbox"
                  name="monitorIds"
                  value={m.id}
                  defaultChecked={template?.monitorIds.includes(m.id)}
                  className="size-4 accent-[var(--brand)]"
                />
                {m.name}
              </label>
            ))}
          </div>
          <span className="hint">None ticked means the whole page.</span>
        </fieldset>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className="btn-primary">
          {template ? "Save template" : "Add template"}
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}
