import { and, asc, eq, gt, inArray, isNotNull, ne } from "drizzle-orm";
import type { Db } from "@/db";
import {
  apiKey,
  app,
  schemaItem,
  invitation,
  issue,
  member,
  organization,
  pageAlertMember,
  statusPage,
  TEAM_ROLES,
  user,
  type TeamRole,
} from "@/db/schema";
import { env } from "./env";
import { newId } from "./ids";

/**
 * Who the dashboard works for. Every account owns exactly one team, and the
 * team's id is its owner's user id, which pages, API keys and alert
 * destinations are keyed by. Someone else's team is reached as a
 * member of it.
 */
export interface Team {
  id: string;
  name: string;
  /** The signed-in person's role in it. */
  role: TeamRole;
  /** The owner's address: the "account" alert address. */
  ownerEmail: string;
}

function isRole(value: string): value is TeamRole {
  return (TEAM_ROLES as readonly string[]).includes(value);
}

/** How long an invitation works, and how many a team can have waiting. */
export const INVITATION_DAYS = 7;
export const MAX_PENDING_INVITES = 20;

/** Owners and admins invite, remove and change roles, and look after API keys. */
export function canManage(team: Pick<Team, "role">): boolean {
  return team.role === "owner" || team.role === "admin";
}

/**
 * Makes an account's own team if it has none: at sign-up, and for an
 * account made before teams or written straight to the database.
 */
export function ensureOwnTeam(
  db: Db,
  owner: { id: string; name: string; createdAt?: Date },
): void {
  const createdAt = owner.createdAt ?? new Date();
  db.insert(organization)
    .values({
      id: owner.id,
      name: owner.name,
      slug: owner.id,
      createdAt,
    })
    .onConflictDoNothing({ target: organization.id })
    .run();
  db.insert(member)
    .values({
      id: newId(),
      organizationId: owner.id,
      userId: owner.id,
      role: "owner",
      createdAt,
    })
    .onConflictDoNothing({ target: [member.organizationId, member.userId] })
    .run();
}

/**
 * The team the signed-in person works in: the session's active team when
 * they are a member of it, otherwise their own.
 */
/** Whether a person has an authenticator app set up. */
export function hasTwoFactor(db: Db, userId: string): boolean {
  return (
    db
      .select({ on: user.twoFactorEnabled })
      .from(user)
      .where(eq(user.id, userId))
      .get()?.on === true
  );
}

/**
 * Whether a person may work in a team: always in their own; in another
 * only with two-factor sign-in when the team requires it.
 */
function mayEnter(
  db: Db,
  personId: string,
  team: { id: string; requireTwoFactor: boolean },
): boolean {
  return (
    team.id === personId || !team.requireTwoFactor || hasTwoFactor(db, personId)
  );
}

export function activeTeam(
  db: Db,
  person: { id: string; name: string; email: string },
  activeId: string | null | undefined,
): Team {
  // The own team is always there to go back to. Read first, and write only
  // what is missing: a read-only copy takes no writes, and the team this
  // returns does not need the row.
  const own = db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, person.id))
    .get();
  if (!own && !env.readOnly) ensureOwnTeam(db, person);
  if (activeId && activeId !== person.id) {
    const row = db
      .select({
        name: organization.name,
        role: member.role,
        ownerEmail: user.email,
        requireTwoFactor: organization.requireTwoFactor,
      })
      .from(member)
      .innerJoin(organization, eq(organization.id, member.organizationId))
      .innerJoin(user, eq(user.id, organization.id))
      .where(
        and(eq(member.organizationId, activeId), eq(member.userId, person.id)),
      )
      .get();
    if (
      row &&
      isRole(row.role) &&
      mayEnter(db, person.id, { id: activeId, ...row })
    )
      return {
        id: activeId,
        name: row.name,
        role: row.role,
        ownerEmail: row.ownerEmail,
      };
  }
  return {
    id: person.id,
    name: own?.name ?? person.name,
    role: "owner",
    ownerEmail: person.email,
  };
}

