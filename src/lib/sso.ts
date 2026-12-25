import { serverLimits } from "./server-limits";
import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { getDrizzle } from "@/db";
import { member, organization, ssoProvider, user } from "@/db/schema";
import { recordAudit } from "./audit";
import { env } from "./env";
import { newId } from "./ids";

/*
 * Single sign-on for a team, through better-auth's SSO plugin
 * (src/lib/auth.ts). One connection per team, set up by its owner or an
 * admin from Account, SSO: our values go to the identity provider, its
 * values come back, the email domain is proven by a DNS record, a test
 * sign-in shows what arrives, and only then is it turned on. Sign-ins
 * through it make the person a member of the team. The team can require
 * it for its domain, which then refuses passwords, Google and GitHub for
 * addresses there.
 */

export type SsoKind = "entra" | "okta" | "google" | "saml" | "oidc";
export type SsoProvider = typeof ssoProvider.$inferSelect;

/**
 * The provider id for a team's connection: part of the URLs its identity
 * provider is given, so it is derived from the team without showing it.
 */
export function providerIdFor(teamId: string): string {
  const mac = createHmac("sha256", env.authSecret)
    .update(`sso:${teamId}`)
    .digest("hex");
  return `team-${mac.slice(0, 16)}`;
}

/** What the team's identity provider needs from us. */
export function serviceProviderValues(providerId: string) {
  const auth = `${env.appUrl.replace(/\/$/, "")}/api/auth`;
  const metadata = `${auth}/sso/saml2/sp/metadata?providerId=${encodeURIComponent(providerId)}`;
  return {
    /** SAML: where the IdP posts its answer. */
    acsUrl: `${auth}/sso/saml2/sp/acs/${providerId}`,
    /** SAML: who we are, which is also where our metadata is. */
    entityId: metadata,
    metadataUrl: metadata,
    /** OIDC: where the IdP sends the browser back. */
    redirectUri: `${auth}/sso/callback/${providerId}`,
  };
}

/** The team's connection, whatever its state. */
export function teamProvider(db: Db, teamId: string): SsoProvider | undefined {
  return db
    .select()
    .from(ssoProvider)
    .where(eq(ssoProvider.organizationId, teamId))
    .get();
}

function providerById(db: Db, providerId: string): SsoProvider | undefined {
  return db
    .select()
    .from(ssoProvider)
    .where(eq(ssoProvider.providerId, providerId))
    .get();
}

/** The domains a connection signs in; the plugin takes a comma list. */
export function domainsOf(provider: { domain: string }): string[] {
  return provider.domain
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}

/**
 * The live connection that requires single sign-on for an address's
 * domain, if one does. Such addresses sign in only through it.
 */
export function requiredConnection(
  db: Db,
  email: string,
): SsoProvider | undefined {
  const domain = domainOf(email);
  return db
    .select()
    .from(ssoProvider)
    .where(
      and(
        eq(ssoProvider.status, "active"),
        eq(ssoProvider.requireSso, true),
        eq(ssoProvider.domainVerified, true),
      ),
    )
    .all()
    .find((p) => domainsOf(p).includes(domain));
}

/** Whether any team has single sign-on on, so the login page offers it. */
export function anyActiveConnection(db: Db): boolean {
  return (
    db
      .select({ id: ssoProvider.id })
      .from(ssoProvider)
      .where(eq(ssoProvider.status, "active"))
      .get() !== undefined
  );
}

// ---------------------------------------------------------------------------
// Test sign-ins. While a connection is pending, a sign-in through it is
// stopped before any account, link or session is made, and who the
// identity provider said it was is kept here for the setup page to show.
// In memory: the refused write leaves nothing in the database to read,
// and the setup page reads the result a moment later on the same process.

export interface TestResult {
  at: number;
  email: string;
  name: string;
}

const tests = ((
  globalThis as { __statossSsoTests?: Map<string, TestResult> }
).__statossSsoTests ??= new Map<string, TestResult>());

