import { getDrizzle } from "@/db";
import { findThings } from "@/lib/find";
import { getSession, sessionTeam } from "@/lib/session";

export const dynamic = "force-dynamic";

const answer = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "private, no-store" },
  });

/**
 * The command palette's search of a team's own things: issues, monitors,
 * incidents and releases for the text in `q`, at most five a kind, those
 * of the project in `project` first. Asked a beat after the last key. The
 * team is the session's on every call, so nothing of another team's is
 * found, whatever the address names.
 */
export async function GET(request: Request) {
  const session = await getSession();
  if (!session) return answer({ error: "Not found.", code: "not_found" }, 404);
  const team = sessionTeam(session);
  const search = new URL(request.url).searchParams;
  return answer({
    groups: findThings(getDrizzle(), team.id, search.get("q") ?? "", {
      projectId: search.get("project"),
    }),
  });
}
