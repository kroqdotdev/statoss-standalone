import { randomBytes } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alertDestination,
  member,
  pageAlertDestination,
  pageAlertMember,
  statusPage,
  user,
  type AlertDestinationRow,
  type DestinationKind,
} from "@/db/schema";
import { keyEnding, telegramChatName, type AlertDestination } from "./alerts";
import { targetOf } from "./deliveries";
import { env } from "./env";
import { newId } from "./ids";

/**
 * Where alerts go. An account keeps one list of destinations; each page
 * ticks the ones its alerts go to, and says whether the account's own
 * address gets them too. An agency with ten client pages sets a channel up
 * once and ticks it where it belongs.
 */

/** The id the account's own address goes by in the delivery record; it has no row. */
export const OWNER_EMAIL = "account";

/** A team member's address goes by this and their user id; it has no row either. */
export const MEMBER_PREFIX = "member:";

/**
 * How many destinations an account keeps, and how many a page sends to.
 * Every alert goes to all of a page's at once, so the second is what one
 * state change can fan out to.
 */
export const MAX_DESTINATIONS = 50;
export const MAX_PAGE_DESTINATIONS = 20;

/** How many destinations the account has. */
export function destinationCount(db: Db, userId: string): number {
  return accountDestinations(db, userId).length;
}

/** The pages of `pageIds` that already send to the most destinations a page can. */
export function fullPages(db: Db, pageIds: string[]): string[] {
  if (pageIds.length === 0) return [];
  const ticked = tickedByPage(db, pageIds, false);
  return pageIds.filter(
    (id) => (ticked.get(id)?.length ?? 0) >= MAX_PAGE_DESTINATIONS,
  );
}

export const KIND_NAMES: Record<DestinationKind, string> = {
  email: "Email",
  slack: "Slack",
  discord: "Discord",
  webhook: "Webhook",
  pagerduty: "PagerDuty",
  opsgenie: "Opsgenie",
  ntfy: "ntfy",
  telegram: "Telegram",
  pushover: "Pushover",
  teams: "Microsoft Teams",
};

/** A row as a place alerts can go, or null while its address waits for the link. */
export function destinationOf(
  row: AlertDestinationRow,
): AlertDestination | null {
  if (row.confirmedAt === null) return null;
  const base = { id: row.id, name: destinationName(row) };
  switch (row.kind) {
    case "email":
      return { ...base, kind: "email", to: row.target };
    case "slack":
      return {
        ...base,
        kind: "slack",
        url: row.target,
        // Connected through StatOSS's own app, its buttons come back here.
        ...(row.externalId !== null && env.slackSigningSecret !== undefined
          ? { interactive: true }
          : {}),
        ...(row.externalId !== null ? { channelKey: row.externalId } : {}),
      };
    case "discord":
      return { ...base, kind: "discord", url: row.target };
    case "webhook":
      return row.secret
        ? { ...base, kind: "webhook", url: row.target, secret: row.secret }
        : null;
    case "pagerduty":
      return { ...base, kind: "pagerduty", key: row.target };
    case "opsgenie":
      return { ...base, kind: "opsgenie", key: row.target, eu: row.eu };
    case "ntfy":
      return { ...base, kind: "ntfy", url: row.target, token: row.secret };
    case "telegram":
      return row.secret
        ? { ...base, kind: "telegram", chatId: row.target, token: row.secret }
        : null;
    case "pushover":
      return row.secret
        ? {
            ...base,
            kind: "pushover",
            user: row.target,
            token: row.secret,
            emergency: row.emergency,
          }
        : null;
    case "teams":
      return { ...base, kind: "teams", url: row.target };
  }
}

/**
 * Where a page's alerts go, or null when the page has alerts off: the
 * account's address while the page asks for it, then every ticked
 * destination.
 */
export function pageDestinations(
  page: { alertsEnabled: boolean; alertOwnerEmail: boolean },
  ownerEmail: string,
  ticked: AlertDestinationRow[],
): AlertDestination[] | null {
  if (!page.alertsEnabled) return null;
  const out: AlertDestination[] = [];
  // One address in two spellings would get every alert twice.
  const emails = new Set<string>();
  if (page.alertOwnerEmail) {
    out.push({ id: OWNER_EMAIL, kind: "email", to: ownerEmail });
    emails.add(ownerEmail.toLowerCase());
  }
  for (const row of ticked) {
    const d = destinationOf(row);
    if (!d) continue;
    if (d.kind === "email") {
      if (emails.has(d.to.toLowerCase())) continue;
      emails.add(d.to.toLowerCase());
    }
    out.push(d);
  }
  return out;
}

