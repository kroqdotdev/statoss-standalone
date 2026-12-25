import type { ReactNode } from "react";

/**
 * Nothing here yet: one sentence saying so and the one thing to do next,
 * on a sheet like the list that will be there, under a still pulse line.
 */
export function EmptyState({
  title,
  children,
  action,
  className = "",
}: {
  /** A heading over the sentence, where the screen has none of its own for it. */
  title?: string;
  /** The sentence. */
  children: ReactNode;
  /** One button or link: what makes the first row. */
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`sheet flex min-h-40 flex-col items-start justify-center gap-3 p-8 ${className}`}
    >
      <svg
        viewBox="0 0 120 24"
        width="120"
        height="24"
        aria-hidden="true"
        className="text-rule-strong"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M0 12h44l5-9 8 18 6-13 3 4h54" />
      </svg>
      {title ? (
        <div>
          <h2 className="text-[15px] font-medium">{title}</h2>
          <p className="text-muted mt-0.5 text-[14.5px]">{children}</p>
        </div>
      ) : (
        <p className="text-[15px]">{children}</p>
      )}
      {action}
    </div>
  );
}
