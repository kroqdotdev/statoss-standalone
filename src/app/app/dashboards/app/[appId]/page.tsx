import { requireTeam } from "@/lib/session";
import { notFound, redirect } from "next/navigation";
import { getDrizzle } from "@/db";
import { appHomePath, dashboardApp, type Search } from "@/lib/app-dashboard";

export const dynamic = "force-dynamic";

/**
 * The built-in dashboard's old address. An app's figures are on its own
 * page now; this leads there with the search it came with (environment,
 * range, category, field and value), and is still a 404 for an app that is
 * not the team's.
 */
export default async function AppDashboardPage(
  props: PageProps<"/app/dashboards/app/[appId]">,
) {
  const { appId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const app = dashboardApp(db, team.id, appId);
  if (!app) notFound();
  redirect(appHomePath(app.id, (await props.searchParams) as Search));
}
