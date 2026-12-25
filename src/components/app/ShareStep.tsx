"use client";

import { useState } from "react";
import { finishSetup } from "@/app/app/actions";
import { SetupSteps } from "./SetupSteps";

/**
 * The last setup step: the address with a copy button. Copying it is the
 * point of the step, so that is what ends the guide.
 */
export function ShareStep({ pageId, url }: { pageId: string; url: string }) {
  const [done, setDone] = useState(false);
  const [copied, setCopied] = useState(false);
  const [refused, setRefused] = useState(false);
  if (done) return null;
  const finish = () => {
    setTimeout(() => setDone(true), 1200);
    void finishSetup(pageId);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // The browser refused: the address stays selectable next to the button.
      setRefused(true);
      return;
    }
    setCopied(true);
    finish();
  };
  return (
    <section className="panel mt-6 px-5 py-4">
      <SetupSteps current={3} />
      <div className="mt-3 flex flex-wrap items-center justify-between gap-4">
        <p className="text-[14.5px]">
          {copied
            ? "Copied. That is the setup done."
            : refused
              ? "Select the address and copy it."
              : "Share the address."}
        </p>
        <div className="border-rule bg-bg-raised flex items-center gap-2 rounded-lg border px-3 py-2 text-[14.5px]">
          <span className="truncate select-all">
            {url.replace(/^https?:\/\//, "")}
          </span>
          {refused ? (
            <button
              type="button"
              className="btn-secondary btn-sm"
              onClick={() => {
                setCopied(true);
                finish();
              }}
            >
              Done
            </button>
          ) : (
            <button
              type="button"
              className="btn-secondary btn-sm"
              onClick={copy}
              disabled={copied}
            >
              {copied ? "Copied" : "Copy"}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
