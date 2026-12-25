"use client";

import { useState } from "react";
import type { ActionState } from "@/app/app/actions";
import { publishInternal } from "@/app/app/[pageId]/incidents/actions";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/**
 * On-call: puts an internal incident on the page. Subscribers are told
 * as of an incident opened now, unless the box is unticked; a resolved one
 * is history and nobody is told.
 */
export function PublishIncidentForm({
  incidentId,
  canTell,
}: {
  incidentId: string;
  /** The server allows subscribers and the incident is still open. */
  canTell: boolean;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    publishInternal,
    {},
  );
  const [tell, setTell] = useState(true);
  return (
    <form onSubmit={action} className="space-y-3">
      <input type="hidden" name="incidentId" value={incidentId} />
      <h3 className="text-[16px] font-medium">Internal</h3>
      <p className="text-muted text-[14.5px]">
        Not on the page. Publishing puts it there with its updates.
      </p>
      {canTell && (
        <label className="flex items-center gap-2 text-[14.5px]">
          <input type="hidden" name="notifyShown" value="1" />
          <input
            type="checkbox"
            name="notify"
            checked={tell}
            onChange={(e) => setTell(e.target.checked)}
            className="size-4 accent-[var(--brand)]"
          />
          Tell subscribers
        </label>
      )}
      <div className="flex items-center gap-3">
        <button
          type="submit"
          className="btn-secondary btn-sm"
          disabled={pending}
        >
          Publish on the page
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}
