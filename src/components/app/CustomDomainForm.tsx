"use client";

import {
  clearCustomDomain,
  setCustomDomain,
  type ActionState,
} from "@/app/app/actions";
import { ConfirmButton } from "./ConfirmButton";
import { CopyButton } from "./CopyButton";
import { FormMessage } from "./FormMessage";
import { FromFile } from "./FromFile";
import { useFormAction } from "./useFormAction";

/**
 * A page's own hostname: one field. Saving it makes it live; what is left
 * is DNS and a certificate, which happen outside StatOSS, so the card says
 * how to set them up.
 */
export function CustomDomainForm({
  pageId,
  domain,
  serverHost,
  fromFile = false,
}: {
  pageId: string;
  domain: string | null;
  /** config.yaml sets the domain: it is shown, not changed. */
  fromFile?: boolean;
  /** This server's own hostname, from APP_URL: what a CNAME points at. */
  serverHost: string;
}) {
  const [saveState, save, saving] = useFormAction<ActionState>(
    setCustomDomain,
    {},
  );
  const [removeState, remove, removing] = useFormAction<ActionState>(
    clearCustomDomain,
    {},
  );
  const removeId = `remove-domain-${pageId}`;
  return (
    <div className="space-y-6">
      {fromFile && <FromFile what="page" />}
      <form onSubmit={save} className="space-y-3">
        <input type="hidden" name="pageId" value={pageId} />
        <label className="block">
          <span className="label">Domain</span>
          <input
            key={domain ?? ""}
            name="domain"
            defaultValue={domain ?? ""}
            placeholder="status.example.com"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            readOnly={fromFile}
            className="field max-w-[24rem]"
          />
          <span className="hint">
            The page answers on it as soon as it is saved, once DNS and a
            certificate are in place.
          </span>
        </label>
        <div
          className={`flex flex-wrap items-center gap-3 ${fromFile ? "hidden" : ""}`}
        >
          <button type="submit" disabled={saving} className="btn-primary">
            {saving ? "Saving" : "Save"}
          </button>
          {domain && (
            <ConfirmButton
              form={removeId}
              question={`Take ${domain} off this page?`}
              disabled={removing}
            >
              Remove
            </ConfirmButton>
          )}
          <FormMessage state={saveState} />
          <FormMessage state={removeState} />
        </div>
      </form>
      {domain && (
        <form id={removeId} onSubmit={remove} className="hidden">
          <input type="hidden" name="pageId" value={pageId} />
        </form>
      )}

      <div className="text-[14.5px] leading-relaxed">
        <h3 className="font-medium">Point the domain at this server</h3>
        <p className="text-muted mt-1">
          At your DNS provider, add a CNAME record for the domain that points at
          this server&apos;s hostname. For a domain without a subdomain, such as
          example.com, add an A record (and an AAAA record for IPv6) with this
          server&apos;s address instead.
        </p>
        <div className="bg-bg-sunken border-rule mt-3 flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2">
          <span className="text-muted text-[13px]">CNAME</span>
          <code className="min-w-0 flex-1 truncate font-mono text-[13.5px]">
            {domain ?? "status.example.com"} → {serverHost}
          </code>
          <CopyButton text={serverHost} name="Copy hostname" />
        </div>
        <h3 className="mt-6 font-medium">Get a certificate</h3>
        <p className="text-muted mt-1">
          The reverse proxy in front of StatOSS issues the certificate. With
          Caddy, on-demand TLS does it the first time the domain is visited; set
          its ask endpoint to /api/domains/ask on this server, which only
          answers yes for domains saved on a page.
        </p>
        <pre className="bg-bg-sunken border-rule mt-3 overflow-x-auto rounded-lg border px-3 py-2 font-mono text-[13px]">
          {`{
  on_demand_tls {
    ask http://localhost:3000/api/domains/ask
  }
}

https:// {
  tls {
    on_demand
  }
  reverse_proxy localhost:3000
}`}
        </pre>
      </div>
    </div>
  );
}
