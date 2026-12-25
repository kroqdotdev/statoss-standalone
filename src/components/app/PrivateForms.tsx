"use client";

import { useRef, useState } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  addViewer,
  removePassword,
  removeViewer,
  saveAccess,
  signOutViewers,
} from "@/app/app/[pageId]/settings/access/actions";
import { LocalTime } from "@/components/LocalTime";
import { CopyButton } from "./CopyButton";
import { FormMessage } from "./FormMessage";
import { FromFile } from "./FromFile";
import { ContextRow, RowMenuButton } from "./Menu";
import { SaveBar } from "./SaveBar";
import { SettingsSection } from "./SettingsSection";
import { useFormAction } from "./useFormAction";

/**
 * The Access screen's one form: who can open the page. Private, with the
 * domains and networks it allows; or a shared password.
 * One Save for all of it. Taking the password away is its own button.
 */
export function AccessForm({
  page,
  who,
  mail,
  embedKey,
  passwordFromFile = false,
}: {
  page: {
    id: string;
    isPrivate: boolean;
    hasPassword: boolean;
    viewerDomains: string[];
    viewerNetworks: string[];
  };
  /** Who can open it, as the page stands now. */
  who: string;
  /** Whether the server sends mail, which signing in by link needs. */
  mail: boolean;
  /** The key embeds carry while a password is set. */
  embedKey: string | null;
  /** config.yaml sets the password: it, and so being private, stay as they are. */
  passwordFromFile?: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [on, setOn] = useState(page.isPrivate);
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await saveAccess(prev, formData);
      // The password does not stay on screen once it is saved.
      if (result.ok) {
        const box = form.current?.querySelector<HTMLInputElement>(
          'input[name="password"]',
        );
        if (box) box.value = "";
      }
      return result;
    },
    {},
  );
  const [removeState, removeAction, removing] = useFormAction<ActionState>(
    removePassword,
    {},
  );
  return (
    <>
      {passwordFromFile && <FromFile what="page" className="mb-6" />}
      <form ref={form} onSubmit={action}>
        <SettingsSection
          title="Who can open it"
          description="As the page stands now."
        >
          <p className="text-[15px] leading-relaxed" data-testid="access-now">
            {who}
          </p>
          {(page.isPrivate || page.hasPassword) && (
            <p className="text-muted mt-1 text-[13.5px] leading-relaxed">
              {page.isPrivate
                ? "The badge, status.json, the feeds and the widget need the key below."
                : "The badge, status.json, the feeds and the widget need the key under Password."}
            </p>
          )}
        </SettingsSection>
        <SettingsSection
          title="Private"
          description="For an internal page, or one only named customers should see."
        >
          <div className="space-y-4">
            <label className="flex items-start gap-3 text-[14.5px] leading-snug">
              <input
                type="checkbox"
                name="private"
                checked={on}
                onChange={(e) => setOn(e.target.checked)}
                disabled={passwordFromFile}
                className="mt-0.5 size-4 shrink-0 accent-[var(--brand)]"
              />
              <span>
                Only people you allow can see the page
                <span className="hint">
                  Your team always can.
                  {mail
                    ? " Others sign in with a link sent to their address."
                    : " This server sends no mail, so others get in by an allowed network or a sign-in provider."}
                  {page.hasPassword && !page.isPrivate
                    ? " Turning it on removes the password."
                    : ""}
                </span>
              </span>
            </label>
          </div>
        </SettingsSection>
        {on && (
          <SettingsSection
            title="Email domains"
            description="For a whole company, by its email domain."
          >
            <label className="block max-w-[28rem]">
              <span className="label">Domains, one per line</span>
              <textarea
                name="domains"
                rows={4}
                spellCheck={false}
                defaultValue={page.viewerDomains.join("\n")}
                placeholder="acme.com"
                className="field font-mono text-[13.5px]"
              />
              <span className="hint">
                Anyone with an address at these domains can sign in.
              </span>
            </label>
          </SettingsSection>
        )}
        {on && (
          <SettingsSection
            title="Networks"
            description="For an office or a VPN."
          >
            <label className="block max-w-[28rem]">
              <span className="label">Addresses and ranges, one per line</span>
              <textarea
                name="networks"
                rows={4}
                spellCheck={false}
                defaultValue={page.viewerNetworks.join("\n")}
                placeholder="203.0.113.0/24"
                className="field font-mono text-[13.5px]"
              />
              <span className="hint">
                Visitors from these open the page without signing in, 12 hours
                at a time.
              </span>
            </label>
          </SettingsSection>
        )}
        {!on && (
          <SettingsSection
            title="Password"
            description="For a page a known group opens with one shared password."
          >
            <div className="space-y-4">
              <label className="block max-w-[22rem]">
                <span className="label">
                  {page.hasPassword ? "New password" : "Password"}
                </span>
                <input
                  name="password"
                  type="password"
                  readOnly={passwordFromFile}
                  autoComplete="new-password"
                  minLength={6}
                  maxLength={200}
                  className="field"
                />
                <span className="hint">
                  {page.hasPassword
                    ? "Visitors are asked once; a browser keeps it for a month. Empty: unchanged."
                    : "Empty: anyone with the link can open the page."}
                </span>
              </label>
              {page.hasPassword && embedKey && (
                <div className="text-[13.5px] leading-relaxed">
                  <p>
                    The badge, status.json, the feeds and the widget take this
                    key as <code>?key=</code>. It changes with the password.
                  </p>
                  <div className="mt-2 flex min-w-0 items-center gap-2">
                    <code className="bg-bg-sunken min-w-0 truncate rounded px-2 py-1 text-[12.5px]">
                      {embedKey}
                    </code>
                    <CopyButton
                      text={embedKey}
                      className="btn-ghost btn-sm shrink-0"
                    />
                  </div>
                </div>
              )}
            </div>
          </SettingsSection>
        )}
        <input type="hidden" name="pageId" value={page.id} />
        <SaveBar>
          <button type="submit" disabled={pending} className="btn-primary">
            Save access
          </button>
          <FormMessage state={state} saved="Access saved." />
        </SaveBar>
      </form>
      {!on && page.hasPassword && !passwordFromFile && (
        <form
          onSubmit={removeAction}
          className="mt-4 flex flex-wrap items-center gap-3"
        >
          <input type="hidden" name="pageId" value={page.id} />
          <button
            type="submit"
            disabled={removing}
            className="btn-secondary btn-sm"
          >
            Remove password
          </button>
          <FormMessage state={removeState} />
        </form>
      )}
    </>
  );
}

