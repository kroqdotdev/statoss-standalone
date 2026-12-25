"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ScrollRow } from "./ScrollRow";

export interface SettingsNavItem {
  href: string;
  label: string;
}

/**
 * The second row under a page's tabs: which settings are on this screen.
 * Small pills, so the main tabs stay the main tabs.
 */
export function SettingsNav({
  items,
  label = "Settings sections",
}: {
  items: SettingsNavItem[];
  label?: string;
}) {
  const pathname = usePathname();
  // The item whose address is the longest start of this one, so an
  // alert's own page under the first item still marks the first item.
  const current = items
    .filter((i) => pathname === i.href || pathname.startsWith(`${i.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0]?.href;
  return (
    <ScrollRow
      aria-label={label}
      className="bg-bg-sunken w-fit max-w-full gap-1 rounded-lg p-1 text-[13.5px]"
    >
      {items.map((item) => {
        const active = item.href === current;
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={`flex items-center rounded-md px-3 py-1 whitespace-nowrap pointer-coarse:min-h-10 ${
              active
                ? "bg-bg-raised text-ink shadow-card font-medium"
                : "text-muted hover:text-ink"
            }`}
          >
            {item.label}
          </Link>
        );
      })}
    </ScrollRow>
  );
}
