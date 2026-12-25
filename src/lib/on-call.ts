import { serverLimits } from "./server-limits";
import { createHash, randomBytes } from "node:crypto";
import { and, asc, count, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alertDestination,
  alertSource,
  alertSourceDestination,
  alertSourceMember,
  member,
  statusPage,
  type AlertSource,
} from "@/db/schema";
import { newId } from "./ids";

/**
 * On-call: sources and the keys senders use. A source belongs to a page, the page being
 * the app: its alerts show on the page's Alerts tab and go where the
 * page's alerts go, unless the source picks its own destinations.
 */

/** What on-call's screens and the API answer while it is off. */
export const ON_CALL_OFF =
  "On-call is turned off on this server. Its admin turns it on with the setting Alert sources per team.";

/** Whether teams have on-call: the server allows them alert sources. */
export function onCallOn(): boolean {
  return serverLimits().alertSources > 0;
}

/** The repeats a source can be set to, in minutes; 0 is none. */
export const REPEAT_CHOICES = [0, 1, 2, 5, 10, 15, 30, 60] as const;

/** How long a source's later alerts may join its first, in minutes; 0 is off. */
export const GROUP_CHOICES = [0, 2, 5, 10, 30] as const;

/** How long an acknowledgement lasts on a page's alerts, in minutes; 0 is for good. */
export const ACK_TIMEOUT_CHOICES = [0, 30, 60, 240, 480, 1440] as const;

/**
 * What a new source repeats every, and how long an acknowledgement lasts, in
 * minutes. The columns' defaults in src/db/schema.ts say the same; the public
 * on-call page prints these.
 */
export const DEFAULT_REPEAT_MINUTES = 5;
export const DEFAULT_ACK_TIMEOUT_MINUTES = 240;

export const SOURCE_NAME_MAX = 80;

/** A new key: 32 lowercase hex characters, the length of PagerDuty's. */
export function newSourceKey(): string {
  return randomBytes(16).toString("hex");
}

export function sourceKeyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/**
 * A key as a sender gave it, in PagerDuty's form or Opsgenie's (the same
 * hex with hyphens, as a UUID), or null when it cannot be one of ours.
 */
export function normalizeSourceKey(given: string): string | null {
  const key = given.trim().toLowerCase().replace(/-/g, "");
  return /^[0-9a-f]{32}$/.test(key) ? key : null;
}