export function AddViewerForm({ pageId }: { pageId: string }) {
  const form = useRef<HTMLFormElement>(null);
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await addViewer(prev, formData);
      if (result.ok) form.current?.reset();
      return result;
    },
    {},
  );
  return (
    <form ref={form} onSubmit={action} className="space-y-3">
      <input type="hidden" name="pageId" value={pageId} />
      <div className="flex max-w-[28rem] flex-wrap gap-2">
        <label className="sr-only" htmlFor="viewer-email">
          Email
        </label>
        <input
          id="viewer-email"
          name="email"
          type="email"
          required
          autoComplete="off"
          placeholder="name@example.com"
          className="field min-w-0 flex-1"
        />
        <button type="submit" disabled={pending} className="btn-secondary">
          Add
        </button>
      </div>
      <p className="text-muted text-[13.5px] leading-relaxed">
        They get an email with the page&apos;s address.
      </p>
      <FormMessage state={state} />
    </form>
  );
}

/** Someone allowed in: their address, when they last signed in, Remove. */
export function ViewerRow({
  viewer,
  now,
}: {
  viewer: { id: string; email: string; lastSignedInAt: number | null };
  now: number;
}) {
  return (
    <ContextRow
      as="li"
      items={[
        {
          label: "Remove",
          action: removeViewer,
          fields: { viewerId: viewer.id },
          confirm: `Remove ${viewer.email}?`,
          danger: true,
        },
      ]}
      label={viewer.email}
      className="data-[menu-open=true]:bg-surface-hover flex flex-wrap items-center justify-between gap-x-6 gap-y-1 px-4 py-2.5 text-[14.5px] lg:px-5"
      data-testid="viewer"
    >
      <span className="min-w-0 break-words">{viewer.email}</span>
      <span className="text-muted flex items-center gap-2 text-[13.5px]">
        {viewer.lastSignedInAt === null ? (
          "not signed in yet"
        ) : (
          <span>
            signed in{" "}
            <LocalTime ts={viewer.lastSignedInAt} style="dateTime" now={now} />
          </span>
        )}
        <form action={removeViewer}>
          <input type="hidden" name="viewerId" value={viewer.id} />
          <button type="submit" className="btn-ghost btn-sm">
            Remove
          </button>
        </form>
        <RowMenuButton />
      </span>
    </ContextRow>
  );
}

/** A new viewer secret, and the key feeds and embeds carry. */
export function ViewerKeyForm({
  pageId,
  pageKey,
}: {
  pageId: string;
  pageKey: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    signOutViewers,
    {},
  );
  return (
    <div className="space-y-5">
      <div className="text-[13.5px] leading-relaxed">
        <p>
          The badge, status.json, the feeds and the widget take this key as{" "}
          <code>?key=</code>.
        </p>
        <div className="mt-2 flex min-w-0 items-center gap-2">
          <code className="bg-bg-sunken min-w-0 truncate rounded px-2 py-1 text-[12.5px]">
            {pageKey}
          </code>
          <CopyButton text={pageKey} className="btn-ghost btn-sm shrink-0" />
        </div>
      </div>
      <form onSubmit={action} className="flex flex-wrap items-center gap-3">
        <input type="hidden" name="pageId" value={pageId} />
        <button type="submit" disabled={pending} className="btn-secondary">
          Sign everyone out
        </button>
        <span className="text-muted text-[13.5px]">The key changes too.</span>
        <FormMessage state={state} />
      </form>
    </div>
  );
}
