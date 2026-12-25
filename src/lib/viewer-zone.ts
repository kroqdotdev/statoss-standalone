"use client";

import { createContext, useContext, useSyncExternalStore } from "react";
import { isTimezone } from "./format";

/** Nothing ever changes it during a visit, so there is nothing to listen to. */
const subscribe = () => () => {};

let known: string | undefined;

/**
 * The zone the visitor's browser is set to, or UTC when it does not say or
 * names one its own Intl cannot format in, such as "Etc/Unknown".
 */
function browserZone(): string {
  if (known === undefined) {
    let zone = "UTC";
    try {
      zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {}
    known = isTimezone(zone) ? zone : "UTC";
  }
  return known;
}

/**
 * A zone that overrides the visitor's for everything inside it: the front
 * page's example tells its day at fixed UTC times, and its strips follow.
 */
export const FixedZoneContext = createContext<string | null>(null);

/**
 * The visitor's time zone. While the server renders and the page hydrates
 * it is `fallback`, so the HTML matches; the browser then renders again in
 * its own zone. Pages are cached for every visitor alike, which is why the
 * zone is never picked on the server.
 */
export function useViewerZone(fallback: string): string {
  const fixed = useContext(FixedZoneContext);
  // An older browser may not know a zone the server does.
  const zone = useSyncExternalStore(subscribe, browserZone, () =>
    isTimezone(fallback) ? fallback : "UTC",
  );
  return fixed ?? zone;
}
