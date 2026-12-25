import type { ActionState } from "@/app/app/actions";

export function FormMessage({
  state,
  saved = "Saved.",
}: {
  state: ActionState;
  saved?: string;
}) {
  if (state.error)
    return (
      <p
        role="alert"
        className="text-fail flex items-center gap-2 text-[13.5px]"
      >
        <span aria-hidden="true" className="bg-fail size-1.5 rounded-full" />
        {state.error}
      </p>
    );
  if (state.ok)
    return (
      <p
        role="status"
        className="text-ink flex items-center gap-2 text-[13.5px]"
      >
        <span aria-hidden="true" className="bg-ink size-1.5 rounded-full" />
        {state.message ?? saved}
      </p>
    );
  return null;
}
