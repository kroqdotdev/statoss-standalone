"use client";

import { useState, useTransition, type RefObject } from "react";
import { probeUrl } from "@/app/app/actions";
import type { CheckOutcome } from "../../../prober/check.mjs";
import { describeFailure, formatCount } from "@/lib/format";

/**
 * "Run a test check": runs one check with whatever is in the form now and
 * shows a plain pass or fail line. Nothing is stored.
 */
export function ProbeUrl({
  form,
  resetKey,
}: {
  form: RefObject<HTMLFormElement | null>;
  /** Changing this clears the last result, e.g. after the form is saved. */
  resetKey?: unknown;
}) {
  const [probe, setProbe] = useState<{
    key: unknown;
    outcome: CheckOutcome;
  } | null>(null);
  const [probing, startProbe] = useTransition();
  const shown = probe !== null && probe.key === resetKey ? probe.outcome : null;

  const test = () => {
    const data = new FormData(form.current ?? undefined);
    const fields: Record<string, string> = {};
    for (const [k, v] of data.entries())
      if (typeof v === "string" && k !== "pageId" && k !== "monitorId")
        fields[k] = v;
    startProbe(async () => {
      setProbe({ key: resetKey, outcome: await probeUrl(fields) });
    });
  };

  return (
    <div className="bg-bg rounded-lg px-3 py-2.5 text-[13.5px]">
      <div className="flex items-center justify-between gap-3">
        <span className="text-muted">Try it before saving</span>
        <button
          type="button"
          onClick={test}
          disabled={probing}
          className="btn-secondary btn-sm"
        >
          {probing ? "Checking" : "Run a test check"}
        </button>
      </div>
      {shown && (
        <p
          className={`mt-2 ${shown.ok ? "text-up" : "text-fail"}`}
          role="status"
        >
          {shown.ok
            ? `Passed: ${shown.statusCode} in ${formatCount(shown.latencyMs)} ms`
            : `Failed: ${describeFailure(shown.error, shown.statusCode)}`}
        </p>
      )}
    </div>
  );
}
