"use client";

import { useState, type ReactNode } from "react";

/**
 * The card that adds things to a page, with a tab per kind: a monitor of
 * your own or a vendor whose status page a component follows; an email
 * import or a webhook. One card, so both are in sight without a second
 * card below the fold.
 */
export function AddPanel({
  tabs,
  label,
}: {
  tabs: Array<{ key: string; label: string; content: ReactNode }>;
  /** What the tabs choose between, read out: "What to add". */
  label: string;
}) {
  const [tab, setTab] = useState(tabs[0]?.key ?? "");
  return (
    <div className="panel p-5">
      {tabs.length > 1 && (
        <div
          role="tablist"
          aria-label={label}
          className="bg-bg-sunken mb-5 grid gap-1 rounded-lg p-1 text-[13.5px]"
          style={{
            gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))`,
          }}
        >
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              onClick={() => setTab(t.key)}
              className={`rounded-md px-3 py-1.5 transition-colors pointer-coarse:min-h-11 ${
                tab === t.key
                  ? "bg-bg-raised text-ink shadow-[var(--shadow)]"
                  : "text-muted hover:text-ink"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}
      {/* Every tab stays mounted, so a half-filled form survives a look at another. */}
      {tabs.map((t) => (
        <div key={t.key} hidden={tab !== t.key}>
          {t.content}
        </div>
      ))}
    </div>
  );
}
