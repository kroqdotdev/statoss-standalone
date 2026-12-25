import { getSqlite } from "@/db";
import { checkDetail, detailWindow } from "@/lib/check-detail";
import { pageMonitors } from "@/lib/dashboard-data";
import { userPage } from "@/lib/incident-ops";
import { getSession, sessionTeam } from "@/lib/session";

export const dynamic = "force-dynamic";

/** The checks behind one bar of a strip in the dashboard, for the page's owner. */
export async function GET(
  request: Request,
  props: RouteContext<"/app/[pageId]/checks">,
) {
  const [{ pageId }, session] = await Promise.all([props.params, getSession()]);
  const page = session ? userPage(sessionTeam(session).id, pageId) : undefined;
  if (!page) return new Response("Not found", { status: 404 });
  const asked = detailWindow(new URL(request.url).searchParams);
  const monitor = pageMonitors(page.id).find((m) => m.id === asked?.monitorId);
  if (!asked || !monitor || monitor.type === "component")
    return new Response("Not found", { status: 404 });
  return Response.json(
    checkDetail(getSqlite(), monitor, asked.from, asked.to, {
      rawErrors: true,
      locations: true,
    }),
    {
      headers: { "cache-control": "private, no-store" },
    },
  );
}
