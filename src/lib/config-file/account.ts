import { existsSync } from "node:fs";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { account, session, user } from "@/db/schema";
import { serverOwner } from "../admin";
import { env } from "../env";
import { newId } from "../ids";
import { ensureOwnTeam } from "../teams";
import { forgetAdmin, nameAdmin } from "./admins";
import { marksOf, saveMark } from "./marks";
import type { FileAdmin } from "./schema";
import { ConfigError } from "./source";

/**
 * The account that owns what config.yaml makes. An account is made when the file or
 * ADMIN_EMAIL and ADMIN_PASSWORD describe one, and also when the file has
 * pages and nobody has an account: the first person to open the sign-up
 * form becomes the admin, and that must not be a stranger who finds an
 * upgraded status page before its owner does.
 */

/** Where an account made without an address of its own gets its mail: nowhere. */
const NO_ADDRESS = "admin@statoss.invalid";

/** How the admin commands are called here: by name in the image, else through pnpm. */
export function adminCommand(rest: string): string {
  return existsSync("/usr/local/bin/admin")
    ? `admin ${rest}`
    : `pnpm admin ${rest}`;
}

/** `admin:` of the file, else the two variables. */
export function wantedAdmin(given: FileAdmin | undefined): FileAdmin | null {
  if (given) return given;
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  if (!email) return null;
  const password = process.env.ADMIN_PASSWORD || undefined;
  if (password !== undefined && password.length < 10)
    throw new ConfigError("ADMIN_PASSWORD must be at least 10 characters");
  return { email, password };
}

/** The admin with the password hashed, which takes a moment and so is done first. */
export interface ReadyAdmin {
  email: string;
  name?: string;
  /** Null leaves the password as it is. */
  passwordHash: string | null;
}

const OWNER = "owner";

/**
 * Hashes the password when the file has another one than last time, so that
 * one changed in the dashboard is not put back at every start.
 */
export async function readyAdmin(
  db: Db,
  admin: FileAdmin | null,
): Promise<ReadyAdmin | null> {
  if (!admin) return null;
  const { email, name, password } = admin;
  const applied = marksOf(db, "account").get(OWNER)?.detail.password;
  const last = typeof applied === "string" ? applied : null;
  let passwordHash: string | null = null;
  if (admin.passwordHash)
    passwordHash = admin.passwordHash === last ? null : admin.passwordHash;
  else if (
    password &&
    !(last && (await verifyPassword({ hash: last, password })))
  )
    passwordHash = await hashPassword(password);
  return { email, name, passwordHash };
}

function userByEmail(db: Db, email: string) {
  return db.select().from(user).where(eq(user.email, email)).get();
}

/** Makes an account with a team of its own. Without a hash it has no password yet. */
export function makeAccount(
  db: Db,
  input: { email: string; name?: string; passwordHash?: string | null },
  now: number,
): string {
  const id = newId();
  const at = new Date(now);
  const name = input.name ?? input.email.split("@")[0];
  db.insert(user)
    .values({
      id,
      name,
      email: input.email,
      // Whoever writes the server's files needs no link to prove an address.
      emailVerified: true,
      createdAt: at,
      updatedAt: at,
    })
    .run();
  ensureOwnTeam(db, { id, name, createdAt: at });
  if (input.passwordHash) setPassword(db, id, input.passwordHash, now);
  return id;
}

/** Sets an account's password, and signs it out everywhere. */
export function setPassword(
  db: Db,
  userId: string,
  passwordHash: string,
  now: number,
): void {
  const at = new Date(now);
  const own = and(
    eq(account.userId, userId),
    eq(account.providerId, "credential"),
  );
  const held = db.select({ id: account.id }).from(account).where(own).get();
  if (held)
    db.update(account)
      .set({ password: passwordHash, updatedAt: at })
      .where(own)
      .run();
  else
    db.insert(account)
      .values({
        id: newId(),
        accountId: userId,
        providerId: "credential",
        userId,
        password: passwordHash,
        createdAt: at,
        updatedAt: at,
      })
      .run();
  db.delete(session).where(eq(session.userId, userId)).run();
}

/**
 * The account the file's pages belong to, made or brought up to date.
 * Undefined when there is none and the file needs none.
 */
export function applyOwner(
  db: Db,
  admin: ReadyAdmin | null,
  hasPages: boolean,
  now: number,
  warn: (message: string) => void,
): string | undefined {
  const mark = marksOf(db, "account").get(OWNER);
  const held = mark
    ? db.select().from(user).where(eq(user.id, mark.itemId)).get()
    : undefined;
  const detail = held ? { ...mark?.detail } : {};
  let id: string;
  if (admin) {
    const person = userByEmail(db, admin.email);
    if (person) id = person.id;
    else if (held && detail.made === true) {
      // The account the file made, under the address the file has now.
      db.update(user)
        .set({ email: admin.email, updatedAt: new Date(now) })
        .where(eq(user.id, held.id))
        .run();
      forgetAdmin(db, held.email, now);
      id = held.id;
    } else {
      id = makeAccount(db, admin, now);
      detail.made = true;
    }
    if (id !== held?.id && person) detail.made = false;
    if (admin.name)
      db.update(user).set({ name: admin.name }).where(eq(user.id, id)).run();
    if (admin.passwordHash) {
      setPassword(db, id, admin.passwordHash, now);
      detail.password = admin.passwordHash;
    }
    nameAdmin(db, admin.email, now);
  } else if (held) id = held.id;
  else {
    const owner = serverOwner(db);
    if (!owner && !hasPages) return undefined;
    const email = env.adminEmails[0] ?? NO_ADDRESS;
    id = owner?.id ?? makeAccount(db, { email, name: "Admin" }, now);
    detail.made = owner === undefined;
    if (!owner)
      warn(
        `made the account ${email}, which owns the pages of the file and has no password yet. To sign in, set admin.email and admin.password in the file, or run: ${adminCommand(`reset-password ${email}`)}`,
      );
  }
  saveMark(db, "account", OWNER, id, detail, now);
  return id;
}
