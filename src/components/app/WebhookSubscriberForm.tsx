"use client";

import { useRef } from "react";
import type { ActionState } from "@/app/app/actions";
import { addWebhookSubscriberAction } from "@/app/app/[pageId]/subscribers/actions";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/**
 * Adds a URL that gets every incident update: a Discord or Teams channel's
 * as a message, any other as a signed POST.
 */
export function WebhookSubscriberForm({
  pageId,
  monitors,
}: {
  pageId: string;
  monitors: Array<{ id: string; name: string }>;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await addWebhookSubscriberAction(prev, formData);
      if (result.ok) form.current?.reset();
      return result;
    },
    {},
  );
  return (
    <form ref={form} onSubmit={action} className="space-y-3">
      <input type="hidden" name="pageId" value={pageId} />
      <label className="block">
        <span className="label">Add a webhook or a channel</span>
        <input
          name="url"
          type="url"
          required
          spellCheck={false}
          className="field"
          placeholder="https://"
        />
        <span className="hint">
          A Discord channel webhook or a Teams workflow gets each update as a
          message. Any other URL gets it as JSON, signed with a secret shown on
          the list, as in{" "}
          <a href="/docs/subscribers#webhooks" className="link">
            the docs
          </a>
          .
        </span>
      </label>
      {monitors.length > 1 && (
        <details className="text-[13.5px]">
          <summary className="text-muted hover:text-ink cursor-pointer select-none">
            Only some monitors
          </summary>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1.5">
            {monitors.map((m) => (
              <label key={m.id} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="monitorIds"
                  value={m.id}
                  className="size-4 accent-[var(--brand)]"
                />
                {m.name}
              </label>
            ))}
          </div>
        </details>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="btn-secondary btn-sm"
        >
          {pending ? "Adding" : "Add"}
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}
