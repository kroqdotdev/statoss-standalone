"use client";

import { useRef, type ChangeEvent } from "react";
import {
  importSubscribersAction,
  type ImportState,
} from "@/app/app/[pageId]/subscribers/actions";
import { IMPORT_MAX, readAddresses } from "@/lib/read-addresses";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

const n = (value: number) => value.toLocaleString("en-US");

/**
 * Subscribers from another tool: a CSV with an email column, or addresses
 * one per line, pasted or picked as a file. Read first, then imported once
 * the numbers are right and it is ticked that the people asked for this.
 */
export function SubscriberImportForm({
  pageId,
  manage,
}: {
  pageId: string;
  /** Whether the signed-in person may import: the owner or an admin. */
  manage: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  const [state, action, pending] = useFormAction<ImportState>(
    async (prev, formData) => {
      // Only the addresses go to the server: a whole export can be past
      // what a form may post (1 MB), and the rest of it is not needed.
      const read = readAddresses(String(formData.get("text") ?? ""));
      const kept = read.addresses.slice(0, IMPORT_MAX);
      const addresses = kept.join("\n");
      if (kept.length === 0)
        return {
          error:
            read.invalid > 0
              ? "No addresses in it."
              : "Paste the addresses or the CSV first.",
        };
      if (addresses.length > 950_000)
        return { error: "Too many at once. Import them in parts." };
      formData.set("text", addresses);
      formData.set("invalid", String(read.invalid));
      formData.set("cut", String(read.addresses.length - kept.length));
      const result = await importSubscribersAction(prev, formData);
      if (result.ok) {
        form.current?.reset();
      }
      return result;
    },
    {},
  );
  const pick = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file && text.current) text.current.value = await file.text();
  };
  const preview = state.ok ? undefined : state.preview;

  return (
    <div className="space-y-4">
      {manage && (
        <form ref={form} onSubmit={action} className="space-y-3">
          <input type="hidden" name="pageId" value={pageId} />
          {preview && <input type="hidden" name="expect" value={preview.add} />}
          <label className="block">
            <span className="label">Import</span>
            <textarea
              ref={text}
              name="text"
              rows={5}
              spellCheck={false}
              placeholder={"email\nana@example.com\nbo@example.com"}
              className="field font-mono text-[12.5px]"
            />
            <span className="hint">
              A CSV with an email column, as Statuspage, Instatus or Better
              Stack export it, or one address per line.
            </span>
          </label>
          <input
            type="file"
            accept=".csv,.txt,text/csv,text/plain"
            onChange={pick}
            className="text-muted block text-[13px]"
            aria-label="Import from a file"
          />
          {preview && (
            <div className="border-rule space-y-2 border-t pt-3 text-[13.5px] leading-relaxed">
              <p className="text-[14.5px] font-medium">
                {n(preview.add)} to add
              </p>
              <p className="text-muted">
                {[
                  preview.already > 0 &&
                    `${n(preview.already)} already on the list`,
                  preview.noRoom > 0 &&
                    `${n(preview.noRoom)} past the allowance`,
                  preview.notAllowed > 0 &&
                    `${n(preview.notAllowed)} may not see this private page`,
                  preview.invalid > 0 && `${n(preview.invalid)} not addresses`,
                  preview.cut > 0 && `${n(preview.cut)} past 20,000`,
                ]
                  .filter(Boolean)
                  .join(", ") || "Nothing left out."}
              </p>
              {preview.add > 0 && (
                <label className="flex items-start gap-2.5">
                  <input
                    type="checkbox"
                    name="asked"
                    className="mt-1 size-4 accent-[var(--brand)]"
                  />
                  <span>
                    These people asked for this page&apos;s updates. They are
                    added confirmed and not emailed.
                  </span>
                </label>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3">
            {preview && preview.add > 0 ? (
              <button
                type="submit"
                name="go"
                value="1"
                disabled={pending}
                className="btn-primary btn-sm"
              >
                Import {n(preview.add)}
              </button>
            ) : (
              <button
                type="submit"
                disabled={pending}
                className="btn-secondary btn-sm"
              >
                {pending ? "Reading" : "Read"}
              </button>
            )}
            <FormMessage state={state} />
          </div>
        </form>
      )}
    </div>
  );
}
