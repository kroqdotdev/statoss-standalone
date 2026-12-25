import { lt } from "drizzle-orm";
import type { Db } from "@/db";
import { session, verification } from "@/db/schema";

/**
 * Drops sessions and verification tokens past their expiry. better-auth
 * only deletes an expired session when its cookie comes back, so without
 * this a session's IP address and browser stayed for good; the privacy
 * and security pages say they go when the session ends.
 */
export function pruneExpiredAuth(db: Db, now: number): number {
  const at = new Date(now);
  const sessions = db.delete(session).where(lt(session.expiresAt, at)).run();
  const tokens = db
    .delete(verification)
    .where(lt(verification.expiresAt, at))
    .run();
  return sessions.changes + tokens.changes;
}
