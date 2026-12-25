"use client";

import type { MailState } from "./MailOff";
import { useRef, useState } from "react";
import {
  addAccountDestination,
  removeAccountDestination,
  resendDestinationLink,
  testAccountDestination,
  updateAccountDestination,
} from "@/app/app/account/alerts/actions";
import type { ActionState } from "@/app/app/actions";
import type { DestinationKind } from "@/db/schema";
import { CopyButton } from "./CopyButton";
import { NewDestinationFields } from "./DestinationsForm";
import { FormMessage } from "./FormMessage";
import { ContextRow, RowMenuButton, type MenuItem } from "./Menu";
import { useFormAction } from "./useFormAction";

export interface PageChoice {
  id: string;
  name: string;
}

export interface AccountDestination {
  id: string;
  kind: DestinationKind;
  /** "Slack", "Email". */
  kindName: string;
  name: string;
  /** Where it points, for the change form; null when it is not typed in. */
  target: string | null;
  /**
   * ntfy: the token. webhook: the signing secret. Null for Telegram's and
   * Pushover's tokens, which are never sent back to the browser.
   */
  secret: string | null;
  eu: boolean;
  /** pushover: down alerts repeat until acknowledged. */
  emergency: boolean;
  waiting: boolean;
  /** The pages that tick it. */
  pageIds: string[];
}

/** What the change form calls the field a destination points by. */
const TARGET_LABELS: Partial<Record<DestinationKind, string>> = {
  pagerduty: "Integration key",
  opsgenie: "Integration key",
  telegram: "Chat ID",
  pushover: "User key",
  teams: "Workflow URL",
};

/** The saved token a kind sends with, which a blank field keeps. */
const TOKEN_LABELS: Partial<Record<DestinationKind, string>> = {
  telegram: "Bot token",
  pushover: "Application token",
};

/** "Used by Northwind and Acme.", or that no page uses it. */
function usedBy(pages: PageChoice[], ids: string[]): string {
  const names = pages.filter((p) => ids.includes(p.id)).map((p) => p.name);
  if (names.length === 0) return "No page uses it yet.";
  if (names.length === 1) return `Used by ${names[0]}.`;
  return `Used by ${names.slice(0, -1).join(", ")} and ${names.at(-1)}.`;
}