/** Deletes an account's own team with its members and invitations. */
export function deleteOwnTeam(db: Db, ownerId: string): void {
  db.delete(organization).where(eq(organization.id, ownerId)).run();
}

/** The teams a person can work in: their own first, then the open ones they joined. */
export function teamsOf(
  db: Db,
  personId: string,
): Array<{ id: string; name: string; role: TeamRole }> {
  const rows = db
    .select({
      id: organization.id,
      name: organization.name,
      role: member.role,
      requireTwoFactor: organization.requireTwoFactor,
    })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(eq(member.userId, personId))
    .orderBy(asc(member.createdAt))
    .all();
  const own = rows.filter((r) => r.id === personId);
  const others = rows.filter(
    (r) => r.id !== personId && mayEnter(db, personId, r),
  );
  return [...own, ...others].flatMap((r) =>
    isRole(r.role) ? [{ id: r.id, name: r.name, role: r.role }] : [],
  );
}

/**
 * One team a person can work in, as `teamsOf` would list it, or undefined:
 * they are off it, or it requires two-factor
 * sign-in and they have none. One lookup of the membership, then the same
 * checks for that one team, so a request that asks about a single team
 * (every call with an API key or an access token) does not walk them all.
 */
export function teamOf(
  db: Db,
  personId: string,
  teamId: string,
): { id: string; name: string; role: TeamRole } | undefined {
  const row = db
    .select({
      id: organization.id,
      name: organization.name,
      role: member.role,
      requireTwoFactor: organization.requireTwoFactor,
    })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(and(eq(member.userId, personId), eq(member.organizationId, teamId)))
    .get();
  if (!row || !isRole(row.role)) return undefined;
  if (row.id !== personId && !mayEnter(db, personId, row)) return undefined;
  return { id: row.id, name: row.name, role: row.role };
}

export interface TeamMember {
  memberId: string;
  userId: string;
  name: string;
  email: string;
  role: TeamRole;
  joinedAt: Date;
  twoFactor: boolean;
}

/** A team's people, the owner first, then in the order they joined. */
export function teamMembers(db: Db, teamId: string): TeamMember[] {
  return db
    .select({
      memberId: member.id,
      userId: member.userId,
      name: user.name,
      email: user.email,
      role: member.role,
      joinedAt: member.createdAt,
      twoFactor: user.twoFactorEnabled,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, teamId))
    .orderBy(asc(member.createdAt))
    .all()
    .flatMap((m) => (isRole(m.role) ? [{ ...m, role: m.role }] : []))
    .sort((a, b) => Number(b.userId === teamId) - Number(a.userId === teamId));
}

export interface PendingInvite {
  id: string;
  email: string;
  role: TeamRole;
  expiresAt: Date;
}

/** Invitations not yet answered and not expired, newest first. */
export function pendingInvites(
  db: Db,
  teamId: string,
  now: number,
): PendingInvite[] {
  return db
    .select({
      id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      expiresAt: invitation.expiresAt,
    })
    .from(invitation)
    .where(
      and(
        eq(invitation.organizationId, teamId),
        eq(invitation.status, "pending"),
        gt(invitation.expiresAt, new Date(now)),
      ),
    )
    .orderBy(asc(invitation.createdAt))
    .all()
    .map((i) => ({
      ...i,
      role: i.role !== null && isRole(i.role) ? i.role : "member",
    }))
    .reverse();
}

export interface InvitationView {
  id: string;
  email: string;
  role: TeamRole;
  teamId: string;
  teamName: string;
  inviter: string;
  /** Still open to take: pending and not expired. */
  open: boolean;
}

/** An invitation by id, as its page shows it. */
export function invitationById(
  db: Db,
  id: string,
  now: number,
): InvitationView | undefined {
  const row = db
    .select({
      id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      status: invitation.status,
      expiresAt: invitation.expiresAt,
      teamId: invitation.organizationId,
      teamName: organization.name,
      inviterName: user.name,
      inviterEmail: user.email,
    })
    .from(invitation)
    .innerJoin(organization, eq(organization.id, invitation.organizationId))
    .innerJoin(user, eq(user.id, invitation.inviterId))
    .where(eq(invitation.id, id))
    .get();
  if (!row) return undefined;
  return {
    id: row.id,
    email: row.email,
    role: row.role !== null && isRole(row.role) ? row.role : "member",
    teamId: row.teamId,
    teamName: row.teamName,
    inviter: row.inviterName || row.inviterEmail,
    open: row.status === "pending" && row.expiresAt.getTime() > now,
  };
}

