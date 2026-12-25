import type { ReactNode } from "react";

/**
 * Several actions in a page header: they wrap inside the width of the
 * screen, and on a phone take the line under the title rather than
 * squeezing it. PageHeader keeps its actions from shrinking, so the cap
 * is set here.
 */
export function HeaderActions({ children }: { children: ReactNode }) {
  return (
    <div className="flex max-w-[calc(100vw-2.5rem)] flex-wrap items-center gap-2 max-sm:min-w-[calc(100vw-2.5rem)]">
      {children}
    </div>
  );
}
