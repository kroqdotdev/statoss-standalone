"use client";

import { useRef, useState } from "react";
import type { ActionState } from "@/app/app/actions";
import { createKey } from "@/app/app/account/keys/actions";
import { CopyButton } from "./CopyButton";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/**
 * Makes a key and shows it once. The secret lives in this component's
 * state until the page is left; the server keeps only its hash.
 */
export function ApiKeyForm({
  pages,
}: {
  pages: Array<{ id: string; name: string }>;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await createKey(prev, formData);
      if (result.ok && result.message) {
        setSecret(result.message);
        form.current?.reset();
        return {
          ok: true,
          message: "Key made. Copy it now; it is not shown again.",
        };
      }
      return result;
    },
    {},
  );
  return (
    <div className="space-y-4">
      {secret && (
        <div className="sheet space-y-2 px-4 py-3 lg:px-5">
          <p className="text-[13.5px] font-medium">Your new key</p>
          <div className="flex min-w-0 items-center gap-2">
            <code className="bg-bg-sunken min-w-0 flex-1 truncate rounded px-2 py-1.5 font-mono text-[13.5px]">
              {secret}
            </code>
            <CopyButton
              text={secret}
              className="btn-secondary btn-sm shrink-0"
            />
          </div>
          <p className="text-muted text-[12.5px]">
            This is the only time it is shown. Send it as{" "}
            <code>Authorization: Bearer {secret.slice(0, 9)}...</code>
          </p>
        </div>
      )}
      <form ref={form} onSubmit={action} className="space-y-4">
        <label className="block">
          <span className="label">Name</span>
          <input name="name" required maxLength={60} className="field" />
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <fieldset>
            <legend className="label">Access</legend>
            <div className="space-y-1.5 text-[14.5px]">
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="access"
                  value="read"
                  defaultChecked
                  className="size-4 accent-[var(--brand)]"
                />
                Read
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="access"
                  value="write"
                  className="size-4 accent-[var(--brand)]"
                />
                Read and write
              </label>
            </div>
          </fieldset>
          <label className="block">
            <span className="label">Reaches</span>
            <select name="pageId" className="field" defaultValue="">
              <option value="">Every page on the account</option>
              {pages.map((p) => (
                <option key={p.id} value={p.id}>
                  Only {p.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={pending} className="btn-secondary">
            {pending ? "Making" : "Make a key"}
          </button>
          <FormMessage state={state} />
        </div>
      </form>
    </div>
  );
}