/** The key as Opsgenie's API keys look: 8-4-4-4-12. */
export function opsgenieKeyForm(key: string): string {
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-${key.slice(12, 16)}-${key.slice(16, 20)}-${key.slice(20)}`;
}

export interface SourceOwner {
  source: AlertSource;
  page: { id: string; name: string; userId: string };
}

/** The source a key belongs to, with its page, or null. */
export function sourceByKey(db: Db, given: string): SourceOwner | null {
  const key = normalizeSourceKey(given);
  if (!key) return null;
  const row = db
    .select({
      source: alertSource,
      pageName: statusPage.name,
      userId: statusPage.userId,
    })
    .from(alertSource)
    .innerJoin(statusPage, eq(statusPage.id, alertSource.pageId))
    .where(
      and(
        eq(alertSource.keyHash, sourceKeyHash(key)),
        eq(alertSource.kind, "key"),
      ),
    )
    .get();
  if (!row) return null;
  return {
    source: row.source,
    page: { id: row.source.pageId, name: row.pageName, userId: row.userId },
  };
}

/**
 * How many sources with keys the team keeps across its pages. Issue alert
 * rules' sources are counted against the app's rules instead.
 */
export function sourceCount(db: Db, teamId: string): number {
  return (
    db
      .select({ n: count() })
      .from(alertSource)
      .innerJoin(statusPage, eq(statusPage.id, alertSource.pageId))
      .where(and(eq(statusPage.userId, teamId), eq(alertSource.kind, "key")))
      .get()?.n ?? 0
  );
}

/** A page's sources with keys, oldest first. */
export function pageSources(db: Db, pageId: string): AlertSource[] {
  return db
    .select()
    .from(alertSource)
    .where(and(eq(alertSource.pageId, pageId), eq(alertSource.kind, "key")))
    .orderBy(asc(alertSource.createdAt), asc(alertSource.id))
    .all();
}

/** One of a page's sources with keys; a rule's source is changed through its rule. */
export function sourceOnPage(
  db: Db,
  pageId: string,
  sourceId: string,
): AlertSource | undefined {
  return db
    .select()
    .from(alertSource)
    .where(
      and(
        eq(alertSource.id, sourceId),
        eq(alertSource.pageId, pageId),
        eq(alertSource.kind, "key"),
      ),
    )
    .get();
}

/** Why a source's name, trimmed, cannot be used; null when it can. */
export function nameProblem(name: string): string | null {
  if (name === "") return "Give the source a name.";
  if (name.length > SOURCE_NAME_MAX)
    return `Keep the name to ${SOURCE_NAME_MAX} characters.`;
  return null;
}

/** Makes a source on a page, within the server's limit. The key is returned once more here. */
export function createSource(
  db: Db,
  page: { id: string; userId: string },
  /** `key`: one its senders already use, kept by an import. */
  input: { name: string; key?: string },
  now: number,
  limit = serverLimits().alertSources,
): { source: AlertSource; key: string } | { error: string } {
  const name = input.name.trim();
  const problem = nameProblem(name);
  if (problem) return { error: problem };
  if (sourceCount(db, page.userId) >= limit)
    return {
      error:
        limit === 0
          ? ON_CALL_OFF
          : `A team can have ${limit} sources on this server.`,
    };
  const key =
    input.key === undefined ? newSourceKey() : normalizeSourceKey(input.key);
  if (key === null) return { error: "That key is not one StatOSS can take." };
  if (
    db
      .select({ id: alertSource.id })
      .from(alertSource)
      .where(eq(alertSource.keyHash, sourceKeyHash(key)))
      .get()
  )
    return { error: "That key is already in use." };
  const id = newId();
  db.insert(alertSource)
    .values({
      id,
      pageId: page.id,
      name,
      keyHash: sourceKeyHash(key),
      key,
      createdAt: now,
    })
    .run();
  const source = db
    .select()
    .from(alertSource)
    .where(eq(alertSource.id, id))
    .get();
  if (!source) throw new Error("source vanished");
  return { source, key };
}

export function renameSource(
  db: Db,
  sourceId: string,
  name: string,
): string | null {
  const trimmed = name.trim();
  const problem = nameProblem(trimmed);
  if (problem) return problem;
  db.update(alertSource)
    .set({ name: trimmed })
    .where(eq(alertSource.id, sourceId))
    .run();
  return null;
}

/** A new key for a source; the old one stops working at once. */
export function rotateSourceKey(db: Db, sourceId: string): string {
  const key = newSourceKey();
  db.update(alertSource)
    .set({ key, keyHash: sourceKeyHash(key) })
    .where(eq(alertSource.id, sourceId))
    .run();
  return key;
}

/** Removes a source. Its alerts stay on the page with their history. */
export function deleteSource(db: Db, sourceId: string): void {
  db.delete(alertSource).where(eq(alertSource.id, sourceId)).run();
}

export interface SourceRouting {
  ownRouting: boolean;
  repeatMinutes: number;
  /** Of the team's destinations. */
  destinationIds: string[];
  /** Of the team's people, the owner among them. */
  memberIds: string[];
  /** Minutes in which later alerts join the first; unchanged when left out. */
  groupMinutes?: number;
}

/**
 * Where a source's alerts go, how often they repeat and how they are
 * grouped. Ids that are not
 * the team's are dropped; the ticks are kept while the source follows its
 * page, ready for when it stops.
 */
export function setSourceRouting(
  db: Db,
  source: { id: string },
  teamId: string,
  routing: SourceRouting,
): string | null {
  if (!(REPEAT_CHOICES as readonly number[]).includes(routing.repeatMinutes))
    return "Pick how often an alert repeats.";
  if (
    routing.groupMinutes !== undefined &&
    !(GROUP_CHOICES as readonly number[]).includes(routing.groupMinutes)
  )
    return "Pick how long alerts are grouped.";
  const destinations = new Set(
    routing.destinationIds.length === 0
      ? []
      : db
          .select({ id: alertDestination.id })
          .from(alertDestination)
          .where(
            and(
              eq(alertDestination.userId, teamId),
              inArray(alertDestination.id, routing.destinationIds),
            ),
          )
          .all()
          .map((r) => r.id),
  );
  const people = new Set(
    routing.memberIds.length === 0
      ? []
      : db
          .select({ userId: member.userId })
          .from(member)
          .where(
            and(
              eq(member.organizationId, teamId),
              inArray(member.userId, routing.memberIds),
            ),
          )
          .all()
          .map((r) => r.userId),
  );
  db.transaction((tx) => {
    tx.update(alertSource)
      .set({
        ownRouting: routing.ownRouting,
        repeatMinutes: routing.repeatMinutes,
        ...(routing.groupMinutes !== undefined
          ? { groupMinutes: routing.groupMinutes }
          : {}),
      })
      .where(eq(alertSource.id, source.id))
      .run();
    tx.delete(alertSourceDestination)
      .where(eq(alertSourceDestination.sourceId, source.id))
      .run();
    tx.delete(alertSourceMember)
      .where(eq(alertSourceMember.sourceId, source.id))
      .run();
    for (const destinationId of destinations)
      tx.insert(alertSourceDestination)
        .values({ sourceId: source.id, destinationId })
        .run();
    for (const userId of people)
      tx.insert(alertSourceMember)
        .values({ sourceId: source.id, userId })
        .run();
  });
  return null;
}

/** What a source ticked, for the form. */
export function sourceTicks(
  db: Db,
  sourceId: string,
): { destinationIds: string[]; memberIds: string[] } {
  return {
    destinationIds: db
      .select({ id: alertSourceDestination.destinationId })
      .from(alertSourceDestination)
      .where(eq(alertSourceDestination.sourceId, sourceId))
      .all()
      .map((r) => r.id),
    memberIds: db
      .select({ id: alertSourceMember.userId })
      .from(alertSourceMember)
      .where(eq(alertSourceMember.sourceId, sourceId))
      .all()
      .map((r) => r.id),
  };
}

/** Notes that an event arrived, for the list's "last event". */
export function touchSource(db: Db, sourceId: string, now: number): void {
  db.update(alertSource)
    .set({ lastEventAt: now })
    .where(eq(alertSource.id, sourceId))
    .run();
}
