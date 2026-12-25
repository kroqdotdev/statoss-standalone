"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { ActionState } from "@/app/app/actions";
import { getDrizzle } from "@/db";
import { ssoProvider } from "@/db/schema";
import { audit } from "@/lib/audit";
import { domainsOf, lastTest, teamProvider, type SsoKind } from "@/lib/sso";
import {
  asMaker,
  linkByToken,
  spendSetupLink,
  type OpenLink,
} from "@/lib/sso-link";
import { tellSsoChange } from "@/lib/sso-mail";
import { checkDomain, saveConnection, SSO_KINDS } from "@/lib/sso-setup";

/*
 * The setup link's steps (src/lib/sso-link.ts). Each one opens the link
 * again from its token, so a link withdrawn or spent while the page is open
 * stops there, and runs in the name of the owner or admin who made it.
 * What each step does is the dashboard's own (account/sso/actions.ts).
 */

const TEST_FRESH_MS = 30 * 60_000;
const GONE = "This link no longer works. Ask for a new one.";

function open(token: string): OpenLink | null {
  return linkByToken(getDrizzle(), token, Date.now());
}

/** Who did it, for the audit log: the maker, through the link. */
function via(link: OpenLink): string {
  return link.link.sentTo
    ? `through the setup link sent to ${link.link.sentTo}`
    : "through a setup link";
}

function connection(provider: { providerId: string; domain: string }) {
  return {
    type: "sso",
    id: provider.providerId,
    label: domainsOf(provider)[0],
  };
}

async function fileOf(formData: FormData) {
  const file = formData.get("metadataFile");
  return {
    metadataUrl: String(formData.get("metadataUrl") ?? ""),
    metadataXml:
      file instanceof File && file.size > 0
        ? await file.text()
        : String(formData.get("metadataXml") ?? ""),
  };
}

export async function saveSsoByLink(
  token: string,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const link = open(token);
  if (!link) return { error: GONE };
  const kind = String(formData.get("kind") ?? "") as SsoKind;
  if (!(kind in SSO_KINDS)) return { error: "Pick your identity provider." };
  const domain = String(formData.get("domain") ?? "");
  const input =
    kind === "oidc"
      ? {
          kind,
          domain,
          issuer: String(formData.get("issuer") ?? ""),
          clientId: String(formData.get("clientId") ?? ""),
          clientSecret: String(formData.get("clientSecret") ?? ""),
        }
      : { kind, domain, ...(await fileOf(formData)) };
  const result = await asMaker(link, (headers) =>
    saveConnection(headers, link.teamId, input),
  );
  if ("error" in result) return result;
  const saved = teamProvider(getDrizzle(), link.teamId);
  if (saved)
    await audit(
      link.teamId,
      link.maker,
      "sso.saved",
      connection(saved),
      `${SSO_KINDS[kind].name}, ${via(link)}`,
    );
  revalidatePath(`/sso/setup/${token}`);
  return { ok: true, message: "Saved." };
}

export async function checkSsoDomainByLink(
  token: string,
): Promise<ActionState> {
  const link = open(token);
  if (!link) return { error: GONE };
  const provider = teamProvider(getDrizzle(), link.teamId);
  if (!provider) return { error: "Save the identity provider first." };
  const result = await asMaker(link, (headers) =>
    checkDomain(headers, provider.providerId),
  );
  if ("error" in result) return result;
  await audit(
    link.teamId,
    link.maker,
    "sso.domain",
    connection(provider),
    via(link),
  );
  revalidatePath(`/sso/setup/${token}`);
  return { ok: true, message: "Domain proven." };
}

/**
 * Turns the connection on, after a test sign-in in the last half hour,
 * and spends the link: what is left is the owner's, in the dashboard.
 */
export async function activateSsoByLink(token: string): Promise<ActionState> {
  const link = open(token);
  if (!link) return { error: GONE };
  const db = getDrizzle();
  const provider = teamProvider(db, link.teamId);
  if (!provider?.domainVerified) return { error: "Prove the domain first." };
  const test = lastTest(provider.providerId);
  if (!test || Date.now() - test.at > TEST_FRESH_MS)
    return { error: "Test a sign-in first." };
  const by = link.link.sentTo ?? test.email;
  db.update(ssoProvider)
    .set({ status: "active", activatedAt: new Date(), activatedBy: by })
    .where(eq(ssoProvider.id, provider.id))
    .run();
  spendSetupLink(db, link.link.id, Date.now());
  await audit(
    link.teamId,
    link.maker,
    "sso.on",
    connection(provider),
    via(link),
  );
  await tellSsoChange(db, link.teamId, domainsOf(provider)[0], "on", by);
  revalidatePath(`/sso/setup/${token}`);
  return { ok: true, message: "On." };
}
