"use client";

import { useState, type ReactNode } from "react";

/**
 * A button for something that cannot be undone. The first click asks, the
 * second submits the enclosing form (or the form named by `form`), so a
 * stray click removes nothing.
 */
export function ConfirmButton({
  children,
  question,
  yes = "Yes, remove it",
  form,
  className = "btn-ghost btn-sm",
  /** What the confirming button looks like: red for what cannot be undone. */
  tone = "danger",
  disabled = false,
  label,
}: {
  children: ReactNode;
  question: string;
  yes?: string;
  form?: string;
  className?: string;
  disabled?: boolean;
  tone?: "danger" | "primary";
  /** The first button's name where its text alone is not enough. */
  label?: string;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking)
    return (
      <button
        type="button"
        className={className}
        disabled={disabled}
        aria-label={label}
        onClick={() => setAsking(true)}
      >
        {children}
      </button>
    );
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span className="text-muted text-[13.5px]">{question}</span>
      <button
        type="submit"
        form={form}
        disabled={disabled}
        className={
          tone === "danger" ? "btn-danger btn-sm" : "btn-primary btn-sm"
        }
      >
        {yes}
      </button>
      <button
        type="button"
        className="btn-secondary btn-sm"
        onClick={() => setAsking(false)}
      >
        Keep it
      </button>
    </span>
  );
}