/**
 * The destinations each page ticked, oldest first, then the team members
 * it ticked as email rows of their own (ids MEMBER_PREFIX and the user
 * id); every page's, or the ones named. A member counts while they are in
 * the page's team.
 */
export function tickedByPage(
  db: Db,
  pageIds?: string[],
  withMembers = true,
): Map<string, AlertDestinationRow[]> {
  const rows = db
    .select({ pageId: pageAlertDestination.pageId, d: alertDestination })
    .from(pageAlertDestination)
    .innerJoin(
      alertDestination,
      eq(alertDestination.id, pageAlertDestination.destinationId),
    )
    .where(
      pageIds === undefined
        ? undefined
        : inArray(pageAlertDestination.pageId, pageIds),
    )
    .orderBy(asc(alertDestination.createdAt), asc(alertDestination.id))
    .all();
  const out = new Map<string, AlertDestinationRow[]>();
  const add = (pageId: string, d: AlertDestinationRow) => {
    const list = out.get(pageId);
    if (list) list.push(d);
    else out.set(pageId, [d]);
  };
  for (const { pageId, d } of rows) add(pageId, d);
  if (!withMembers) return out;
  const members = db
    .select({
      pageId: pageAlertMember.pageId,
      teamId: statusPage.userId,
      userId: user.id,
      email: user.email,
      name: user.name,
      joinedAt: member.createdAt,
    })
    .from(pageAlertMember)
    .innerJoin(statusPage, eq(statusPage.id, pageAlertMember.pageId))
    .innerJoin(
      member,
      and(
        eq(member.organizationId, statusPage.userId),
        eq(member.userId, pageAlertMember.userId),
      ),
    )
    .innerJoin(user, eq(user.id, pageAlertMember.userId))
    .where(
      pageIds === undefined
        ? undefined
        : inArray(pageAlertMember.pageId, pageIds),
    )
    .orderBy(asc(member.createdAt))
    .all();
  for (const m of members) {
    add(m.pageId, {
      id: `${MEMBER_PREFIX}${m.userId}`,
      userId: m.teamId,
      kind: "email",
      target: m.email,
      secret: null,
      eu: false,
      emergency: false,
      label: m.name || null,
      externalId: null,
      token: null,
      confirmedAt: m.joinedAt,
      createdAt: m.joinedAt,
    });
  }
  return out;
}

/** The team members a page's alerts go to, by user id. */
export function tickedMembers(db: Db, pageId: string): string[] {
  return db
    .select({ userId: pageAlertMember.userId })
    .from(pageAlertMember)
    .where(eq(pageAlertMember.pageId, pageId))
    .all()
    .map((r) => r.userId);
}

/** Sets which of the page's team members its alerts go to; the owner has the box above. */
export function setMemberTicks(
  db: Db,
  page: { id: string; userId: string },
  userIds: string[],
): void {
  const inTeam = new Set(
    db
      .select({ userId: member.userId })
      .from(member)
      .where(eq(member.organizationId, page.userId))
      .all()
      .map((m) => m.userId),
  );
  db.delete(pageAlertMember).where(eq(pageAlertMember.pageId, page.id)).run();
  for (const userId of new Set(userIds))
    if (inTeam.has(userId) && userId !== page.userId)
      db.insert(pageAlertMember)
        .values({ pageId: page.id, userId })
        .onConflictDoNothing()
        .run();
}

/** One page's ticked destinations. */
export function pageTicked(db: Db, pageId: string): AlertDestinationRow[] {
  return tickedByPage(db, [pageId]).get(pageId) ?? [];
}

/** The account's destinations, oldest first. */
export function accountDestinations(
  db: Db,
  userId: string,
): AlertDestinationRow[] {
  return db
    .select()
    .from(alertDestination)
    .where(eq(alertDestination.userId, userId))
    .orderBy(asc(alertDestination.createdAt), asc(alertDestination.id))
    .all();
}

