"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { DOCS_BLURBS, type DocsSection } from "./sections";

/**
 * The foot of a docs page: the next page in sidebar order. `sections` is the
 * sidebar's pages, flat. Nothing on the last page, on the overview (its list
 * is the page), or on a page the sidebar does not list.
 */
export function DocNext({ sections }: { sections: DocsSection[] }) {
  const pathname = usePathname();
  if (pathname === "/docs") return null;
  const at = sections.findIndex((s) => s.href === pathname);
  const next = at === -1 ? undefined : sections[at + 1];
  if (!next) return null;
  return (
    <nav aria-label="Next page" className="border-rule mt-14 border-t pt-5">
      <p className="text-muted text-[14px]">Next</p>
      <Link
        href={next.href}
        className="link display-sm mt-1 inline-block text-[1.7rem]"
      >
        {next.label}
      </Link>
      {DOCS_BLURBS[next.href] && (
        <p className="text-muted mt-1.5 max-w-[34rem] text-[14.5px] leading-snug">
          {DOCS_BLURBS[next.href]}
        </p>
      )}
    </nav>
  );
}
