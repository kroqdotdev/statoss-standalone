"use client";

import { useId, useRef, useState, type ReactNode } from "react";
import { addMonitor, addMonitors, type ActionState } from "@/app/app/actions";
import type { MonitorType } from "@/db/schema";
import { REMOTE_TYPES } from "@/lib/monitor-types";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";
import { MonitorFields } from "./MonitorFields";
import { ProbeUrl } from "./ProbeUrl";

export function AddMonitorForm({
  pageId,
  first,
  groups,
  componentsOnly = false,
  fullNote = null,
  serverInterval,
}: {
  pageId: string;
  first: boolean;
  groups: string[];
  /** The monitors the limits allow are used up; only a component can still be added. */
  componentsOnly?: boolean;
  /** Why, in a line above the form. */
  fullNote?: ReactNode;
  /** The server's check interval in seconds, the shortest a monitor can have. */
  serverInterval: number;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [saved, setSaved] = useState(0);
  const [chosen, setType] = useState<MonitorType>(
    componentsOnly ? "component" : "http",
  );
  const type = componentsOnly ? "component" : chosen;
  // What was added, for the line under the button: the form may have
  // turned into a component form by the time it shows.
  const [added, setAdded] = useState<MonitorType>("http");
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const submitted = String(formData.get("type") ?? type) as MonitorType;
      const result = await addMonitor(prev, formData);
      // The new card appears on the left; clear the form for the next one.
      if (result.ok) {
        form.current?.reset();
        setAdded(submitted);
        setSaved((n) => n + 1);
      }
      return result;
    },
    {},
  );
  const word = type === "component" ? "component" : "monitor";
  const [many, setMany] = useState(false);

  if (many && !componentsOnly)
    return (
      <PasteMonitorsForm
        pageId={pageId}
        groups={groups}
        onOne={() => setMany(false)}
      />
    );

  return (
    <form ref={form} onSubmit={action} className="space-y-4">
      <div>
        <h2 className="text-[16px] font-medium">
          {componentsOnly
            ? "Add a component"
            : first
              ? "Add the first monitor"
              : "Add a monitor"}
        </h2>
        {fullNote && (
          <p className="text-muted mt-1 text-[13.5px] leading-relaxed">
            {fullNote}
          </p>
        )}
      </div>
      <input type="hidden" name="pageId" value={pageId} />
      <MonitorFields
        compact
        autoFocus={first}
        groups={groups}
        onTypeChange={setType}
        serverInterval={serverInterval}
        resetKey={saved}
        types={componentsOnly ? ["component"] : undefined}
      />
      {REMOTE_TYPES.has(type) && <ProbeUrl form={form} resetKey={saved} />}
      <div className="flex flex-col gap-3">
        <button type="submit" disabled={pending} className="btn-primary">
          {pending ? "Adding" : `Add ${word}`}
        </button>
        <FormMessage
          state={state}
          saved={
            added === "component"
              ? "Added. It shows as up until you say otherwise."
              : added === "heartbeat"
                ? "Added. Copy the ping URL from the card into your job."
                : "Added. The first result comes within two minutes."
          }
        />
        {!componentsOnly && (
          <button
            type="button"
            onClick={() => setMany(true)}
            className="text-muted hover:text-ink w-fit text-[13.5px] underline underline-offset-4"
          >
            Paste several addresses
          </button>
        )}
      </div>
    </form>
  );
}

/** Several HTTP monitors from pasted addresses, one per line. */
function PasteMonitorsForm({
  pageId,
  groups,
  onOne,
}: {
  pageId: string;
  groups: string[];
  onOne: () => void;
}) {
  const form = useRef<HTMLFormElement>(null);
  const listId = useId();
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await addMonitors(prev, formData);
      if (result.ok) form.current?.reset();
      return result;
    },
    {},
  );
  return (
    <form ref={form} onSubmit={action} className="space-y-4">
      <h2 className="text-[16px] font-medium">Add several monitors</h2>
      <input type="hidden" name="pageId" value={pageId} />
      <label className="block">
        <span className="label">Addresses, one per line</span>
        <textarea
          name="urls"
          rows={6}
          required
          spellCheck={false}
          autoFocus
          className="field font-mono text-[13.5px]"
          placeholder={
            "northwind.com\napi.northwind.com/health\nshop.northwind.com"
          }
        />
        <span className="hint">
          Each is checked over HTTP and named after its host. Other kinds are
          added one at a time.
        </span>
      </label>
      <label className="block">
        <span className="label">Group</span>
        <input
          name="groupName"
          maxLength={60}
          list={listId}
          className="field"
        />
        <datalist id={listId}>
          {groups.map((g) => (
            <option key={g} value={g} />
          ))}
        </datalist>
      </label>
      <div className="flex flex-col gap-3">
        <button type="submit" disabled={pending} className="btn-primary">
          {pending ? "Adding" : "Add monitors"}
        </button>
        <FormMessage state={state} />
        <button
          type="button"
          onClick={onOne}
          className="text-muted hover:text-ink w-fit text-[13.5px] underline underline-offset-4"
        >
          Add one at a time
        </button>
      </div>
    </form>
  );
}
