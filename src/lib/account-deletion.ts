import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { user } from "@/db/schema";
import { audit, auditForgotten } from "./audit";
import { deleteOwnTeam, forgetMember, otherMemberships } from "./teams";

/**
 * Removes an account and everything under it: sessions, sign-in methods and
 * its own team with that team's pages, monitors and history.
 */
export async function deleteAccount(
  db: Db,
  person: { id: string; email: string },
): Promise<void> {
  const own = person.id;
  // The other teams the person was on lose them and what they made there.
  for (const t of otherMemberships(db, own)) {
    const gone = forgetMember(db, t.id, own);
    await audit(
      t.id,
      person,
      "person.left",
      { type: "person", id: own, label: person.email },
      "account deleted",
    );
    await auditForgotten(t.id, person, person.email, gone);
  }
  deleteOwnTeam(db, own);
  db.delete(user).where(eq(user.id, own)).run();
}
