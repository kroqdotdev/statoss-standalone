import type { ReactNode } from "react";

/**
 * The Save button of a form that runs over several settings sections,
 * held at the bottom of a wide screen while the form is on it, so a change
 * made at the top can be saved without scrolling past the rest. On a
 * phone it sits after the form, where it covers no field.
 */
export function SaveBar({ children }: { children: ReactNode }) {
  return (
    <div className="bg-bg border-rule mt-2 flex flex-wrap items-center gap-3 border-t py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] lg:sticky lg:bottom-0 lg:z-10 lg:pr-20">
      {children}
    </div>
  );
}
