"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ScrollRow } from "./ScrollRow";

export interface SubTab {
  href: string;
  label: string;
  /** A count beside the label: open alerts, monitors. */
  count?: number;
  /** Also active under these paths: Releases for /app/releases/... */
  also?: string[];
}

/**
 * A row of underlined tabs under a page heading. The first tab is the
 * section's index and is only active on its own path; the others are
 * active for anything beneath them.
 */
export function SubTabs({ tabs, label }: { tabs: SubTab[]; label: string }) {
  const pathname = usePathname();
  const base = tabs[0]?.href;
  const under = (p: string) => pathname === p || pathname.startsWith(`${p}/`);
  return (
    <ScrollRow aria-label={label} className="border-rule mt-5 gap-x-6 border-b">
      {tabs.map((tab) => {
        const active =
          (tab.href === base ? pathname === base : under(tab.href)) ||
          (tab.also ?? []).some(under);
        return (
          <Link
            key={tab.href}
            href={tab.href}
            aria-current={active ? "page" : undefined}
            className={`-mb-px flex items-center gap-1.5 border-b-2 pt-2 pb-2.5 text-[14.5px] font-medium whitespace-nowrap transition-colors pointer-coarse:min-h-11 ${
              active
                ? "border-brand text-ink"
                : "text-muted hover:text-ink border-transparent"
            }`}
          >
            {tab.label}
            {tab.count !== undefined && tab.count > 0 && (
              <span className="text-muted font-display text-[13px] font-medium tabular-nums">
                {tab.count.toLocaleString("en-US")}
              </span>
            )}
          </Link>
        );
      })}
    </ScrollRow>
  );
}
