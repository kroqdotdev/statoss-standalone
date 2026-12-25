import { randomBytes } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "@/db";
import {
  CONTACT_KINDS,
  contactMethod,
  notificationRule,
  oncallCalendar,
  user,
  type ContactKind,
  type ContactMethod,
} from "@/db/schema";
import type { AlertDestination } from "./alerts";
import { parseTarget } from "./destination-form";
import { newId } from "./ids";

/**
 * On-call, the person's side: the ways they can be reached, when each is
 * used once they are paged, and their calendar of shifts. A person's
 * account address is always a way ("account"); the others are theirs in
 * every team they are in.
 */

export const ACCOUNT_METHOD = "account";
export const RULE_DELAYS = [0, 1, 2, 3, 5, 10, 15, 20, 30] as const;
export const MAX_METHODS = 10;
export const MAX_RULES = 10;

export const CONTACT_NAMES: Record<ContactKind, string> = {
  pushover: "Pushover",
  ntfy: "ntfy",
  telegram: "Telegram",
};

export function contactMethods(db: Db, userId: string): ContactMethod[] {
  return db
    .select()
    .from(contactMethod)
    .where(eq(contactMethod.userId, userId))
    .orderBy(asc(contactMethod.createdAt), asc(contactMethod.id))
    .all();
}

/** Adds a way to reach a person, read from a form like a destination's. */
export function addContactMethod(
  db: Db,
  userId: string,
  kind: string,
  get: (name: string) => FormDataEntryValue | null,
  now: number,
): { method: ContactMethod } | { error: string } {
  if (!(CONTACT_KINDS as readonly string[]).includes(kind))
    return { error: "Pick Pushover, ntfy or Telegram." };
  if (contactMethods(db, userId).length >= MAX_METHODS)
    return { error: `Keep at most ${MAX_METHODS} ways.` };
  const parsed = parseTarget(kind as ContactKind, get);
  if (parsed.error !== undefined) return { error: parsed.error };
  const labelText =
    typeof get("label") === "string" ? String(get("label")).trim() : "";
  const id = newId();
  db.insert(contactMethod)
    .values({
      id,
      userId,
      kind: kind as ContactKind,
      target: parsed.target,
      secret: parsed.secret,
      emergency: kind === "pushover" ? parsed.emergency : false,
      label: labelText === "" ? null : labelText.slice(0, 80),
      createdAt: now,
    })
    .run();
  const method = db
    .select()
    .from(contactMethod)
    .where(eq(contactMethod.id, id))
    .get();
  if (!method) throw new Error("contact method vanished");
  return { method };
}

/** Removes one of a person's ways, and the rules that used it. */
export function removeContactMethod(
  db: Db,
  userId: string,
  id: string,
): boolean {
  const changed = db
    .delete(contactMethod)
    .where(and(eq(contactMethod.id, id), eq(contactMethod.userId, userId)))
    .run().changes;
  if (changed === 0) return false;
  db.delete(notificationRule)
    .where(
      and(eq(notificationRule.userId, userId), eq(notificationRule.method, id)),
    )
    .run();
  return true;
}

/** "Pushover, user key ending 4f2a": a way as the dashboard names it. */
export function methodName(m: ContactMethod): string {
  if (m.label) return `${CONTACT_NAMES[m.kind]}: ${m.label}`;
  switch (m.kind) {
    case "pushover":
      return `Pushover, user key ending ${m.target.slice(-4)}`;
    case "ntfy":
      try {
        return `ntfy, ${new URL(m.target).host}${new URL(m.target).pathname}`;
      } catch {
        return "ntfy";
      }
    case "telegram":
      return `Telegram, chat ${m.target}`;
  }
}

