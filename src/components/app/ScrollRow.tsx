"use client";

import { useEffect, useRef, type ReactNode } from "react";

/**
 * A row of links that may not fit: it scrolls sideways, fades at the edge
 * that has more, and starts with the active item in view. The three navs
 * of the dashboard share it, so a narrow screen meets one behaviour.
 */
export function ScrollRow({
  children,
  className = "",
  ...rest
}: {
  children: ReactNode;
  className?: string;
  "aria-label": string;
}) {
  const el = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = el.current;
    if (!nav) return;
    const mark = () => {
      const more = nav.scrollWidth - nav.clientWidth > 2;
      const atEnd = nav.scrollLeft + nav.clientWidth >= nav.scrollWidth - 2;
      nav.dataset.fadeEnd = more && !atEnd ? "1" : "";
      nav.dataset.fadeStart = more && nav.scrollLeft > 2 ? "1" : "";
    };
    nav
      .querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: "nearest", inline: "center" });
    mark();
    nav.addEventListener("scroll", mark, { passive: true });
    const ro = new ResizeObserver(mark);
    ro.observe(nav);
    return () => {
      nav.removeEventListener("scroll", mark);
      ro.disconnect();
    };
  }, []);
  return (
    <nav ref={el} className={`scroll-row ${className}`} {...rest}>
      {children}
    </nav>
  );
}
