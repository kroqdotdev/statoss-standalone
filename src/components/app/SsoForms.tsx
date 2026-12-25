"use client";

import { useState, type ReactNode } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  activateSso,
  checkSsoDomain,
  makeSsoLink,
  removeSso,
  replaceSsoMetadata,
  saveSso,
  setSsoRequired,
  withdrawSsoLink,
  type LinkState,
} from "@/app/app/account/sso/actions";
import { LocalTime } from "@/components/LocalTime";
import { authClient } from "@/lib/auth-client";
import { ConfirmButton } from "./ConfirmButton";
import { CopyButton } from "./CopyButton";
import { FormMessage } from "./FormMessage";
import { FormSection } from "./FormSection";
import { useFormAction } from "./useFormAction";

type Ours = {
  acsUrl: string;
  entityId: string;
  metadataUrl: string;
  redirectUri: string;
};

type Kind = "entra" | "okta" | "google" | "saml" | "oidc";

const KINDS: Array<{ value: Kind; name: string }> = [
  { value: "entra", name: "Microsoft Entra ID" },
  { value: "okta", name: "Okta" },
  { value: "google", name: "Google Workspace" },
  { value: "saml", name: "Other SAML" },
  { value: "oidc", name: "Other OpenID Connect" },
];

/** A value the identity provider needs, with a way to copy it. */
function Value({ label, value }: { label: string; value: string }) {
  return (
    <li className="px-4 py-2">
      <span className="text-muted block text-[13px]">{label}</span>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <code className="min-w-0 text-[13px] break-all">{value}</code>
        <CopyButton text={value} />
      </span>
    </li>
  );
}

/** What to do in each identity provider, with our values to paste there. */
function Guide({ kind, ours }: { kind: Kind; ours: Ours }) {
  const steps: Record<
    Kind,
    { before: string[]; values: Array<[string, string]>; after: string[] }
  > = {
    entra: {
      before: [
        "In Entra ID: Enterprise applications, New application, Create your own application, then Single sign-on, SAML.",
      ],
      values: [
        ["Identifier (Entity ID)", ours.entityId],
        ["Reply URL", ours.acsUrl],
      ],
      after: ["Then copy its App Federation Metadata URL below."],
    },
    okta: {
      before: ["In Okta: Applications, Create App Integration, SAML 2.0."],
      values: [
        ["Single sign-on URL", ours.acsUrl],
        ["Audience URI", ours.entityId],
      ],
      after: [
        "Name ID format: EmailAddress. Attributes: email, firstName, lastName and name.",
        "Then copy its metadata URL below.",
      ],
    },
    google: {
      before: [
        "In the Google Admin console: Apps, Web and mobile apps, Add app, Add custom SAML app. Download the IdP metadata for below.",
      ],
      values: [
        ["ACS URL", ours.acsUrl],
        ["Entity ID", ours.entityId],
      ],
      after: [
        "Name ID: Primary email. Attributes: Primary email as email, First name as firstName, Last name as lastName.",
      ],
    },
    saml: {
      before: [],
      values: [
        ["ACS URL", ours.acsUrl],
        ["Entity ID", ours.entityId],
        ["Our metadata", ours.metadataUrl],
      ],
      after: ["Name ID: the email address. Attributes: email and name."],
    },
    oidc: {
      before: [],
      values: [["Redirect URI", ours.redirectUri]],
      after: ["Scopes: openid, email, profile."],
    },
  };
  const s = steps[kind];
  return (
    <div className="text-[14px]">
      {s.before.map((p) => (
        <p key={p} className="mt-2">
          {p}
        </p>
      ))}
      <ul className="sheet-inset sheet-list mt-2">
        {s.values.map(([label, value]) => (
          <Value key={label} label={label} value={value} />
        ))}
      </ul>
      {s.after.map((p) => (
        <p key={p} className="mt-2">
          {p}
        </p>
      ))}
    </div>
  );
}

function MetadataFields() {
  return (
    <>
      <label className="block">
        <span className="label">Metadata URL</span>
        <input name="metadataUrl" type="url" className="field" />
      </label>
      <label className="block">
        <span className="label">Or the metadata file</span>
        <input
          name="metadataFile"
          type="file"
          accept=".xml,application/xml,text/xml"
          className="text-[14px]"
        />
      </label>
    </>
  );
}