/** A way as somewhere an alert can be sent. Its id says whose and which. */
export function methodDestination(
  m: ContactMethod | { kind: "email"; userId: string; email: string },
): AlertDestination {
  if (m.kind === "email")
    return { id: `person:${m.userId}:account`, kind: "email", to: m.email };
  const id = `person:${m.userId}:${m.id}`;
  switch (m.kind) {
    case "pushover":
      return {
        id,
        kind: "pushover",
        user: m.target,
        token: m.secret ?? "",
        emergency: m.emergency,
      };
    case "ntfy":
      return { id, kind: "ntfy", url: m.target, token: m.secret };
    case "telegram":
      return { id, kind: "telegram", chatId: m.target, token: m.secret ?? "" };
  }
}

/** Where one of a person's ways points now, or undefined when it is gone. */
export function personDestination(
  db: Db,
  userId: string,
  method: string,
): AlertDestination | undefined {
  if (method === ACCOUNT_METHOD) {
    const row = db
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, userId))
      .get();
    return row
      ? methodDestination({ kind: "email", userId, email: row.email })
      : undefined;
  }
  const m = db
    .select()
    .from(contactMethod)
    .where(and(eq(contactMethod.id, method), eq(contactMethod.userId, userId)))
    .get();
  return m ? methodDestination(m) : undefined;
}

export interface Rule {
  method: string;
  delayMinutes: number;
}

/** A person's rules, soonest first. */
export function notificationRules(db: Db, userId: string): Rule[] {
  return db
    .select({
      method: notificationRule.method,
      delayMinutes: notificationRule.delayMinutes,
    })
    .from(notificationRule)
    .where(eq(notificationRule.userId, userId))
    .all()
    .sort((a, b) => a.delayMinutes - b.delayMinutes);
}

/** What paging a person does: their rules, or their account address at once. */
export function rulesOrDefault(db: Db, userId: string): Rule[] {
  const rules = notificationRules(db, userId);
  return rules.length > 0
    ? rules
    : [{ method: ACCOUNT_METHOD, delayMinutes: 0 }];
}

/** Replaces a person's rules. Ways that are not theirs, and repeats, are dropped. */
export function setNotificationRules(
  db: Db,
  userId: string,
  rules: Rule[],
): string | null {
  const mine = new Set([
    ACCOUNT_METHOD,
    ...contactMethods(db, userId).map((m) => m.id),
  ]);
  const seen = new Set<string>();
  const kept: Rule[] = [];
  for (const r of rules) {
    if (!(RULE_DELAYS as readonly number[]).includes(r.delayMinutes))
      return "Pick when each way is used.";
    if (!mine.has(r.method)) continue;
    const key = `${r.method}:${r.delayMinutes}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(r);
  }
  if (kept.length > MAX_RULES) return `Keep at most ${MAX_RULES} rules.`;
  db.transaction((tx) => {
    tx.delete(notificationRule)
      .where(eq(notificationRule.userId, userId))
      .run();
    for (const r of kept)
      tx.insert(notificationRule)
        .values({
          id: newId(),
          userId,
          method: r.method,
          delayMinutes: r.delayMinutes,
        })
        .run();
  });
  return null;
}

/** The secret in a person's calendar feed address, if they made one. */
export function calendarTokenOf(db: Db, userId: string): string | undefined {
  return db
    .select({ token: oncallCalendar.token })
    .from(oncallCalendar)
    .where(eq(oncallCalendar.userId, userId))
    .get()?.token;
}

/** The secret in a person's calendar feed address, made on first asking. */
export function calendarToken(db: Db, userId: string): string {
  const token = calendarTokenOf(db, userId);
  if (token) return token;
  const made = randomBytes(18).toString("base64url");
  db.insert(oncallCalendar).values({ userId, token: made }).run();
  return made;
}

/** A new secret, so an address that was shared stops working. */
export function newCalendarToken(db: Db, userId: string): string {
  db.delete(oncallCalendar).where(eq(oncallCalendar.userId, userId)).run();
  return calendarToken(db, userId);
}

export function calendarOwner(db: Db, token: string): string | undefined {
  if (!/^[\w-]{20,40}$/.test(token)) return undefined;
  return db
    .select({ userId: oncallCalendar.userId })
    .from(oncallCalendar)
    .where(eq(oncallCalendar.token, token))
    .get()?.userId;
}
