"use client";

import type { ActionState } from "@/app/app/actions";
import { stopRepeatingAction } from "@/app/app/[pageId]/incidents/actions";
import { LocalTime } from "@/components/LocalTime";
import { describeRepeat, type Cadence } from "@/lib/repeats";
import { ConfirmButton } from "./ConfirmButton";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/**
 * How a window's repeating entry repeats, and the button that stops it.
 * The windows already planned stay.
 */
export function RepeatLine({
  incidentId,
  repeat,
  now,
}: {
  incidentId: string;
  repeat: {
    cadence: Cadence;
    zone: string;
    firstStartsAt: number;
    stoppedAt: number | null;
  };
  now: number;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    stopRepeatingAction,
    {},
  );
  const said = describeRepeat(repeat);
  if (repeat.stoppedAt !== null)
    return (
      <p className="text-muted mt-1 text-[14.5px]">
        Repeated {said.charAt(0).toLowerCase() + said.slice(1)}, until{" "}
        <LocalTime ts={repeat.stoppedAt} style="when" now={now} />.
      </p>
    );
  return (
    <form
      onSubmit={action}
      className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1"
    >
      <input type="hidden" name="incidentId" value={incidentId} />
      <span className="text-muted text-[14.5px]">{said}.</span>
      <ConfirmButton
        question="No more are planned. The ones already planned stay."
        yes="Stop repeating"
        disabled={pending}
      >
        Stop repeating
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}
