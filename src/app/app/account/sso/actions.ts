"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import type { ActionState } from "@/app/app/actions";
import { getDrizzle } from "@/db";
import { ssoProvider } from "@/db/schema";
import { audit } from "@/lib/audit";
import { requireTeam } from "@/lib/session";
import {
  domainsOf,
  lastTest,
  teamProvider,
  type SsoKind,
  type SsoProvider,
} from "@/lib/sso";
import { tellSsoChange } from "@/lib/sso-mail";
import {
  checkDomain,
  removeConnection,
  replaceMetadata,
  saveConnection,
  SSO_KINDS,
} from "@/lib/sso-setup";
import { canManage } from "@/lib/teams";
import { z } from "zod";
import {
  makeSetupLink,
  setupLinkUrl,
  withdrawSetupLinks,
} from "@/lib/sso-link";
import { sendSetupLink } from "@/lib/sso-mail";

/*
 * Account, Single sign-on. Only the team's owner and admins. Every change
 * is mailed to the owner and admins (src/lib/sso-mail.ts).
 */

/** How long a test sign-in counts for turning the connection on. */
const TEST_FRESH_MS = 30 * 60_000;

async function manager() {
  const { session, team } = await requireTeam();
  if (!canManage(team)) notFound();
  return { session, team, db: getDrizzle() };
}

function done() {
  revalidatePath("/app/account/sso");
}

/** The connection as the audit log names it: its domain. */
function connection(provider: SsoProvider) {
  return {
    type: "sso",
    id: provider.providerId,
    label: domainsOf(provider)[0],
  };
}

async function metadataFrom(formData: FormData) {
  const file = formData.get("metadataFile");
  return {
    metadataUrl: String(formData.get("metadataUrl") ?? ""),
    metadataXml:
      file instanceof File && file.size > 0
        ? await file.text()
        : String(formData.get("metadataXml") ?? ""),
  };
}

export async function saveSso(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team, db } = await manager();
  const kind = String(formData.get("kind") ?? "") as SsoKind;
  if (!(kind in SSO_KINDS)) return { error: "Pick your identity provider." };
  const domain = String(formData.get("domain") ?? "");
  const result =
    kind === "oidc"
      ? await saveConnection(await headers(), team.id, {
          kind,
          domain,
          issuer: String(formData.get("issuer") ?? ""),
          clientId: String(formData.get("clientId") ?? ""),
          clientSecret: String(formData.get("clientSecret") ?? ""),
        })
      : await saveConnection(await headers(), team.id, {
          kind,
          domain,
          ...(await metadataFrom(formData)),
        });
  if ("error" in result) return result;
  const saved = teamProvider(db, team.id);
  if (saved)
    await audit(
      team.id,
      session.user,
      "sso.saved",
      connection(saved),
      SSO_KINDS[kind].name,
    );
  done();
  return { ok: true, message: "Saved." };
}

export async function checkSsoDomain(): Promise<ActionState> {
  const { session, team, db } = await manager();
  const provider = teamProvider(db, team.id);
  if (!provider) return { error: "Set it up first." };
  const result = await checkDomain(await headers(), provider.providerId);
  if ("error" in result) return result;
  await audit(team.id, session.user, "sso.domain", connection(provider));
  done();
  return { ok: true, message: "Domain proven." };
}

/** Turns it on, after a test sign-in in the last half hour came through. */
export async function activateSso(): Promise<ActionState> {
  const { session, team, db } = await manager();
  const provider = teamProvider(db, team.id);
  if (!provider?.domainVerified) return { error: "Prove the domain first." };
  const test = lastTest(provider.providerId);
  if (!test || Date.now() - test.at > TEST_FRESH_MS)
    return { error: "Test a sign-in first." };
  db.update(ssoProvider)
    .set({
      status: "active",
      activatedAt: new Date(),
      activatedBy: session.user.email,
    })
    .where(eq(ssoProvider.id, provider.id))
    .run();
  await audit(team.id, session.user, "sso.on", connection(provider));
  await tellSsoChange(
    db,
    team.id,
    domainsOf(provider)[0],
    "on",
    session.user.email,
  );
  done();
  return { ok: true, message: "On." };
}

