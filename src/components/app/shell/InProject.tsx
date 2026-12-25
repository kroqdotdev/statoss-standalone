"use client";

import { createContext, useContext, useEffect } from "react";

/**
 * How a page tells the sidebar which project it belongs to when its
 * address does not: an issue's own page, a release's. The sidebar keeps
 * that project's sections showing while the page is open.
 */
export const ShellScope = createContext<{
  setProject: (id: string | null) => void;
}>({ setProject: () => {} });

export function InProject({ id }: { id: string | null }) {
  const { setProject } = useContext(ShellScope);
  useEffect(() => {
    if (!id) return;
    setProject(id);
    return () => setProject(null);
  }, [id, setProject]);
  return null;
}
