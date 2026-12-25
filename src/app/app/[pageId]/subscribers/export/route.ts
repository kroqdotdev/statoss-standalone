import { and, asc, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { monitor, statusPage, subscriber } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import { audit } from "@/lib/audit";
import { getSession, sessionTeam } from "@/lib/session";
import { subscribersCsv } from "@/lib/subscriber-import";

export const dynamic = "force-dynamic";

/**
 * A page's subscribers as CSV, for keeping a copy or moving to another
 * tool (src/lib/subscriber-import.ts). Anyone on the team sees the list
 * on the Subscribers tab, so anyone on the team can download it; each
 * download is in the audit log.
 */
export async function GET(
  _request: Request,
  props: RouteContext<"/app/[pageId]/subscribers/export">,
): Promise<Response> {
  const session = await getSession();
  if (!session) return new Response("Sign in first", { status: 401 });
  const team = sessionTeam(session);
  const { pageId } = await props.params;
  const db = getDrizzle();
  const page = db
    .select({ id: statusPage.id, slug: statusPage.slug, name: statusPage.name })
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, pageId),
        eq(statusPage.userId, team.id),
        visiblePage,
      ),
    )
    .get();
  if (!page) return new Response("Not found", { status: 404 });
  const rows = db
    .select()
    .from(subscriber)
    .where(eq(subscriber.pageId, page.id))
    .orderBy(asc(subscriber.createdAt))
    .all();
  const names = new Map(
    db
      .select({ id: monitor.id, name: monitor.name })
      .from(monitor)
      .where(eq(monitor.pageId, page.id))
      .all()
      .map((m) => [m.id, m.name]),
  );
  await audit(
    team.id,
    session.user,
    "subscribers.exported",
    { type: "page", id: page.id, label: page.name },
    `${rows.length} subscribers`,
  );
  return new Response(subscribersCsv(rows, names), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${page.slug}-subscribers.csv"`,
      "cache-control": "no-store",
    },
  });
}