export async function setSsoRequired(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team, db } = await manager();
  const provider = teamProvider(db, team.id);
  if (provider?.status !== "active") return { error: "Turn it on first." };
  const required = formData.get("required") === "on";
  if (required === provider.requireSso) return { ok: true, message: "Saved." };
  db.update(ssoProvider)
    .set({ requireSso: required })
    .where(eq(ssoProvider.id, provider.id))
    .run();
  await audit(
    team.id,
    session.user,
    "sso.required",
    connection(provider),
    required ? "required" : "not required",
  );
  await tellSsoChange(
    db,
    team.id,
    domainsOf(provider)[0],
    required ? "required" : "optional",
    session.user.email,
  );
  done();
  return { ok: true, message: "Saved." };
}

export async function replaceSsoMetadata(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team, db } = await manager();
  const provider = teamProvider(db, team.id);
  if (provider?.status !== "active" || provider.kind === "oidc")
    return { error: "There is no SAML connection to update." };
  const result = await replaceMetadata(
    await headers(),
    provider.providerId,
    await metadataFrom(formData),
  );
  if ("error" in result) return result;
  await audit(team.id, session.user, "sso.metadata", connection(provider));
  done();
  return { ok: true, message: "Saved." };
}

export async function removeSso(): Promise<ActionState> {
  const { session, team, db } = await manager();
  const provider = teamProvider(db, team.id);
  if (!provider) return { ok: true, message: "Removed." };
  const result = await removeConnection(await headers(), provider.providerId);
  if ("error" in result) return result;
  await audit(team.id, session.user, "sso.removed", connection(provider));
  if (provider.status === "active")
    await tellSsoChange(
      db,
      team.id,
      domainsOf(provider)[0],
      "off",
      session.user.email,
    );
  done();
  return { ok: true, message: "Removed." };
}

/** The setup link made, shown once so it can be copied. */
export interface LinkState extends ActionState {
  link?: string;
}

/**
 * A setup link for the team's IT admin, mailed to the address given or,
 * with none, shown to copy. It replaces any link still open.
 */
export async function makeSsoLink(
  _prev: LinkState,
  formData: FormData,
): Promise<LinkState> {
  const { session, team, db } = await manager();
  if (teamProvider(db, team.id)?.status === "active")
    return {
      error: "Single sign-on is on. Remove it first to set it up again.",
    };
  const raw = String(formData.get("email") ?? "").trim();
  const to = raw === "" ? null : raw.toLowerCase();
  if (to !== null && !z.email().max(254).safeParse(to).success)
    return {
      error: "Enter an email address, or leave it empty to copy the link.",
    };
  const { token } = makeSetupLink(db, team.id, session.user.id, to, Date.now());
  const url = setupLinkUrl(token);
  await audit(
    team.id,
    session.user,
    "sso.link",
    { type: "team", id: team.id, label: team.name },
    to ?? "to copy",
  );
  if (to !== null)
    try {
      await sendSetupLink(
        to,
        team.name,
        { name: session.user.name, email: session.user.email },
        url,
      );
    } catch (err) {
      console.error("[sso] setup link not mailed", err);
      done();
      return {
        error: "The link was made but not mailed. Copy it instead.",
        link: url,
      };
    }
  done();
  return to === null
    ? { ok: true, message: "Copy it now; it is not shown again.", link: url }
    : { ok: true, message: `Sent to ${to}.` };
}

export async function withdrawSsoLink(): Promise<ActionState> {
  const { session, team, db } = await manager();
  withdrawSetupLinks(db, team.id, Date.now());
  await audit(team.id, session.user, "sso.link-withdrawn", {
    type: "team",
    id: team.id,
    label: team.name,
  });
  done();
  return { ok: true, message: "Withdrawn." };
}
