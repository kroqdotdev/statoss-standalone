"use client";

import type { ActionState } from "@/app/app/actions";
import { saveLogsLimits } from "@/app/app/account/logs/actions";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/** The team's daily cap for logs, in MB, and how long lines are kept. */
export function LogsSettingsForm({
  capMb,
  retentionDays,
  minMb,
  maxMb,
  choices,
}: {
  capMb: number;
  retentionDays: number;
  minMb: number;
  maxMb: number;
  choices: readonly number[];
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    saveLogsLimits,
    {},
  );
  return (
    <form onSubmit={action} className="space-y-4">
      <label className="block">
        <span className="label">Daily cap</span>
        <span className="flex items-center gap-2 text-[14.5px]">
          <input
            name="capMb"
            type="number"
            min={minMb}
            max={maxMb}
            step={1}
            className="field w-32"
            defaultValue={capMb}
            required
          />
          MB a day
        </span>
        <span className="hint">
          {minMb} to {maxMb.toLocaleString("en")} MB.
        </span>
      </label>
      <label className="block">
        <span className="label">Keep lines for</span>
        <select
          name="retentionDays"
          className="field w-auto"
          defaultValue={String(retentionDays)}
        >
          {choices.map((d) => (
            <option key={d} value={d}>
              {d} days
            </option>
          ))}
        </select>
        <span className="hint">
          Lines already stored keep the retention they were stored with.
        </span>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}