/** Which of the account's pages tick each destination. */
export function pagesByDestination(
  db: Db,
  userId: string,
): Map<string, string[]> {
  const rows = db
    .select({
      destinationId: pageAlertDestination.destinationId,
      pageId: pageAlertDestination.pageId,
    })
    .from(pageAlertDestination)
    .innerJoin(statusPage, eq(statusPage.id, pageAlertDestination.pageId))
    .where(eq(statusPage.userId, userId))
    .orderBy(asc(statusPage.createdAt))
    .all();
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const list = out.get(r.destinationId);
    if (list) list.push(r.pageId);
    else out.set(r.destinationId, [r.pageId]);
  }
  return out;
}

/** What the dashboard calls a destination, without its kind: an address, "#ops in Acme", a host. */
export function destinationName(row: {
  kind: DestinationKind;
  target: string;
  label: string | null;
}): string {
  if (row.label) return row.label;
  switch (row.kind) {
    case "email":
      return row.target;
    case "pagerduty":
    case "opsgenie":
      // A key is a secret; its last four say which one it is.
      return keyEnding("key", row.target);
    case "telegram":
      return telegramChatName(row.target);
    case "pushover":
      return keyEnding("user key", row.target);
    default:
      return targetOf(row.target);
  }
}

export interface NewDestination {
  kind: DestinationKind;
  target: string;
  /**
   * webhook: minted here when left out. ntfy: the token. telegram: the
   * bot token. pushover: the application token.
   */
  secret?: string | null;
  eu?: boolean;
  /** pushover: down alerts repeat until acknowledged. */
  emergency?: boolean;
  label?: string | null;
  externalId?: string | null;
}

/**
 * The account's destination that `input` would be: the same address
 * (in any letters), URL or key of the same kind, or for a Slack channel
 * connected again, the same channel. A Telegram chat is the same one
 * through the same bot, and a Pushover user through the same application.
 */
export function findDestination(
  db: Db,
  userId: string,
  input: NewDestination,
): AlertDestinationRow | undefined {
  const target = input.kind === "email" ? input.target.trim() : input.target;
  // Targets are sealed, so they are compared once read.
  const same = (d: AlertDestinationRow) =>
    input.kind === "email"
      ? d.target.toLowerCase() === target.toLowerCase()
      : d.target === target &&
        (!withToken(input.kind) || d.secret === (input.secret ?? null));
  return db
    .select()
    .from(alertDestination)
    .where(
      and(
        eq(alertDestination.userId, userId),
        eq(alertDestination.kind, input.kind),
      ),
    )
    .all()
    .find(
      (d) =>
        (Boolean(input.externalId) && d.externalId === input.externalId) ||
        same(d),
    );
}

/**
 * Adds a destination to the account, or finds the one already there: the
 * same address, URL or key of the same kind, or for a Slack channel
 * connected again, the same channel (which takes the new webhook). One
 * found is otherwise left as it is: other pages may use it, and a token
 * or region left out of the form must not change it for them. An email
 * address is left waiting for its link; everything else can be used at
 * once. `created` says whether the row is new.
 */
export function addDestination(
  db: Db,
  userId: string,
  input: NewDestination,
  now: number,
): { row: AlertDestinationRow; created: boolean } {
  const target = input.kind === "email" ? input.target.trim() : input.target;
  const same = findDestination(db, userId, input);
  if (same) {
    const changes: Partial<AlertDestinationRow> = {};
    if (input.externalId && same.target !== target) {
      changes.target = target;
      changes.label = input.label ?? same.label;
    }
    if (Object.keys(changes).length > 0)
      db.update(alertDestination)
        .set(changes)
        .where(eq(alertDestination.id, same.id))
        .run();
    return { row: { ...same, ...changes }, created: false };
  }
  const email = input.kind === "email";
  const row: AlertDestinationRow = {
    id: newId(),
    userId,
    kind: input.kind,
    target,
    secret:
      input.kind === "webhook"
        ? (input.secret ?? randomBytes(24).toString("base64url"))
        : (input.secret ?? null),
    eu: input.eu ?? false,
    emergency: input.kind === "pushover" && (input.emergency ?? false),
    label: input.label ?? null,
    externalId: input.externalId ?? null,
    token: email ? randomBytes(24).toString("base64url") : null,
    confirmedAt: email ? null : new Date(now),
    createdAt: new Date(now),
  };
  db.insert(alertDestination).values(row).run();
  return { row, created: true };
}

