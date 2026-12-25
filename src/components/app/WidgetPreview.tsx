"use client";

import { useEffect, useRef } from "react";

/** The page's own widget, running, so the snippet below needs no explaining. */
export function WidgetPreview({ src }: { src: string }) {
  const host = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    el.replaceChildren();
    const script = document.createElement("script");
    script.src = src;
    el.appendChild(script);
    return () => el.replaceChildren();
  }, [src]);
  return <span ref={host} className="text-[14.5px]" />;
}
