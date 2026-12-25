import Link from "next/link";
import type { ReactNode } from "react";
import { SubTabs, type SubTab } from "./SubTabs";

export interface Crumb {
  href: string;
  label: string;
}

/**
 * The top of every dashboard page: a trail back when the page is two or
 * more levels down, the title naming what the page is, one line under it,
 * the page's actions on the right, and its tabs. Tabs are the only second
 * level; nothing sits between them and the content.
 */
export function PageHeader({
  crumbs = [],
  title,
  beside,
  sub,
  actions,
  tabs,
  tabsLabel,
}: {
  crumbs?: Crumb[];
  title: ReactNode;
  /** After the title, on its line: a state chip. */
  beside?: ReactNode;
  sub?: ReactNode;
  actions?: ReactNode;
  tabs?: SubTab[];
  /** What the tabs are, read out: "Northwind sections". */
  tabsLabel?: string;
}) {
  return (
    <header className={tabs ? "mb-7" : "mb-8"}>
      {crumbs.length > 0 && (
        <nav
          aria-label="Trail"
          className="text-muted mb-1.5 flex flex-wrap items-center gap-x-1.5 text-[13.5px]"
        >
          {crumbs.map((c, i) => (
            <span key={c.href} className="flex items-center gap-1.5">
              {i > 0 && (
                <span aria-hidden="true" className="text-faint">
                  /
                </span>
              )}
              <Link
                href={c.href}
                className="hover:text-ink underline-offset-4 hover:underline"
              >
                {c.label}
              </Link>
            </span>
          ))}
        </nav>
      )}
      <div className="flex flex-wrap items-end gap-x-6 gap-y-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="display-sm min-w-0 text-[2.15rem] break-words">
              {title}
            </h1>
            {beside}
          </div>
          {sub && (
            <div className="text-muted mt-1.5 text-[14.5px] leading-snug break-words">
              {sub}
            </div>
          )}
        </div>
        {actions && (
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:max-w-full sm:shrink-0">
            {actions}
          </div>
        )}
      </div>
      {tabs && <SubTabs tabs={tabs} label={tabsLabel ?? "Sections"} />}
    </header>
  );
}
