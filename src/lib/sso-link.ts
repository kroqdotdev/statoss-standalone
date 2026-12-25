import { randomBytes, randomUUID } from "node:crypto";
import { makeSignature } from "better-auth/crypto";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import type { Db } from "@/db";
import { member, organization, ssoSetupLink, user } from "@/db/schema";
import { hashKey } from "./api-keys";
import { auth } from "./auth";
import { env } from "./env";

/*
 * The setup link: a team's owner or admin sends it to their IT admin, who
 * sets up the team's single sign-on without a StatOSS account. The link is
 * a bearer credential for that and nothing else. The SSO plugin checks
 * that whoever sets up a connection manages the team, so the link's steps
 * run in the name of the person who made it, through a session made for
 * the one call and ended after it; if that person has since stopped
 * managing the team, the link stops working.
 */

export const LINK_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How long the session a step runs under lasts, at most. */
const STEP_MS = 5 * 60_000;

export type SetupLink = typeof ssoSetupLink.$inferSelect;

/** Where the IT admin opens it. */
export function setupLinkUrl(token: string): string {
  return `${env.appUrl.replace(/\/$/, "")}/sso/setup/${token}`;
}

/** Withdraws the team's open links. */
export function withdrawSetupLinks(db: Db, teamId: string, now: number): void {
  db.update(ssoSetupLink)
    .set({ revokedAt: now })
    .where(
      and(
        eq(ssoSetupLink.organizationId, teamId),
        isNull(ssoSetupLink.usedAt),
        isNull(ssoSetupLink.revokedAt),
      ),
    )
    .run();
}

/**
 * A new link for the team, withdrawing any open one: one link at a time,
 * so a link sent to the wrong person is undone by sending the right one.
 */
export function makeSetupLink(
  db: Db,
  teamId: string,
  createdBy: string,
  sentTo: string | null,
  now: number,
): { link: SetupLink; token: string } {
  withdrawSetupLinks(db, teamId, now);
  const token = randomBytes(32).toString("base64url");
  const link: SetupLink = {
    id: randomUUID(),
    organizationId: teamId,
    tokenHash: hashKey(token),
    createdBy,
    sentTo,
    expiresAt: now + LINK_DAYS * DAY_MS,
    usedAt: null,
    revokedAt: null,
    createdAt: now,
  };
  db.insert(ssoSetupLink).values(link).run();
  return { link, token };
}

/** The team's open link, if any, for its settings page. */
export function openSetupLink(
  db: Db,
  teamId: string,
  now: number,
): SetupLink | undefined {
  return db
    .select()
    .from(ssoSetupLink)
    .where(
      and(
        eq(ssoSetupLink.organizationId, teamId),
        isNull(ssoSetupLink.usedAt),
        isNull(ssoSetupLink.revokedAt),
        gt(ssoSetupLink.expiresAt, now),
      ),
    )
    .get();
}

export interface OpenLink {
  link: SetupLink;
  teamId: string;
  teamName: string;
  /** The owner or admin it acts for. */
  maker: { id: string; email: string; name: string };
}

/**
 * The link a token opens, while it is open: not spent, withdrawn or out of
 * date, made by someone who still manages a team that may use single
 * sign-on. Anything else is null, alike.
 */
export function linkByToken(
  db: Db,
  token: string,
  now: number,
): OpenLink | null {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const link = db
    .select()
    .from(ssoSetupLink)
    .where(eq(ssoSetupLink.tokenHash, hashKey(token)))
    .get();
  if (
    !link ||
    link.usedAt !== null ||
    link.revokedAt !== null ||
    link.expiresAt <= now
  )
    return null;
  const manages = db
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.organizationId, link.organizationId),
        eq(member.userId, link.createdBy),
        inArray(member.role, ["owner", "admin"]),
      ),
    )
    .get();
  if (!manages) return null;
  const team = db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, link.organizationId))
    .get();
  const maker = db
    .select({ id: user.id, email: user.email, name: user.name })
    .from(user)
    .where(eq(user.id, link.createdBy))
    .get();
  if (!team || !maker) return null;
  return { link, teamId: link.organizationId, teamName: team.name, maker };
}

/** Marks the link used: the connection it set up is on. */
export function spendSetupLink(db: Db, id: string, now: number): void {
  db.update(ssoSetupLink)
    .set({ usedAt: now })
    .where(eq(ssoSetupLink.id, id))
    .run();
}

/**
 * Runs one step of the setup in the name of the link's maker: a session is
 * made for them, in the team, for this call alone, and ended after it,
 * whatever happens. It is made on the server and its cookie never leaves.
 */
export async function asMaker<T>(
  open: OpenLink,
  step: (headers: Headers) => Promise<T>,
): Promise<T> {
  const ctx = await auth.$context;
  const session = await ctx.internalAdapter.createSession(
    open.maker.id,
    true,
    {
      expiresAt: new Date(Date.now() + STEP_MS),
      activeOrganizationId: open.teamId,
    },
    true,
  );
  if (!session) throw new Error("no session for the setup link");
  try {
    const signed = `${session.token}.${await makeSignature(session.token, ctx.secret)}`;
    const headers = new Headers({
      cookie: `${ctx.authCookies.sessionToken.name}=${signed}`,
    });
    return await step(headers);
  } finally {
    await ctx.internalAdapter.deleteSession(session.token);
  }
}

/** Whether a token's link was spent: the connection it set up went on. */
export function wasSpent(db: Db, token: string): boolean {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return false;
  const row = db
    .select({ usedAt: ssoSetupLink.usedAt })
    .from(ssoSetupLink)
    .where(eq(ssoSetupLink.tokenHash, hashKey(token)))
    .get();
  return row?.usedAt != null;
}
