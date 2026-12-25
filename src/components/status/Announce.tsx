"use client";

import { useState } from "react";

/**
 * Tells a screen reader once when the page's news changes: a new headline,
 * or an incident update newer than any read out before. The page redraws
 * itself every minute, and the minutes counting up in the headline are not
 * news, so the headline itself is not a live region. What the page showed
 * when the visitor arrived is not read out.
 */
export function Announce({
  headline,
  update,
}: {
  headline: string;
  /** The newest update on the page, open or just resolved, and when it was posted. */
  update: { at: number; text: string } | null;
}) {
  const [seen, setSeen] = useState({ headline, at: update?.at ?? 0 });
  const [said, setSaid] = useState("");
  const fresh = update !== null && update.at > seen.at;
  if (headline !== seen.headline || fresh) {
    setSeen({ headline, at: Math.max(seen.at, update?.at ?? 0) });
    setSaid(fresh ? `${headline} ${update.text}` : headline);
  }
  return (
    <p className="sr-only" role="status" aria-live="polite">
      {said}
    </p>
  );
}
