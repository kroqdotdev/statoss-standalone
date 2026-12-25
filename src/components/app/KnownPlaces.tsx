"use client";

import type { ReactNode } from "react";
import { knowPlaces, type KnownPlacesSnapshot } from "@/lib/regions";

/**
 * Tells the browser the regions and places the server knows, before the
 * forms under it read them: which region a saved choice stands for, and
 * what it is called. The browser has only the ones built in otherwise.
 */
export function KnownPlaces({
  known,
  children,
}: {
  known: KnownPlacesSnapshot;
  children: ReactNode;
}) {
  if (typeof window !== "undefined") knowPlaces(known);
  return children;
}
