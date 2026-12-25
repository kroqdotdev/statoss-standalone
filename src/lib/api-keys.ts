import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { getDrizzle, type Db } from "@/db";
import { apiKey, statusPage, type ApiKey } from "@/db/schema";
import { visiblePage } from "./page-visibility";
import { env } from "./env";
import { newId } from "./ids";
import { refused, type Refused } from "./op-result";

/**
 * API keys. A key is a random string shown once at creation; the table
 * keeps its SHA-256 and the first characters for display. Two scopes:
 * what it may do (read, or read and write) and what it reaches (every page
 * on the account, or one page).
 */

export type KeyAccess = "read" | "write";

export const KEY_PREFIX = "sk_";
export const MAX_KEYS_PER_USER = 25;

export function hashKey(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** Mints a key. Returns the row and the secret, which is never stored. */
export function createApiKey(
  db: Db,
  input: {
    userId: string;
    name: string;
    access: KeyAccess;
    pageId: string | null;
    /** The person making it: the key goes when they leave the team. */
    createdBy?: string | null;
    /**
     * The OAuth grant whose token is making it, and the app's name then: the
     * key is deleted when the connection is ended on purpose, and outlives a
     * grant that only runs out.
     */
    oauthGrantId?: string | null;
    oauthApp?: string | null;
  },
  now: number,
): { row: ApiKey; secret: string } | { error: string; limit?: true } {
  const name = input.name.trim();
  if (name === "") return { error: "Name the key." };
  if (name.length > 60) return { error: "Keep the name to 60 characters." };
  const existing = db
    .select({ id: apiKey.id })
    .from(apiKey)
    .where(eq(apiKey.userId, input.userId))
    .all().length;
  if (existing >= MAX_KEYS_PER_USER)
    return {
      error: `An account can hold ${MAX_KEYS_PER_USER} keys.`,
      limit: true,
    };
  const secret = `${KEY_PREFIX}${randomBytes(24).toString("base64url")}`;
  const id = newId();
  db.insert(apiKey)
    .values({
      id,
      userId: input.userId,
      name,
      keyHash: hashKey(secret),
      prefix: secret.slice(0, KEY_PREFIX.length + 6),
      access: input.access,
      pageId: input.pageId,
      createdAt: new Date(now),
      createdBy: input.createdBy ?? null,
      oauthGrantId: input.oauthGrantId ?? null,
      oauthApp: input.oauthApp ?? null,
    })
    .run();
  const row = db.select().from(apiKey).where(eq(apiKey.id, id)).get();
  if (!row) throw new Error("key vanished");
  return { row, secret };
}

/**
 * Mints a key for a team, as Settings, API keys and the API both do: held
 * to `pageId` when one is named, which has to be one of the team's pages.
 * The caller has checked that the person may manage keys.
 */
export function createTeamKey(
  db: Db,
  team: { id: string },
  input: {
    name: string;
    access: KeyAccess;
    pageId: string | null;
    createdBy: string | null;
    oauthGrantId?: string | null;
    oauthApp?: string | null;
  },
  now: number,
): Refused | { row: ApiKey; secret: string } {
  if (input.pageId !== null) {
    const owned = db
      .select({ id: statusPage.id })
      .from(statusPage)
      .where(
        and(
          eq(statusPage.id, input.pageId),
          eq(statusPage.userId, team.id),
          visiblePage,
        ),
      )
      .get();
    if (!owned)
      return refused("bad_request", "Pick one of your pages, or every page.");
  }
  const made = createApiKey(db, { ...input, userId: team.id }, now);
  if ("error" in made)
    return refused(made.limit ? "limit_reached" : "bad_request", made.error);
  return made;
}

export function listApiKeys(db: Db, userId: string): ApiKey[] {
  return db
    .select()
    .from(apiKey)
    .where(eq(apiKey.userId, userId))
    .orderBy(desc(apiKey.createdAt))
    .all();
}

export function deleteApiKey(db: Db, userId: string, id: string): boolean {
  return (
    db
      .delete(apiKey)
      .where(and(eq(apiKey.id, id), eq(apiKey.userId, userId)))
      .run().changes > 0
  );
}

/** The key a bearer secret names, or undefined. */
export function findApiKey(
  secret: string,
  db: Db = getDrizzle(),
): ApiKey | undefined {
  if (!secret.startsWith(KEY_PREFIX)) return undefined;
  return db
    .select()
    .from(apiKey)
    .where(eq(apiKey.keyHash, hashKey(secret)))
    .get();
}

/**
 * Stamps a key's last use, for a key that was let in: a refused key must not
 * read as recently used. Once a minute is often enough for "last used". The
 * standby reads a copy it must not write, so it leaves the stamp alone.
 */
export function touchApiKey(
  key: ApiKey,
  now: number,
  db: Db = getDrizzle(),
): void {
  if (
    !env.readOnly &&
    (key.lastUsedAt === null || now - key.lastUsedAt > 60_000)
  )
    db.update(apiKey)
      .set({ lastUsedAt: now })
      .where(eq(apiKey.id, key.id))
      .run();
}

/** Whether a key may touch a page at all. */
export function keyReachesPage(key: ApiKey, pageId: string): boolean {
  return key.pageId === null || key.pageId === pageId;
}