export function lastTest(providerId: string): TestResult | undefined {
  return tests.get(providerId);
}

/** A new setup, or none, starts without the last one's test. */
export function forgetTest(providerId: string): void {
  tests.delete(providerId);
}

/**
 * For a request to the SSO plugin, the provider id in its path, or "" when
 * the path names none (which then signs nobody in); null for any other
 * request.
 */
export function ssoCallbackProvider(
  ctx:
    | {
        path?: string;
        params?: unknown;
      }
    | null
    | undefined,
): string | null {
  if (!ctx?.path?.startsWith("/sso/")) return null;
  const id = (ctx.params as { providerId?: unknown } | undefined)?.providerId;
  return typeof id === "string" ? id : "";
}

/**
 * Whether a sign-in through a connection may make its user, link or
 * session. A pending connection records the test and refuses; a live one
 * refuses an address outside its domains.
 */
export function ssoSignInAllowed(
  providerId: string,
  person: { email: string; name?: string | null },
): boolean {
  const provider = providerById(getDrizzle(), providerId);
  if (!provider?.organizationId) return false;
  const email = person.email.toLowerCase();
  if (provider.status !== "active") {
    tests.set(provider.providerId, {
      at: Date.now(),
      email,
      name: person.name ?? "",
    });
    return false;
  }
  return domainsOf(provider).includes(domainOf(email));
}

/**
 * Sign-ins through a connection that are only for seeing a private page
 * (src/app/api/viewers/sso), by user id: the session hook notes them, and
 * provisioning, which runs after it in the same request, adds no member
 * for them. Kept a minute.
 */
const viewingOnly = new Map<string, number>();

export function markViewingOnly(userId: string, now: number = Date.now()) {
  for (const [id, at] of viewingOnly)
    if (now - at > 60_000) viewingOnly.delete(id);
  viewingOnly.set(userId, now);
}

function takeViewingOnly(userId: string, now: number = Date.now()): boolean {
  const at = viewingOnly.get(userId);
  viewingOnly.delete(userId);
  return at !== undefined && now - at <= 60_000;
}

/** Whether someone is a member of the team. */
export function isMember(db: Db, teamId: string, userId: string): boolean {
  return (
    db
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.organizationId, teamId), eq(member.userId, userId)))
      .get() !== undefined
  );
}

/**
 * After a sign-in through a live connection: the person is a member of
 * the team, added if new while there is room. Not someone who came only to see a private page:
 * viewers are not people on the team.
 */
export async function provisionSsoUser(data: {
  user: { id: string; email: string };
  provider: { providerId: string };
}): Promise<void> {
  const db = getDrizzle();
  const provider = providerById(db, data.provider.providerId);
  const teamId = provider?.organizationId;
  if (!provider || provider.status !== "active" || !teamId) return;
  // Vouched for by the identity provider of a proven domain, so a
  // connection set up again later can link to the account.
  db.update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, data.user.id))
    .run();
  const viewer = takeViewingOnly(data.user.id);
  if (isMember(db, teamId, data.user.id) || viewer) return;
  const count = db
    .select({ id: member.id })
    .from(member)
    .where(eq(member.organizationId, teamId))
    .all().length;
  if (count >= serverLimits().maxTeam) return;
  db.insert(member)
    .values({
      id: newId(),
      organizationId: teamId,
      userId: data.user.id,
      role: "member",
      createdAt: new Date(),
    })
    .run();
  recordAudit(
    db,
    teamId,
    { id: data.user.id, label: data.user.email, address: null },
    "person.joined",
    { type: "person", id: data.user.id, label: data.user.email },
    "single sign-on",
  );
}

/** The team a sign-in through a connection starts in, for the new session. */
export function ssoTeamFor(providerId: string): string | null {
  const db = getDrizzle();
  const provider = providerById(db, providerId);
  if (!provider?.organizationId) return null;
  return (
    db
      .select({ id: organization.id })
      .from(organization)
      .where(eq(organization.id, provider.organizationId))
      .get()?.id ?? null
  );
}