/** The address an open invitation went to, to fill in on sign-up. */
export function invitedAddress(db: Db, id: string, now: number): string {
  const found = invitationById(db, id, now);
  return found?.open ? found.email : "";
}

/** How many people a team has, the owner included. */
export function seatsUsed(db: Db, teamId: string): number {
  return db
    .select({ id: member.id })
    .from(member)
    .where(eq(member.organizationId, teamId))
    .all().length;
}

/**
 * Cancels the invitations someone sent for a team: when they leave, are
 * removed, or stop being an admin, what they sent goes with them. Returns
 * the addresses they were sent to.
 */
export function cancelInvitesBy(
  db: Db,
  teamId: string,
  userId: string,
): string[] {
  return db
    .update(invitation)
    .set({ status: "canceled" })
    .where(
      and(
        eq(invitation.organizationId, teamId),
        eq(invitation.inviterId, userId),
        eq(invitation.status, "pending"),
      ),
    )
    .returning({ email: invitation.email })
    .all()
    .map((i) => i.email);
}

/**
 * Every team a person is in besides their own, those they cannot enter
 * included, which can still be left.
 */
export function otherMemberships(
  db: Db,
  personId: string,
): Array<{
  id: string;
  name: string;
  /** It requires two-factor sign-in, which the person does not have. */
  needsTwoFactor: boolean;
}> {
  return db
    .select({
      id: organization.id,
      name: organization.name,
      requireTwoFactor: organization.requireTwoFactor,
    })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(
      and(eq(member.userId, personId), ne(member.organizationId, personId)),
    )
    .orderBy(asc(member.createdAt))
    .all()
    .map(({ requireTwoFactor, ...t }) => ({
      ...t,
      needsTwoFactor: !mayEnter(db, personId, { id: t.id, requireTwoFactor }),
    }));
}

/**
 * What goes when someone leaves a team or is removed: their boxes on the
 * team's pages' alerts, the API keys they made for it and the invitations
 * they sent. Returns the invitations and keys, for the audit log.
 */
export function forgetMember(
  db: Db,
  teamId: string,
  userId: string,
): {
  invitations: string[];
  keys: Array<{ id: string; name: string; prefix: string }>;
} {
  const invitations = cancelInvitesBy(db, teamId, userId);
  const pages = db
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(eq(statusPage.userId, teamId))
    .all()
    .map((p) => p.id);
  if (pages.length > 0)
    db.delete(pageAlertMember)
      .where(
        and(
          eq(pageAlertMember.userId, userId),
          inArray(pageAlertMember.pageId, pages),
        ),
      )
      .run();
  const keys = db
    .delete(apiKey)
    .where(
      and(
        eq(apiKey.userId, teamId),
        isNotNull(apiKey.createdBy),
        eq(apiKey.createdBy, userId),
        ne(apiKey.createdBy, teamId),
      ),
    )
    .returning({ id: apiKey.id, name: apiKey.name, prefix: apiKey.prefix })
    .all();
  // Issues of the team's apps they were assigned go back to nobody.
  db.update(issue)
    .set({ assigneeId: null })
    .where(
      and(
        eq(issue.assigneeId, userId),
        inArray(
          issue.appId,
          db.select({ id: app.id }).from(app).where(eq(app.teamId, teamId)),
        ),
      ),
    )
    .run();
  // Nor do they look after any of the apps' categories.
  db.update(schemaItem)
    .set({ ownerId: null })
    .where(
      and(
        eq(schemaItem.ownerId, userId),
        inArray(
          schemaItem.appId,
          db.select({ id: app.id }).from(app).where(eq(app.teamId, teamId)),
        ),
      ),
    )
    .run();
  return { invitations, keys };
}
