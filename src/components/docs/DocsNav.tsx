"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useId, useState, type CSSProperties } from "react";
import { NAV_GAP_REM, NAV_ROW_REM } from "./nav-size";
import { isCurrent, type DocsSection } from "./sections";

/*
 * On a desktop with a mouse the list is compact: every row, a group's title
 * too, is one fixed row high and groups sit one gap apart, so the whole
 * list fits a window of 800px with every group open and its height is a
 * sum (nav-size.ts). A phone or a touch screen keeps the roomier rows.
 */
const ROW = "lg:pointer-fine:h-(--docs-row) lg:pointer-fine:py-0";
const TITLE =
  "lg:pointer-fine:mb-0 lg:pointer-fine:flex lg:pointer-fine:h-(--docs-row) lg:pointer-fine:items-center";
const GROUP = "mt-5 lg:pointer-fine:mt-(--docs-gap)";
const MEASURES = {
  "--docs-row": `${NAV_ROW_REM}rem`,
  "--docs-gap": `${NAV_GAP_REM}rem`,
} as CSSProperties;

/** A group of the sidebar, as the layout hands it over. */
export interface DocsNavGroup {
  title: string;
  sections: DocsSection[];
}

/**
 * The docs sidebar: the groups and their pages, the current one in ink. On a
 * phone it folds to one button that names the page, so the article starts
 * near the top; it closes again when a page is picked.
 */
export function DocsNav({ groups }: { groups: DocsNavGroup[] }) {
  const pathname = usePathname();
  const listId = useId();
  // The pathname the menu was opened on: moving to another page closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;
  const current = groups
    .flatMap((g) => g.sections)
    .find((s) => isCurrent(s.href, pathname));
  return (
    <nav aria-label="Documentation" className="text-[14px]" style={MEASURES}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpenOn(open ? null : pathname)}
        className="border-rule bg-bg-raised flex w-full items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-left lg:hidden pointer-coarse:min-h-11"
      >
        <span className="text-ink font-medium">{current?.label ?? "Docs"}</span>
        <span className="text-muted">{open ? "Close" : "All pages"}</span>
      </button>
      <div
        id={listId}
        className={`${open ? "block" : "hidden"} mt-3 lg:mt-0 lg:block`}
      >
        {groups.map((group, i) => (
          <div key={group.title} className={i === 0 ? "" : GROUP}>
            <p
              id={`${listId}-${i}`}
              className={`text-ink mb-1 font-medium lg:px-2.5 ${TITLE}`}
            >
              {group.title}
            </p>
            <ul
              aria-labelledby={`${listId}-${i}`}
              className="space-y-0.5 lg:pointer-fine:space-y-0"
            >
              {group.sections.map((section) => {
                const active = isCurrent(section.href, pathname);
                return (
                  <li key={section.href}>
                    <Link
                      href={section.href}
                      aria-current={active ? "page" : undefined}
                      className={`flex items-center rounded-md py-1 lg:px-2.5 pointer-coarse:min-h-11 ${ROW} ${
                        active
                          ? "text-ink bg-bg-raised font-medium"
                          : "text-muted hover:text-ink"
                      }`}
                    >
                      {section.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </nav>
  );
}
