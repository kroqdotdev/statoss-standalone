"use client";

import Link from "next/link";
import { useEffect } from "react";

/**
 * What the dashboard shows in place of a page that failed, inside the
 * sidebar, so the way on is still there. The details stay in the server's
 * log under the reference.
 */
export default function DashboardError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <div className="max-w-[36rem] py-6">
      <h1 className="display-sm text-[2.15rem]">This did not work</h1>
      <p className="text-muted mt-3 text-[15px]">
        Try again, or go back to Now.
        {error.digest && (
          <>
            {" "}
            Reference{" "}
            <code className="font-mono text-[13px]">{error.digest}</code>.
          </>
        )}
      </p>
      <div className="mt-5 flex flex-wrap gap-2">
        <button type="button" onClick={() => retry()} className="btn-primary">
          Try again
        </button>
        <Link href="/app" className="btn-secondary">
          Now
        </Link>
      </div>
    </div>
  );
}
