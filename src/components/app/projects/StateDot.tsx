import type { PageState } from "@/lib/shell";

/**
 * A project's or a status page's state as a dot, and the same in words:
 * the signal colours, used only for state.
 */

const DOT: Record<PageState, string> = {
  down: "bg-fail",
  slow: "bg-slow",
  up: "bg-up",
  none: "bg-faint",
  paused: "ring-1 ring-inset ring-faint",
  maintenance: "ring-2 ring-inset ring-slow",
};

const WORDS: Record<PageState, string> = {
  down: "Down",
  slow: "Slow",
  up: "Up",
  none: "No checks",
  paused: "Paused",
  maintenance: "In maintenance",
};

/** "Down", "In maintenance"; a project with no page has no status page to speak of. */
export function stateWords(state: PageState, pages = 1): string {
  return pages === 0 ? "No status page" : WORDS[state];
}

export function StateDot({
  state,
  className = "",
}: {
  state: PageState;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={`size-2.5 shrink-0 rounded-full ${DOT[state]} ${className}`}
    />
  );
}
