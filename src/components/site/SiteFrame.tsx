import Link from "next/link";
import type { ReactNode } from "react";
import { Wordmark } from "@/components/Wordmark";

/** Where the code lives, for the footer of the docs and the error pages. */
export const PROJECT_URL = "https://github.com/kroqdotdev/statoss-standalone";

/**
 * The frame of the pages that are neither the dashboard nor a status page:
 * the docs and the not-found page. One row on top, one line at the foot.
 */
export function SiteFrame({ children }: { children: ReactNode }) {
  return (
    <>
      <header className="border-rule bg-bg border-b">
        <div className="mx-auto flex h-16 w-full max-w-[74rem] items-center justify-between gap-4 px-5 sm:px-8">
          <Wordmark href="/docs" />
          <nav
            aria-label="Site"
            className="text-muted flex items-center gap-5 text-[14.5px] whitespace-nowrap"
          >
            <Link href="/docs" className="hover:text-ink py-2">
              Docs
            </Link>
            <Link href="/app" className="hover:text-ink py-2">
              Dashboard
            </Link>
          </nav>
        </div>
      </header>
      {children}
      <footer className="border-rule bg-bg-sunken mt-auto border-t">
        <div className="text-muted mx-auto flex w-full max-w-[74rem] flex-wrap items-center justify-between gap-3 px-5 py-6 text-[13.5px] sm:px-8">
          <span>StatOSS, open source under the MIT license.</span>
          <a href={PROJECT_URL} className="hover:text-ink">
            Source on GitHub
          </a>
        </div>
      </footer>
    </>
  );
}
