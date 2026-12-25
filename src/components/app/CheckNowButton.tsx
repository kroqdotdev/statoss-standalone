"use client";

import { checkNow, type ActionState } from "@/app/app/actions";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/** Runs one check now and says what it found, beside the button. */
export function CheckNowButton({
  monitorId,
  className = "btn-secondary btn-sm",
}: {
  monitorId: string;
  className?: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(checkNow, {});
  return (
    <form onSubmit={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="monitorId" value={monitorId} />
      <button type="submit" disabled={pending} className={className}>
        {pending ? "Checking" : "Check now"}
      </button>
      <FormMessage state={state} />
    </form>
  );
}
