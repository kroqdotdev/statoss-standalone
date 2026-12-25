import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import { getDrizzle } from "@/db";
import { user } from "@/db/schema";
import { namedAdmins } from "./config-file/admins";
import { env } from "./env";

/**
 * Who looks after this server: the addresses in ADMIN_EMAILS, or without
 * them whoever made the first account, and those config.yaml or
 * `pnpm admin make-admin` made one. Only they see the server's settings
 * and its probers.
 */
export function adminAddresses(db: Db = getDrizzle()): string[] {
  const named = namedAdmins(db);
  if (env.adminEmails.length > 0)
    return [...new Set([...env.adminEmails, ...named])];
  const first = db
    .select({ email: user.email })
    .from(user)
    .orderBy(asc(user.createdAt), asc(user.id))
    .limit(1)
    .get();
  return [
    ...new Set([...(first ? [first.email.toLowerCase()] : []), ...named]),
  ];
}

/**
 * Whether a person is an admin, by address or by their user. The account
 * has to have its address confirmed: GitHub signs people in with one that
 * is not.
 */
export function isAdmin(person: string | { email: string }): boolean {
  const email = (
    typeof person === "string" ? person : person.email
  ).toLowerCase();
  return adminAccounts().includes(email);
}

/** The admins who have an account, by address. */
function adminAccounts(db: Db = getDrizzle()): string[] {
  return db
    .select({ email: user.email })
    .from(user)
    .where(
      and(
        inArray(user.email, adminAddresses(db)),
        eq(user.emailVerified, true),
      ),
    )
    .all()
    .map((u) => u.email.toLowerCase());
}

/**
 * Whether an account is the server's only admin. It is not deleted: the
 * next account, whoever's, would be the admin after it.
 */
export function onlyAdmin(email: string, db: Db = getDrizzle()): boolean {
  const admins = adminAccounts(db);
  return admins.length === 1 && admins[0] === email.toLowerCase();
}

/** Whether nobody has an account yet: the next one made is the admin's. */
export function firstRun(db: Db = getDrizzle()): boolean {
  return db.select({ id: user.id }).from(user).limit(1).get() === undefined;
}

/**
 * The account that owns the pages config.yaml describes: the first admin's
 * that exists, else the oldest.
 */
export function serverOwner(
  db: Db = getDrizzle(),
): { id: string; email: string; name: string } | undefined {
  const pick = { id: user.id, email: user.email, name: user.name };
  for (const email of adminAddresses(db)) {
    const found = db.select(pick).from(user).where(eq(user.email, email)).get();
    if (found) return found;
  }
  return db
    .select(pick)
    .from(user)
    .orderBy(asc(user.createdAt), asc(user.id))
    .limit(1)
    .get();
}