/** Which identity provider, the domain, and its values. */
/** An action as the forms call it; the setup link's are bound to its token. */
type FormStep = (prev: ActionState, formData: FormData) => Promise<ActionState>;

export function SsoSetupForm({
  ours,
  again = false,
  save = saveSso,
}: {
  ours: Ours;
  again?: boolean;
  /** Where the form saves: the dashboard's action, or the setup link's. */
  save?: FormStep;
}) {
  const [kind, setKind] = useState<Kind>("entra");
  const [state, action, pending] = useFormAction<ActionState>(save, {});
  const form = (
    <form onSubmit={action} className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="label">Identity provider</span>
          <select
            name="kind"
            value={kind}
            onChange={(e) => setKind(e.target.value as Kind)}
            className="field"
          >
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.name}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="label">Email domain</span>
          <input
            name="domain"
            required
            placeholder="acme.com"
            autoComplete="off"
            className="field"
          />
        </label>
      </div>
      <Guide kind={kind} ours={ours} />
      {kind === "oidc" ? (
        <>
          <label className="block">
            <span className="label">Issuer</span>
            <input name="issuer" type="url" required className="field" />
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block">
              <span className="label">Client ID</span>
              <input name="clientId" required className="field" />
            </label>
            <label className="block">
              <span className="label">Client secret</span>
              <input
                name="clientSecret"
                type="password"
                required
                autoComplete="off"
                className="field"
              />
            </label>
          </div>
        </>
      ) : (
        <MetadataFields />
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className="btn-primary">
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
  if (!again) return form;
  return (
    <details className="mt-4">
      <summary className="link cursor-pointer text-[14px]">
        Change the setup
      </summary>
      <div className="mt-4">{form}</div>
    </details>
  );
}

/** The DNS record that proves the domain, and a button to look it up. */
export function DomainStep({
  record,
  check = checkSsoDomain,
}: {
  record: { name: string; value: string };
  check?: () => Promise<ActionState>;
}) {
  const [state, action, pending] = useFormAction<ActionState>(check, {});
  return (
    <form onSubmit={action} className="space-y-4">
      <p className="text-[14px]">Add this TXT record to your DNS.</p>
      <ul className="sheet-inset sheet-list">
        <Value label="Name" value={record.name} />
        <Value label="Value" value={record.value} />
      </ul>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className="btn-primary">
          Check
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/** A sign-in through the identity provider that makes nothing, then on. */
export function TestStep({
  providerId,
  test,
  activate = activateSso,
  returnTo = "/app/account/sso",
}: {
  providerId: string;
  test: { email: string; name: string } | null;
  activate?: () => Promise<ActionState>;
  /** Where the test sign-in comes back to. */
  returnTo?: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(activate, {});
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const start = async () => {
    setBusy(true);
    setRefused(null);
    const { error } = await authClient.signIn.sso({
      providerId,
      callbackURL: returnTo,
      errorCallbackURL: returnTo,
    });
    if (error) {
      setRefused(
        error.status === 429
          ? "Too many requests. Wait a moment and try again."
          : (error.message ?? "The test did not start. Try again."),
      );
      setBusy(false);
    }
  };
  return (
    <div className="space-y-4">
      {test ? (
        <p className="text-[14.5px]" data-testid="sso-test">
          Signed in as {test.name ? `${test.name}, ` : ""}
          {test.email}.
        </p>
      ) : (
        <p className="text-muted text-[13.5px]">
          Sign in through your identity provider to see what arrives. Nobody is
          signed in to StatOSS by it.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void start()}
          disabled={busy}
          className={test ? "btn-secondary" : "btn-primary"}
        >
          {test ? "Test again" : "Test a sign-in"}
        </button>
        {test && (
          <form onSubmit={action}>
            <button type="submit" disabled={pending} className="btn-primary">
              Turn on
            </button>
          </form>
        )}
        <FormMessage state={refused ? { error: refused } : state} />
      </div>
    </div>
  );
}

function RequireForm({
  domain,
  required,
}: {
  domain: string;
  required: boolean;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    setSsoRequired,
    {},
  );
  return (
    <form onSubmit={action} className="space-y-4">
      <label className="flex items-start gap-3 text-[14.5px]">
        <input
          type="checkbox"
          name="required"
          defaultChecked={required}
          className="mt-1"
        />
        <span>
          Require it for @{domain}: no password, Google or GitHub sign-in
        </span>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className="btn-secondary">
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

function MetadataForm() {
  const [state, action, pending] = useFormAction<ActionState>(
    replaceSsoMetadata,
    {},
  );
  return (
    <form onSubmit={action} className="space-y-4">
      <MetadataFields />
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className="btn-secondary">
          Save new metadata
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

function RemoveForm({ domain }: { domain: string }) {
  const [state, action] = useFormAction<ActionState>(removeSso, {});
  return (
    <form onSubmit={action} className="flex flex-wrap items-center gap-3">
      <ConfirmButton
        question={`Remove single sign-on for @${domain}? People keep their accounts and sign in another way.`}
        yes="Yes, remove it"
        className="btn-secondary"
      >
        Remove
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}

/** A live connection: who turned it on, required or not, and removing it. */
export function ActiveSso({
  domain,
  kindName,
  saml,
  required,
  activated,
  certificate,
}: {
  domain: string;
  kindName: string;
  saml: boolean;
  required: boolean;
  activated: ReactNode;
  certificate: ReactNode;
}) {
  return (
    <>
      <FormSection title="On">
        <p className="text-[14.5px]">
          {kindName}, for @{domain}. {activated}
        </p>
        <p className="text-muted mt-2 text-[13.5px]">
          People from @{domain} who sign in through it join this team as
          members.
          {certificate && <> {certificate}</>}
        </p>
      </FormSection>
      <FormSection title="Required">
        <RequireForm domain={domain} required={required} />
      </FormSection>
      {saml && (
        <FormSection title="New metadata">
          <MetadataForm />
        </FormSection>
      )}
      <FormSection title="Remove" danger>
        <RemoveForm domain={domain} />
      </FormSection>
    </>
  );
}

/**
 * A link for the team's IT admin to set it up without an account: mailed
 * to the address given, or shown once to copy. The open one, if any, with
 * who it went to and until when, and a way to withdraw it.
 */
export function SsoLinkInvite({
  open,
}: {
  open: { sentTo: string | null; expiresAt: number } | null;
}) {
  const [state, action, pending] = useFormAction<LinkState>(makeSsoLink, {});
  const [withdrawn, withdraw] = useFormAction<ActionState>(withdrawSsoLink, {});
  return (
    <div className="space-y-4">
      <p className="text-[14px]">
        Someone without a StatOSS account can set it up from a link. It works
        for 7 days.
      </p>
      <form onSubmit={action} className="flex max-w-[30rem] flex-wrap gap-2">
        <label className="sr-only" htmlFor="sso-link-email">
          Their email address
        </label>
        <input
          id="sso-link-email"
          name="email"
          type="email"
          placeholder="it@yourcompany.com"
          autoComplete="off"
          className="field min-w-0 basis-full sm:flex-1 sm:basis-0"
        />
        <button type="submit" disabled={pending} className="btn-secondary">
          {pending ? "Making" : "Send a link"}
        </button>
        <span className="hint w-full">Empty: a link to copy.</span>
      </form>
      {state.link && (
        <div className="flex max-w-[30rem] items-center gap-2">
          <input
            readOnly
            value={state.link}
            aria-label="Setup link"
            className="field min-w-0 flex-1 font-mono text-[12.5px]"
            onFocus={(e) => e.currentTarget.select()}
          />
          <CopyButton text={state.link} />
        </div>
      )}
      <FormMessage state={state} />
      {open && !state.link && (
        <form
          onSubmit={withdraw}
          className="text-muted flex flex-wrap items-center gap-x-3 gap-y-1 text-[13.5px]"
        >
          <span>
            A link is open
            {open.sentTo ? `, sent to ${open.sentTo}` : ""}, until{" "}
            <LocalTime ts={open.expiresAt} style="day" />.
          </span>
          <button type="submit" className="link">
            Withdraw it
          </button>
          <FormMessage state={withdrawn} />
        </form>
      )}
    </div>
  );
}
