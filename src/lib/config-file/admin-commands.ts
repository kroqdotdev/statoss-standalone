import { randomBytes } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { asc, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { invitation, twoFactor, user } from "@/db/schema";
import { adminAddresses, serverOwner } from "../admin";
import { newId } from "../ids";
import { invitationLink } from "../invitations";
import { INVITATION_DAYS } from "../teams";
import { makeAccount, setPassword } from "./account";
import { forgetAdmin, nameAdmin, namedAdmins } from "./admins";

/**
 * What `pnpm admin` does, and `admin` in the container: the ways back in
 * for someone who can reach the server's files but not its dashboard.
 */

export const ADMIN_USAGE = `Usage: admin <command>

  list                              the accounts, and which are admins
  create <email>                    make an account, and print its password
  reset-password <email>            set a new password, and print it
  make-admin <email>                make an account an admin of this server
  invite <email> [admin|member]     print a link that joins the first team
  change-email <email> <new email>  give an account another address
  hash-password                     print a hash for admin.passwordHash

Options:
  --stdin           read the password from standard input
  --two-factor-off  with reset-password: forget the authenticator app too
`;

/** A mistake in how a command was called, or an address nobody has. */
export class AdminError extends Error {}

export interface AdminCall {
  args: string[];
  twoFactorOff: boolean;
  /** The password read from standard input, when one was asked for. */
  password?: string;
}

const MIN_PASSWORD = 10;

function address(given: string | undefined): string {
  const email = given?.trim().toLowerCase() ?? "";
  if (!/^[^\s@,]+@[^\s@,]+$/.test(email))
    throw new AdminError(
      given ? `"${given}" is not an email address` : "give an email address",
    );
  return email;
}

function find(db: Db, given: string | undefined) {
  const email = address(given);
  const found = db.select().from(user).where(eq(user.email, email)).get();
  if (!found)
    throw new AdminError(
      `nobody has an account with ${email}; "admin list" shows them`,
    );
  return found;
}

/** The given password, or a new one, which is then to be shown. */
function choosePassword(given: string | undefined): {
  password: string;
  made: boolean;
} {
  if (given === undefined)
    return { password: randomBytes(12).toString("base64url"), made: true };
  if (given.length < MIN_PASSWORD)
    throw new AdminError(
      `the password must be at least ${MIN_PASSWORD} characters`,
    );
  return { password: given, made: false };
}

/** Runs one command, and gives what to print. */
export async function runAdmin(
  db: Db,
  { args, password: given, twoFactorOff }: AdminCall,
  now = Date.now(),
): Promise<string> {
  const [command, first, second] = args;
  switch (command) {
    case "list":
      return listAccounts(db);
    case "create": {
      const email = address(first);
      if (db.select().from(user).where(eq(user.email, email)).get())
        throw new AdminError(`${email} has an account already`);
      const { password, made } = choosePassword(given);
      const passwordHash = await hashPassword(password);
      db.transaction(() => makeAccount(db, { email, passwordHash }, now));
      return `Made the account ${email}.${made ? ` Its password is ${password}` : ""}`;
    }
    case "reset-password": {
      const person = find(db, first);
      const { password, made } = choosePassword(given);
      const passwordHash = await hashPassword(password);
      db.transaction(() => {
        setPassword(db, person.id, passwordHash, now);
        if (!twoFactorOff) return;
        db.delete(twoFactor).where(eq(twoFactor.userId, person.id)).run();
        db.update(user)
          .set({ twoFactorEnabled: false })
          .where(eq(user.id, person.id))
          .run();
      });
      const told = made
        ? `The new password of ${person.email} is ${password}`
        : `${person.email} has a new password.`;
      const kept =
        person.twoFactorEnabled && !twoFactorOff
          ? "\nThe authenticator app is still asked for; --two-factor-off forgets it."
          : "";
      return `${told}\nIt is signed out everywhere.${kept}`;
    }
    case "make-admin": {
      const { email } = find(db, first);
      nameAdmin(db, email, now);
      return `${email} is an admin of this server.`;
    }
    case "invite":
      return invite(db, address(first), second ?? "member", now);
    case "change-email": {
      const person = find(db, first);
      const email = address(second);
      if (db.select().from(user).where(eq(user.email, email)).get())
        throw new AdminError(`${email} has an account already`);
      db.transaction(() => {
        const named = namedAdmins(db).includes(person.email);
        db.update(user).set({ email }).where(eq(user.id, person.id)).run();
        if (!named) return;
        forgetAdmin(db, person.email, now);
        nameAdmin(db, email, now);
      });
      return `${person.email} signs in as ${email} now.`;
    }
    default:
      throw new AdminError(
        command === undefined
          ? "give a command"
          : `there is no command "${command}"`,
      );
  }
}

function listAccounts(db: Db): string {
  const people = db
    .select({ email: user.email, name: user.name })
    .from(user)
    .orderBy(asc(user.createdAt), asc(user.id))
    .all();
  if (people.length === 0) return "Nobody has an account yet.";
  const admins = adminAddresses(db);
  return people
    .map(
      (p) =>
        `${p.email}  ${p.name}${admins.includes(p.email.toLowerCase()) ? "  (admin)" : ""}`,
    )
    .join("\n");
}

function invite(db: Db, email: string, role: string, now: number): string {
  if (role !== "admin" && role !== "member")
    throw new AdminError(`the role is admin or member, not "${role}"`);
  const owner = serverOwner(db);
  if (!owner)
    throw new AdminError(
      'there is no team to join yet; "admin create" makes the first account',
    );
  const id = newId();
  db.insert(invitation)
    .values({
      id,
      organizationId: owner.id,
      email,
      role,
      status: "pending",
      expiresAt: new Date(now + INVITATION_DAYS * 24 * 60 * 60 * 1000),
      createdAt: new Date(now),
      inviterId: owner.id,
    })
    .run();
  return `${invitationLink(id)}\nFor ${email}, as ${role}, for ${INVITATION_DAYS} days.`;
}