/** Kinds whose secret is a token they cannot send without. */
export function withToken(kind: DestinationKind): boolean {
  return kind === "telegram" || kind === "pushover";
}

/**
 * Changes where a destination points, keeping its ticks. An email address
 * is not changed this way. A token left out keeps the saved one.
 */
export function updateDestination(
  db: Db,
  row: AlertDestinationRow,
  changes: {
    target: string;
    secret?: string | null;
    eu?: boolean;
    emergency?: boolean;
  },
): void {
  db.update(alertDestination)
    .set({
      target: changes.target,
      ...(row.kind === "ntfy" ? { secret: changes.secret ?? null } : {}),
      ...(withToken(row.kind) && changes.secret
        ? { secret: changes.secret }
        : {}),
      ...(row.kind === "opsgenie" ? { eu: changes.eu ?? false } : {}),
      ...(row.kind === "pushover"
        ? { emergency: changes.emergency ?? false }
        : {}),
      // A URL typed in by hand is no longer the channel Slack connected.
      ...(row.kind === "slack" && changes.target !== row.target
        ? { label: null, externalId: null }
        : {}),
    })
    .where(eq(alertDestination.id, row.id))
    .run();
}

/** The account's destination by id, or undefined when it is someone else's or gone. */
export function ownedDestination(
  db: Db,
  userId: string,
  id: string,
): AlertDestinationRow | undefined {
  return db
    .select()
    .from(alertDestination)
    .where(
      and(eq(alertDestination.id, id), eq(alertDestination.userId, userId)),
    )
    .get();
}

/** Ticks one destination on one page. */
export function tickDestination(
  db: Db,
  pageId: string,
  destinationId: string,
): void {
  db.insert(pageAlertDestination)
    .values({ pageId, destinationId })
    .onConflictDoNothing()
    .run();
}

/**
 * Sets which of the account's destinations a page ticks. Ids that are not
 * the account's are ignored.
 */
export function setPageTicks(
  db: Db,
  userId: string,
  pageId: string,
  destinationIds: string[],
): void {
  const owned = new Set(accountDestinations(db, userId).map((d) => d.id));
  const wanted = [...new Set(destinationIds)].filter((id) => owned.has(id));
  db.transaction((tx) => {
    tx.delete(pageAlertDestination)
      .where(eq(pageAlertDestination.pageId, pageId))
      .run();
    for (const destinationId of wanted)
      tx.insert(pageAlertDestination).values({ pageId, destinationId }).run();
  });
}

/**
 * Sets which of the account's pages tick one of its destinations. Ids
 * that are not the account's are ignored.
 */
export function setDestinationPages(
  db: Db,
  userId: string,
  destinationId: string,
  pageIds: string[],
): void {
  if (!ownedDestination(db, userId, destinationId)) return;
  const owned = new Set(
    db
      .select({ id: statusPage.id })
      .from(statusPage)
      .where(eq(statusPage.userId, userId))
      .all()
      .map((p) => p.id),
  );
  const wanted = [...new Set(pageIds)].filter((id) => owned.has(id));
  db.transaction((tx) => {
    tx.delete(pageAlertDestination)
      .where(eq(pageAlertDestination.destinationId, destinationId))
      .run();
    for (const pageId of wanted)
      tx.insert(pageAlertDestination).values({ pageId, destinationId }).run();
  });
}

/** Removes a destination from the account and from every page that ticked it. */
export function removeDestination(db: Db, userId: string, id: string): boolean {
  return (
    db
      .delete(alertDestination)
      .where(
        and(eq(alertDestination.id, id), eq(alertDestination.userId, userId)),
      )
      .run().changes > 0
  );
}

/** A new link for an address that is still waiting, for "Send the link again". */
export function renewToken(db: Db, row: AlertDestinationRow): string | null {
  if (row.kind !== "email" || row.confirmedAt !== null) return null;
  const token = row.token ?? randomBytes(24).toString("base64url");
  if (row.token === null)
    db.update(alertDestination)
      .set({ token })
      .where(eq(alertDestination.id, row.id))
      .run();
  return token;
}
