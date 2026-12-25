"use client";

import { usePathname } from "next/navigation";
import type { SectionGroup } from "./SectionNav";

/**
 * The name of the open Settings section, for the page's h1: the item whose
 * address is the longest start of this one. The layout draws the header
 * once for every section, so the title has to read the address itself.
 */
export function SettingsTitle({
  groups,
  fallback = "Settings",
}: {
  groups: SectionGroup[];
  fallback?: string;
}) {
  const pathname = usePathname();
  const current = groups
    .flatMap((g) => g.items)
    .filter((i) => pathname === i.href || pathname.startsWith(`${i.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0];
  return <>{current?.label ?? fallback}</>;
}
