"use client";

import { usePathname } from "next/navigation";

/**
 * Not found under a status page: an incident deleted or older than the
 * page's history, or no page at all. Shown in the page's own look, with the
 * way back when there is a page to go back to. Client-side because the
 * not-found screen gets no params, and the address says where the page is.
 */
export function StatusNotFound() {
  const path = usePathname() ?? "/";
  const root = /^\/s\/[^/]+/.exec(path)?.[0] ?? "";
  const atRoot = path === (root || "/");
  return (
    <div className="public-page house house-page flex flex-1 flex-col">
      <main className="mx-auto w-full max-w-[46rem] px-5 py-16 sm:py-24">
        <h1 className="page-title leading-tight font-semibold">
          Nothing at this address.
        </h1>
        <p className="text-muted mt-3 text-[15px] leading-relaxed">
          {atRoot
            ? "No status page is here. Its owner may have renamed or removed it."
            : "It was deleted, or it is older than this page's history."}
        </p>
        {!atRoot && (
          <p className="mt-6 flex flex-wrap gap-x-6 gap-y-2 text-[15px]">
            <a href={root || "/"} className="link">
              The status page
            </a>
            <a href={`${root}/history`} className="link">
              Incident history
            </a>
          </p>
        )}
      </main>
    </div>
  );
}