function PagePicks({
  pages,
  checked,
  legend,
}: {
  pages: PageChoice[];
  checked: (id: string) => boolean;
  legend: string;
}) {
  if (pages.length === 0) return null;
  return (
    <fieldset className="min-w-0">
      <legend className="label">{legend}</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-1.5">
        {pages.map((p) => (
          <label key={p.id} className="flex items-center gap-2 text-[14.5px]">
            <input
              type="checkbox"
              name="page"
              value={p.id}
              defaultChecked={checked(p.id)}
              className="size-4 accent-[var(--brand)]"
            />
            {p.name}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/**
 * One destination in the account's list: what it is, who uses it, a test
 * at the right, and the menu with the rest (edit, remove).
 */
export function DestinationRow({
  destination: d,
  pages,
}: {
  destination: AccountDestination;
  pages: PageChoice[];
}) {
  const [open, setOpen] = useState(false);
  const testForm = useRef<HTMLFormElement>(null);
  const [saved, save, saving] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await updateAccountDestination(prev, formData);
      if (result.ok) setOpen(false);
      return result;
    },
    {},
  );
  const [tested, test, testing] = useFormAction<ActionState>(
    testAccountDestination,
    {},
  );
  const [resent, resend, resending] = useFormAction<ActionState>(
    resendDestinationLink,
    {},
  );
  const tokenLabel = TOKEN_LABELS[d.kind];
  const menu: MenuItem[] = [
    d.waiting
      ? {
          label: "Send the link again",
          onSelect: () => testForm.current?.requestSubmit(),
        }
      : {
          label: "Send a test",
          onSelect: () => testForm.current?.requestSubmit(),
        },
    { label: "Edit", onSelect: () => setOpen(true) },
    { separator: true },
    {
      label: "Remove",
      action: removeAccountDestination,
      fields: { destinationId: d.id },
      confirm:
        d.pageIds.length > 0
          ? `Remove ${d.name} from every page?`
          : `Remove ${d.name}?`,
      danger: true,
    },
  ];
  return (
    <ContextRow
      as="li"
      items={menu}
      label={`More for ${d.name}`}
      className="data-[menu-open=true]:bg-surface-hover px-4 py-3 lg:px-5"
    >
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1 text-[14.5px]">
          <p className="font-medium break-words">{d.name}</p>
          <p className="text-muted mt-0.5 text-[13.5px]">
            {d.kindName}
            {d.waiting
              ? ", waiting for the link sent to it to be opened"
              : ""}. {usedBy(pages, d.pageIds)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {d.waiting ? (
            <form ref={testForm} onSubmit={resend}>
              <input type="hidden" name="destinationId" value={d.id} />
              <button
                type="submit"
                disabled={resending}
                className="btn-secondary btn-sm"
              >
                Send the link again
              </button>
            </form>
          ) : (
            <form ref={testForm} onSubmit={test}>
              <input type="hidden" name="destinationId" value={d.id} />
              <button
                type="submit"
                disabled={testing}
                className="btn-secondary btn-sm"
              >
                {testing ? "Sending" : "Send a test"}
              </button>
            </form>
          )}
          <RowMenuButton />
        </div>
      </div>
      <div className="space-y-1 empty:hidden">
        <FormMessage state={tested} saved="Sent." />
        <FormMessage state={resent} />
      </div>
      {d.kind === "webhook" && d.secret && (
        <div className="mt-2 flex min-w-0 items-center gap-2 text-[13.5px]">
          <span className="text-muted shrink-0">Signing secret</span>
          <code className="bg-bg-sunken min-w-0 truncate rounded px-2 py-1 text-[12.5px]">
            {d.secret}
          </code>
          <CopyButton text={d.secret} className="btn-ghost btn-sm shrink-0" />
        </div>
      )}
      {open && (
        <form
          onSubmit={save}
          className="bg-bg-sunken mt-3 space-y-4 rounded-lg p-4"
        >
          <input type="hidden" name="destinationId" value={d.id} />
          {tokenLabel && (
            <label className="block">
              <span className="label">{tokenLabel}</span>
              <input
                name="secret"
                type="password"
                spellCheck={false}
                autoComplete="off"
                className="field"
                placeholder="Saved. Leave blank to keep it."
              />
            </label>
          )}
          {d.target !== null && (
            <label className="block">
              <span className="label">{TARGET_LABELS[d.kind] ?? "URL"}</span>
              <input
                name="target"
                spellCheck={false}
                autoComplete="off"
                className="field"
                defaultValue={d.target}
              />
            </label>
          )}
          {d.kind === "ntfy" && (
            <label className="block">
              <span className="label">Access token</span>
              <input
                name="secret"
                type="password"
                autoComplete="off"
                className="field"
                placeholder="optional"
                defaultValue={d.secret ?? ""}
              />
            </label>
          )}
          {d.kind === "opsgenie" && (
            <label className="flex items-center gap-2 text-[13.5px]">
              <input
                type="checkbox"
                name="eu"
                defaultChecked={d.eu}
                className="size-4 accent-[var(--brand)]"
              />
              EU instance
            </label>
          )}
          {d.kind === "pushover" && (
            <label className="flex items-center gap-2 text-[13.5px]">
              <input
                type="checkbox"
                name="emergency"
                defaultChecked={d.emergency}
                className="size-4 accent-[var(--brand)]"
              />
              Repeat until acknowledged
            </label>
          )}
          <PagePicks
            pages={pages}
            legend="Pages whose alerts go here"
            checked={(id) => d.pageIds.includes(id)}
          />
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={saving}
              className="btn-primary btn-sm"
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="btn-secondary btn-sm"
            >
              Cancel
            </button>
            <FormMessage state={saved} />
          </div>
        </form>
      )}
    </ContextRow>
  );
}

/** A destination added from the account's list, with the pages that tick it. */
export function AddDestinationForm({
  pages,
  slackConnect,
  mail,
}: {
  pages: PageChoice[];
  slackConnect: string | null;
  mail: MailState;
}) {
  const [adds, setAdds] = useState(0);
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await addAccountDestination(prev, formData);
      if (result.ok) setAdds((n) => n + 1);
      return result;
    },
    {},
  );
  return (
    <form onSubmit={action} className="space-y-5">
      <NewDestinationFields
        slackConnect={slackConnect}
        resetKey={adds}
        mail={mail}
      />
      <PagePicks
        key={adds}
        pages={pages}
        legend="Pages whose alerts go here"
        checked={() => pages.length === 1}
      />
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className="btn-secondary">
          Add destination
        </button>
        <FormMessage state={state} saved="Added." />
      </div>
    </form>
  );
}
