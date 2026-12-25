"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

/**
 * A group of monitors shown as one line while everything in it is up, the
 * owner's choice. The group name stays a heading, with the button inside
 * it, so the group keeps its place among the page's headings.
 */
export function FoldGroup({
  name,
  label,
  line,
  tone,
  children,
}: {
  name: string;
  /** The section's name for assistive technology. */
  label: string;
  /** "All 5 responding". */
  line: string;
  /** The line's colour class. */
  tone: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const body = useRef<HTMLDivElement>(null);
  // The monitor a link asked for, scrolled to once the group is open.
  const wanted = useRef<Element | null>(null);
  // A link to a monitor inside, from the list under the headline or from
  // outside the page, opens the group and goes to it.
  useEffect(() => {
    const follow = (hash: string) => {
      let target: string;
      try {
        target = decodeURIComponent(hash.slice(1));
      } catch {
        return;
      }
      if (target === "" || !body.current) return;
      const el = body.current.querySelector(`[id="${CSS.escape(target)}"]`);
      if (!el) return;
      if (body.current.hidden) {
        wanted.current = el;
        setOpen(true);
      } else el.scrollIntoView();
    };
    const onHash = () => follow(window.location.hash);
    // The same link a second time changes no hash, after the group was closed.
    const onClick = (e: MouseEvent) => {
      const link = (e.target as Element | null)?.closest?.("a[href^='#']");
      if (
        link instanceof HTMLAnchorElement &&
        link.hash === window.location.hash
      )
        follow(link.hash);
    };
    onHash();
    window.addEventListener("hashchange", onHash);
    document.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("hashchange", onHash);
      document.removeEventListener("click", onClick);
    };
  }, []);
  useEffect(() => {
    if (!open || !wanted.current) return;
    wanted.current.scrollIntoView();
    wanted.current = null;
  }, [open]);
  return (
    <section
      aria-label={label}
      className={`border-rule-strong border-t pt-6 ${open ? "" : "pb-4"}`}
    >
      <h2 className="page-group text-[15px] font-medium tracking-wide uppercase">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((o) => !o)}
          className="flex w-full cursor-pointer flex-wrap items-baseline justify-between gap-x-6 gap-y-1 pb-2 text-left"
        >
          <span>{name}</span>{" "}
          <span
            className={`flex items-center gap-2 [font-family:var(--font-barlow),system-ui,sans-serif] text-[14px] font-normal tracking-normal normal-case ${tone}`}
          >
            {line}
            <svg
              aria-hidden="true"
              viewBox="0 0 12 12"
              className={`text-muted size-3 transition-transform motion-reduce:transition-none ${open ? "rotate-180" : ""}`}
            >
              <path
                d="M2.5 4.5 6 8l3.5-3.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
              />
            </svg>
          </span>
        </button>
      </h2>
      <div id={id} ref={body} hidden={!open}>
        {children}
      </div>
    </section>
  );
}
