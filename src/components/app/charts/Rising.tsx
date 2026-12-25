"use client";

import { useState, type ReactNode } from "react";

/**
 * A figure that changed on refresh rises 4px into place; the first one
 * drawn does not move. `text` is the value as it reads, which decides
 * whether it changed.
 */
export function Rising({
  text,
  children,
}: {
  text: string;
  children: ReactNode;
}) {
  const [shown, setShown] = useState(text);
  const [moved, setMoved] = useState(false);
  if (shown !== text) {
    setShown(text);
    setMoved(true);
  }
  return (
    <span
      key={text}
      className={
        moved
          ? "inline-block animate-[rise-in_180ms_var(--ease-out)]"
          : undefined
      }
    >
      {children}
    </span>
  );
}
