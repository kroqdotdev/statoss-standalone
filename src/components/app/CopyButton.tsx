"use client";

import { useState } from "react";

/**
 * Copies text to the clipboard. The label says Copied for a moment, read
 * out as it changes; when the clipboard refuses, a message beside the
 * button says so, and the text stays visible to select.
 */
export function CopyButton({
  text,
  label = "Copy",
  className = "btn-secondary btn-sm",
  name,
}: {
  text: string;
  label?: string;
  className?: string;
  /** The button's accessible name, when several sit on one screen; starts with the label. */
  name?: string;
}) {
  const [state, setState] = useState<"idle" | "done" | "refused">("idle");
  const done = state === "done";
  return (
    <>
      <button
        type="button"
        aria-label={name && !done ? name : undefined}
        aria-live="polite"
        className={className}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setState("done");
            setTimeout(() => setState("idle"), 1500);
          } catch {
            setState("refused");
          }
        }}
      >
        {done ? "Copied" : label}
      </button>
      {state === "refused" && (
        <span role="status" className="text-fail text-[13px]">
          The clipboard refused; select the text and copy it.
        </span>
      )}
    </>
  );
}
