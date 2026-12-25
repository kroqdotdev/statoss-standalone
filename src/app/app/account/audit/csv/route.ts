import { getDrizzle } from "@/db";
import { auditCsv, auditEvents } from "@/lib/audit";
import { getSession, sessionTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

/** The team's whole audit log, as far back as it is kept, as CSV. */
export async function GET(): Promise<Response> {
  const session = await getSession();
  if (!session) return new Response("Sign in first", { status: 401 });
  const team = sessionTeam(session);
  if (!canManage(team)) return new Response("Not found", { status: 404 });
  const rows = auditEvents(getDrizzle(), team.id, { limit: null });
  const day = new Date().toISOString().slice(0, 10);
  return new Response(auditCsv(rows), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="audit-log-${day}.csv"`,
      "cache-control": "no-store",
    },
  });
}
