"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import type { ReactNode } from "react";

export interface SectionGroup {
  /** "You", "Team": said above its items; none for a single group. */
  label?: string;
  items: Array<{ href: string; label: string }>;
}

/**
 * The left column of a settings-style screen: its sections, grouped, with
 * the open one marked; the screen beside it holds one form. On a phone the
 * list becomes a picker above the form.
 */
export function SectionLayout({
  groups,
  label,
  children,
}: {
  groups: SectionGroup[];
  /** What the sections are, read out: "Settings sections". */
  label: string;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const all = groups.flatMap((g) => g.items);
  // The item whose address is the longest start of this one.
  const current = all
    .filter((i) => pathname === i.href || pathname.startsWith(`${i.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0]?.href;
  return (
    <div className="grid gap-x-12 gap-y-6 lg:grid-cols-[12.5rem_minmax(0,1fr)]">
      <nav
        aria-label={label}
        className="hidden self-start lg:sticky lg:top-24 lg:block"
      >
        {groups.map((g, i) => (
          <div key={g.label ?? i} className={i > 0 ? "mt-5" : ""}>
            {g.label && (
              <p className="text-muted mb-1.5 pl-3 text-[12.5px]">{g.label}</p>
            )}
            <ul className="border-rule border-l">
              {g.items.map((item) => {
                const active = item.href === current;
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      aria-current={active ? "page" : undefined}
                      className={`-ml-px block border-l-2 py-1.5 pl-3 text-[14px] ${
                        active
                          ? "border-brand text-ink font-medium"
                          : "text-muted hover:text-ink border-transparent"
                      }`}
                    >
                      {item.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>
      <label className="block lg:hidden">
        <span className="sr-only">{label}</span>
        <select
          className="field"
          value={current ?? ""}
          onChange={(e) => router.push(e.target.value)}
        >
          {groups.map((g, i) =>
            g.label ? (
              <optgroup key={g.label} label={g.label}>
                {g.items.map((item) => (
                  <option key={item.href} value={item.href}>
                    {item.label}
                  </option>
                ))}
              </optgroup>
            ) : (
              g.items.map((item) => (
                <option key={`${i}-${item.href}`} value={item.href}>
                  {item.label}
                </option>
              ))
            ),
          )}
        </select>
      </label>
      <div className="max-w-[44rem] min-w-0">{children}</div>
    </div>
  );
}
