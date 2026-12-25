import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { getDrizzle } from "@/db";
import { auth, type Session } from "./auth";
import { isAdmin } from "./admin";
import { activeTeam, type Team } from "./teams";

/** Once per request, however many layouts and pages ask. */
export const getSession = cache(async (): Promise<Session | null> =>
  auth.api.getSession({ headers: await headers() }),
);

/** For dashboard pages and actions: the signed-in user, or a redirect to login. */
export async function requireSession(): Promise<Session> {
  const session = await getSession();
  if (!session) redirect("/login");
  return session;
}

/** The team a session works in: its active team, or the person's own. */
export function sessionTeam(session: Session): Team {
  // The organization plugin's field; the inferred type misses plugins that
  // sit in a list next to optional ones.
  const { activeOrganizationId } = session.session as {
    activeOrganizationId?: string | null;
  };
  return activeTeam(getDrizzle(), session.user, activeOrganizationId);
}

/** For dashboard pages and actions: the signed-in person and the team they work in. */
export const requireTeam = cache(
  async (): Promise<{ session: Session; team: Team }> => {
    const session = await requireSession();
    return { session, team: sessionTeam(session) };
  },
);

/**
 * For what only a team's owner may do, working in their own team. Anyone
 * else gets a 404.
 */
export async function requireOwner(): Promise<{
  session: Session;
  team: Team;
}> {
  const signed = await requireTeam();
  if (signed.team.role !== "owner" || signed.team.id !== signed.session.user.id)
    notFound();
  return signed;
}

/** For the server's own screens: the signed-in admin, or a 404 for anyone else. */
export async function requireAdmin(): Promise<Session> {
  const session = await requireSession();
  if (!isAdmin(session.user.email)) notFound();
  return session;
}
